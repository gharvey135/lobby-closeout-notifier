/**
 * Lobby close-out notifier - a standalone Cloudflare Worker.
 *
 * One job: the moment a bottle-service table finishes paying in Toast, post a
 * message to the Telegram group.
 *
 * Deliberately separate from the `lobby-closeout` worker, which hosts the live
 * table-spend page, the minimums alerts and the decline alerter. Separate
 * worker, separate D1, separate secrets: a deploy here cannot affect that
 * project, and a deploy there cannot affect this one.
 *
 * Two ways in, one message out:
 *
 *   webhook  Toast POSTs `order_updated` on every order change. Instant.
 *   poll     Once a minute during service, ask Toast for orders modified
 *            since the last look. Toast's own guidance for every webhook is
 *            to keep a fallback API poll "in case you miss a webhook", and
 *            three shifts of silence is what happens without one.
 *
 * Both settle through the same `notified` table, so a table is announced once
 * regardless of which noticed it first - and `via` records which one did, so
 * you can see whether the webhook is actually working.
 */
import { TABLES } from "./tables.js";
import { ordersModifiedSince } from "./toast.js";

// ---------------------------------------------------------------- helpers
const tz = (env) => env.VENUE_TZ || "America/Chicago";

const money = (n) =>
  "$" + n.toLocaleString("en-US", { minimumFractionDigits: 2,
                                    maximumFractionDigits: 2 });

const venueTime = (env, d = new Date()) =>
  new Intl.DateTimeFormat("en-US", { timeZone: tz(env), hour: "numeric",
                                     minute: "2-digit" }).format(d);

const venueHour = (env, d = new Date()) =>
  Number(new Intl.DateTimeFormat("en-US", { timeZone: tz(env), hour: "numeric",
                                            hourCycle: "h23" }).format(d));

/** Constant-time string compare (Workers have no timingSafeEqual). */
function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function hmacB64(secret, message) {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key,
                                       new TextEncoder().encode(message));
  return btoa(String.fromCharCode(...new Uint8Array(mac)));
}

/**
 * Which signing scheme produced this Toast-Signature, or null for neither.
 *
 * Toast documents `HMAC-SHA256(secret, body + timestamp)`, base64. Body-only
 * is the other scheme in the wild, and send_test.py signs the same way we
 * verify - so a synthetic test passes whether or not the real webhook agrees.
 * Accepting either costs nothing (both need the secret) and the scheme we
 * record names the one Toast really uses, so the loser can be deleted after
 * one real shift.
 */
async function verifySignature(secret, raw, timestamp, got) {
  for (const [scheme, message] of [["body+timestamp", raw + timestamp],
                                   ["body", raw]]) {
    if (safeEqual(await hmacB64(secret, message), got)) return scheme;
  }
  return null;
}

// ------------------------------------------------------------ bookkeeping
/**
 * Counters and last-seen timestamps in D1.
 *
 * Never let bookkeeping break delivery: a D1 hiccup must not be the reason a
 * table close goes untexted, so every failure here is logged and swallowed.
 */
async function record(env, { bump = [], set = {} } = {}) {
  try {
    const stmts = [];
    for (const k of bump) {
      stmts.push(env.DB.prepare(
        "INSERT INTO meta (k, v) VALUES (?1, '1') ON CONFLICT(k) " +
        "DO UPDATE SET v = CAST(CAST(v AS INTEGER) + 1 AS TEXT)").bind(k));
    }
    for (const [k, v] of Object.entries(set)) {
      stmts.push(env.DB.prepare(
        "INSERT INTO meta (k, v) VALUES (?1, ?2) ON CONFLICT(k) " +
        "DO UPDATE SET v = excluded.v").bind(k, String(v)));
    }
    if (stmts.length) await env.DB.batch(stmts);
  } catch (e) {
    console.error("meta write failed (ignored):", e.message);
  }
}

async function readMeta(env) {
  try {
    const { results } = await env.DB.prepare("SELECT k, v FROM meta").all();
    return Object.fromEntries((results ?? []).map((r) => [r.k, r.v]));
  } catch (e) {
    console.error("meta read failed:", e.message);
    return {};
  }
}

async function logDecision(env, d) {
  try {
    await env.DB.prepare(
      "INSERT INTO decisions (at, event_guid, order_guid, table_name, " +
      "outcome, detail) VALUES (datetime('now'), ?1, ?2, ?3, ?4, ?5)")
      .bind(d.eventGuid ?? null, d.orderGuid ?? null, d.table ?? null,
            d.outcome, d.detail ?? null).run();
  } catch (e) {
    console.error("decision write failed (ignored):", e.message);
  }
}

const KEEP_DECISIONS = ["bad_signature", "bad_json", "no_table",
                        "send_failed", "sent", "dry_run", "poll_failed"];

async function finish(env, d) {
  console.log(`decision=${d.outcome}` +
              (d.table ? ` table=${d.table}` : "") +
              (d.detail ? ` detail=${d.detail}` : "") +
              (d.orderGuid ? ` order=${d.orderGuid}` : ""));
  await record(env, {
    bump: [`outcome_${d.outcome}`],
    set: { [`last_${d.outcome}_at`]: new Date().toISOString() },
  });
  if (d.table || KEEP_DECISIONS.includes(d.outcome)) await logDecision(env, d);
  return d;
}

/** INSERT OR IGNORE; true only the first time this key is seen. */
async function firstEvent(db, guid) {
  const r = await db.prepare(
    "INSERT OR IGNORE INTO seen_event (guid) VALUES (?)").bind(guid).run();
  return (r.meta?.changes ?? 0) > 0;
}

/** Claim the right to announce this order. True only for the first claim. */
async function claimOrder(db, guid, via) {
  const r = await db.prepare(
    "INSERT OR IGNORE INTO notified (order_guid, at, via) " +
    "VALUES (?1, datetime('now'), ?2)").bind(guid, via).run();
  return (r.meta?.changes ?? 0) > 0;
}

// ---------------------------------------------------------------- telegram
/**
 * Post to the group. Returns null on success, an error string otherwise.
 *
 * Telegram turns a basic group into a supergroup when it grows, which changes
 * the chat id - exactly what happens when colleagues are added, and a silent
 * killer if it is only handled for one message. The new id is written back to
 * D1 and used from then on, so delivery self-heals for good.
 */
async function sendTelegram(env, text) {
  let chatId = env.TELEGRAM_CHAT_ID;
  try {
    const stored = await env.DB.prepare(
      "SELECT v FROM meta WHERE k = 'chat_id'").first();
    if (stored?.v) chatId = stored.v;
  } catch (e) {
    console.error("chat_id lookup failed, using configured id:", e.message);
  }

  const post = async (id) => {
    const r = await fetch(
      `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`,
      { method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: id, text }) });
    return r.json().catch(() => ({ ok: false, description: "unparseable reply" }));
  };

  let j = await post(chatId);
  if (j.ok) {
    console.log("telegram sent ->", chatId);
    return null;
  }

  const moved = j.parameters?.migrate_to_chat_id;
  if (moved) {
    console.error(`TELEGRAM GROUP MIGRATED to ${moved} - storing and retrying`);
    await record(env, { set: { chat_id: moved } });
    j = await post(moved);
    if (j.ok) {
      console.log("telegram sent -> migrated chat", moved);
      return null;
    }
  }

  const why = j.description || JSON.stringify(j);
  console.error("TELEGRAM REJECTED THE MESSAGE:", why);
  await record(env, { bump: ["telegram_errors"],
                      set: { last_telegram_error: why,
                             last_telegram_error_at: new Date().toISOString() } });
  return why;
}

// ------------------------------------------------------------------ logic
function buildMessage(env, table, checks) {
  const subtotal = checks.reduce((s, c) => s + (c.totalAmount ?? 0), 0);
  const tips = checks.reduce(
    (s, c) => s + (c.payments ?? []).reduce((t, p) => t + (p.tipAmount ?? 0), 0), 0);

  const tab = checks.find((c) => c.tabName)?.tabName ?? "";
  let guest = "";
  if (tab) {
    const parts = tab.trim().split(/\s+/);
    if (parts[0]?.toLowerCase() === table.toLowerCase()) parts.shift();
    guest = parts.join(" ");
  }

  const tender = [...new Set(checks.flatMap((c) =>
    (c.payments ?? []).map((p) => (p.type ?? "?").toLowerCase())))]
    .map((t) => t.charAt(0).toUpperCase() + t.slice(1)).sort().join(", ");

  // A check sits at PAID once the card is run but before the tip is adjusted,
  // and only reaches CLOSED after. Say so, rather than quoting a total that
  // may still grow.
  const tipPending = checks.some((c) => c.paymentStatus === "PAID");

  const lines = [`CLOSED OUT - ${table}`];
  if (guest) lines.push(guest);
  lines.push(`${money(subtotal + tips)} (${money(subtotal)} + ${money(tips)} tip)`);
  if (tipPending) lines.push("(tip not final yet)");
  if (checks.length > 1) lines.push(`${checks.length} checks`);
  lines.push(`${tender || "?"} - ${venueTime(env)}`);

  return { text: lines.join("\n"), total: subtotal + tips, guest };
}

/**
 * The whole decision, for one order, from either source.
 *
 * Every path returns a named outcome rather than falling off the end, so a
 * night that produced no messages can still say what it did with each order.
 */
async function considerOrder(order, env, { via, eventGuid = null } = {}) {
  const orderGuid = order?.guid ?? null;
  const base = { eventGuid, orderGuid };

  if (!order) return finish(env, { ...base, outcome: "no_order" });
  if (order.voided || order.deleted) {
    return finish(env, { ...base, outcome: "voided" });
  }

  // Split apart deliberately: "Toast sent no table at all" and "this was the
  // bar" are the same silence but completely different problems.
  const tableGuid = order.table?.guid;
  if (!tableGuid) {
    return finish(env, { ...base, outcome: "no_table",
                         detail: order.table === null ? "table=null" : "table absent" });
  }
  const table = TABLES[tableGuid];
  if (!table) {
    return finish(env, { ...base, outcome: "other_table", detail: tableGuid });
  }

  const checks = (order.checks ?? []).filter((c) => !c.voided && !c.deleted);
  if (!checks.length) {
    return finish(env, { ...base, table, outcome: "no_checks" });
  }

  // Closed out == every check has moved off OPEN. Fires at payment, not at
  // tip: cash and no-tip checks sit at PAID until Toast's ~4am batch sets
  // closedDate, and waiting for CLOSED would hold those until after close.
  if (!checks.every((c) => c.paymentStatus !== "OPEN")) {
    return finish(env, { ...base, table, outcome: "still_open",
                         detail: checks.map((c) => c.paymentStatus).join("/") });
  }

  // One message per order, whichever source got here first. If D1 cannot
  // answer, send: a rare duplicate beats a missed close.
  if (orderGuid) {
    let mine = true;
    try {
      mine = await claimOrder(env.DB, orderGuid, via);
    } catch (e) {
      console.error("notified claim failed, sending anyway:", e.message);
    }
    if (!mine) return finish(env, { ...base, table, outcome: "already_notified" });
  }

  const { text, total, guest } = buildMessage(env, table, checks);
  console.log(`CLOSE ${table} | ${money(total)} | ${guest || "(no name)"} | via ${via}`);

  if (env.DRY_RUN === "1") {
    console.log("[DRY RUN] would send:\n" + text);
    return finish(env, { ...base, table, outcome: "dry_run",
                         detail: `${money(total)} via ${via}` });
  }

  const err = await sendTelegram(env, text);
  await record(env, { bump: [`sent_via_${via}`] });
  return finish(env, err
    ? { ...base, table, outcome: "send_failed", detail: err }
    : { ...base, table, outcome: "sent", detail: `${money(total)} via ${via}` });
}

async function handleWebhook(msg, env) {
  const eventGuid = msg?.guid ?? null;

  // Toast retries. A missing event guid is not a reason to drop the webhook -
  // the order claim below still stops a second message - so only skip when we
  // actually recognise the guid.
  if (eventGuid) {
    let fresh = true;
    try {
      fresh = await firstEvent(env.DB, eventGuid);
    } catch (e) {
      console.error("seen_event dedupe failed, processing anyway:", e.message);
    }
    if (!fresh) {
      return finish(env, { eventGuid, orderGuid: msg?.details?.order?.guid ?? null,
                           outcome: "duplicate_event" });
    }
  }

  const order = msg?.details?.order;
  if (!order) {
    return finish(env, { eventGuid, outcome: "no_order",
                         detail: `keys=${Object.keys(msg ?? {}).join(",")}` });
  }
  return considerOrder(order, env, { via: "webhook", eventGuid });
}

// ----------------------------------------------------------- safety net
const inWindow = (h, from, to) => (from <= to ? h >= from && h < to
                                              : h >= from || h < to);

/**
 * Record why a poll did nothing.
 *
 * A poll that returns early used to write nothing at all, so "the cron never
 * fired" and "the cron fired and skipped" were the same silence from outside -
 * exactly the blind spot this whole service exists to remove.
 */
async function skipPoll(env, why) {
  console.log("poll skipped:", why);
  await record(env, { bump: ["polls_skipped"],
                      set: { last_poll_skip: why,
                             last_poll_skip_at: new Date().toISOString() } });
  return { skipped: why };
}

const TOAST_CREDS = ["TOAST_CLIENT_ID", "TOAST_CLIENT_SECRET",
                     "TOAST_RESTAURANT_GUID"];

/**
 * Ask Toast what changed since we last looked.
 *
 * Runs every minute during service. Whatever the webhook already announced is
 * claimed in `notified`, so this only ever speaks for what the webhook missed
 * - and if the webhook is not arriving at all, this is the whole service.
 */
export async function poll(env, { force = false } = {}) {
  if (env.POLL_ENABLED === "0") return skipPoll(env, "POLL_ENABLED=0");

  // Name the missing secret. "no credentials" sent us hunting through all
  // three last time; the operator should be told which one.
  const missing = TOAST_CREDS.filter((k) => !env[k]);
  if (missing.length) {
    return skipPoll(env, `missing secrets: ${missing.join(", ")}`);
  }

  const h = venueHour(env);
  const from = Number(env.POLL_FROM_HOUR ?? 18);
  const to = Number(env.POLL_TO_HOUR ?? 6);
  if (!force && !inWindow(h, from, to)) {
    return skipPoll(env, `venue hour ${h} outside ${from}-${to}`);
  }

  const m = await readMeta(env);
  const end = new Date();
  // First run, or a long gap, looks back an hour rather than replaying the
  // whole night. Anything older than that is not worth announcing anyway.
  const last = m.poll_cursor ? new Date(m.poll_cursor) : null;
  const start = last && end - last < 3600_000
    ? new Date(last.getTime() - 60_000)   // a minute of overlap, dedupe covers it
    : new Date(end.getTime() - 3600_000);

  let orders;
  try {
    orders = await ordersModifiedSince(env, start.toISOString(), end.toISOString());
  } catch (e) {
    console.error("poll failed:", e.message);
    await finish(env, { outcome: "poll_failed", detail: e.message });
    return { error: e.message };   // leave the cursor; the next run retries
  }

  await record(env, { bump: ["polls_run"],
                      set: { poll_cursor: end.toISOString(),
                             last_poll_at: end.toISOString() } });

  let considered = 0;
  for (const o of orders) {
    await considerOrder(o, env, { via: "poll" });
    considered++;
  }
  console.log(`poll: ${considered} orders modified since ${start.toISOString()}`);
  return { considered };
}

// ------------------------------------------------------------- heartbeat
/**
 * Once a night, after close, say what the shift looked like.
 *
 * A quiet group used to mean either "nothing closed" or "the integration is
 * dead", with no way to tell which without opening Cloudflare. Now the group
 * is told, in one line, what actually arrived.
 */
export async function nightlyHeartbeat(env) {
  const m = await readMeta(env);
  const n = (k) => Number(m[k] ?? 0);
  const since = (k) => n(k) - Number(m[`snap_${k}`] ?? 0);

  const webhooks = since("webhooks_received");
  const sent = since("outcome_sent");
  const viaHook = since("sent_via_webhook");
  const viaPoll = since("sent_via_poll");
  const failed = since("outcome_send_failed");
  const badSig = since("outcome_bad_signature");
  const noTable = since("outcome_no_table");
  const pollFail = since("outcome_poll_failed");

  const parts = [`Overnight: ${sent} tables texted ` +
                 `(${viaHook} by webhook, ${viaPoll} by poll). ` +
                 `${webhooks} Toast webhooks received.`];
  if (sent && !viaHook) {
    parts.push("Every message came from the poll - the webhook is not working. " +
               "Check the subscription in Toast Web.");
  }
  if (!webhooks) {
    parts.push("NO WEBHOOKS AT ALL - Toast is not reaching this endpoint.");
  }
  if (badSig) parts.push(`${badSig} rejected for a bad signature - the webhook secret is wrong.`);
  if (failed) parts.push(`${failed} messages FAILED to send: ${m.last_telegram_error ?? "?"}`);
  if (noTable) parts.push(`${noTable} orders arrived with no table on them.`);
  if (pollFail) parts.push(`The Toast poll failed ${pollFail} times: ${m.last_poll_failed_at ?? ""}`);
  if (env.DRY_RUN === "1") parts.push("DRY_RUN is on - nothing is being sent.");

  const summary = parts.join("\n");
  console.log("heartbeat:", summary.replace(/\n/g, " | "));

  await record(env, { set: Object.fromEntries(
    ["webhooks_received", "outcome_sent", "sent_via_webhook", "sent_via_poll",
     "outcome_send_failed", "outcome_bad_signature", "outcome_no_table",
     "outcome_poll_failed"].map((k) => [`snap_${k}`, n(k)])) });

  // The decision log is a diagnostic tail, not an archive.
  try {
    await env.DB.prepare("DELETE FROM decisions WHERE id <= " +
                         "(SELECT MAX(id) - 500 FROM decisions)").run();
  } catch (e) {
    console.error("decision trim failed (ignored):", e.message);
  }

  if (env.NIGHTLY_SUMMARY === "0" || env.DRY_RUN === "1") return summary;
  await sendTelegram(env, summary);
  return summary;
}

// ----------------------------------------------------------------- entry
export default {
  async scheduled(event, env, ctx) {
    // One cron, every minute. The poll returns immediately outside venue
    // hours; the heartbeat runs once, on the first tick of the 5am hour.
    ctx.waitUntil((async () => {
      // Mark the tick FIRST, before anything can skip. "cron_ticks: 0" is then
      // proof the schedule itself is not firing, rather than a guess.
      await record(env, { bump: ["cron_ticks"],
                          set: { last_cron_at: new Date().toISOString() } });

      const jobs = [["poll", poll(env)]];
      if (venueHour(env) === 5 && new Date().getUTCMinutes() < 1) {
        jobs.push(["heartbeat", nightlyHeartbeat(env)]);
      }
      const rs = await Promise.allSettled(jobs.map(([, p]) => p));
      rs.forEach((r, i) => {
        if (r.status === "rejected")
          console.error(`${jobs[i][0]}:`, r.reason?.stack ?? r.reason);
      });
    })().catch((e) => console.error("scheduled:", e.stack)));
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/health") {
      const m = await readMeta(env);
      return Response.json({
        ok: true,
        service: "lobby-closeout-notify",
        tables: Object.keys(TABLES).length,
        dryRun: env.DRY_RUN === "1",
        pollEnabled: env.POLL_ENABLED !== "0" &&
                     TOAST_CREDS.every((k) => Boolean(env[k])),
        missingSecrets: TOAST_CREDS.filter((k) => !env[k]),
        cronTicks: Number(m.cron_ticks ?? 0),
        lastCronAt: m.last_cron_at ?? null,
        pollsRun: Number(m.polls_run ?? 0),
        pollsSkipped: Number(m.polls_skipped ?? 0),
        lastPollSkip: m.last_poll_skip ?? null,
        signatureEnforced: Boolean(env.TOAST_WEBHOOK_SECRET) && env.SIG_ENFORCE !== "0",
        signatureScheme: m.signature_scheme ?? null,
        chatId: m.chat_id ?? env.TELEGRAM_CHAT_ID ?? null,
        webhooksReceived: Number(m.webhooks_received ?? 0),
        lastWebhookAt: m.last_webhook_at ?? null,
        lastPollAt: m.last_poll_at ?? null,
        lastSentAt: m.last_sent_at ?? null,
        sentViaWebhook: Number(m.sent_via_webhook ?? 0),
        sentViaPoll: Number(m.sent_via_poll ?? 0),
        lastTelegramError: m.last_telegram_error ?? null,
        outcomes: Object.fromEntries(Object.entries(m)
          .filter(([k]) => k.startsWith("outcome_"))
          .map(([k, v]) => [k.slice(8), Number(v)])),
      });
    }

    // Run the poll now and return what it did. Same token as /diag, because
    // it can cause real messages to be sent. `force=1` ignores the venue-hours
    // window so the Toast credentials can be tested at any time of day.
    if (request.method === "GET" && url.pathname === "/poll") {
      if (!env.DIAG_TOKEN || url.searchParams.get("token") !== env.DIAG_TOKEN) {
        return new Response("Not found", { status: 404 });
      }
      const r = await poll(env, { force: url.searchParams.get("force") === "1" });
      return Response.json(r);
    }

    // The decision tail carries guest names and table totals, so it is not
    // public: no DIAG_TOKEN set, no endpoint.
    if (request.method === "GET" && url.pathname === "/diag") {
      if (!env.DIAG_TOKEN || url.searchParams.get("token") !== env.DIAG_TOKEN) {
        return new Response("Not found", { status: 404 });
      }
      const limit = Math.min(Number(url.searchParams.get("n") ?? 50) || 50, 200);
      const { results } = await env.DB.prepare(
        "SELECT at, event_guid, order_guid, table_name, outcome, detail " +
        "FROM decisions ORDER BY id DESC LIMIT ?1").bind(limit).all();
      return Response.json({ decisions: results ?? [] });
    }

    if (request.method !== "POST") return new Response("Not found", { status: 404 });

    const raw = await request.text();
    await record(env, { bump: ["webhooks_received"],
                        set: { last_webhook_at: new Date().toISOString() } });

    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      await finish(env, { outcome: "bad_json", detail: `${raw.length} bytes` });
      return new Response("Bad JSON", { status: 400 });
    }

    if (env.TOAST_WEBHOOK_SECRET) {
      const got = request.headers.get("Toast-Signature") ?? "";
      const scheme = await verifySignature(
        env.TOAST_WEBHOOK_SECRET, raw, String(msg.timestamp ?? ""), got);
      if (scheme) {
        await record(env, { set: { signature_scheme: scheme } });
      } else {
        console.warn(`BAD SIGNATURE, event ${msg.guid} ` +
                     `(header ${got ? got.slice(0, 8) + "..." : "MISSING"})`);
        await finish(env, { eventGuid: msg.guid, outcome: "bad_signature",
                            detail: got ? "mismatch" : "header missing" });
        // SIG_ENFORCE=0 keeps a shift observable while a secret is sorted out.
        if (env.SIG_ENFORCE !== "0") return new Response("Unauthorized", { status: 401 });
        console.warn("SIG_ENFORCE=0 - processing an UNVERIFIED webhook");
      }
    } else {
      console.warn("TOAST_WEBHOOK_SECRET unset - signature NOT verified");
      await record(env, { bump: ["unverified"] });
    }

    // ACK first, work after. Toast enforces timeouts.
    ctx.waitUntil(handleWebhook(msg, env)
      .catch((e) => console.error("webhook handler:", e.stack)));
    return new Response(null, { status: 200 });
  },
};

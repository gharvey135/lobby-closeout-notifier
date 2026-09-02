/**
 * Toast close-out notifier - Cloudflare Worker.
 *
 * Receives Toast `order_updated` webhooks, keeps only bottle-service tables,
 * and posts to a Telegram group the moment every check on an order is paid.
 * Shares the webhook feed with the decline alerter, and hosts the live spend
 * page (see spend.js / minimums.js / declines.js).
 *
 * Port of notify_service.py. Same filter, same tests.
 *
 * Three shifts went by with no close-out message and nothing here could say
 * why: the handler logged nothing for the ~99% of webhooks it discards, so
 * "Toast never called us", "the signature was rejected", "no bottle table
 * closed" and "Telegram refused the message" all looked identical from
 * outside. Every request is now counted in D1 with the reason it stopped,
 * /health reports those counters, and a nightly heartbeat posts them - so
 * silence is never ambiguous again.
 */
import { TABLES } from "./tables.js";
import { handleDeclines, nightlyDeclineSummary } from "./declines.js";
import { liveSpend, renderHTML, renderText, businessDate, venueHour,
         nightlySpendSummary } from "./spend.js";

const VENUE_TZ = "America/Chicago";

// ---------------------------------------------------------------- helpers
const money = (n) =>
  "$" + n.toLocaleString("en-US", { minimumFractionDigits: 2,
                                    maximumFractionDigits: 2 });

const venueTime = (d = new Date()) =>
  new Intl.DateTimeFormat("en-US", { timeZone: VENUE_TZ, hour: "numeric",
                                     minute: "2-digit" }).format(d);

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
  const mac = await crypto.subtle.sign(
    "HMAC", key, new TextEncoder().encode(message));
  return btoa(String.fromCharCode(...new Uint8Array(mac)));
}

/**
 * Which signing scheme produced this Toast-Signature, or null for neither.
 *
 * Toast documents `HMAC-SHA256(secret, body + timestamp)`, base64 (see
 * "Message signing" in their developer guide), and that is what send_test.py
 * sends - so a synthetic test passes whether or not the real webhook agrees.
 * Body-only is the other scheme in the wild. Accepting either costs nothing
 * (both need the secret) and the recorded scheme names the one Toast really
 * uses, so the loser can be deleted after one real shift.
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

/**
 * Keep the decisions worth explaining. Not every webhook - Toast posts on
 * every order change all night - only anything rejected at the door, anything
 * on a watched table, and anything that arrived with no table at all.
 */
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
                        "send_failed", "sent", "dry_run"];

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
async function firstTime(db, table, key) {
  const sql = table === "seen_event"
    ? "INSERT OR IGNORE INTO seen_event (guid) VALUES (?)"
    : "INSERT OR IGNORE INTO notified (order_guid, at) VALUES (?, datetime('now'))";
  const r = await db.prepare(sql).bind(key).run();
  return (r.meta?.changes ?? 0) > 0;
}

// ---------------------------------------------------------------- telegram
/**
 * Post to the close-out group. Returns null on success, an error string
 * otherwise.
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
    // D1 being unreachable is not a reason to skip the text.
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
function buildMessage(table, checks) {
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
  lines.push(`${tender || "?"} - ${venueTime()}`);

  return { text: lines.join("\n"), total: subtotal + tips, guest };
}

async function handle(msg, env) {
  const eventGuid = msg?.guid ?? null;
  const order = msg?.details?.order ?? {};
  const orderGuid = order.guid ?? null;

  // Toast retries. A missing event guid is not a reason to drop the webhook -
  // the order-guid dedupe in handleCloseout still stops a second message - so
  // only skip when we actually recognise the guid.
  if (eventGuid) {
    let fresh = true;
    try {
      fresh = await firstTime(env.DB, "seen_event", eventGuid);
    } catch (e) {
      console.error("seen_event dedupe failed, processing anyway:", e.message);
    }
    if (!fresh) return finish(env, { eventGuid, orderGuid,
                                     outcome: "duplicate_event" });
  }

  if (!msg?.details?.order) {
    return finish(env, { eventGuid, outcome: "no_order",
                         detail: `keys=${Object.keys(msg ?? {}).join(",")}` });
  }
  if (order.voided || order.deleted) {
    return finish(env, { eventGuid, orderGuid, outcome: "voided" });
  }

  // Two independent concerns off one webhook feed. A failure in either must
  // not stop the other, so they settle separately.
  const r = await Promise.allSettled([
    handleCloseout(order, env, eventGuid),
    handleDeclines(order, env),
  ]);
  r.forEach((x, i) => {
    if (x.status === "rejected")
      console.error(i === 0 ? "closeout:" : "declines:", x.reason?.stack ?? x.reason);
  });
}

async function handleCloseout(order, env, eventGuid = null) {
  const orderGuid = order.guid ?? null;
  const base = { eventGuid, orderGuid };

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

  // Closed out == every check has moved off OPEN.
  // Cash/no-tip checks sit at PAID until Toast's ~4am batch sets closedDate,
  // so waiting for CLOSED would delay those until after close.
  if (!checks.every((c) => c.paymentStatus !== "OPEN")) {
    return finish(env, { ...base, table, outcome: "still_open",
                         detail: checks.map((c) => c.paymentStatus).join("/") });
  }

  // Already texted (a reopened check re-fires the webhook). If D1 cannot
  // answer, send: a rare duplicate message beats a missed close.
  if (orderGuid) {
    let fresh = true;
    try {
      fresh = await firstTime(env.DB, "notified", orderGuid);
    } catch (e) {
      console.error("notified dedupe failed, sending anyway:", e.message);
    }
    if (!fresh) return finish(env, { ...base, table, outcome: "already_notified" });
  }

  const { text, total, guest } = buildMessage(table, checks);
  console.log(`CLOSE ${table} | ${money(total)} | ${guest || "(no name)"}`);

  if (env.DRY_RUN === "1") {
    console.log("[DRY RUN] would send:\n" + text);
    return finish(env, { ...base, table, outcome: "dry_run", detail: money(total) });
  }

  const err = await sendTelegram(env, text);
  return finish(env, err
    ? { ...base, table, outcome: "send_failed", detail: err }
    : { ...base, table, outcome: "sent", detail: money(total) });
}

// ------------------------------------------------------------- heartbeat
/**
 * Once a night, after close, say what the shift looked like.
 *
 * This is the part that was missing. A quiet close-out group meant either
 * "nothing closed" or "the integration is dead", with no way to tell which
 * without opening Cloudflare. Now the group is told, in one line, how many
 * webhooks Toast actually delivered.
 */
export async function nightlyCloseoutHeartbeat(env) {
  const m = await readMeta(env);
  const n = (k) => Number(m[k] ?? 0);
  const since = (k) => n(k) - Number(m[`snap_${k}`] ?? 0);

  const webhooks = since("webhooks_received");
  const sent = since("outcome_sent");
  const failed = since("outcome_send_failed");
  const badSig = since("outcome_bad_signature");
  const noTable = since("outcome_no_table");

  const parts = [`Overnight: ${webhooks} Toast webhooks, ${sent} tables texted.`];
  if (!webhooks) {
    parts.push("NO WEBHOOKS AT ALL - Toast is not reaching the service. " +
               "Check the subscription in Toast Web (and that it is PUBLISHED).");
  }
  if (badSig) parts.push(`${badSig} rejected for a bad signature - the webhook secret is wrong.`);
  if (failed) parts.push(`${failed} messages FAILED to send: ${m.last_telegram_error ?? "?"}`);
  if (noTable) parts.push(`${noTable} orders arrived with no table on them.`);
  if (env.DRY_RUN === "1") parts.push("DRY_RUN is on - nothing is being sent.");

  const summary = parts.join("\n");
  console.log("heartbeat:", summary.replace(/\n/g, " | "));

  // Snapshot so tomorrow's numbers are for tomorrow's shift.
  await record(env, { set: Object.fromEntries(
    ["webhooks_received", "outcome_sent", "outcome_send_failed",
     "outcome_bad_signature", "outcome_no_table"]
      .map((k) => [`snap_${k}`, n(k)])) });

  // Trim the decision log; it is a diagnostic tail, not an archive.
  try {
    await env.DB.prepare(
      "DELETE FROM decisions WHERE id <= " +
      "(SELECT MAX(id) - 500 FROM decisions)").run();
  } catch (e) {
    console.error("decision trim failed (ignored):", e.message);
  }

  if (env.NIGHTLY_SUMMARY === "0" || env.DRY_RUN === "1") return;
  await sendTelegram(env, summary);
}

// ----------------------------------------------------------------- entry
export default {
  async scheduled(event, env, ctx) {
    // One scheduled handler, several crons. Dispatch on venue-local hour so
    // the schedule stays readable and DST is handled for us.
    const h = venueHour();
    const jobs = [];

    // After the 4am business-date roll, the night is final. The spend recap
    // shares the page's aggregation so the two can never report different
    // numbers for the same table.
    if (h >= 5) {
      jobs.push(["declines", nightlyDeclineSummary(env)]);
      jobs.push(["spend-summary", nightlySpendSummary(env)]);
      jobs.push(["closeout-heartbeat", nightlyCloseoutHeartbeat(env)]);
    }

    ctx.waitUntil(Promise.allSettled(jobs.map(([, p]) => p)).then((rs) =>
      rs.forEach((r, i) => {
        if (r.status === "rejected")
          console.error(`${jobs[i][0]}:`, r.reason?.stack ?? r.reason);
      })));
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/health") {
      const m = await readMeta(env);
      return Response.json({
        ok: true,
        tables: Object.keys(TABLES).length,
        dryRun: env.DRY_RUN === "1",
        signatureEnforced: Boolean(env.TOAST_WEBHOOK_SECRET) && env.SIG_ENFORCE !== "0",
        signatureScheme: m.signature_scheme ?? null,
        chatId: m.chat_id ?? env.TELEGRAM_CHAT_ID ?? null,
        webhooksReceived: Number(m.webhooks_received ?? 0),
        lastWebhookAt: m.last_webhook_at ?? null,
        lastSentAt: m.last_sent_at ?? null,
        lastTelegramError: m.last_telegram_error ?? null,
        lastTelegramErrorAt: m.last_telegram_error_at ?? null,
        outcomes: Object.fromEntries(Object.entries(m)
          .filter(([k]) => k.startsWith("outcome_"))
          .map(([k, v]) => [k.slice(8), Number(v)])),
      });
    }

    // The decision tail carries guest names and table totals, so it is not
    // public. DIAG_TOKEN if set, otherwise the existing MINS_TOKEN, so this
    // needs no new secret.
    if (request.method === "GET" && url.pathname === "/diag") {
      const token = env.DIAG_TOKEN || env.MINS_TOKEN;
      if (!token || url.searchParams.get("token") !== token) {
        return new Response("Not found", { status: 404 });
      }
      const limit = Math.min(Number(url.searchParams.get("n") ?? 50) || 50, 200);
      const { results } = await env.DB.prepare(
        "SELECT at, event_guid, order_guid, table_name, outcome, detail " +
        "FROM decisions ORDER BY id DESC LIMIT ?1").bind(limit).all();
      return Response.json({ decisions: results ?? [] });
    }

    // Set (or clear) tonight's float from the phone, then return to the page.
    // Writes only to our own D1 -- Toast is never written to.
    if (request.method === "GET" && url.pathname === "/float") {
      if (!env.MINS_TOKEN || url.searchParams.get("key") !== env.MINS_TOKEN)
        return new Response("Unauthorized", { status: 401 });
      const date = url.searchParams.get("date") || businessDate();
      const name = (url.searchParams.get("name") || "").trim();
      try {
        await env.DB.prepare(
          "DELETE FROM staff_night WHERE business_date = ? AND role = 'float'")
          .bind(date).run();
        if (name) {
          await env.DB.prepare(
            "INSERT INTO staff_night (business_date, name, role) VALUES (?, ?, 'float') " +
            "ON CONFLICT(business_date,name) DO UPDATE SET role='float'")
            .bind(date, name).run();
        }
        // Drop the snapshot so the label shows immediately.
        await env.DB.prepare("DELETE FROM spend_cache WHERE business_date = ?")
          .bind(date).run();
      } catch (e) {
        console.error("/float:", e.stack);
        return new Response(`error: ${e.message}`, { status: 500 });
      }
      const back = new URL(request.url);
      back.pathname = "/tables";
      back.searchParams.delete("name");
      return Response.redirect(back.toString(), 302);
    }

    // Live table spend, for reading on a phone during service. Pulls fresh
    // from Toast on every request -- roughly 2-4s, so nothing is ever stale.
    // Token-guarded: this is a public URL that returns revenue figures.
    if (request.method === "GET" && (url.pathname === "/tables" || url.pathname === "/mins")) {
      if (!env.MINS_TOKEN || url.searchParams.get("key") !== env.MINS_TOKEN)
        return new Response("Unauthorized", { status: 401 });
      try {
        const date = url.searchParams.get("date") || businessDate();
        const s = await liveSpend(env, date,
                                  { fresh: url.searchParams.get("fresh") === "1" });

        if (url.searchParams.get("push") === "1") {
          ctx.waitUntil(fetch(
            `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`,
            { method: "POST", headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID,
                                     text: renderText(s) }) }));
        }
        if (url.searchParams.get("format") === "json")
          return Response.json({ ...s, rows: s.rows.map((r) =>
            ({ ...r, servers: [...r.servers], items: Object.fromEntries(r.items) })) });
        if (url.searchParams.get("format") === "text")
          return new Response(renderText(s),
            { headers: { "Content-Type": "text/plain; charset=utf-8" } });

        const refresh = Number(url.searchParams.get("refresh") || 60);
        return new Response(renderHTML(s, { refresh }), {
          headers: { "Content-Type": "text/html; charset=utf-8",
                     "Cache-Control": "no-store" } });
      } catch (e) {
        console.error("/tables:", e.stack);
        return new Response(`error: ${e.message}`, { status: 500 });
      }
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
        // SIG_ENFORCE=0 keeps a shift observable while a secret is sorted out:
        // the webhook is still processed, and still logged as unverified.
        if (env.SIG_ENFORCE !== "0") return new Response("Unauthorized", { status: 401 });
        console.warn("SIG_ENFORCE=0 - processing an UNVERIFIED webhook");
      }
    } else {
      console.warn("TOAST_WEBHOOK_SECRET unset - signature NOT verified");
      await record(env, { bump: ["unverified"] });
    }

    // ACK first, work after. Toast enforces timeouts.
    ctx.waitUntil(handle(msg, env).catch((e) => console.error("handler:", e.stack)));
    return new Response(null, { status: 200 });
  },
};

/**
 * Toast close-out notifier - Cloudflare Worker.
 *
 * Receives Toast `order_updated` webhooks, keeps only bottle-service tables,
 * and posts to a Telegram group the moment every check on an order is paid.
 *
 * Port of notify_service.py. Same logic, same tests.
 */
import { TABLES, BOTTLE_RC } from "./tables.js";
import { handleDeclines, nightlyDeclineSummary } from "./declines.js";
import { liveSpend, renderHTML, renderText, businessDate, venueHour,
         nightlySpendSummary } from "./spend.js";

const VENUE_TZ = "America/Chicago";

// ---------------------------------------------------------------- helpers
const money = (n) =>
  "$" + n.toLocaleString("en-US", { minimumFractionDigits: 2,
                                    maximumFractionDigits: 2 });

/** Constant-time string compare (Workers have no timingSafeEqual). */
function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function signature(secret, rawBody, timestamp) {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign(
    "HMAC", key, new TextEncoder().encode(rawBody + timestamp));
  return btoa(String.fromCharCode(...new Uint8Array(mac)));
}

/** INSERT OR IGNORE; true only the first time this key is seen. */
async function firstTime(db, table, key) {
  if (!key) return false;
  const sql = table === "seen_event"
    ? "INSERT OR IGNORE INTO seen_event (guid) VALUES (?)"
    : "INSERT OR IGNORE INTO notified (order_guid, at) VALUES (?, datetime('now'))";
  const r = await db.prepare(sql).bind(key).run();
  return (r.meta?.changes ?? 0) > 0;
}

async function sendTelegram(env, text) {
  const r = await fetch(
    `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`,
    { method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text }) });
  const j = await r.json().catch(() => ({}));
  if (j.ok) {
    console.log("telegram sent ->", env.TELEGRAM_CHAT_ID);
    return;
  }

  // Telegram turns a basic group into a supergroup when it grows, which
  // changes the chat id. Retry against the new one and say so loudly,
  // otherwise delivery just stops with no visible cause.
  const moved = j.parameters?.migrate_to_chat_id;
  if (moved) {
    console.error(
      `TELEGRAM GROUP MIGRATED. Chat id is now ${moved}. ` +
      `Run: npx wrangler secret put TELEGRAM_CHAT_ID  (enter ${moved})`);
    const retry = await fetch(
      `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`,
      { method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: moved, text }) });
    console.log("retry to migrated chat:", retry.ok ? "delivered" : "failed");
    return;
  }
  console.error("telegram rejected:", JSON.stringify(j));
}

// ------------------------------------------------------------------ logic
async function handle(msg, env) {
  if (!(await firstTime(env.DB, "seen_event", msg.guid))) return; // Toast retry

  const order = msg?.details?.order ?? {};
  if (order.voided || order.deleted) return;

  // Two independent concerns off one webhook feed. A failure in either must
  // not stop the other, so they settle separately.
  const r = await Promise.allSettled([
    handleCloseout(order, env),
    handleDeclines(order, env),
  ]);
  r.forEach((x, i) => {
    if (x.status === "rejected")
      console.error(i === 0 ? "closeout:" : "declines:", x.reason?.stack ?? x.reason);
  });
}

async function handleCloseout(order, env) {
  const table = TABLES[order.table?.guid];
  if (!table) return;                          // bar, patio, dance, anything else

  const checks = (order.checks ?? []).filter((c) => !c.voided && !c.deleted);
  if (!checks.length) return;

  // Closed out == every check has moved off OPEN.
  // Cash/no-tip checks sit at PAID until Toast's ~4am batch sets closedDate,
  // so waiting for CLOSED would delay those until after close.
  if (!checks.every((c) => c.paymentStatus !== "OPEN")) return;

  if (!(await firstTime(env.DB, "notified", order.guid))) return; // reopened check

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

  const when = new Intl.DateTimeFormat("en-US", {
    timeZone: VENUE_TZ, hour: "numeric", minute: "2-digit" }).format(new Date());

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
  lines.push(`${tender || "?"} - ${when}`);

  console.log(`CLOSE ${table} | ${money(subtotal + tips)} | ${guest || "(no name)"}`);

  if (env.DRY_RUN === "1") {
    console.log("[DRY RUN] would send:\n" + lines.join("\n"));
    return;
  }
  await sendTelegram(env, lines.join("\n"));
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
      return Response.json({ ok: true, tables: Object.keys(TABLES).length,
                             dryRun: env.DRY_RUN === "1" });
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
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return new Response("Bad JSON", { status: 400 });
    }

    if (env.TOAST_WEBHOOK_SECRET) {
      const expect = await signature(env.TOAST_WEBHOOK_SECRET, raw,
                                     String(msg.timestamp ?? ""));
      const got = request.headers.get("Toast-Signature") ?? "";
      if (!safeEqual(expect, got)) {
        console.warn("BAD SIGNATURE, event", msg.guid);
        return new Response("Unauthorized", { status: 401 });
      }
    } else {
      console.warn("TOAST_WEBHOOK_SECRET unset - signature NOT verified");
    }

    // ACK first, work after. Toast enforces timeouts.
    ctx.waitUntil(handle(msg, env).catch((e) => console.error("handler:", e.stack)));
    return new Response(null, { status: 200 });
  },
};

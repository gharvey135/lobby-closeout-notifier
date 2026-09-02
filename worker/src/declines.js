/**
 * Declined-payment alerting.
 *
 * Separate concern from the close-out notifier: covers the BAR as well as
 * bottle-service tables, keys off individual payments rather than the order,
 * and posts to its own Telegram group.
 *
 * Alert policy, chosen from 3 weeks of real history (191 declines / 9 nights):
 *   - single decline at or above ALERT_MIN (default $100)   ~6/night
 *   - any tab with 2+ declines                              ~5/night  walkout signal
 *   - any tab that tries 2+ different cards                 ~2/night  fraud signal
 * Everything below that is still recorded and shows up in the nightly summary,
 * so a $9 bar decline never wakes anyone.
 */
import { TABLES } from "./tables.js";

const FAILED = new Set(["DENIED", "ERROR", "ERROR_NETWORK"]);
const VENUE_TZ = "America/Chicago";

const money = (n) =>
  "$" + n.toLocaleString("en-US", { minimumFractionDigits: 2,
                                    maximumFractionDigits: 2 });

async function tg(env, text) {
  const chat = env.TELEGRAM_DECLINES_CHAT_ID;
  if (!chat) {
    console.warn("TELEGRAM_DECLINES_CHAT_ID unset - decline alert not sent");
    return;
  }
  const r = await fetch(
    `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`,
    { method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chat, text }) });
  const j = await r.json().catch(() => ({}));
  if (j.ok) return console.log("decline alert ->", chat);

  const moved = j.parameters?.migrate_to_chat_id;
  if (moved) {
    console.error(`DECLINES GROUP MIGRATED. New id ${moved}. ` +
      `Run: npx wrangler secret put TELEGRAM_DECLINES_CHAT_ID (enter ${moved})`);
    await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`,
      { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: moved, text }) });
    return;
  }
  console.error("decline alert rejected:", JSON.stringify(j));
}

export async function handleDeclines(order, env) {
  const orderGuid = order.guid;
  const table = TABLES[order.table?.guid] || null;
  const where = table || "BAR";
  const businessDate = String(order.businessDate ?? "");

  const checks = (order.checks ?? []).filter((c) => !c.voided && !c.deleted);

  // Collect newly-seen failed payments on this order.
  const fresh = [];
  for (const c of checks) {
    for (const p of c.payments ?? []) {
      if (!FAILED.has(p.paymentStatus) || !p.guid) continue;
      const r = await env.DB.prepare(
        `INSERT OR IGNORE INTO decline
           (payment_guid, order_guid, business_date, place, is_table,
            amount, card, last4, tab_name, status, at)
         VALUES (?,?,?,?,?,?,?,?,?,?, datetime('now'))`)
        .bind(p.guid, orderGuid, businessDate, where, table ? 1 : 0,
              p.amount ?? 0, p.cardType ?? "", p.last4Digits ?? "",
              c.tabName ?? "", p.paymentStatus)
        .run();
      if ((r.meta?.changes ?? 0) > 0) {
        fresh.push({ amount: p.amount ?? 0, card: p.cardType ?? "",
                     last4: p.last4Digits ?? "", tab: c.tabName ?? "" });
      }
    }
  }
  if (!fresh.length) return;

  // History for this tab drives the escalation signals.
  const hist = await env.DB.prepare(
    `SELECT COUNT(*) AS n, COUNT(DISTINCT last4) AS cards, SUM(amount) AS total
       FROM decline WHERE order_guid = ?`).bind(orderGuid).first();

  const attempts = hist?.n ?? fresh.length;
  const distinctCards = hist?.cards ?? 1;
  const minAlert = Number(env.DECLINE_ALERT_MIN ?? "100");
  const biggest = Math.max(...fresh.map((f) => f.amount));

  const repeat = attempts >= 2;
  const multiCard = distinctCards >= 2;
  if (biggest < minAlert && !repeat && !multiCard) return;   // recorded, not alerted

  const when = new Intl.DateTimeFormat("en-US", {
    timeZone: VENUE_TZ, hour: "numeric", minute: "2-digit" }).format(new Date());

  const f = fresh[fresh.length - 1];
  const guest = (() => {
    if (!f.tab) return "";
    const parts = f.tab.trim().split(/\s+/);
    if (table && parts[0]?.toLowerCase() === table.toLowerCase()) parts.shift();
    return parts.join(" ");
  })();

  const lines = [];
  if (multiCard) lines.push(`CARD DECLINED (${distinctCards} cards tried) - ${where}`);
  else if (repeat) lines.push(`CARD DECLINED (attempt ${attempts}) - ${where}`);
  else lines.push(`CARD DECLINED - ${where}`);

  if (guest) lines.push(guest);
  lines.push(`${money(f.amount)} declined`);
  lines.push(`${f.card || "card"} ${f.last4 ? "•" + f.last4 : ""}`.trim());
  if (repeat || multiCard) {
    lines.push(`${attempts} failed attempts on this tab`);
  }
  lines.push(when);
  if (multiCard) lines.push("— guest is still here. Check before they leave.");

  console.log(`DECLINE ${where} ${money(f.amount)} attempts=${attempts} cards=${distinctCards}`);
  if (env.DRY_RUN === "1") {
    console.log("[DRY RUN] decline alert:\n" + lines.join("\n"));
    return;
  }
  await tg(env, lines.join("\n"));
}

/** Cron: post one summary of the night, including the small stuff we stayed quiet about. */
export async function nightlyDeclineSummary(env) {
  // The business date that just ended, in venue time.
  const now = new Date();
  const venue = new Date(now.toLocaleString("en-US", { timeZone: VENUE_TZ }));
  venue.setDate(venue.getDate() - 1);
  const bd = venue.toISOString().slice(0, 10).replace(/-/g, "");

  const rows = await env.DB.prepare(
    `SELECT place, is_table, amount, card, last4, tab_name, order_guid
       FROM decline WHERE business_date = ? ORDER BY amount DESC`).bind(bd).all();
  const d = rows.results ?? [];
  if (!d.length) return console.log("no declines for", bd);

  const total = d.reduce((s, r) => s + (r.amount ?? 0), 0);
  const tableRows = d.filter((r) => r.is_table);
  const orders = new Set(d.map((r) => r.order_guid));

  const lines = [
    `DECLINE SUMMARY - ${bd.slice(4, 6)}/${bd.slice(6)}`,
    `${d.length} declined payments across ${orders.size} tabs`,
    `${money(total)} total declined`,
    `${tableRows.length} on tables, ${d.length - tableRows.length} at the bar`,
  ];
  const top = d.slice(0, 5);
  if (top.length) {
    lines.push("", "Largest:");
    for (const r of top) {
      lines.push(`  ${r.place}  ${money(r.amount ?? 0)}  ${r.card || ""} ${r.last4 || ""}`.trimEnd());
    }
  }
  console.log(`nightly decline summary for ${bd}: ${d.length} declines`);
  if (env.DRY_RUN === "1") {
    console.log("[DRY RUN] summary:\n" + lines.join("\n"));
    return;
  }
  await tg(env, lines.join("\n"));
}

/**
 * Table spend vs minimum — mid-shift at-risk alerts and a nightly summary.
 *
 * Pulls the whole business date from /orders/v2/ordersBulk and recomputes from
 * scratch on every run. Deliberately not accumulated from the webhook feed: a
 * full re-pull is self-healing, so a missed webhook or a payment voided after
 * the fact can never leave a table's running total wrong.
 *
 * The table lives on the ORDER, the money lives on the CHECK. That is the
 * whole reason this data is absent from Toast's Shift Review screen.
 */
import { TABLES } from "./tables.js";

const VENUE_TZ = "America/Chicago";

// Which dollar figure counts toward a minimum. Override with the
// MINIMUM_BASIS var in wrangler.toml without touching this file.
//   subtotal            - pre-tax, pre-service-charge sales (default)
//   subtotal_plus_sc    - subtotal + non-gratuity service charges
//   card_total_less_tip - everything charged to the card except tip
const DEFAULT_BASIS = "subtotal";

// Only payments that represent money actually taken. DENIED is a failed auth;
// VOIDED was reversed. Neither is revenue and neither carries a real tip.
const VALID_PAYMENT = new Set(["CAPTURED", "CLOSED", "PAID", "AUTHORIZED"]);

const money = (n) =>
  "$" + (n ?? 0).toLocaleString("en-US", { minimumFractionDigits: 2,
                                           maximumFractionDigits: 2 });

/**
 * Toast's business date rolls at ~4am venue time, so before 4am we are still
 * on the previous calendar day's date.
 */
export function businessDate(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: VENUE_TZ, year: "numeric", month: "2-digit",
    day: "2-digit", hour: "2-digit", hour12: false,
  }).formatToParts(now);
  const g = (t) => parts.find((p) => p.type === t).value;
  const d = new Date(`${g("year")}-${g("month")}-${g("day")}T12:00:00Z`);
  if (Number(g("hour")) < 4) d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10).replace(/-/g, "");
}

/** Venue-local hour, used to pick which cron job this run is. */
export function venueHour(now = new Date()) {
  return Number(new Intl.DateTimeFormat("en-US", {
    timeZone: VENUE_TZ, hour: "2-digit", hour12: false }).format(now));
}

// -------------------------------------------------------------- Toast API
/**
 * Token cache lives in D1 so a cron run every 20 minutes does not re-auth
 * every time — Toast rate-limits the login endpoint.
 */
async function toastToken(env) {
  const row = await env.DB.prepare(
    "SELECT token, expires_at FROM toast_token WHERE id = 1").first();
  const now = Math.floor(Date.now() / 1000);
  if (row && row.expires_at - 300 > now) return row.token;

  const r = await fetch(`${env.TOAST_HOST}/authentication/v1/authentication/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      clientId: env.TOAST_CLIENT_ID,
      clientSecret: env.TOAST_CLIENT_SECRET,
      userAccessType: "TOAST_MACHINE_CLIENT",
    }),
  });
  if (!r.ok) throw new Error(`toast auth ${r.status}: ${await r.text()}`);
  const t = (await r.json()).token;
  const expires = now + Number(t.expiresIn ?? 86400);
  await env.DB.prepare(
    "INSERT INTO toast_token (id, token, expires_at) VALUES (1, ?, ?) " +
    "ON CONFLICT(id) DO UPDATE SET token = excluded.token, expires_at = excluded.expires_at")
    .bind(t.accessToken, expires).run();
  return t.accessToken;
}

async function fetchOrders(env, date) {
  const token = await toastToken(env);
  const out = [];
  for (let page = 1; page <= 60; page++) {
    const url = `${env.TOAST_HOST}/orders/v2/ordersBulk` +
                `?businessDate=${date}&page=${page}&pageSize=100`;
    const r = await fetch(url, {
      headers: { Authorization: `Bearer ${token}`,
                 "Toast-Restaurant-External-ID": env.TOAST_RESTAURANT_GUID },
    });
    if (!r.ok) throw new Error(`ordersBulk ${r.status}: ${await r.text()}`);
    const batch = await r.json();
    out.push(...batch);
    if (batch.length < 100) break;   // short page == last page
  }
  return out;
}

// ------------------------------------------------------------ aggregation
/** Group money by table. A table spans many orders; a check never spans tables. */
export function aggregate(orders, basis = DEFAULT_BASIS) {
  const rows = new Map();
  for (const o of orders) {
    if (o.voided || o.deleted) continue;
    const table = TABLES[o.table?.guid];
    if (!table) continue;                       // bar / patio / dance

    const checks = (o.checks ?? []).filter((c) => !c.voided && !c.deleted);
    if (!checks.length) continue;

    if (!rows.has(table))
      rows.set(table, { table, subtotal: 0, scNonGratuity: 0, scGratuity: 0,
                        tax: 0, tips: 0, cardLessTip: 0, guests: 0, checks: [],
                        openChecks: 0 });
    const r = rows.get(table);
    r.guests += o.numberOfGuests ?? 0;

    for (const c of checks) {
      r.checks.push(String(c.displayNumber));
      if (c.paymentStatus === "OPEN") r.openChecks++;
      r.subtotal += c.amount ?? 0;
      r.tax += c.taxAmount ?? 0;
      for (const s of c.appliedServiceCharges ?? []) {
        if (s.gratuity) r.scGratuity += s.chargeAmount ?? 0;
        else r.scNonGratuity += s.chargeAmount ?? 0;
      }
      for (const p of c.payments ?? []) {
        if (!VALID_PAYMENT.has(p.paymentStatus)) continue;
        r.tips += p.tipAmount ?? 0;
        r.cardLessTip += p.amount ?? 0;          // auth before tip
      }
    }
  }
  for (const r of rows.values()) {
    r.counts = basis === "card_total_less_tip" ? r.cardLessTip
             : basis === "subtotal_plus_sc"    ? r.subtotal + r.scNonGratuity
             :                                   r.subtotal;
    r.counts = Math.round(r.counts * 100) / 100;
  }
  return rows;
}

async function minimums(env) {
  const { results } = await env.DB.prepare(
    "SELECT table_name, minimum FROM table_minimum").all();
  const m = new Map();
  for (const r of results ?? []) m.set(r.table_name.toUpperCase(), r.minimum);
  return m;
}

// --------------------------------------------------------------- reporting
/** Build the current standing. Shared by the alerts, the summary and /mins. */
export async function standing(env, date = businessDate()) {
  const basis = env.MINIMUM_BASIS || DEFAULT_BASIS;
  const orders = await fetchOrders(env, date);
  const rows = aggregate(orders, basis);
  const mins = await minimums(env);

  const out = [];
  for (const r of rows.values()) {
    const min = mins.get(r.table.toUpperCase()) ?? null;
    out.push({ ...r, minimum: min,
               variance: min === null ? null : Math.round((r.counts - min) * 100) / 100,
               hit: min === null ? null : r.counts >= min });
  }
  // A table with a minimum that rang nothing at all is a miss, not an absence.
  for (const [name, min] of mins) {
    if (out.some((d) => d.table.toUpperCase() === name)) continue;
    out.push({ table: name, subtotal: 0, counts: 0, tips: 0, guests: 0,
               checks: [], openChecks: 0, minimum: min, variance: -min,
               hit: false, noOrders: true });
  }
  out.sort((a, b) => a.table.localeCompare(b.table, "en", { numeric: true }));
  return { date, basis, rows: out, orderCount: orders.length };
}

export function formatStanding(s, { title = "TABLE MINIMUMS", onlyMisses = false } = {}) {
  const rows = onlyMisses ? s.rows.filter((r) => r.hit === false) : s.rows;
  if (!rows.length) return null;

  const when = new Intl.DateTimeFormat("en-US", {
    timeZone: VENUE_TZ, hour: "numeric", minute: "2-digit" }).format(new Date());
  const lines = [`${title} - ${when}`];

  for (const r of rows) {
    if (r.minimum === null) {
      lines.push(`${r.table}  ${money(r.counts)}  (no minimum set)`);
      continue;
    }
    const mark = r.hit ? "OK " : "-- ";
    const gap = r.hit ? `+${money(r.variance)} over`
                      : `${money(Math.abs(r.variance))} short`;
    const note = r.noOrders ? "  (nothing rung)"
               : r.openChecks ? "  (still open)" : "";
    lines.push(`${mark}${r.table}  ${money(r.counts)} / ${money(r.minimum)}  ${gap}${note}`);
  }

  const withMin = s.rows.filter((r) => r.minimum !== null);
  const missed = withMin.filter((r) => !r.hit);
  if (!onlyMisses && withMin.length)
    lines.push(`\n${withMin.length - missed.length}/${withMin.length} tables hit.`);
  if (s.rows.some((r) => r.minimum === null))
    lines.push("Tables with no minimum set are listed for reference.");
  return lines.join("\n");
}

async function tg(env, text) {
  if (env.DRY_RUN === "1") {
    console.log("[DRY RUN] would send:\n" + text);
    return;
  }
  const r = await fetch(
    `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`,
    { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text }) });
  const j = await r.json().catch(() => ({}));
  if (!j.ok) console.error("telegram rejected:", JSON.stringify(j));
}

/** True only the first time this (date, checkpoint) pair is seen. */
async function firstAlert(env, date, checkpoint) {
  const r = await env.DB.prepare(
    "INSERT OR IGNORE INTO min_alert (business_date, checkpoint, at) " +
    "VALUES (?, ?, datetime('now'))").bind(date, checkpoint).run();
  return (r.meta?.changes ?? 0) > 0;
}

/**
 * Mid-shift checkpoint. Names only the tables still short, so it is actionable
 * while there is time to upsell. Silent when every table is clear — a message
 * that always arrives is a message nobody reads.
 */
export async function atRiskCheck(env, checkpoint) {
  const date = businessDate();
  if (!(await firstAlert(env, date, checkpoint))) {
    console.log(`min: ${date}/${checkpoint} already sent`);
    return;
  }
  const s = await standing(env, date);
  // Tables that rang nothing at all were not sold tonight; naming them
  // mid-shift is noise, not a gap anyone can close.
  const short = s.rows.filter((r) => r.hit === false && !r.noOrders);
  if (!short.length) {
    console.log(`min: ${date}/${checkpoint} all clear`);
    return;
  }
  const body = formatStanding({ ...s, rows: short },
                              { title: "TABLES SHORT OF MINIMUM", onlyMisses: true });
  await tg(env, body + "\n\nStill time to close the gap.");
}

/** After the business date has rolled: the full night, every table. */
export async function nightlyMinimumSummary(env) {
  const date = businessDate(new Date(Date.now() - 2 * 3600 * 1000));
  if (!(await firstAlert(env, date, "summary"))) return;
  const s = await standing(env, date);
  if (!s.rows.length) {
    console.log(`min: no tables on ${date}`);
    return;
  }
  await tg(env, formatStanding(s, { title: `TABLE MINIMUMS - ${date}` }));
}

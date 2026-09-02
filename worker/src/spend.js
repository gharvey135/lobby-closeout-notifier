/**
 * Live table spend — what every bottle table has spent tonight, on a phone.
 *
 * Pulls the whole business date from /orders/v2/ordersBulk on each request and
 * recomputes from scratch. A full re-pull takes ~2-4s and is self-healing: a
 * voided payment or a reopened check can never leave a stale total behind.
 *
 * The table lives on the ORDER, the money lives on the CHECK, and the items
 * live on the check's SELECTIONS. That layering is why none of this appears on
 * Toast's Shift Review screen.
 */
import { TABLES } from "./tables.js";

const VENUE_TZ = "America/Chicago";

// Products only: pre-tax, pre-surcharge, pre-service-charge. Verified against
// every check on 20260829 -- Toast's check.amount is NOT this, it is item
// sales plus the Credit Card Surcharge. A card surcharge is not something the
// party ordered, so it does not count as their spend.
const VALID_PAYMENT = new Set(["CAPTURED", "CLOSED", "PAID", "AUTHORIZED"]);

const money = (n) =>
  (n ?? 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function businessDate(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: VENUE_TZ, year: "numeric", month: "2-digit",
    day: "2-digit", hour: "2-digit", hour12: false,
  }).formatToParts(now);
  const g = (t) => parts.find((p) => p.type === t).value;
  const d = new Date(`${g("year")}-${g("month")}-${g("day")}T12:00:00Z`);
  if (Number(g("hour")) < 4) d.setUTCDate(d.getUTCDate() - 1);  // rolls at 4am
  return d.toISOString().slice(0, 10).replace(/-/g, "");
}

async function toastToken(env) {
  const row = await env.DB.prepare(
    "SELECT token, expires_at FROM toast_token WHERE id = 1").first();
  const now = Math.floor(Date.now() / 1000);
  if (row && row.expires_at - 300 > now) return row.token;

  const r = await fetch(`${env.TOAST_HOST}/authentication/v1/authentication/login`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ clientId: env.TOAST_CLIENT_ID,
                           clientSecret: env.TOAST_CLIENT_SECRET,
                           userAccessType: "TOAST_MACHINE_CLIENT" }),
  });
  if (!r.ok) throw new Error(`toast auth ${r.status}`);
  const t = (await r.json()).token;
  await env.DB.prepare(
    "INSERT INTO toast_token (id, token, expires_at) VALUES (1, ?, ?) " +
    "ON CONFLICT(id) DO UPDATE SET token=excluded.token, expires_at=excluded.expires_at")
    .bind(t.accessToken, now + Number(t.expiresIn ?? 86400)).run();
  return t.accessToken;
}

/** Employee GUID -> name. Cached in D1; staff change rarely. */
async function servers(env) {
  const row = await env.DB.prepare(
    "SELECT payload, at FROM lookup_cache WHERE name='employees'").first();
  if (row && Date.now() - Number(row.at) < 86400_000) return JSON.parse(row.payload);

  const token = await toastToken(env);
  const r = await fetch(`${env.TOAST_HOST}/labor/v1/employees`, {
    headers: { Authorization: `Bearer ${token}`,
               "Toast-Restaurant-External-ID": env.TOAST_RESTAURANT_GUID } });
  if (!r.ok) return {};
  const map = {};
  for (const e of await r.json()) {
    const n = `${(e.chosenName || e.firstName || "").trim()} ${(e.lastName || "").trim()}`.trim();
    if (n) map[e.guid] = n;
  }
  await env.DB.prepare(
    "INSERT INTO lookup_cache (name, payload, at) VALUES ('employees', ?, ?) " +
    "ON CONFLICT(name) DO UPDATE SET payload=excluded.payload, at=excluded.at")
    .bind(JSON.stringify(map), String(Date.now())).run();
  return map;
}

/**
 * Who worked as a Server that night with no sales of their own. That is the
 * float's signature: clocked into the server job, but every dollar they touch
 * belongs to somebody else's table.
 */
async function floats(env, date) {
  const token = await toastToken(env);
  const head = { Authorization: `Bearer ${token}`,
                 "Toast-Restaurant-External-ID": env.TOAST_RESTAURANT_GUID };
  const [jr, tr] = await Promise.all([
    fetch(`${env.TOAST_HOST}/labor/v1/jobs`, { headers: head }),
    fetch(`${env.TOAST_HOST}/labor/v1/timeEntries?businessDate=${date}`, { headers: head }),
  ]);
  if (!jr.ok || !tr.ok) return new Set();
  const serverJobs = new Set((await jr.json())
    .filter((j) => /server/i.test(j.title ?? "")).map((j) => j.guid));
  const out = new Set();
  for (const t of await tr.json()) {
    if (t.deleted) continue;
    if (!serverJobs.has(t.jobReference?.guid)) continue;
    const sales = (t.nonCashSales ?? 0) + (t.cashSales ?? 0);
    if (sales === 0 && t.employeeReference?.guid) out.add(t.employeeReference.guid);
  }
  return out;
}

async function fetchOrders(env, date) {
  const token = await toastToken(env);
  const out = [];
  for (let page = 1; page <= 60; page++) {
    const r = await fetch(
      `${env.TOAST_HOST}/orders/v2/ordersBulk?businessDate=${date}&page=${page}&pageSize=100`,
      { headers: { Authorization: `Bearer ${token}`,
                   "Toast-Restaurant-External-ID": env.TOAST_RESTAURANT_GUID } });
    if (!r.ok) throw new Error(`ordersBulk ${r.status}`);
    const batch = await r.json();
    out.push(...batch);
    if (batch.length < 100) break;
  }
  return out;
}

/**
 * One row per SEATING, not per table and not per order.
 *
 * Two rules, and the difference between them is time:
 *  - Orders on the same table whose windows OVERLAP are the same party. A
 *    float ringing a bottle for an occupied table creates her own order, and
 *    that money belongs to the party already sitting there.
 *  - Orders that are SEQUENTIAL are a resell. The table closed out and someone
 *    new sat down, so it is a separate seating with its own spend.
 *
 * A table still open has no end, so anything rung after it joins that party.
 */
function orderRecord(o, staff, table) {
  const checks = (o.checks ?? []).filter((c) => !c.voided && !c.deleted);
  if (!checks.length) return null;

  const r = { table, orders: [String(o.displayNumber ?? "")], orderGuids: [o.guid],
              checks: [], checkGuids: [], guest: "", itemSales: 0, surcharge: 0,
              subtotal: 0, serviceCharge: 0, tax: 0, tips: 0, paid: 0, open: 0,
              servers: new Set(), assisted: new Set(), items: new Map(),
              firstRing: null, closedAt: null,
              openedAt: Date.parse(o.openedDate ?? 0) || null };

  const serverGuid = o.server?.guid ?? null;
  const nm = staff[serverGuid];
  if (nm) r.servers.add(nm);

  let allClosed = true, lastClose = 0;
  for (const c of checks) {
    r.checks.push(String(c.displayNumber));
    r.checkGuids.push(c.guid);
    if (!r.guest && c.tabName) r.guest = guestFromTab(c.tabName, table);
    if (c.paymentStatus === "OPEN") { r.open++; allClosed = false; }
    r.subtotal += c.amount ?? 0;
    r.tax += c.taxAmount ?? 0;

    const cc = Date.parse(c.closedDate ?? 0);
    if (cc) lastClose = Math.max(lastClose, cc); else allClosed = false;

    for (const sel of c.selections ?? []) {
      if (sel.voided || sel.deleted) continue;
      r.itemSales += sel.price ?? 0;
      const t = Date.parse(sel.createdDate ?? 0);
      if (t && (!r.firstRing || t < r.firstRing)) r.firstRing = t;
      const k = sel.displayName ?? "(unnamed)";
      const cur = r.items.get(k) ?? { qty: 0, amount: 0 };
      cur.qty += sel.quantity ?? 0;
      cur.amount += sel.price ?? 0;
      r.items.set(k, cur);
    }
    for (const sc of c.appliedServiceCharges ?? []) {
      if (sc.gratuity) r.serviceCharge += sc.chargeAmount ?? 0;
      else r.surcharge += sc.chargeAmount ?? 0;    // already inside c.amount
    }
    // Toast records who opened the check and who took each payment. Where that
    // is not the assigned server, someone else worked the tab.
    const ob = c.openedBy?.guid;
    if (ob && ob !== serverGuid && staff[ob]) r.assisted.add(staff[ob]);
    for (const p of c.payments ?? []) {
      if (!VALID_PAYMENT.has(p.paymentStatus)) continue;
      r.tips += p.tipAmount ?? 0;
      r.paid += p.amount ?? 0;
      const pg = p.server?.guid;
      if (pg && pg !== serverGuid && staff[pg]) r.assisted.add(staff[pg]);
    }
  }
  if (!r.firstRing) r.firstRing = r.openedAt;
  r.closedAt = allClosed && lastClose ? lastClose : null;
  return r;
}

/** Fold b into a. a keeps its server as primary; b's server becomes an assist. */
function mergeInto(a, b) {
  a.orders.push(...b.orders);
  a.orderGuids.push(...b.orderGuids);
  a.checks.push(...b.checks);
  a.checkGuids.push(...b.checkGuids);
  if (!a.guest && b.guest) a.guest = b.guest;
  for (const k of ["itemSales", "surcharge", "subtotal", "serviceCharge",
                   "tax", "tips", "paid", "open"]) a[k] += b[k];
  for (const [k, v] of b.items) {
    const cur = a.items.get(k) ?? { qty: 0, amount: 0 };
    cur.qty += v.qty; cur.amount += v.amount;
    a.items.set(k, cur);
  }
  for (const n of b.servers) if (!a.servers.has(n)) a.assisted.add(n);
  for (const n of b.assisted) if (!a.servers.has(n)) a.assisted.add(n);
  if (b.firstRing && (!a.firstRing || b.firstRing < a.firstRing)) a.firstRing = b.firstRing;
  // The seating is only closed once every order in it is closed.
  a.closedAt = (a.closedAt && b.closedAt) ? Math.max(a.closedAt, b.closedAt) : null;
}

export function aggregate(orders, staff = {}) {
  const byTable = new Map();
  for (const o of orders) {
    if (o.voided || o.deleted) continue;
    const table = TABLES[o.table?.guid];
    if (!table) continue;
    const rec = orderRecord(o, staff, table);
    if (!rec) continue;
    if (!byTable.has(table)) byTable.set(table, []);
    byTable.get(table).push(rec);
  }

  const seatings = [];
  for (const [, recs] of byTable) {
    recs.sort((a, b) => (a.openedAt ?? 0) - (b.openedAt ?? 0));
    let cur = null;
    for (const rec of recs) {
      // An open seating has no end, so a later order joins it.
      const overlaps = cur && (cur.closedAt === null ||
                               (rec.openedAt ?? 0) <= cur.closedAt);
      if (overlaps) mergeInto(cur, rec);
      else { cur = rec; seatings.push(cur); }
    }
  }

  const counts = new Map();
  for (const r of seatings) counts.set(r.table, (counts.get(r.table) ?? 0) + 1);
  const seen = new Map();
  seatings.sort((a, b) => a.table.localeCompare(b.table, "en", { numeric: true })
                          || (a.openedAt ?? 0) - (b.openedAt ?? 0));
  for (const r of seatings) {
    r.seatingCount = counts.get(r.table);
    const i = (seen.get(r.table) ?? 0) + 1;
    seen.set(r.table, i);
    r.seating = i;
  }
  return seatings;
}

export async function liveSpend(env, date = businessDate()) {
  const staff = await servers(env);
  const [orders, floatGuids] = await Promise.all([
    fetchOrders(env, date),
    floats(env, date).catch(() => new Set()),   // labor data is a nicety
  ]);
  const floatNames = new Set([...floatGuids].map((g) => staff[g]).filter(Boolean));
  const rows = aggregate(orders, staff);
  for (const r of rows)
    r.assistedFloat = [...(r.assisted ?? [])].some((n) => floatNames.has(n));
  return { date, rows, orderCount: orders.length, floats: [...floatNames] };
}

const hhmm = (ms) => ms ? new Intl.DateTimeFormat("en-US", {
  timeZone: VENUE_TZ, hour: "numeric", minute: "2-digit" }).format(new Date(ms)) : "-";

/**
 * Servers type the guest name into the tab, sometimes prefixed with the table
 * ("S2 Sinclair", "Dj 5 Juan"). Strip that prefix so the card is not repeating
 * itself. Compared with spaces removed, since "Dj 5" and "DJ5" are the same
 * table typed two ways.
 */
export function guestFromTab(tabName, table) {
  if (!tabName) return "";
  const words = String(tabName).trim().split(/\s+/);
  const want = table.toLowerCase().replace(/\s+/g, "");
  for (let n = Math.min(words.length, 3); n >= 1; n--) {
    if (words.slice(0, n).join("").toLowerCase() === want)
      return words.slice(n).join(" ");
  }
  return words.join(" ");
}

const esc = (s) => String(s).replace(/[&<>"]/g,
  (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

/** Plain text, for Telegram. */
export function renderText(s) {
  const when = new Intl.DateTimeFormat("en-US", {
    timeZone: VENUE_TZ, hour: "numeric", minute: "2-digit" }).format(new Date());
  if (!s.rows.length) return `TABLE SPEND - ${when}\nNo tables rung yet.`;
  const lines = [`TABLE SPEND - ${when}`];
  for (const r of s.rows) {
    lines.push(`${r.table}${r.guest ? ` ${r.guest}` : ""}` +
               `${r.seatingCount > 1 ? ` (${r.seating}/${r.seatingCount})` : ""}` +
               `  $${money(r.itemSales)}  ${hhmm(r.firstRing)}-` +
               `${r.closedAt ? hhmm(r.closedAt) : "open"}` +
               `  ord#${r.orders.join(",#")}/chk#${r.checks.join(",#")}` +
               (r.servers.size ? `  ${[...r.servers][0]}` : "") +
               (r.assisted?.size ? ` + ${[...r.assisted].join(", ")}` : ""));
  }
  lines.push(`\nTotal $${money(s.rows.reduce((a, r) => a + r.itemSales, 0))}`);
  return lines.join("\n");
}

/** Mobile page. Dark by default - this gets read in a dark room. */
export function renderHTML(s, { refresh = 60 } = {}) {
  const when = new Intl.DateTimeFormat("en-US", {
    timeZone: VENUE_TZ, hour: "numeric", minute: "2-digit", second: "2-digit",
  }).format(new Date());
  const total = s.rows.reduce((a, r) => a + r.itemSales, 0);

  // YYYYMMDD -> YYYY-MM-DD for the native date picker, and a friendly label.
  const iso = `${s.date.slice(0, 4)}-${s.date.slice(4, 6)}-${s.date.slice(6, 8)}`;
  const label = new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC", weekday: "short", month: "short", day: "numeric",
  }).format(new Date(iso + "T12:00:00Z"));

  const cards = s.rows.map((r) => {
    const items = [...r.items.entries()]
      .sort((a, b) => b[1].amount - a[1].amount)
      .map(([n, v]) => `<li><span>${v.qty % 1 ? v.qty : v.qty.toFixed(0)}&times; ${esc(n)}</span>` +
                       `<b>$${money(v.amount)}</b></li>`).join("");
    const span = `${hhmm(r.firstRing)} \u2013 ${r.closedAt ? hhmm(r.closedAt) : "open"}`;
    return `<article class="t${r.open ? " open" : ""}">
      <header><h2>${esc(r.table)}${r.guest
        ? `<span class="guest">${esc(r.guest)}</span>` : ""}${r.seatingCount > 1
        ? `<span class="seat">seating ${r.seating} of ${r.seatingCount}</span>` : ""}</h2>
        <div class="amt">$${money(r.itemSales)}</div></header>
      <div class="srv">${esc([...r.servers].join(", ") || "no server")}${
        r.assisted?.size ? `<span class="asst">+ ${esc([...r.assisted].join(", "))}${
          r.assistedFloat ? " (float)" : ""}</span>` : ""}
        ${r.open ? '<span class="badge">OPEN</span>' : ""}</div>
      <div class="meta">${span} &middot; order${r.orders.length > 1 ? "s" : ""} #${esc(r.orders.join(", #"))}
        &middot; check${r.checks.length > 1 ? "s" : ""} #${esc(r.checks.join(", #"))}</div>
      <ul class="items">${items || "<li><span>nothing rung</span></li>"}</ul>
      <div class="sub">tax $${money(r.tax)} &middot; svc $${money(r.serviceCharge)}
        &middot; tips $${money(r.tips)} &middot; collected $${money(r.paid + r.tips)}</div>
    </article>`;
  }).join("");

  return `<!doctype html><html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta http-equiv="refresh" content="${refresh}">
<title>Table Spend</title>
<style>
  :root{color-scheme:dark;--bg:#0b0d10;--card:#161a20;--line:#252b34;
        --fg:#f2f5f8;--dim:#9aa5b1;--accent:#4ade80;--warn:#fbbf24}
  *{box-sizing:border-box}
  body{margin:0;background:var(--bg);color:var(--fg);
       font:16px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;
       padding:env(safe-area-inset-top) 0 3rem}
  .top{position:sticky;top:0;background:var(--bg);border-bottom:1px solid var(--line);
       padding:.7rem 1rem .9rem;z-index:2}
  .nav{display:flex;align-items:center;gap:.5rem;margin-bottom:.5rem}
  .nav button{background:var(--card);color:var(--fg);border:1px solid var(--line);
       border-radius:10px;font-size:1.2rem;line-height:1;padding:.5rem .8rem;cursor:pointer}
  .nav button:active{background:var(--line)}
  .datebtn{flex:1;position:relative;display:flex;align-items:center;justify-content:center;
       background:var(--card);border:1px solid var(--line);border-radius:10px;
       padding:.55rem .6rem;font-weight:600;font-size:.95rem}
  .datebtn input{position:absolute;inset:0;opacity:0;width:100%;height:100%;border:0}
  .top h1{margin:0;font-size:.72rem;letter-spacing:.12em;color:var(--dim);font-weight:600}
  .tot{font-size:2rem;font-weight:700;letter-spacing:-.02em;margin-top:.05rem}
  .as{font-size:.78rem;color:var(--dim)}
  main{padding:1rem;display:grid;gap:.85rem}
  .t{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:.9rem 1rem}
  .t.open{border-color:var(--warn)}
  .t header{display:flex;justify-content:space-between;align-items:baseline;gap:1rem}
  .t h2{margin:0;font-size:1.65rem;letter-spacing:.02em;display:flex;
        align-items:baseline;gap:.5rem;flex-wrap:wrap}
  .guest{font-size:.95rem;font-weight:600;color:var(--dim)}
  .seat{font-size:.7rem;font-weight:700;letter-spacing:.04em;color:#000;
        background:var(--dim);border-radius:5px;padding:.1rem .4rem}
  .amt{font-size:1.65rem;font-weight:700;color:var(--accent);font-variant-numeric:tabular-nums}
  .srv{margin:.35rem 0 .1rem;font-size:1rem;font-weight:600;color:var(--fg)}
  .asst{margin-left:.45rem;font-weight:600;font-size:.85rem;color:var(--accent)}
  .meta{color:var(--dim);font-size:.8rem;margin-bottom:.55rem}
  .badge{background:var(--warn);color:#000;border-radius:5px;padding:.05rem .4rem;
         font-size:.68rem;font-weight:700;margin-left:.35rem;vertical-align:middle}
  ul.items{list-style:none;margin:0;padding:.6rem 0 0;border-top:1px solid var(--line)}
  ul.items li{display:flex;justify-content:space-between;gap:1rem;padding:.16rem 0;font-size:.9rem}
  ul.items b{font-variant-numeric:tabular-nums;font-weight:600}
  .sub{margin-top:.6rem;padding-top:.5rem;border-top:1px solid var(--line);
       color:var(--dim);font-size:.75rem}
  .empty{color:var(--dim);text-align:center;padding:3rem 1rem}
  a.refresh{position:fixed;right:1rem;bottom:1rem;background:var(--accent);color:#04170c;
      text-decoration:none;font-weight:700;padding:.8rem 1.15rem;border-radius:999px;
      box-shadow:0 6px 20px rgba(0,0,0,.5)}
</style></head><body>
<div class="top">
  <div class="nav">
    <button onclick="go(-1)" aria-label="previous night">&lsaquo;</button>
    <label class="datebtn">${esc(label)}
      <input type="date" value="${iso}" onchange="pick(this.value)">
    </label>
    <button onclick="go(1)" aria-label="next night">&rsaquo;</button>
  </div>
  <h1>TABLE SPEND</h1>
  <div class="tot">$${money(total)}</div>
  <div class="as">${s.rows.length} seating${s.rows.length === 1 ? "" : "s"} &middot; as of ${when}</div>
</div>
<main>${cards || '<p class="empty">No tables rung yet for this date.</p>'}</main>
<a class="refresh" href="">Refresh</a>
<script>
  // Keep the access key (and any other params) when changing date.
  function nav(d){var u=new URL(location.href);u.searchParams.set('date',d);location.href=u;}
  function pick(v){ if(v) nav(v.replace(/-/g,'')); }
  function go(step){
    var d=new Date('${iso}T12:00:00Z');
    d.setUTCDate(d.getUTCDate()+step);
    nav(d.toISOString().slice(0,10).replace(/-/g,''));
  }
</script>
</body></html>`;
}

export function venueHour(now = new Date()) {
  return Number(new Intl.DateTimeFormat("en-US", {
    timeZone: VENUE_TZ, hour: "2-digit", hour12: false }).format(now));
}

/**
 * Nightly recap to Telegram after the 4am business-date roll. Uses the same
 * aggregation as the page, so the two can never disagree.
 */
export async function nightlySpendSummary(env) {
  const date = businessDate(new Date(Date.now() - 2 * 3600 * 1000));
  const r = await env.DB.prepare(
    "INSERT OR IGNORE INTO min_alert (business_date, checkpoint, at) " +
    "VALUES (?, 'spend-summary', datetime('now'))").bind(date).run();
  if ((r.meta?.changes ?? 0) === 0) return;      // already sent tonight

  const s = await liveSpend(env, date);
  if (!s.rows.length) {
    console.log(`spend: no tables on ${date}`);
    return;
  }
  const total = s.rows.reduce((a, x) => a + x.itemSales, 0);
  const body = [`TABLE SPEND - ${date}`, ""]
    .concat(s.rows.map((x) =>
      `${x.table}${x.seatingCount > 1 ? ` (${x.seating}/${x.seatingCount})` : ""}` +
      `  $${money(x.itemSales)}  ${hhmm(x.firstRing)}-` +
      `${x.closedAt ? hhmm(x.closedAt) : "open"}` +
      (x.servers.size ? `  ${[...x.servers][0]}` : "")))
    .concat(["", `${s.rows.length} seatings   $${money(total)}`]).join("\n");

  if (env.DRY_RUN === "1") {
    console.log("[DRY RUN] would send:\n" + body);
    return;
  }
  await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`,
    { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text: body }) });
}

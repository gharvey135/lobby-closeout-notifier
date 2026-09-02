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
async function servers(env, { force = false } = {}) {
  if (!force) {
    const row = await env.DB.prepare(
      "SELECT payload, at FROM lookup_cache WHERE name='employees'").first();
    if (row && Date.now() - Number(row.at) < 86400_000) return JSON.parse(row.payload);
  }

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
 * Who counts as the float is a staffing fact, not something in the order data.
 * On 20260829 the float was Maddie, who had her own table and assisted one
 * other; a colleague with zero sales assisted a single table and was not the
 * float. Nothing in Toast separates those two cases, so it is declared here
 * rather than guessed. Set with:
 *   INSERT INTO staff_role (name, role) VALUES ('Maddietaubin Taubin','float')
 *     ON CONFLICT(name) DO UPDATE SET role=excluded.role;
 * Use role 'never' for anyone who should never be labelled one.
 */
async function declaredFloats(env, date) {
  const [standing, night] = await Promise.all([
    env.DB.prepare("SELECT name, role FROM staff_role").all(),
    env.DB.prepare("SELECT name, role FROM staff_night WHERE business_date = ?")
      .bind(date).all(),
  ]);
  const nightRows = night.results ?? [];
  // Naming a float for the night replaces the standing one outright rather
  // than adding to it -- two people labelled float is never what was meant.
  const nightHasFloat = nightRows.some((r) => r.role === "float");

  const floats = new Set(), never = new Set();
  for (const r of standing.results ?? []) {
    if (r.role === "never") never.add(r.name);
    else if (r.role === "float" && !nightHasFloat) floats.add(r.name);
  }
  for (const r of nightRows) {
    if (r.role === "float") floats.add(r.name);
    else if (r.role === "never") never.add(r.name);
  }
  for (const n of never) floats.delete(n);
  return { floats, never };
}

/**
 * Toast rate-limits hard: six concurrent page requests earns a 429 for every
 * subsequent call, not just the excess ones. Two at a time is the compromise
 * between the 13-second sequential load and getting throttled. The snapshot
 * cache below is what actually keeps request volume down.
 */
const BATCH = 2;
const RETRY_MS = [400, 1200, 3000];

/**
 * Everyone clocked into a serving job that night. The float picker needs this
 * because early in a shift nobody has rung a table yet, so a list built from
 * the seatings alone would be empty exactly when you want to set the float.
 */
async function onShift(env, date) {
  const token = await toastToken(env);
  const head = { Authorization: `Bearer ${token}`,
                 "Toast-Restaurant-External-ID": env.TOAST_RESTAURANT_GUID };
  let jobs = null;
  const cachedJobs = await env.DB.prepare(
    "SELECT payload, at FROM lookup_cache WHERE name='jobs'").first();
  if (cachedJobs && Date.now() - Number(cachedJobs.at) < 86400_000) {
    jobs = JSON.parse(cachedJobs.payload);
  } else {
    const jr = await fetch(`${env.TOAST_HOST}/labor/v1/jobs`, { headers: head });
    if (!jr.ok) return [];
    jobs = (await jr.json()).filter((j) => /server|bottle/i.test(j.title ?? ""))
                            .map((j) => j.guid);
    await env.DB.prepare(
      "INSERT INTO lookup_cache (name, payload, at) VALUES ('jobs', ?, ?) " +
      "ON CONFLICT(name) DO UPDATE SET payload=excluded.payload, at=excluded.at")
      .bind(JSON.stringify(jobs), String(Date.now())).run();
  }
  const tr = await fetch(
    `${env.TOAST_HOST}/labor/v1/timeEntries?businessDate=${date}`, { headers: head });
  if (!tr.ok) return [];
  const set = new Set(jobs);
  return (await tr.json())
    .filter((t) => !t.deleted && set.has(t.jobReference?.guid))
    .map((t) => t.employeeReference?.guid).filter(Boolean);
}

async function fetchOrders(env, date) {
  const token = await toastToken(env);
  const head = { Authorization: `Bearer ${token}`,
                 "Toast-Restaurant-External-ID": env.TOAST_RESTAURANT_GUID };
  const page = async (n) => {
    for (let attempt = 0; ; attempt++) {
      const r = await fetch(
        `${env.TOAST_HOST}/orders/v2/ordersBulk?businessDate=${date}&page=${n}&pageSize=100`,
        { headers: head });
      if (r.ok) return r.json();
      // 429 is throttling, not a failure. Back off and try again.
      if (r.status === 429 && attempt < RETRY_MS.length) {
        await new Promise((res) => setTimeout(res, RETRY_MS[attempt]));
        continue;
      }
      throw new Error(`ordersBulk page ${n}: ${r.status}`);
    }
  };

  const out = [];
  for (let start = 1; start <= 60; start += BATCH) {
    const batch = await Promise.all(
      Array.from({ length: BATCH }, (_, i) => page(start + i)));
    for (const b of batch) out.push(...b);
    // A short page means we have reached the end of the night.
    if (batch.some((b) => b.length < 100)) break;
  }
  return out;
}

/**
 * One row per SEATING, decided at the CHECK level.
 *
 * A resell is assumed only when a new check is opened for the table after
 * every earlier check on it has closed. Anything opened while the table still
 * has a live check belongs to the party already sitting there -- including a
 * float who rings her own order under her own name.
 *
 * Working from checks rather than orders matters because a table can carry a
 * second check on the same order (S2 on 20260829: order 190, checks 190 and
 * 228), and a new party always arrives as a newly opened check.
 */
function checkRecord(o, c, staff, table) {
  const serverGuid = o.server?.guid ?? null;
  const r = { table, orders: [String(o.displayNumber ?? "")], orderGuids: [o.guid],
              checks: [String(c.displayNumber)], checkGuids: [c.guid],
              guest: c.tabName ? guestFromTab(c.tabName, table) : "",
              itemSales: 0, surcharge: 0, subtotal: c.amount ?? 0,
              serviceCharge: 0, tax: c.taxAmount ?? 0, tips: 0, paid: 0,
              open: c.paymentStatus === "OPEN" ? 1 : 0,
              servers: new Set(), assisted: new Set(), items: new Map(),
              cards: 0, firstRing: null,
              openedAt: Date.parse(c.openedDate ?? o.openedDate ?? 0) || null,
              closedAt: c.paymentStatus === "OPEN" ? null
                        : (Date.parse(c.closedDate ?? 0) || null) };
  const nm = staff[serverGuid];
  if (nm) r.servers.add(nm);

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
    else r.surcharge += sc.chargeAmount ?? 0;      // already inside c.amount
  }
  // Toast records who opened the check and who took each payment. Where that
  // is not the assigned server, someone else worked the tab.
  const ob = c.openedBy?.guid;
  if (ob && ob !== serverGuid && staff[ob]) r.assisted.add(staff[ob]);
  for (const p of c.payments ?? []) {
    if (!VALID_PAYMENT.has(p.paymentStatus)) continue;
    // A party often splits across several cards. Every captured payment on
    // the table is summed into the same seating; more than one just means a
    // split bill, never a second party.
    r.cards += 1;
    r.tips += p.tipAmount ?? 0;
    r.paid += p.amount ?? 0;
    const pg = p.server?.guid;
    if (pg && pg !== serverGuid && staff[pg]) r.assisted.add(staff[pg]);
  }
  if (!r.firstRing) r.firstRing = r.openedAt;
  return r;
}

/** Fold b into a. a keeps its server as primary; b's server becomes an assist. */
function mergeInto(a, b) {
  for (const g of b.orders) if (!a.orders.includes(g)) a.orders.push(g);
  for (const g of b.orderGuids) if (!a.orderGuids.includes(g)) a.orderGuids.push(g);
  a.checks.push(...b.checks);
  a.checkGuids.push(...b.checkGuids);
  if (!a.guest && b.guest) a.guest = b.guest;
  for (const k of ["itemSales", "surcharge", "subtotal", "serviceCharge",
                   "tax", "tips", "paid", "open", "cards"]) a[k] += b[k];
  for (const [k, v] of b.items) {
    const cur = a.items.get(k) ?? { qty: 0, amount: 0 };
    cur.qty += v.qty; cur.amount += v.amount;
    a.items.set(k, cur);
  }
  for (const n of b.servers) if (!a.servers.has(n)) a.assisted.add(n);
  for (const n of b.assisted) if (!a.servers.has(n)) a.assisted.add(n);
  if (b.firstRing && (!a.firstRing || b.firstRing < a.firstRing)) a.firstRing = b.firstRing;
  // The seating stays open until every check in it has closed.
  a.closedAt = (a.closedAt && b.closedAt) ? Math.max(a.closedAt, b.closedAt) : null;
}

export function aggregate(orders, staff = {}) {
  const byTable = new Map();
  for (const o of orders) {
    if (o.voided || o.deleted) continue;
    const table = TABLES[o.table?.guid];
    if (!table) continue;
    for (const c of o.checks ?? []) {
      if (c.voided || c.deleted) continue;
      if (!byTable.has(table)) byTable.set(table, []);
      byTable.get(table).push(checkRecord(o, c, staff, table));
    }
  }

  const seatings = [];
  for (const [, recs] of byTable) {
    recs.sort((a, b) => (a.openedAt ?? 0) - (b.openedAt ?? 0));
    let cur = null;
    for (const rec of recs) {
      // Resell only when this check opened after every earlier one closed.
      const resell = cur && cur.closedAt !== null &&
                     (rec.openedAt ?? 0) > cur.closedAt;
      if (cur && !resell) mergeInto(cur, rec);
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

/** Rows contain Sets and Maps; flatten for storage and rebuild on read. */
const packRows = (rows) => rows.map((r) => ({ ...r,
  servers: [...r.servers], assisted: [...r.assisted], items: [...r.items] }));
const unpackRows = (rows) => rows.map((r) => ({ ...r,
  servers: new Set(r.servers), assisted: new Set(r.assisted),
  items: new Map(r.items) }));

async function cached(env, date, { anyAge = false } = {}) {
  const ttl = anyAge ? Infinity : Number(env.SPEND_CACHE_SECONDS ?? 60) * 1000;
  if (ttl <= 0) return null;
  const row = await env.DB.prepare(
    "SELECT payload, at FROM spend_cache WHERE business_date = ?").bind(date).first();
  if (!row || Date.now() - Number(row.at) > ttl) return null;
  const d = JSON.parse(row.payload);
  return { ...d, rows: unpackRows(d.rows), cachedAt: Number(row.at) };
}

async function putCache(env, date, data) {
  await env.DB.prepare(
    "INSERT INTO spend_cache (business_date, payload, at) VALUES (?, ?, ?) " +
    "ON CONFLICT(business_date) DO UPDATE SET payload=excluded.payload, at=excluded.at")
    .bind(date, JSON.stringify({ ...data, rows: packRows(data.rows) }),
          String(Date.now())).run();
}

export async function liveSpend(env, date = businessDate(), opts = {}) {
  if (!opts.fresh) {
    const hit = await cached(env, date).catch(() => null);
    if (hit) return hit;
  }
  let staff = await servers(env);
  let orders, roles, working = [];
  try {
    [orders, roles, working] = await Promise.all([
      fetchOrders(env, date),
      declaredFloats(env, date).catch(() => ({ floats: new Set(), never: new Set() })),
      onShift(env, date).catch(() => []),
    ]);
  } catch (e) {
    // Toast unreachable or throttling. A slightly old number with its
    // timestamp on it beats an error page during service.
    const stale = await cached(env, date, { anyAge: true }).catch(() => null);
    if (stale) {
      console.warn("serving stale snapshot:", e.message);
      return { ...stale, stale: true, error: e.message };
    }
    throw e;
  }
  // Someone hired since the employee list was last cached would otherwise
  // show as "no server". An unknown guid on a table forces a refresh.
  const unknown = orders.some((o) => {
    if (!TABLES[o.table?.guid] || o.voided || o.deleted) return false;
    return o.server?.guid && !staff[o.server.guid];
  });
  if (unknown) {
    const fresh = await servers(env, { force: true }).catch(() => null);
    if (fresh) staff = fresh;
  }

  const rows = aggregate(orders, staff);

  // Managers and anyone else marked 'never' are dropped from the staff shown
  // on a table. A manager settling a check is not who worked the table.
  for (const r of rows)
    for (const n of roles.never) r.assisted.delete(n);

  // Whoever works tables that are not their own is the float. Declaring one
  // explicitly still wins; this is the fallback so an ordinary night needs no
  // input at all. Verified on 20260829: it picks Maddie and nobody else.
  const inferred = new Set();
  for (const r of rows) for (const n of r.assisted) inferred.add(n);
  const active = roles.floats.size ? roles.floats : inferred;

  for (const r of rows) {
    const everyone = [...r.servers, ...r.assisted];
    r.floats = everyone.filter((n) => active.has(n) && !roles.never.has(n));
  }
  const out = { date, rows, orderCount: orders.length,
                floats: [...(roles.floats.size ? roles.floats : new Set(
                  rows.flatMap((r) => [...r.assisted])))],
                declared: [...roles.floats], never: [...roles.never],
                onShift: working.map((g) => staff[g]).filter(Boolean).sort() };
  await putCache(env, date, out).catch((e) => console.error("cache:", e.message));
  return out;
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
               `  $${money(r.subtotal)}  ${hhmm(r.firstRing)}-` +
               `${r.closedAt ? hhmm(r.closedAt) : "open"}` +
               `  ord#${r.orders.join(",#")}/chk#${r.checks.join(",#")}` +
               (r.servers.size ? `  ${[...r.servers][0]}` : "") +
               (r.assisted?.size ? ` + ${[...r.assisted].join(", ")}` : ""));
  }
  lines.push(`\nTotal $${money(s.rows.reduce((a, r) => a + r.subtotal, 0))}`);
  return lines.join("\n");
}

/** Mobile page. Dark by default - this gets read in a dark room. */
export function renderHTML(s, { refresh = 60 } = {}) {
  const when = new Intl.DateTimeFormat("en-US", {
    timeZone: VENUE_TZ, hour: "numeric", minute: "2-digit", second: "2-digit",
  }).format(new Date());
  const total = s.rows.reduce((a, r) => a + r.subtotal, 0);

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
    const who = [...r.servers, ...r.assisted].join("|");
    return `<article class="t${r.open ? " open" : ""}"
      data-table="${esc(r.table)}" data-staff="${esc(who)}" data-amt="${r.subtotal}">
      <header><h2>${esc(r.table)}${r.guest
        ? `<span class="guest">${esc(r.guest)}</span>` : ""}${r.seatingCount > 1
        ? `<span class="seat">seating ${r.seating} of ${r.seatingCount}</span>` : ""}</h2>
        <div class="amt">$${money(r.subtotal)}</div></header>
      <div class="srv"><span>${esc([...r.servers].map((n) =>
        r.floats?.includes(n) ? `${n} (float)` : n).join(", ") || "no server")}${
        r.assisted?.size ? `<span class="asst">+ ${esc([...r.assisted].map((n) =>
          r.floats?.includes(n) ? `${n} (float)` : n).join(", "))}</span>` : ""}
        ${r.open ? '<span class="badge">OPEN</span>' : ""}</span><span class="lbl">subtotal</span></div>
      <div class="meta">${span} &middot; order${r.orders.length > 1 ? "s" : ""} #${esc(r.orders.join(", #"))}
        &middot; check${r.checks.length > 1 ? "s" : ""} #${esc(r.checks.join(", #"))}</div>
      <ul class="items">${items || "<li><span>nothing rung</span></li>"}</ul>
      <div class="sub">products $${money(r.itemSales)}${r.surcharge
        ? ` &middot; card surcharge $${money(r.surcharge)}` : ""} &middot;
        tax $${money(r.tax)} &middot; svc $${money(r.serviceCharge)} &middot;
        tips $${money(r.tips)} &middot; collected $${money(r.paid + r.tips)}${
          r.cards > 1 ? ` &middot; split across ${r.cards} cards` : ""}${
          r.open && !r.cards
            ? ' &middot; <b>card not run yet \u2014 subtotal excludes the card surcharge</b>'
            : ""}</div>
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
  .filters{display:flex;gap:.5rem;margin-bottom:.6rem}
  .filters select{flex:1;min-width:0;background:var(--card);color:var(--fg);
       border:1px solid var(--line);border-radius:10px;padding:.5rem .6rem;
       font-size:.9rem;font-weight:600;-webkit-appearance:none;appearance:none}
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
  .srv{margin:.35rem 0 .1rem;font-size:1rem;font-weight:600;color:var(--fg);
       display:flex;justify-content:space-between;align-items:baseline;gap:1rem}
  .lbl{font-size:.7rem;font-weight:600;letter-spacing:.08em;text-transform:uppercase;
       color:var(--dim);flex:none}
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
  <div class="filters">
    <select id="ft" onchange="applyFilter()"><option value="">All tables</option>${
      [...new Set(s.rows.map((r) => r.table))]
        .sort((a, b) => a.localeCompare(b, "en", { numeric: true }))
        .map((t) => `<option value="${esc(t)}">${esc(t)}</option>`).join("")}</select>
    <select id="fs" onchange="applyFilter()"><option value="">All staff</option>${
      [...new Set(s.rows.flatMap((r) => [...r.servers, ...r.assisted]))].sort()
        .map((n) => `<option value="${esc(n)}">${esc(n)}</option>`).join("")}</select>
  </div>
  <h1>TABLE SPEND</h1>
  <div class="tot" id="tot">$${money(total)}</div>
  <div class="as" id="cnt">${s.rows.length} seating${s.rows.length === 1 ? "" : "s"} &middot; as of ${
    s.cachedAt ? hhmm(s.cachedAt) : when}${s.stale ? " &middot; Toast unreachable, showing last good pull" : ""}</div>
</div>
<main>${cards || '<p class="empty">No tables rung yet for this date.</p>'}</main>
<a class="refresh" href="">Refresh</a>
<script>
  // Keep the access key (and any other params) when changing date.
  function nav(d){var u=new URL(location.href);u.searchParams.set('date',d);location.href=u;}
  function pick(v){ if(v) nav(v.replace(/-/g,'')); }
  // Filtering is local to the page - no reload, and the total above always
  // reflects what you are actually looking at.
  // The page reloads itself every 60s, which would otherwise drop whatever
  // you had filtered to. Selections are remembered and reapplied on load.
  function applyFilter(save){
    var t=document.getElementById('ft').value, w=document.getElementById('fs').value;
    if(save!==false){ try{ localStorage.setItem('lobbyFilter', t+'\u0000'+w); }catch(e){} }
    var sum=0, n=0;
    document.querySelectorAll('article.t').forEach(function(el){
      var staff=(el.dataset.staff||'').split('|');
      var show=(!t||el.dataset.table===t)&&(!w||staff.indexOf(w)>=0);
      el.style.display=show?'':'none';
      if(show){ n++; sum+=parseFloat(el.dataset.amt||'0'); }
    });
    document.getElementById('tot').textContent='$'+sum.toLocaleString('en-US',
      {minimumFractionDigits:2,maximumFractionDigits:2});
    var c=document.getElementById('cnt');
    c.textContent=n+' seating'+(n===1?'':'s')+c.textContent.slice(c.textContent.indexOf(' \u00b7'));
  }
  (function restoreFilter(){
    var v=null;
    try{ v=localStorage.getItem('lobbyFilter'); }catch(e){}
    if(!v) return;
    var p=v.split('\u0000'), ft=document.getElementById('ft'), fs=document.getElementById('fs');
    // Only reapply a value that still exists tonight.
    function pick(sel,val){
      if(!val) return;
      for(var i=0;i<sel.options.length;i++) if(sel.options[i].value===val){ sel.value=val; return; }
    }
    pick(ft,p[0]); pick(fs,p[1]);
    if(ft.value||fs.value) applyFilter(false);
  })();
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
  const total = s.rows.reduce((a, x) => a + x.subtotal, 0);
  const body = [`TABLE SPEND - ${date}`, ""]
    .concat(s.rows.map((x) =>
      `${x.table}${x.seatingCount > 1 ? ` (${x.seating}/${x.seatingCount})` : ""}` +
      `  $${money(x.subtotal)}  ${hhmm(x.firstRing)}-` +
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

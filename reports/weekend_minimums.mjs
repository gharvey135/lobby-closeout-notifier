#!/usr/bin/env node
/**
 * Weekend bottle-service minimums: which tables spent under the minimum on
 * Friday and Saturday night, and which bottle girl had them.
 *
 * Seatings come from the same aggregate() the /tables page uses, so every
 * figure here ties to the live spend page and to Toast Web.
 *
 * Usage:
 *   source ~/.toast-tablelist/env
 *   node reports/weekend_minimums.mjs                 # most recent Fri + Sat
 *   node reports/weekend_minimums.mjs --fri 2026-09-18
 *
 * Writes reports/out/<friday>/report.md and report.json. Build the Google
 * Sheet upload from the JSON with build_xlsx.py.
 */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { aggregate } from "../worker/src/spend.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RULES = JSON.parse(fs.readFileSync(path.join(HERE, "rules.json"), "utf8"));
const TZ = "America/Chicago";
const VALID_PAYMENT = new Set(["CAPTURED", "CLOSED", "PAID", "AUTHORIZED"]);

// ------------------------------------------------------------------ dates
/** UTC ms for a wall-clock time in the venue's timezone (handles DST). */
function venueMs(ymd, hh, mm) {
  const guess = Date.UTC(+ymd.slice(0, 4), +ymd.slice(5, 7) - 1, +ymd.slice(8, 10), hh, mm);
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: TZ, hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })
    .formatToParts(new Date(guess));
  const g = (t) => +parts.find((p) => p.type === t).value;
  const asLocal = Date.UTC(g("year"), g("month") - 1, g("day"), g("hour"), g("minute"));
  return guess + (guess - asLocal);
}
const addDays = (ymd, n) => {
  const d = new Date(`${ymd}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
/** Most recent Friday whose Saturday night is already over. */
function lastFriday() {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(new Date());
  let d = addDays(today, -2);            // Saturday's business day ends Sunday 4am
  while (new Date(`${d}T12:00:00Z`).getUTCDay() !== 5) d = addDays(d, -1);
  return d;
}
const hhmm = (ms, short) => {
  if (!ms) return "-";
  const s = new Intl.DateTimeFormat("en-US", { timeZone: TZ, hour: "numeric",
    minute: "2-digit" }).format(new Date(ms));
  return short ? s.replace(" AM", "a").replace(" PM", "p") : s;
};
const money = (n) => "$" + n.toLocaleString("en-US",
  { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// ------------------------------------------------------------------ Toast
const E = process.env;
const HOST = `https://${String(E.TOAST_HOST || "").replace(/^https?:\/\//, "")}`;
async function toast() {
  const secret = fs.readFileSync(`${E.HOME}/.toast-tablelist/client_secret`, "utf8").trim();
  const r = await fetch(`${HOST}/authentication/v1/authentication/login`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ clientId: E.TOAST_CLIENT_ID, clientSecret: secret,
                           userAccessType: "TOAST_MACHINE_CLIENT" }) });
  if (!r.ok) throw new Error(`Toast login ${r.status} - is ~/.toast-tablelist/env sourced?`);
  const head = { Authorization: `Bearer ${(await r.json()).token.accessToken}`,
                 "Toast-Restaurant-External-ID": E.TOAST_RESTAURANT_GUID };
  return async (u) => {
    for (let i = 0; ; i++) {
      const res = await fetch(HOST + u, { headers: head });
      if (res.ok) return res.json();
      if (res.status === 429 && i < 5) { await new Promise((s) => setTimeout(s, 1500 * (i + 1))); continue; }
      throw new Error(`${u}: ${res.status}`);
    }
  };
}
async function allOrders(get, bd) {
  const out = [];
  for (let p = 1; ; p++) {
    const b = await get(`/orders/v2/ordersBulk?businessDate=${bd}&page=${p}&pageSize=100`);
    out.push(...b);
    if (b.length < 100) return out;
    await new Promise((s) => setTimeout(s, 300));
  }
}

// ------------------------------------------------------------------ naming
const firstName = (full) => {
  if (!full) return "?";
  if (RULES.staffNames[full]) return RULES.staffNames[full];
  return full.split(/\s+/)[0];
};
function itemName(raw) {
  let n = raw;
  for (const [from, to] of Object.entries(RULES.itemNames)) if (n === from) return to;
  n = n.replace(/ \(Bottle\)$/, "").replace(/ \(shot\)$/, " shot")
       .replace(/ Bottle$/, "").replace(/ Can$/, "");
  return RULES.itemNames[n] ?? n;
}
const isBottle = (raw) => /\(Bottle\)|Magnum/i.test(raw);

// ------------------------------------------------------------------ one night
function night(orders, staff, ymd, label) {
  const winStart = venueMs(ymd, RULES.window.startHour, 0);
  const winEnd = winStart + RULES.window.hours * 3600e3;
  const [ch, cm] = RULES.cutoff.split(":").map(Number);
  const cutoff = venueMs(addDays(ymd, 1), ch, cm);

  const checkByGuid = new Map();
  for (const o of orders) for (const c of o.checks ?? []) checkByGuid.set(c.guid, c);

  // aggregate() gives seatings; enrich each with what the report needs.
  const seats = aggregate(orders, staff).map((r) => {
    const checks = r.checkGuids.map((g) => checkByGuid.get(g)).filter(Boolean);
    const items = new Map(), comps = [], voids = new Map();
    let collected = 0, cards = 0;
    for (const c of checks) {
      for (const p of c.payments ?? []) {
        if (!VALID_PAYMENT.has(p.paymentStatus)) continue;
        collected += (p.amount ?? 0) + (p.tipAmount ?? 0);
        if ((p.amount ?? 0) > 0) cards += 1;
      }
      for (const s of c.selections ?? []) {
        const nm = itemName(s.displayName ?? "(unnamed)");
        if (s.voided || s.deleted) {
          if (isBottle(s.displayName ?? "")) voids.set(nm, (voids.get(nm) ?? 0) + (s.quantity ?? 1));
          continue;
        }
        const off = (s.appliedDiscounts ?? []).reduce((a, d) => a + (d.discountAmount ?? 0), 0);
        if (off > 0 && !(s.price > 0)) { comps.push({ name: nm, amount: off }); continue; }
        const cur = items.get(nm) ?? { qty: 0, amount: 0, bottle: false };
        cur.qty += s.quantity ?? 0; cur.amount += s.price ?? 0;
        cur.bottle ||= isBottle(s.displayName ?? "");
        items.set(nm, cur);
      }
    }
    return { table: r.table, guest: r.guest, spend: r.subtotal, collected, cards,
             server: [...r.servers][0] ?? null, assisted: [...r.assisted],
             checks: r.checks, openedAt: r.openedAt ?? r.firstRing, closedAt: r.closedAt,
             items, comps, voids, merged: 1 };
  });

  // Same party reopening the table: same server, back within the gap, and
  // not a different named guest. Combine into one seating.
  const byTable = new Map();
  for (const s of seats.sort((a, b) => a.openedAt - b.openedAt)) {
    const list = byTable.get(s.table) ?? [];
    const prev = list.at(-1);
    const sameParty = prev && prev.server === s.server && prev.closedAt &&
      s.openedAt - prev.closedAt <= RULES.reopenMergeMinutes * 60e3 &&
      (!prev.guest || !s.guest || prev.guest.toLowerCase() === s.guest.toLowerCase());
    if (sameParty) {
      prev.spend += s.spend; prev.collected += s.collected; prev.cards += s.cards;
      prev.checks.push(...s.checks); prev.closedAt = s.closedAt; prev.guest ||= s.guest;
      for (const [k, v] of s.items) {
        const cur = prev.items.get(k) ?? { qty: 0, amount: 0, bottle: v.bottle };
        cur.qty += v.qty; cur.amount += v.amount; prev.items.set(k, cur);
      }
      prev.comps.push(...s.comps);
      for (const [k, n] of s.voids) prev.voids.set(k, (prev.voids.get(k) ?? 0) + n);
      for (const a of s.assisted) if (!prev.assisted.includes(a)) prev.assisted.push(a);
      prev.merged += 1;
    } else list.push(s);
    byTable.set(s.table, list);
  }

  const rows = [], outsideWindow = [], dropped = [];
  for (const [table, list] of byTable) {
    list.forEach((s, i) => {
      const girl = firstName(s.server);
      let tlabel = table;
      if (s.merged > 1) tlabel += " (combined)";
      else if (list.length > 1) tlabel += ` (${["1st", "2nd", "3rd", "4th"][i] ?? `${i + 1}th`})`;

      const order = [...s.items].sort((a, b) => (b[1].bottle - a[1].bottle) || (b[1].amount - a[1].amount))
        .map(([k, v]) => v.qty > 1 ? `${k} x${v.qty}` : k);
      const notes = [];
      if (s.merged > 1) notes.push(`${s.merged} seatings combined (likely same party reopening)`);
      if (s.cards > 1) notes.push(`Split across ${s.cards} cards`);
      for (const [k, n] of s.voids) notes.push(`${n > 1 ? n + " " : ""}${k} voided`);
      for (const c of s.comps) notes.push(`${c.name} (${money(c.amount)}) comped`);
      const compTotal = s.comps.reduce((a, c) => a + c.amount, 0);
      if (compTotal && s.spend < RULES.minimum && s.spend + compTotal >= RULES.minimum)
        notes.push(`${money(s.spend + compTotal)} without the comp`);
      const next = list[i + 1];
      if (next) notes.push(`Resold ${hhmm(next.openedAt)}`);
      const helpers = s.assisted.map(firstName).filter((n) => n !== girl);
      if (helpers.length) notes.push(`${helpers.join(", ")} assisted`);
      const early = Math.ceil((cutoff - s.openedAt) / 60e3);
      if (early >= 0 && early <= 5) notes.push(`Opened ${early} min before cutoff`);

      const row = { night: label, girl, table: tlabel,
        guest: s.guest || "(none entered)", spend: +s.spend.toFixed(2),
        collected: +s.collected.toFixed(2),
        order: order.length ? order.join(", ") : s.comps.map((c) => `${c.name} (comped)`).join(", "),
        checks: s.checks.join("/"), opened: hhmm(s.openedAt), closed: hhmm(s.closedAt),
        openedShort: hhmm(s.openedAt, true), closedShort: hhmm(s.closedAt, true),
        notes: notes.join("; "), openedAt: s.openedAt, compTotal };

      if (s.openedAt < winStart || s.openedAt >= winEnd) { outsideWindow.push(row); return; }
      if (RULES.excludeGuests.some((g) => new RegExp(`\\b${g}\\b`, "i").test(s.guest))) {
        dropped.push(row); return;
      }
      row.afterCutoff = s.openedAt > cutoff;
      rows.push(row);
    });
  }
  rows.sort((a, b) => a.table.localeCompare(b.table, "en", { numeric: true }));
  const counted = rows.filter((r) => !r.afterCutoff);
  return {
    label, ymd, counted,
    misses: counted.filter((r) => r.spend < RULES.minimum),
    leftOut: rows.filter((r) => r.afterCutoff && r.spend < RULES.minimum)
                 .map((r) => ({ ...r, reason: `After ${hhmm(cutoff).replace(' AM', '')}` })),
    outsideWindow: outsideWindow.length, dropped: dropped.length,
  };
}

// ------------------------------------------------------------------ output
const esc = (s) => String(s).replace(/\|/g, "/");
function markdown(rep) {
  const L = [];
  const k = RULES.minimum >= 1000 ? `$${RULES.minimum / 1000}k` : `$${RULES.minimum}`;
  const H = "| Bottle Girl | Table | Guest | Spend (Subtotal) | Total Collected | Order | Check # | Opened | Closed | Notes |\n|---|---|---|---|---|---|---|---|---|---|";
  const line = (r, last) => `| ${[r.girl, r.table, r.guest, money(r.spend), money(r.collected),
    r.order, r.checks, r.openedShort, r.closedShort, last].map(esc).join(" | ")} |`;
  for (const n of rep.nights) {
    L.push(`**${n.title} — ${n.misses.length} of ${n.counted.length} under ${k}**\n`, H);
    for (const r of n.misses) L.push(line(r, r.notes));
    if (!n.misses.length) L.push("| (none) | | | | | | | | | |");
    L.push("");
  }
  const left = rep.nights.flatMap((n) => n.leftOut);
  L.push(`**Left out (under ${k}, but excluded by the rules)**\n`,
    "| Night | Bottle Girl | Table | Guest | Spend (Subtotal) | Total Collected | Order | Check # | Opened | Closed | Reason |\n|---|---|---|---|---|---|---|---|---|---|---|");
  for (const r of left) L.push(`| ${r.night.slice(0, 3)} ${line(r, r.reason)}`);
  if (!left.length) L.push("| (none) | | | | | | | | | | |");
  L.push("", "**By employee, both nights**\n", `| Bottle Girl | Tables Under ${k} |\n|---|---|`);
  for (const e of rep.byEmployee) L.push(`| ${e.girl} | ${e.misses} |`);
  return L.join("\n");
}

async function main() {
  const i = process.argv.indexOf("--fri");
  const fri = i > 0 ? process.argv[i + 1] : lastFriday();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fri) || new Date(`${fri}T12:00:00Z`).getUTCDay() !== 5)
    throw new Error(`--fri must be a Friday as YYYY-MM-DD (got ${fri})`);
  const sat = addDays(fri, 1);

  const get = await toast();
  const staff = {};
  for (const e of await get("/labor/v1/employees")) {
    const n = `${(e.chosenName || e.firstName || "").trim()} ${(e.lastName || "").trim()}`.trim();
    if (n) staff[e.guid] = n;
  }
  const md = (d) => `${+d.slice(5, 7)}/${+d.slice(8, 10)}`;
  const nights = [];
  for (const [ymd, day] of [[fri, "Friday"], [sat, "Saturday"]]) {
    const n = night(await allOrders(get, ymd.replace(/-/g, "")), staff, ymd, day);
    n.title = `${day} ${md(ymd)}`;
    nights.push(n);
  }
  const tally = new Map();
  for (const n of nights) for (const r of n.counted) {
    tally.set(r.girl, (tally.get(r.girl) ?? 0) + (r.spend < RULES.minimum ? 1 : 0));
  }
  const byEmployee = [...tally].map(([girl, misses]) => ({ girl, misses }))
    .sort((a, b) => b.misses - a.misses || a.girl.localeCompare(b.girl));

  const rep = { friday: fri, saturday: sat, minimum: RULES.minimum, cutoff: RULES.cutoff,
                title: `Bottle Service Minimums — Fri ${md(fri)} & Sat ${md(sat)}`,
                nights, byEmployee };
  const dir = path.join(HERE, "out", fri);
  fs.mkdirSync(dir, { recursive: true });
  const text = markdown(rep);
  fs.writeFileSync(path.join(dir, "report.md"), text + "\n");
  fs.writeFileSync(path.join(dir, "report.json"), JSON.stringify(rep, null, 1));
  console.log(text);
  console.log(`\n(${nights.map((n) => `${n.label}: ${n.dropped} excluded guest, ${n.outsideWindow} outside 9pm-3am`).join("; ")})`);
  console.log(`Wrote ${path.relative(process.cwd(), dir)}/report.md and report.json`);
}
main().catch((e) => { console.error(e.message); process.exit(1); });

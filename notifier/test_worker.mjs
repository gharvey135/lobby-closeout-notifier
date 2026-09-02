/**
 * Tests for the standalone close-out notifier.
 *
 *   cd notifier && npm test
 *
 * No dependencies, no wrangler, no network: D1 and fetch are stubbed, so the
 * real handlers run end to end - including the paths that only ever fail in
 * production: a signature that does not verify, an order with no table, a
 * Telegram group that has migrated, a D1 outage, DRY_RUN left on, and the
 * poll and the webhook both noticing the same table.
 */
import assert from "node:assert";
import worker, { poll, nightlyHeartbeat } from "./src/worker.js";
import { TABLES } from "./src/tables.js";

const F3 = Object.entries(TABLES).find(([, n]) => n === "F3")[0];
const SECRET = "test-secret";

// ------------------------------------------------------------- D1 stub
function makeDB() {
  const state = { seen: new Set(), notified: new Map(), meta: new Map(),
                  decisions: [], nextId: 1 };
  const exec = (sql, args) => {
    if (sql.includes("INTO seen_event")) {
      const dup = state.seen.has(args[0]);
      state.seen.add(args[0]);
      return { meta: { changes: dup ? 0 : 1 } };
    }
    if (sql.includes("INTO notified")) {
      const dup = state.notified.has(args[0]);
      if (!dup) state.notified.set(args[0], args[1]);
      return { meta: { changes: dup ? 0 : 1 } };
    }
    if (sql.includes("INTO meta") && sql.includes("+ 1")) {
      state.meta.set(args[0], String(Number(state.meta.get(args[0]) ?? 0) + 1));
      return { meta: { changes: 1 } };
    }
    if (sql.includes("INTO meta")) {
      state.meta.set(args[0], args[1]);
      return { meta: { changes: 1 } };
    }
    if (sql.includes("INTO decisions")) {
      state.decisions.push({ id: state.nextId++, at: new Date().toISOString(),
                             event_guid: args[0], order_guid: args[1],
                             table_name: args[2], outcome: args[3], detail: args[4] });
      return { meta: { changes: 1 } };
    }
    if (sql.includes("SELECT k, v FROM meta WHERE k IN")) {
      return { results: args.filter((k) => state.meta.has(k))
                            .map((k) => ({ k, v: state.meta.get(k) })) };
    }
    if (sql.includes("SELECT k, v FROM meta")) {
      return { results: [...state.meta].map(([k, v]) => ({ k, v })) };
    }
    if (sql.includes("WHERE k = 'chat_id'")) {
      const v = state.meta.get("chat_id");
      return v === undefined ? null : { v };
    }
    if (sql.includes("FROM decisions")) {
      return { results: [...state.decisions].reverse().slice(0, args?.[0] ?? 50) };
    }
    if (sql.includes("DELETE FROM decisions")) return { meta: { changes: 0 } };
    throw new Error("unstubbed SQL: " + sql);
  };
  return {
    _state: state,
    prepare(sql) {
      const stmt = { sql, args: [],
        bind(...a) { stmt.args = a; return stmt; },
        run: async () => exec(sql, stmt.args),
        all: async () => exec(sql, stmt.args),
        first: async () => exec(sql, stmt.args) };
      return stmt;
    },
    batch: async (stmts) => Promise.all(stmts.map((s) => s.run())),
  };
}

// ---------------------------------------------------------- fetch stub
let telegram = [];
let telegramReply = () => ({ ok: true });
let toastOrders = [];
let toastCalls = [];
globalThis.fetch = async (u, init) => {
  const href = String(u);
  if (href.includes("api.telegram.org")) {
    const body = JSON.parse(init.body);
    telegram.push({ chat: body.chat_id, text: body.text });
    return { json: async () => telegramReply(telegram.length, body) };
  }
  if (href.includes("/authentication/")) {
    return { ok: true, json: async () =>
      ({ token: { accessToken: "tok-123", expiresIn: 3600 } }) };
  }
  if (href.includes("/orders/v2/ordersBulk")) {
    toastCalls.push(href);
    const page = Number(new URL(href).searchParams.get("page"));
    return { ok: true, status: 200,
             json: async () => (page === 1 ? toastOrders : []) };
  }
  throw new Error("unexpected fetch: " + href);
};

// ------------------------------------------------------------- helpers
async function sign(secret, message) {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key,
                                       new TextEncoder().encode(message));
  return btoa(String.fromCharCode(...new Uint8Array(mac)));
}

function order({ table = F3, status = "CLOSED", guid, tabName = "F3 Spencer" } = {}) {
  return {
    guid: guid ?? crypto.randomUUID(),
    voided: false, deleted: false,
    table: table === null ? null : { guid: table, entityType: "Table" },
    checks: [{ guid: crypto.randomUUID(), voided: false, deleted: false,
               paymentStatus: status, tabName, totalAmount: 2400,
               payments: [{ type: "CREDIT", tipAmount: 480 }] }],
  };
}

const payload = (o = {}, eventGuid) => ({
  timestamp: new Date().toISOString(),
  eventCategory: "order_updated", eventType: "order_updated",
  guid: eventGuid ?? crypto.randomUUID(),
  details: { restaurantGuid: "rx", order: order(o) },
});

// Venue hour 22 in Chicago == 03:00 UTC, inside the default 18-06 poll window.
const IN_SERVICE = new Date("2026-08-29T03:00:00Z");

function makeEnv(over = {}) {
  return { DB: makeDB(), TOAST_WEBHOOK_SECRET: SECRET, DRY_RUN: "0",
           SIG_ENFORCE: "1", NIGHTLY_SUMMARY: "1", POLL_ENABLED: "1",
           VENUE_TZ: "America/Chicago", TOAST_HOST: "ws-api.toasttab.com",
           TOAST_CLIENT_ID: "cid", TOAST_CLIENT_SECRET: "csec",
           TOAST_RESTAURANT_GUID: "rx",
           TELEGRAM_BOT_TOKEN: "tok", TELEGRAM_CHAT_ID: "-5382805662", ...over };
}

const tasks = [];
const ctx = { waitUntil: (p) => tasks.push(p) };
const settle = async () => { await Promise.all(tasks.splice(0)); };

async function post(env, msg, { scheme = "body+timestamp" } = {}) {
  const raw = JSON.stringify(msg);
  const sig = scheme === "body+timestamp" ? await sign(SECRET, raw + msg.timestamp)
            : scheme === "body" ? await sign(SECRET, raw)
            : "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
  const res = await worker.fetch(
    new Request("https://x/toast/orders",
                { method: "POST", body: raw, headers: { "Toast-Signature": sig } }),
    env, ctx);
  await settle();
  return res;
}

const outcomes = (env) => Object.fromEntries(
  [...env.DB._state.meta].filter(([k]) => k.startsWith("outcome_"))
    .map(([k, v]) => [k.slice(8), Number(v)]));

/** Run fn with the clock pinned, so venue-hour logic is deterministic. */
async function at(when, fn) {
  const RealDate = Date;
  globalThis.Date = class extends RealDate {
    constructor(...a) { return a.length ? new RealDate(...a) : new RealDate(when); }
    static now() { return when.getTime(); }
  };
  try { return await fn(); } finally { globalThis.Date = RealDate; }
}

// --------------------------------------------------------------- tests
const results = [];
async function test(name, fn) {
  telegram = []; toastOrders = []; toastCalls = [];
  telegramReply = () => ({ ok: true });
  try { await fn(); results.push([true, name]); }
  catch (e) { results.push([false, `${name}\n      ${e.message}`]); }
}

await test("a closed bottle table texts the group", async () => {
  const env = makeEnv();
  assert.equal((await post(env, payload())).status, 200);
  assert.equal(telegram.length, 1);
  assert.match(telegram[0].text, /^CLOSED OUT - F3\nSpencer\n\$2,880\.00 /);
  assert.equal(outcomes(env).sent, 1);
  assert.equal(env.DB._state.meta.get("sent_via_webhook"), "1");
});

await test("a body-only signature is accepted and the scheme recorded", async () => {
  const env = makeEnv();
  assert.equal((await post(env, payload(), { scheme: "body" })).status, 200);
  assert.equal(telegram.length, 1);
  assert.equal(env.DB._state.meta.get("signature_scheme"), "body");
});

await test("a wrong signature is rejected, counted and explained", async () => {
  const env = makeEnv();
  assert.equal((await post(env, payload(), { scheme: "wrong" })).status, 401);
  assert.equal(telegram.length, 0);
  assert.equal(outcomes(env).bad_signature, 1);
});

await test("SIG_ENFORCE=0 keeps the shift observable", async () => {
  const env = makeEnv({ SIG_ENFORCE: "0" });
  assert.equal((await post(env, payload(), { scheme: "wrong" })).status, 200);
  assert.equal(telegram.length, 1);
  assert.equal(outcomes(env).bad_signature, 1, "and still flagged");
});

await test("a webhook with no event guid is still processed", async () => {
  const env = makeEnv();
  const msg = payload(); delete msg.guid;
  await post(env, msg);
  assert.equal(telegram.length, 1, "a missing event guid must not drop the close");
});

await test("Toast's retry of the same event is ignored", async () => {
  const env = makeEnv();
  const msg = payload();
  await post(env, msg); await post(env, msg);
  assert.equal(telegram.length, 1);
  assert.equal(outcomes(env).duplicate_event, 1);
});

await test("a still-open check stays silent, with the statuses logged", async () => {
  const env = makeEnv();
  await post(env, payload({ status: "OPEN" }));
  assert.equal(telegram.length, 0);
  assert.equal(env.DB._state.decisions.at(-1).detail, "OPEN");
});

await test("PAID (card run, tip not adjusted) fires and says so", async () => {
  const env = makeEnv();
  await post(env, payload({ status: "PAID" }));
  assert.match(telegram[0].text, /\(tip not final yet\)/);
});

await test("a bar order is other_table, an order with no table is no_table", async () => {
  const env = makeEnv();
  await post(env, payload({ table: "97498c69-0000-0000-0000-000000000000" }));
  await post(env, payload({ table: null }));
  assert.equal(telegram.length, 0);
  assert.equal(outcomes(env).other_table, 1);
  assert.equal(outcomes(env).no_table, 1, "a config problem, not a bar tab");
});

await test("DRY_RUN sends nothing but records the close", async () => {
  const env = makeEnv({ DRY_RUN: "1" });
  await post(env, payload());
  assert.equal(telegram.length, 0);
  assert.equal(outcomes(env).dry_run, 1);
});

await test("a migrated supergroup is retried and remembered", async () => {
  const env = makeEnv();
  telegramReply = (n) => n === 1
    ? { ok: false, parameters: { migrate_to_chat_id: -1005382805662 } }
    : { ok: true };
  await post(env, payload());
  assert.equal(telegram[1].chat, -1005382805662);
  telegramReply = () => ({ ok: true });
  await post(env, payload());
  assert.equal(telegram[2].chat, "-1005382805662", "the new id must stick");
});

await test("a Telegram refusal is recorded, not swallowed", async () => {
  const env = makeEnv();
  telegramReply = () => ({ ok: false, description: "bot was kicked from the group" });
  await post(env, payload());
  assert.equal(outcomes(env).send_failed, 1);
  assert.equal(env.DB._state.meta.get("last_telegram_error"),
               "bot was kicked from the group");
});

await test("a D1 outage does not cost us the message", async () => {
  const env = makeEnv();
  const boom = async () => { throw new Error("D1 down"); };
  env.DB.prepare = () => ({ bind: () => ({ run: boom, all: boom, first: boom }) });
  env.DB.batch = boom;
  await post(env, payload());
  assert.equal(telegram.length, 1, "silence is worse than a duplicate");
});

// ------------------------------------------------------- the safety net
await test("the poll announces a close the webhook never delivered", async () => {
  const env = makeEnv();
  toastOrders = [order()];
  await at(IN_SERVICE, () => poll(env));
  assert.equal(telegram.length, 1);
  assert.match(telegram[0].text, /CLOSED OUT - F3/);
  assert.equal(env.DB._state.meta.get("sent_via_poll"), "1");
});

await test("the poll never double-announces what the webhook already sent", async () => {
  const env = makeEnv();
  const o = order();
  await post(env, { timestamp: new Date().toISOString(), guid: crypto.randomUUID(),
                    details: { order: o } });
  assert.equal(telegram.length, 1);
  toastOrders = [o];
  await at(IN_SERVICE, () => poll(env));
  assert.equal(telegram.length, 1, "one table, one message");
  assert.equal(env.DB._state.notified.get(o.guid), "webhook");
});

await test("the poll stays out of Toast outside venue hours", async () => {
  const env = makeEnv();
  toastOrders = [order()];
  // 15:00 UTC == 10am Chicago, outside the 18-06 window.
  const r = await at(new Date("2026-08-29T15:00:00Z"), () => poll(env));
  assert.match(r.skipped, /outside/);
  assert.equal(toastCalls.length, 0, "no API call at all");
  assert.equal(telegram.length, 0);
});

await test("a missing secret is named, not just 'no credentials'", async () => {
  const env = makeEnv({ TOAST_CLIENT_SECRET: "" });
  const r = await at(IN_SERVICE, () => poll(env));
  assert.match(r.skipped, /TOAST_CLIENT_SECRET/,
               "say WHICH secret is missing - hunting through three cost us an evening");
  assert.equal(toastCalls.length, 0);
  assert.equal(env.DB._state.meta.get("last_poll_skip"), r.skipped);
});

await test("every skip leaves a trace, so a silent cron is distinguishable", async () => {
  const env = makeEnv();
  // Daytime: the poll correctly does nothing - but must still say so.
  await at(new Date("2026-08-29T15:00:00Z"), () => poll(env));
  assert.equal(env.DB._state.meta.get("polls_skipped"), "1");
  assert.match(env.DB._state.meta.get("last_poll_skip"), /outside/);
});

await test("a cron tick is recorded before anything can skip it", async () => {
  const env = makeEnv();
  await at(new Date("2026-08-29T15:00:00Z"), async () => {
    await worker.scheduled({}, env, ctx);
    await settle();
  });
  assert.equal(env.DB._state.meta.get("cron_ticks"), "1",
               "cron_ticks:0 must mean the schedule is not firing, nothing else");
  assert.ok(env.DB._state.meta.get("last_cron_at"));
});

await test("/poll?force=1 runs the poll on demand, ignoring venue hours", async () => {
  const env = makeEnv({ DIAG_TOKEN: "s3cret" });
  toastOrders = [order()];
  const r = await at(new Date("2026-08-29T15:00:00Z"), () => worker.fetch(
    new Request("https://x/poll?token=s3cret&force=1"), env, ctx));
  assert.equal((await r.json()).considered, 1, "daytime, but forced");
  assert.equal(telegram.length, 1);
});

await test("/poll is closed without the right token", async () => {
  const env = makeEnv({ DIAG_TOKEN: "s3cret" });
  assert.equal((await worker.fetch(new Request("https://x/poll"), env, ctx)).status, 404);
  assert.equal((await worker.fetch(
    new Request("https://x/poll?token=wrong"), env, ctx)).status, 404);
});

await test("a failed poll keeps its cursor so nothing is skipped", async () => {
  const env = makeEnv();
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (u, i) => String(u).includes("ordersBulk")
    ? { ok: false, status: 500, text: async () => "boom" } : realFetch(u, i);
  await at(IN_SERVICE, () => poll(env));
  globalThis.fetch = realFetch;
  assert.equal(outcomes(env).poll_failed, 1);
  assert.equal(env.DB._state.meta.get("poll_cursor"), undefined,
               "the cursor must not advance past orders we never read");
});

await test("the poll overlaps its window rather than leaving a gap", async () => {
  const env = makeEnv();
  await at(IN_SERVICE, () => poll(env));
  const first = env.DB._state.meta.get("poll_cursor");
  await at(new Date(IN_SERVICE.getTime() + 60_000), () => poll(env));
  const start = new URL(toastCalls.at(-1)).searchParams.get("modifiedStartDate");
  assert.ok(new Date(start) < new Date(first),
            "each run re-reads a minute either side of the last cursor");
});

// -------------------------------------------------------- the heartbeat
await test("the heartbeat calls out a night with no webhooks", async () => {
  const env = makeEnv();
  await nightlyHeartbeat(env);
  assert.match(telegram[0].text, /NO WEBHOOKS AT ALL/);
});

await test("the heartbeat says when only the poll is working", async () => {
  const env = makeEnv();
  toastOrders = [order()];
  await at(IN_SERVICE, () => poll(env));
  telegram = [];
  await nightlyHeartbeat(env);
  assert.match(telegram[0].text, /1 tables texted \(0 by webhook, 1 by poll\)/);
  assert.match(telegram[0].text, /the webhook is not working/);
});

await test("the heartbeat counts only the night just gone", async () => {
  const env = makeEnv();
  await post(env, payload());
  await nightlyHeartbeat(env);
  assert.match(telegram.at(-1).text, /1 tables texted/);
  telegram = [];
  await nightlyHeartbeat(env);
  assert.match(telegram.at(-1).text, /0 tables texted/,
               "yesterday's numbers must not carry over");
});

await test("/health separates webhook deliveries from poll deliveries", async () => {
  const env = makeEnv();
  await post(env, payload());
  const h = await (await worker.fetch(new Request("https://x/health"), env, ctx)).json();
  assert.equal(h.service, "lobby-closeout-notify");
  assert.equal(h.webhooksReceived, 1);
  assert.equal(h.sentViaWebhook, 1);
  assert.equal(h.sentViaPoll, 0);
  assert.equal(h.pollEnabled, true);
  assert.deepEqual(h.missingSecrets, []);
  assert.equal(h.cronTicks, 0, "no cron has fired in this test");
});

await test("/diag is closed unless a token is configured and given", async () => {
  const env = makeEnv();
  await post(env, payload());
  assert.equal((await worker.fetch(new Request("https://x/diag"), env, ctx)).status, 404);
  env.DIAG_TOKEN = "s3cret";
  assert.equal((await worker.fetch(new Request("https://x/diag"), env, ctx)).status, 404);
  const ok = await worker.fetch(new Request("https://x/diag?token=s3cret&n=5"), env, ctx);
  assert.equal((await ok.json()).decisions[0].outcome, "sent");
});

// -------------------------------------------------------------- report
let failed = 0;
for (const [ok, name] of results) {
  console.log(`${ok ? "  ok  " : "  FAIL"}  ${name}`);
  if (!ok) failed++;
}
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);

/**
 * Tests for worker.js. No dependencies, no wrangler, no network:
 *
 *   node worker/test_worker.mjs
 *
 * D1 and fetch are stubbed, so the real handler runs end to end - including
 * the paths that only ever fail in production: a signature that does not
 * verify, an order with no table on it, a Telegram group that has migrated,
 * and DRY_RUN being left on.
 */
import assert from "node:assert";
import worker, { nightlyCloseoutHeartbeat } from "./src/worker.js";
import { TABLES } from "./src/tables.js";

const F3 = Object.entries(TABLES).find(([, n]) => n === "F3")[0];
const SECRET = "test-secret";

// ------------------------------------------------------------- D1 stub
function makeDB() {
  const state = { seen: new Set(), notified: new Set(), meta: new Map(),
                  decisions: [], nextId: 1 };
  const exec = (sql, args) => {
    if (sql.includes("INTO seen_event")) {
      const dup = state.seen.has(args[0]);
      state.seen.add(args[0]);
      return { meta: { changes: dup ? 0 : 1 } };
    }
    if (sql.includes("INTO notified")) {
      const dup = state.notified.has(args[0]);
      state.notified.add(args[0]);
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
    if (sql.includes("SELECT k, v FROM meta")) {
      return { results: [...state.meta].map(([k, v]) => ({ k, v })) };
    }
    if (sql.includes("WHERE k = 'chat_id'")) {
      const v = state.meta.get("chat_id");
      return v === undefined ? null : { v };
    }
    if (sql.includes("FROM decisions")) {
      return { results: [...state.decisions].reverse().slice(0, args[0] ?? 50) };
    }
    if (sql.includes("DELETE FROM decisions")) return { meta: { changes: 0 } };
    // Tables owned by the spend page / decline alerter. They ride the same
    // webhook feed; an empty answer keeps them inert during these tests.
    if (/\b(decline|table_minimum|min_alert|toast_token|lookup_cache|staff_role|staff_night|spend_cache)\b/
          .test(sql)) {
      return { meta: { changes: 0 }, results: [] };
    }
    throw new Error("unstubbed SQL: " + sql);
  };
  const db = {
    _state: state,
    prepare(sql) {
      const stmt = {
        sql, args: [],
        bind(...a) { stmt.args = a; return stmt; },
        run: async () => exec(sql, stmt.args),
        all: async () => exec(sql, stmt.args),
        first: async () => exec(sql, stmt.args),
      };
      return stmt;
    },
    batch: async (stmts) => Promise.all(stmts.map((s) => s.run())),
  };
  return db;
}

// ---------------------------------------------------------- fetch stub
let telegram = [];
let telegramReply = () => ({ ok: true });
globalThis.fetch = async (url, init) => {
  const body = JSON.parse(init.body);
  telegram.push({ url, chat: body.chat_id, text: body.text });
  const reply = telegramReply(telegram.length, body);
  return { json: async () => reply };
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

function payload({ table = F3, status = "CLOSED", orderGuid, eventGuid,
                   checks, tabName = "F3 Spencer" } = {}) {
  return {
    timestamp: new Date().toISOString(),
    eventCategory: "order_updated",
    eventType: "order_updated",
    guid: eventGuid ?? crypto.randomUUID(),
    details: {
      restaurantGuid: "rx",
      order: {
        guid: orderGuid ?? crypto.randomUUID(),
        voided: false, deleted: false,
        table: table === null ? null : { guid: table, entityType: "Table" },
        checks: checks ?? [{
          guid: crypto.randomUUID(), voided: false, deleted: false,
          paymentStatus: status, tabName, totalAmount: 2400,
          payments: [{ type: "CREDIT", tipAmount: 480 }],
        }],
      },
    },
  };
}

function makeEnv(over = {}) {
  return { DB: makeDB(), TOAST_WEBHOOK_SECRET: SECRET, DRY_RUN: "0",
           SIG_ENFORCE: "1", NIGHTLY_SUMMARY: "1",
           TELEGRAM_BOT_TOKEN: "tok", TELEGRAM_CHAT_ID: "-5382805662",
           // TELEGRAM_DECLINES_CHAT_ID deliberately unset: declines.js then
           // stays quiet, so every captured message is a close-out.
           ...over };
}

const tasks = [];
const ctx = { waitUntil: (p) => tasks.push(p) };
const settle = async () => { await Promise.all(tasks.splice(0)); };

async function post(env, msg, { scheme = "body+timestamp" } = {}) {
  const raw = JSON.stringify(msg);
  let sig = "";
  if (scheme === "body+timestamp") sig = await sign(SECRET, raw + msg.timestamp);
  else if (scheme === "body") sig = await sign(SECRET, raw);
  else sig = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
  const res = await worker.fetch(
    new Request("https://x/toast/orders", {
      method: "POST", body: raw, headers: { "Toast-Signature": sig } }),
    env, ctx);
  await settle();
  return res;
}

const outcomes = (env) => Object.fromEntries(
  [...env.DB._state.meta].filter(([k]) => k.startsWith("outcome_"))
    .map(([k, v]) => [k.slice(8), Number(v)]));

// --------------------------------------------------------------- tests
const results = [];
async function test(name, fn) {
  telegram = [];
  telegramReply = () => ({ ok: true });
  try {
    await fn();
    results.push([true, name]);
  } catch (e) {
    results.push([false, `${name}\n      ${e.message}`]);
  }
}

await test("a closed bottle table texts the group", async () => {
  const env = makeEnv();
  assert.equal((await post(env, payload())).status, 200);
  assert.equal(telegram.length, 1);
  assert.match(telegram[0].text, /^CLOSED OUT - F3\nSpencer\n\$2,880\.00 /);
  assert.equal(outcomes(env).sent, 1);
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
  assert.equal(telegram.length, 1, "unverified webhook should still be handled");
  assert.equal(outcomes(env).bad_signature, 1, "and still flagged");
});

await test("a webhook with no event guid is still processed", async () => {
  const env = makeEnv();
  const msg = payload();
  delete msg.guid;
  await post(env, msg);
  assert.equal(telegram.length, 1, "a missing event guid must not drop the close");
});

await test("Toast's retry of the same event is ignored", async () => {
  const env = makeEnv();
  const msg = payload();
  await post(env, msg);
  await post(env, msg);
  assert.equal(telegram.length, 1);
  assert.equal(outcomes(env).duplicate_event, 1);
});

await test("a reopened-and-reclosed order does not text twice", async () => {
  const env = makeEnv();
  const order = crypto.randomUUID();
  await post(env, payload({ orderGuid: order }));
  await post(env, payload({ orderGuid: order }));
  assert.equal(telegram.length, 1);
  assert.equal(outcomes(env).already_notified, 1);
});

await test("a still-open check stays silent, with the statuses logged", async () => {
  const env = makeEnv();
  await post(env, payload({ status: "OPEN" }));
  assert.equal(telegram.length, 0);
  assert.equal(outcomes(env).still_open, 1);
  assert.equal(env.DB._state.decisions.at(-1).detail, "OPEN");
});

await test("PAID (card run, tip not adjusted) fires and says so", async () => {
  const env = makeEnv();
  await post(env, payload({ status: "PAID" }));
  assert.match(telegram[0].text, /\(tip not final yet\)/);
});

await test("a bar order is filtered as other_table, not as no_table", async () => {
  const env = makeEnv();
  await post(env, payload({ table: "97498c69-0000-0000-0000-000000000000" }));
  assert.equal(telegram.length, 0);
  assert.equal(outcomes(env).other_table, 1);
  assert.equal(outcomes(env).no_table, undefined);
});

await test("an order with table=null is counted separately", async () => {
  const env = makeEnv();
  await post(env, payload({ table: null }));
  assert.equal(outcomes(env).no_table, 1, "this is a config problem, not a bar tab");
  assert.equal(env.DB._state.decisions.at(-1).detail, "table=null");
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
    ? { ok: false, description: "group upgraded",
        parameters: { migrate_to_chat_id: -1005382805662 } }
    : { ok: true };
  await post(env, payload());
  assert.equal(telegram.length, 2);
  assert.equal(telegram[1].chat, -1005382805662);
  assert.equal(env.DB._state.meta.get("chat_id"), "-1005382805662");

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
  env.DB.prepare = () => ({
    bind: () => ({ run: async () => { throw new Error("D1 down"); },
                   all: async () => { throw new Error("D1 down"); },
                   first: async () => { throw new Error("D1 down"); } }),
  });
  env.DB.batch = async () => { throw new Error("D1 down"); };
  await post(env, payload());
  assert.equal(telegram.length, 1, "silence is worse than a duplicate");
});

await test("/health reports what has actually been seen", async () => {
  const env = makeEnv();
  await post(env, payload());
  const h = await (await worker.fetch(
    new Request("https://x/health"), env, ctx)).json();
  assert.equal(h.webhooksReceived, 1);
  assert.equal(h.dryRun, false);
  assert.equal(h.outcomes.sent, 1);
  assert.ok(h.lastWebhookAt && h.lastSentAt);
});

await test("/diag is closed unless a token is configured and given", async () => {
  const env = makeEnv();
  await post(env, payload());
  assert.equal((await worker.fetch(new Request("https://x/diag"), env, ctx)).status,
               404, "no DIAG_TOKEN means no endpoint");

  env.DIAG_TOKEN = "s3cret";
  assert.equal((await worker.fetch(new Request("https://x/diag"), env, ctx)).status,
               404, "wrong token means no endpoint");
  const ok = await worker.fetch(
    new Request("https://x/diag?token=s3cret&n=5"), env, ctx);
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).decisions[0].outcome, "sent");
});

await test("the nightly heartbeat calls out a night with no webhooks", async () => {
  const env = makeEnv();
  await nightlyCloseoutHeartbeat(env);
  assert.equal(telegram.length, 1);
  assert.match(telegram[0].text, /NO WEBHOOKS AT ALL/);
});

await test("the nightly heartbeat counts only the night just gone", async () => {
  const env = makeEnv();
  await post(env, payload());
  await nightlyCloseoutHeartbeat(env);
  assert.match(telegram.at(-1).text, /1 Toast webhooks, 1 tables texted/);

  telegram = [];
  await nightlyCloseoutHeartbeat(env);
  assert.match(telegram.at(-1).text, /0 Toast webhooks, 0 tables texted/,
               "yesterday's numbers must not carry over");
});

// -------------------------------------------------------------- report
let failed = 0;
for (const [ok, name] of results) {
  console.log(`${ok ? "  ok  " : "  FAIL"}  ${name}`);
  if (!ok) failed++;
}
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);

# lobby-closeout-notifier

Toast integrations for The Lobby Social Bar in Austin, a venue I co-own. The
main one is a live table spend page that managers use during service. It runs
in production on Cloudflare Workers.

## The problem

Bottle-service tables carry a spending minimum, and managers need to know
during the night which tables are close to it, which are over, and who is
serving them. Toast's own UI cannot show spend by table while service is
running. The figures exist in Toast, but order by order rather than by table.

The write-up covering this and the venue's other integrations is in
[venue-integration](https://github.com/gharvey135/venue-integration#running-in-production-at-the-lobby).

## What is in this repo

| Folder | What it is | Status |
|---|---|---|
| `worker/` | The live table spend page (Cloudflare Worker `lobby-closeout`). Pulls the night's orders from the Toast API and shows each table's subtotal, server, open checks and items. Also holds a nightly cron for spend and card-decline summaries. | **Live.** Used by managers during service. |
| `notifier/` | A separate Worker (`lobby-closeout-notify`) that posts to a Telegram group when a bottle-service table finishes paying. Webhook plus a once-a-minute poll as a safety net, settled through one table so each close is announced once. | Built and tested (24 tests). Not yet proven on a real shift as of its last status log; see [`STATE.md`](STATE.md). |
| `reports/` | A weekend minimums report: which tables spent under the minimum on Friday and Saturday, and who had them. Uses the same aggregation code as the live page. | Run by hand. |
| `sample/` | A frozen one-night copy of the spend page, built with the same `renderHTML()` the Worker serves. | Public, see below. |

Python files, `Dockerfile` and `fly.toml` at the repo root are earlier
experiments and the first Python version of the notifier;
`toast_config_map.py` and `build_mapping.py` are still used to regenerate the
shared `table_mapping.json`.

## See it

The live page is protected by an access key held as a Worker secret
(`MINS_TOKEN`). Requests without the key get `401`.

A public one-night sample, Saturday October 31, 2026, with guest and staff
names removed, is at
**https://georgia-sa-portfolio.vercel.app/samples/lobby-table-spend**.

It is built from `sample/2026-10-31.json` by `sample/build_sample.mjs`, which
calls the Worker's own `renderHTML()`. The sample has no auto-refresh and no
date navigation, so it cannot reach the live service. To rebuild it (Node.js only,
no install, no network):

```
git clone https://github.com/gharvey135/lobby-closeout-notifier
cd lobby-closeout-notifier
node sample/build_sample.mjs     # writes sample/table-spend-sample.html
```

## How the spend page works

Details are in [`SETUP-LIVE-SPEND.md`](SETUP-LIVE-SPEND.md). In short:

- Subtotals are Toast's `check.amount`, so every row ties to Toast Web. The
  setup doc records a check against all 1,006 orders on 2026-08-29.
- It works out the business date itself (the night rolls over at 4am) and
  refreshes every 60 seconds from a 60-second snapshot.
- A table that is resold in one night shows as separate seatings, never
  combined. Split bills are summed into one seating and labelled.
- Open checks are marked, because their total can still grow.
- Voided and deleted orders and checks, and denied or voided payments, are
  excluded.
- Servers who work tables that are not their own are inferred as the "float"
  from Toast data, with a manual override per night in D1.

## Run the tests

The notifier has a test suite with no dependencies: D1 and `fetch` are stubbed,
so the real handlers run end to end, including bad signatures, orders with no
table, a Telegram group that has migrated, a D1 outage, and the webhook and
poll both seeing the same close.

```
cd notifier
node test_worker.mjs     # 24/24 passed
```

## Limits

- **`worker/` has no automated tests.** The spend page was checked by hand
  against Toast Web (see `SETUP-LIVE-SPEND.md`, "Accuracy"). Rebuilding the
  sample exercises `renderHTML()` but checks nothing.
- **There is no offline mode for the live page.** Running `worker/` needs Toast
  API credentials and a Cloudflare account with the D1 database and secrets.
  The only thing that runs without them is the sample build.
- **The notifier is not proven on a real shift.** Its last status log
  ([`STATE.md`](STATE.md), 2026-09-02) says so, and gives the steps to check it.
- **Toast data has gaps.** A bottle rung with no table cannot be credited to a
  table, and Toast records no employee on line items, so the float is inferred
  from who opens checks and takes payments. Both are described in
  `SETUP-LIVE-SPEND.md`.
- **Deploying `worker/` needs a flag.** `DRY_RUN` is `"1"` in
  `worker/wrangler.toml`; deploy with `npx wrangler deploy --var DRY_RUN:0` or
  its Telegram summaries go quiet. The notifier defaults to sending, on purpose.
- **Secrets live outside the repo**, in Cloudflare Worker secrets and, for the
  local scripts, in `~/.toast-tablelist/` on the venue's machine. None are
  committed.

## Docs

- [`SETUP-LIVE-SPEND.md`](SETUP-LIVE-SPEND.md): spend page setup, use, accuracy and limits.
- [`notifier/README.md`](notifier/README.md): how the notifier works and how to deploy it.
- [`STATE.md`](STATE.md): the notifier's status log and debugging history.
- [`reports/README.md`](reports/README.md): the weekend minimums report.

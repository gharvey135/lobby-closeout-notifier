> Note (2026-12-16): this is a historical status log for the Telegram close-out notifier (`notifier/`) only. It is not the status of the table spend page. See [README.md](README.md).

# Lobby close-out notifier — current state

Last updated: 2026-09-02

Texts the Telegram group when a bottle-service table finishes paying in Toast.

---

## Two separate services in this repo

They share a git repo and one read-only config file. Nothing else. Different
Cloudflare Workers, different D1 databases, different secrets, different
deploys — so a deploy of one can never affect the other.

| | Close-out notifier | Table spend |
|---|---|---|
| What | texts the group when a table pays | live spend page, minimums, decline alerts |
| Worker | `lobby-closeout-notify` | `lobby-closeout` |
| D1 | `lobby-notify` | `lobby-closeout` |
| Deploy from | `notifier/` | `worker/` |
| Docs | `notifier/README.md` | `SETUP-LIVE-SPEND.md` |

Shared, read-only: `table_mapping.json` — the 14 bottle-table GUIDs, built by
`toast_config_map.py` + `build_mapping.py`. Both services read it; neither
writes it.

**The rest of this file is the notifier.** For the spend page, see
`SETUP-LIVE-SPEND.md` — nothing here changes it.

---

## Status: rebuilt as its own service, not yet proven on a real shift

The notifier used to live inside the `lobby-closeout` worker alongside the
spend page. It now stands alone.

Three shifts — Thu 27, Fri 28, Sat 29 August — produced no messages, and the
old build could not say why. It logged nothing for the ~99% of webhooks it
discarded, so "Toast never called us", "the signature was rejected", "no bottle
table closed" and "Telegram refused the message" were the same silence from
outside. The cause is still unconfirmed; what changed is that it can no longer
hide, and that the service no longer depends on the webhook arriving at all.

**First thing to run:** `cd notifier && python3 check_live.py`. No Cloudflare
login needed; it names the cause in plain words.

## How a close becomes a message

Two ways in, one message out.

- **Webhook — instant.** Toast POSTs `order_updated`; the message goes the
  moment every non-voided check on a watched table leaves `OPEN`. That is at
  payment, not at tip.
- **Poll — the safety net, within a minute.** Once a minute during service the
  worker asks Toast for orders modified since it last looked. This is Toast's
  own guidance for every webhook they publish: *"All Toast webhooks have a
  fallback API. Your integration should periodically query the fallback API in
  case you miss a webhook."*

Both settle through the same `notified` row, so a table is announced exactly
once — and `via` records which path won, so `/health` shows whether the webhook
is genuinely working.

This matters for a practical reason: Toast webhook subscriptions are created by
**their Integrations team**, one endpoint per event category. Pointing one at
the new notifier is a request you make and wait on. The poll needs nobody's
permission, so the group gets its messages from the first deploy.

## Why the weekend was silent

Still unproven — it has to be read off the live service. `check_live.py` names
it. What has been ruled out with evidence:

- The worker was up and answering (`/health` 200) and **not** in dry run.
- The webhook secret was set and enforcing (a bad signature got a 401).
- Telegram delivery worked — 5 test messages reached the group.
- The filter works — 108 fires across 5,933 real orders, zero false positives.
- Toast production API credentials are correct: the spend page pulls live
  orders from `ws-api.toasttab.com` for this venue every day.

What is left is the Toast → worker link, which had never once been observed
working. Either Toast was not delivering, or the worker was rejecting. The new
build tells them apart in one shift — and delivers messages either way.

One sharp test costing nothing: **has the declines group had a single alert
since 1 Sep?** `declines.js` rides the same webhook feed. If it has, webhooks
are arriving. If it has not and there were declines, they are not.

## What the rebuild changed

- Its own worker, D1 and secrets. `wrangler deploy` from `notifier/` cannot
  touch the spend project.
- The poll safety net, so a broken webhook subscription is no longer a silent
  night.
- `DRY_RUN` defaults to `"0"` in committed config. The old worker defaulted to
  `"1"` and expected `--var DRY_RUN:0` on every deploy — so a plain
  `wrangler deploy` silently stopped the messages.
- Every webhook is counted with the reason it stopped. `/health` reports the
  counters; `/diag?token=…` the last 500 decisions, token-gated because the
  tail carries guest names and totals.
- `no_table` (order arrived with `table: null`) counted apart from
  `other_table` (the bar) — the first is a config problem, the second normal.
- A nightly heartbeat at 5am venue time: how many webhooks arrived, how many
  tables were texted, and by which path. Zero says so out loud.
- Signature verification accepts Toast's documented `body + timestamp` scheme
  and a body-only one, recording which was used. `send_test.py` signed the same
  way the worker verified, so a mismatch was untestable; `--sig` and
  `--no-table` now reproduce the failure modes on purpose.
- A missing event GUID no longer drops the webhook; a D1 error no longer
  swallows the message.

## Verification done

- **Unit tests:** `cd notifier && npm test` — 24 cases, no dependencies, no
  network. Covers bad signatures, `table: null`, supergroup migration, Telegram
  refusal, D1 outage, DRY_RUN, duplicate events, the poll finding what the
  webhook missed, the poll *not* double-announcing, the venue-hours window, a
  failed poll keeping its cursor, and the heartbeat.
- **Backtest:** 5,933 real Toast orders replayed — 108 would have texted, zero
  non-bottle leaks, all 14 tables. `python3 backtest.py 8`. Note it reads the
  Orders API, so it proves the filter and nothing about webhook transport.
- **Still not proven:** a real Toast webhook has never been observed being
  accepted. The next shift settles it, and the poll covers it meanwhile.

## Next steps

1. **Deploy the notifier** — `notifier/README.md`, "First deploy". It needs a
   new D1 database and its own secrets. Ten minutes.
2. **Ask Toast** to point an `order_updated` subscription at
   `https://lobby-closeout-notify.<subdomain>.workers.dev/toast/orders`. Until
   they do, the poll carries the service.
3. **Turn off the old close-out path.** Once the notifier is live, the
   `handleCloseout` call in `worker/src/worker.js` is a second sender for the
   same event and will duplicate messages if the old worker ever receives a
   webhook. One line, but it is a change to the spend project, so it is left
   for you to make deliberately.
4. **Rotate the Telegram bot token** — it was shared in a chat transcript.
   @BotFather → `/revoke`, then set it on **both** workers.

## File guide — notifier

| File | |
|---|---|
| `notifier/src/worker.js` | the service |
| `notifier/src/toast.js` | Toast API client, poll only; never writes to Toast |
| `notifier/src/tables.js` | generated from `table_mapping.json` — do not hand-edit |
| `notifier/test_worker.mjs` | `npm test` — 24 cases, stubs D1 and fetch |
| `notifier/check_live.py` | asks the live `/health` and `/diag` what it has seen |
| `notifier/send_test.py` | fires synthetic Toast webhooks at local or live |
| `notifier/README.md` | deploy and operations |
| `backtest.py` | replays real order history through the filter |
| `notify_service.py` | original Python version; reference implementation |

Shared tooling at the repo root: `toast_config_map.py`, `build_mapping.py`
(build the table map), `probe_orders.py`, `telegram_setup.py`.
Dropped scope: `coverage.py`, `coverage2.py`, `match_test.py`, `twilio_test.py`,
`Dockerfile`, `fly.toml`.

## Secrets

Never in this repo. Local copies in `~/.toast-tablelist/` (mode 600); the live
copies are Cloudflare secrets, set per worker. The notifier and the spend
worker hold **separate** copies — rotating one does not rotate the other.

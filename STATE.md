# Lobby Closeout Notifier — current state

Last updated: 2026-09-02

Texts the Telegram group when a bottle-service table finishes paying in Toast.

**Runbook (human-readable):** https://claude.ai/code/artifact/2a0be573-3eef-4804-9826-b96b18d41dd6

---

> **This branch now contains `master`.** The close-out notifier shares one
> Cloudflare Worker with the live table-spend page, the minimums alerts and
> the decline alerter (`worker/src/spend.js`, `minimums.js`, `declines.js`).
> They are all `lobby-closeout`. Deploying anything that is not merged with
> `master` deletes the others. See `SETUP-LIVE-SPEND.md` for the spend side.

## Status: LIVE, but the first real shift produced nothing

The weekend of 2026-08-29 was the first shift with real Toast traffic and **no
messages arrived**. The old build could not say why: it logged nothing for the
~99% of webhooks it discards, so "Toast never called us", "the signature was
rejected", "no bottle table closed" and "Telegram refused the message" were all
the same silence from outside. That is fixed - see
[Why the weekend was silent](#why-the-weekend-was-silent) below - but the
actual cause still has to be read off the live service.

**Do this first:** `python3 check_live.py`. It needs no Cloudflare login and
prints the diagnosis in plain words.

Running on Cloudflare. **Does not depend on this laptop.** You can close
everything, wipe this folder, and it keeps working — the code here is only
needed to *change* it.

| | |
|---|---|
| Webhook URL | `https://lobby-closeout.plain-wood-cd17.workers.dev/toast/orders` |
| Health check | `https://lobby-closeout.plain-wood-cd17.workers.dev/health` |
| Mode | `DRY_RUN=0` in `wrangler.toml` — messages are being sent |
| Diagnostics | `/health` (public counters), `/diag?token=…` (decision tail) |
| Nightly heartbeat | one line to the group at 5am venue time |
| Toast subscription | `order_updated`, credentials "Lobby Integrations", **active** |
| Telegram group | `-5382805662` ("Georgia & Lobby Table Closeouts") |
| Cloudflare account | `e81edba70d82fb6dcce53ee968c7b01f` |
| Worker / D1 name | `lobby-closeout` |
| Cost | $0 (~1% of free tier) |
| Venue timezone | America/Chicago |

## What it does

1. Toast POSTs `order_updated` on **every** order change (~5,900 orders / 3 weeks).
2. Worker verifies the `Toast-Signature` HMAC and returns 200 immediately.
3. Keeps only orders whose `table.guid` is one of the 14 bottle-service tables.
4. Fires when **every** non-voided check has `paymentStatus != "OPEN"`.
5. Deduplicates on event GUID (Toast retries) and order GUID (reopened checks), in D1.
6. Posts one message to the Telegram group.
7. Counts every webhook and the reason it stopped, and posts a one-line
   heartbeat to the group after close so a silent night is never ambiguous.

Tables watched: DJ1–DJ6, F1–F6, S1, S2.
Deliberately excluded: `dance` (dance floor), `DJ` (retired duplicate of DJ4).

## Why the weekend was silent

The cause is in the live deployment, not in the filter, and it has to be read
off the service. `python3 check_live.py` names it directly. The four
possibilities, and what each looks like:

| `/health` says | Cause | Fix |
|---|---|---|
| `webhooksReceived: 0` | Toast never called. Subscription inactive, wrong URL, or the change was never **published** in Toast Web. | Re-check the subscription. Nothing here is broken. |
| `outcomes.bad_signature > 0` | `TOAST_WEBHOOK_SECRET` does not match the subscription's key. | `npx wrangler secret put TOAST_WEBHOOK_SECRET` |
| `dryRun: true` | `DRY_RUN` was `"1"`. This was the old default in `wrangler.toml`, and the comment there told you to override it per-deploy — so **any plain `npx wrangler deploy` silently turned messaging off**, for close-outs, decline alerts and the spend recap alike. | Already fixed: `DRY_RUN = "0"` is now the committed default. |
| `outcomes.send_failed > 0` | Telegram refused. Most likely the group became a supergroup when colleagues were added, which changes the chat id. | Now self-heals: the new id is stored in D1 and reused. `lastTelegramError` says otherwise. |

If it is none of those, `outcomes` shows where each webhook stopped —
`other_table`, `no_table`, `still_open`, `already_notified`. `no_table` (the
order arrived with `table: null`) is deliberately counted apart from
`other_table` (the bar): the first is a floor-plan or staff-workflow problem,
the second is normal.

The weekend's Cloudflare logs are retained, but they predate this logging, so
they will only show what the old build printed — which is close to nothing.
The fastest read is the **next shift**, with the new build deployed.

## What changed after the outage

- `DRY_RUN = "0"` is the committed default. Going quiet is now an edit in git,
  not a flag you have to remember on every deploy. This affects every sender
  in the worker — close-outs, decline alerts, minimums and the spend recap —
  all four of which honour `DRY_RUN`.
- Every webhook is counted in D1 with the reason it stopped; `/health` exposes
  the counters, `/diag?token=…` the last 500 decisions (token-gated, because
  the tail carries guest names and totals).
- A nightly heartbeat posts one line to the group after close: how many Toast
  webhooks arrived and how many tables were texted. **Zero webhooks now says so
  out loud** instead of looking like a quiet night.
- The signature check accepts Toast's documented `body + timestamp` scheme and
  a body-only one, and records which was used (`signature_scheme` in
  `/health`). `send_test.py` signs the same way we verify, so it could never
  have caught a mismatch. Once a real shift confirms the scheme, delete the
  loser from `verifySignature`.
- `SIG_ENFORCE=0` processes unverified webhooks (still logged, still counted)
  so a wrong secret costs a log line instead of a whole night.
- A missing event GUID no longer drops the webhook — the order-GUID dedupe
  still prevents a second message.
- D1 failures can no longer swallow a message: if the dedupe or chat-id lookup
  errors, it sends anyway. A rare duplicate beats a missed close.

## Verification done

- **Unit tests:** `cd worker && npm test` — 19 cases, no dependencies, no
  network. Covers the paths that only fail in production: bad signature,
  `table: null`, supergroup migration, Telegram refusal, D1 outage, DRY_RUN,
  duplicate events, and the nightly heartbeat. (`worker/test_worker.mjs`)
- **Backtest:** 5,933 real Toast orders replayed. 108 would have texted.
  **Zero** non-bottle-service leaks. All 14 tables fired. (`backtest.py`)
  Note this reads the **Orders API**, so it proves the filter and nothing about
  the webhook transport — which is exactly where the weekend failed.
- **Live tests:** 5 synthetic closes delivered to Telegram in production.
- Bar orders, still-OPEN orders, retries, and bad signatures all correctly rejected.
- **Still not proven:** a real Toast webhook has never been observed being
  accepted. That is the one remaining unknown, and the next shift settles it.

## Known behaviour worth remembering

- **Fires at payment, not at tip.** A check sits at `PAID` once the card is run
  and only reaches `CLOSED` after the tip is entered. We fire on "no longer
  OPEN" so cash/no-tip tables aren't delayed to Toast's ~4am batch. The message
  says "(tip not final yet)" when the total may still grow.
- **Toast config changes need a PUBLISH** before they reach the API. This is the
  single most common reason an update appears not to work.
- **~30% of bottle tables are walk-ups** with no Tablelist reservation
  (irrelevant now — see Dropped scope).

## Next steps when you return

1. **Deploy this build before the next shift**, and apply the new tables:
   ```bash
   cd worker
   npx wrangler d1 execute lobby-closeout --remote --file schema.sql
   # /diag falls back to the MINS_TOKEN you already have, so this is optional:
   # npx wrangler secret put DIAG_TOKEN
   npx wrangler deploy                     # DRY_RUN=0 is the default now
   # /tables, /float, /mins and the decline alerts are unchanged by this.
   curl https://lobby-closeout.plain-wood-cd17.workers.dev/health
   ```
2. **The morning after** — `python3 check_live.py --diag`. That answers why the
   weekend was silent. `npx wrangler tail` still works for watching live.
3. **Rotate the Telegram bot token** — it was shared in a chat transcript.
   @BotFather → `/revoke` → then `npx wrangler secret put TELEGRAM_BOT_TOKEN`.
   Also worth rotating: Toast webhook secret, Toast client secret.
   The Tablelist key is unused — just delete it.
4. **Add colleagues to the Telegram group.** Nothing to reconfigure — adding
   people upgrades the group to a supergroup and changes the chat id, but the
   Worker now stores the new id in D1 and keeps using it. `python3
   telegram_setup.py` still confirms it, and `/health` reports the id in use.

## Common commands

```bash
# watch a shift live
cd ~/toast-tablelist/worker && npx wrangler tail

# is it alive, and what has it actually seen? (no Cloudflare login needed)
python3 check_live.py
DIAG_TOKEN=... python3 check_live.py --diag

# unit tests
cd worker && npm test

# stop / start messaging: edit DRY_RUN in worker/wrangler.toml, then deploy.
# Do NOT use `--var DRY_RUN:0` — that is what made a plain deploy go silent.
npx wrangler deploy

# after a Toast floor-plan change (PUBLISH in Toast Web first!)
cd ~/toast-tablelist
python3 toast_config_map.py && python3 build_mapping.py
cd worker && python3 gen_tables.py && npx wrangler deploy

# re-run the backtest against real orders
cd ~/toast-tablelist && source ~/.toast-tablelist/env && python3 backtest.py 21

# what has been notified
cd worker && npx wrangler d1 execute lobby-closeout --remote \
  --command "SELECT * FROM notified ORDER BY at DESC LIMIT 20"
```

Most scripts need `source ~/.toast-tablelist/env` first.

## Secrets — where they live

**Never in this repo.** All in `~/.toast-tablelist/` (mode 600):

| File | Used by |
|---|---|
| `env` | host, client id, restaurant GUID, Telegram chat id (not secret, just config) |
| `client_secret` | local Python scripts only |
| `toast_webhook_secret` | also stored as a Cloudflare secret |
| `telegram_bot_token` | also stored as a Cloudflare secret |
| `twilio_env` | unused — Twilio was abandoned |
| `tablelist_api_key` | unused — see Dropped scope |

Cloudflare holds its own copies: `TOAST_WEBHOOK_SECRET`, `TELEGRAM_BOT_TOKEN`,
`TELEGRAM_CHAT_ID`. Update with `npx wrangler secret put NAME`.

⚠️ `~/.toast-tablelist/` is **not** backed up by this git repo. If the laptop
dies, the running service is unaffected, but you'd re-fetch these from Toast
Web / BotFather to make changes.

## File guide

| File | Purpose |
|---|---|
| `worker/src/worker.js` | **The live service.** Everything else is tooling |
| `worker/src/tables.js` | Generated table list — do not hand-edit |
| `worker/wrangler.toml` | Cloudflare config, D1 binding, cron, log retention |
| `worker/test_worker.mjs` | `npm test` — 19 cases, stubs D1 and fetch |
| `worker/src/spend.js` | Live table-spend page. Separate project, same worker |
| `worker/src/minimums.js` | Table-minimum alerts. Separate project, same worker |
| `worker/src/declines.js` | Declined-payment alerts, own Telegram group |
| `check_live.py` | Asks the live `/health` and `/diag` what it has seen |
| `toast_config_map.py` | Pulls revenue centres / service areas / tables from Toast |
| `build_mapping.py` | Builds the 14-table list; **fails loudly** if ambiguous |
| `worker/gen_tables.py` | Copies the mapping into the Worker |
| `backtest.py` | Replays real order history through the filter |
| `probe_orders.py` | Reconnaissance on how the venue actually rings orders |
| `send_test.py` | Fires synthetic Toast webhooks at local or live (`--sig`, `--no-table` reproduce the failure modes) |
| `notify_service.py` | Original Python version. Superseded by the Worker; kept as a reference implementation and for local testing |

## Dropped scope

**Tablelist sync** was explored and abandoned. Goal was pushing spend to
Tablelist reservations via `POST /admission-groups/bulk-pos-tickets`.

Findings, if it's ever revisited:
- `posCode` is a per-reservation booking code (`7XEAF`), **not** a table name —
  so the join must go via `admissionGroupId`, matched on table + date.
- Match rate reached **80%** using global assignment across a night
  (`coverage2.py`). The blocker is that Toast `tabName` is empty on 75% of
  orders; consistent tab naming would push it past 95%.
- Toast S1/S2 map to Tablelist P1/P2. P3–P6 have no Toast equivalent.
- Scripts kept: `match_test.py`, `coverage.py`, `coverage2.py`.

**Twilio SMS** was abandoned in favour of Telegram — US A2P 10DLC registration
requires a paid account and several days. `twilio_test.py` and the `twilio`
backend in `notify_service.py` remain if it's ever wanted.

**Fly.io** — `Dockerfile` and `fly.toml` are leftovers from before Cloudflare
was chosen. Harmless; delete if they're confusing.

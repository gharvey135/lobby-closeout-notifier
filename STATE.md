# Lobby Closeout Notifier — current state

Last updated: 2026-08-25

Texts the Telegram group when a bottle-service table finishes paying in Toast.

**Runbook (human-readable):** https://claude.ai/code/artifact/2a0be573-3eef-4804-9826-b96b18d41dd6

---

## Status: LIVE

Running on Cloudflare. **Does not depend on this laptop.** You can close
everything, wipe this folder, and it keeps working — the code here is only
needed to *change* it.

| | |
|---|---|
| Webhook URL | `https://lobby-closeout.plain-wood-cd17.workers.dev/toast/orders` |
| Health check | `https://lobby-closeout.plain-wood-cd17.workers.dev/health` |
| Mode | `DRY_RUN=0` — messages are being sent |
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

Tables watched: DJ1–DJ6, F1–F6, S1, S2.
Deliberately excluded: `dance` (dance floor), `DJ` (retired duplicate of DJ4).

## Verification done

- **Backtest:** 5,933 real Toast orders replayed. 108 would have texted.
  **Zero** non-bottle-service leaks. All 14 tables fired. (`backtest.py`)
- **Live tests:** 5 synthetic closes delivered to Telegram in production.
- Bar orders, still-OPEN orders, retries, and bad signatures all correctly rejected.
- **Not yet proven:** real Toast traffic has never hit the endpoint (venue was
  closed). First real shift is the last unknown.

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

1. **After the next shift** — pull the logs and compare against actual closes:
   `cd worker && npx wrangler tail`  (live), or the Cloudflare dashboard
   (retention is enabled, so past shifts are reviewable).
2. **Rotate the Telegram bot token** — it was shared in a chat transcript.
   @BotFather → `/revoke` → then `npx wrangler secret put TELEGRAM_BOT_TOKEN`.
   Also worth rotating: Toast webhook secret, Toast client secret.
   The Tablelist key is unused — just delete it.
3. **Add colleagues to the Telegram group.** Nothing to reconfigure. Afterwards
   run `python3 telegram_setup.py` to confirm the chat ID didn't change
   (the Worker self-heals for one message if it does, and logs the new id).

## Common commands

```bash
# watch a shift live
cd ~/toast-tablelist/worker && npx wrangler tail

# stop / start messaging (service keeps running either way)
npx wrangler deploy --var DRY_RUN:1     # silent
npx wrangler deploy --var DRY_RUN:0     # sending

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
| `worker/wrangler.toml` | Cloudflare config, D1 binding, log retention |
| `toast_config_map.py` | Pulls revenue centres / service areas / tables from Toast |
| `build_mapping.py` | Builds the 14-table list; **fails loudly** if ambiguous |
| `worker/gen_tables.py` | Copies the mapping into the Worker |
| `backtest.py` | Replays real order history through the filter |
| `probe_orders.py` | Reconnaissance on how the venue actually rings orders |
| `send_test.py` | Fires synthetic Toast webhooks at local or live |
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

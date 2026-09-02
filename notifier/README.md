# Close-out notifier

Texts the Telegram group the moment a bottle-service table finishes paying in
Toast.

**This is a standalone service.** It is not the `lobby-closeout` worker — that
one hosts the live table-spend page, the minimums alerts and the decline
alerter (`SETUP-LIVE-SPEND.md`, `../worker/`). Separate worker, separate D1
database, separate secrets, separate deploy. Nothing here can affect that
project and nothing there can affect this one.

| | |
|---|---|
| Worker | `lobby-closeout-notify` |
| D1 database | `lobby-notify` |
| Deploy from | `notifier/` |
| Tables watched | DJ1–DJ6, F1–F6, S1, S2 |

## How a table close becomes a message

Two ways in, one message out.

1. **Webhook — instant.** Toast POSTs `order_updated` on every order change.
   The moment every non-voided check on a watched table leaves `OPEN`, the
   message goes out. That is at *payment*, not at tip: a check sits at `PAID`
   once the card is run and only reaches `CLOSED` after the tip is entered, so
   waiting for `CLOSED` would hold cash and no-tip tables until Toast's ~4am
   batch. The message says "(tip not final yet)" when the total can still grow.

2. **Poll — the safety net, within a minute.** Once a minute during service the
   worker asks Toast for orders modified since it last looked. This is Toast's
   own guidance for every webhook they publish: *"All Toast webhooks have a
   fallback API. Your integration should periodically query the fallback API in
   case you miss a webhook."*

Both settle through the same `notified` table, so **a table is announced
exactly once** no matter which noticed it first — and the `via` column records
which one did, so you can see from `/health` whether the webhook is actually
working.

The poll is what makes this service work *today*, before a Toast webhook
subscription for this endpoint exists. Toast subscriptions are created by their
Integrations team, not self-serve, so the webhook is a request you make; the
poll needs nobody's permission.

## First deploy

```bash
cd notifier

# 1. Its own database.
npx wrangler d1 create lobby-notify
#    Put the printed database_id into wrangler.toml, then:
npx wrangler d1 execute lobby-notify --remote --file schema.sql

# 2. Its own secrets.
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put TELEGRAM_CHAT_ID
npx wrangler secret put TOAST_WEBHOOK_SECRET     # from the subscription page
npx wrangler secret put DIAG_TOKEN               # any random string
#    For the safety-net poll:
npx wrangler secret put TOAST_CLIENT_ID
npx wrangler secret put TOAST_CLIENT_SECRET
npx wrangler secret put TOAST_RESTAURANT_GUID

# 3. Go.
npm test
npx wrangler deploy
curl https://lobby-closeout-notify.<your-subdomain>.workers.dev/health
```

Nothing above touches the `lobby-closeout` worker or its database.

## Checking on it

```bash
python3 check_live.py                          # what has it actually seen?
DIAG_TOKEN=... python3 check_live.py --diag    # + the recent decision tail
npx wrangler tail                              # live, during a shift
```

`/health` separates `sentViaWebhook` from `sentViaPoll`. If messages are
arriving but `sentViaWebhook` is 0, the group is being served by the poll and
the webhook subscription still needs sorting — the nightly heartbeat says so
out loud rather than leaving it to be noticed.

## Testing without waiting for a shift

```bash
export TOAST_WEBHOOK_SECRET=...
export TEST_URL=https://lobby-closeout-notify.<subdomain>.workers.dev/toast/orders
python3 send_test.py                 # should text the group
python3 send_test.py --open          # still OPEN  -> silent
python3 send_test.py --bar           # bar order   -> silent
python3 send_test.py --no-table      # table=null  -> silent, counted separately
python3 send_test.py --sig none      # bad signature -> HTTP 401
```

## Knobs

All in `wrangler.toml`; edit and redeploy, so the change is in git rather than
in a flag someone has to remember.

| Var | Default | |
|---|---|---|
| `DRY_RUN` | `0` | `1` detects closes and sends nothing |
| `POLL_ENABLED` | `1` | `0` turns off the safety net |
| `POLL_FROM_HOUR` / `POLL_TO_HOUR` | `18` / `6` | venue-local polling window |
| `NIGHTLY_SUMMARY` | `1` | the 5am heartbeat line |
| `SIG_ENFORCE` | `1` | `0` processes unverified webhooks, still logged |

## After the floor plan changes in Toast

Publish in Toast Web first, then from the repo root regenerate the shared table
map and copy it in:

```bash
python3 toast_config_map.py && python3 build_mapping.py
cd notifier && python3 gen_tables.py && npx wrangler deploy
```

`table_mapping.json` at the repo root is read-only shared config — both
services read it, neither writes it.

# Live table spend on your phone — setup

Adds a phone-readable live table spend page to the existing `lobby-closeout`
Worker. Not deployed yet — every step below is yours to run.

Minimums live in TableList, so minimum alerting is parked. This is Toast data
only: table, spend, server, guests, and what was ordered.

## 1. Create the new D1 tables

```bash
cd ~/toast-tablelist/worker
npx wrangler d1 execute lobby-closeout --remote --file schema.sql
```

Safe to re-run: every statement is `CREATE TABLE IF NOT EXISTS`.

## 2. Add the Toast API credentials as Worker secrets

The Worker previously only verified webhooks; it now calls the Toast API
itself, so it needs read credentials. Same values the Python tool uses.

```bash
npx wrangler secret put TOAST_CLIENT_ID
npx wrangler secret put TOAST_CLIENT_SECRET
npx wrangler secret put TOAST_RESTAURANT_GUID
npx wrangler secret put MINS_TOKEN        # any long random string you invent
```

## 3. Deploy

⚠️ **`DRY_RUN` is `"1"` in `wrangler.toml`, but the live Worker is running
with `DRY_RUN=0`.** A plain `npx wrangler deploy` will silence the closeout
notifier. Deploy with the flag:

```bash
npx wrangler deploy --var DRY_RUN:0
```

## The page

Bookmark this on your phone — **Share → Add to Home Screen** gives it an icon
and opens it without browser chrome:

```
https://lobby-closeout.plain-wood-cd17.workers.dev/tables?key=<MINS_TOKEN>
```

Every load pulls the full business date fresh from Toast (~2-4 seconds) and
recomputes from scratch, so nothing is ever stale. The page also refreshes
itself every 60 seconds while it is open, and there is a Refresh button.

Each table card shows spend, server, guests, check numbers, every item rung,
and tax / service charge / tips / total collected. Cards outlined in amber
have an open check, so the total can still grow.

| Add to the URL | Effect |
|---|---|
| `&date=20260829` | look at a past night |
| `&refresh=30` | auto-refresh every 30s instead of 60 |
| `&format=text` | plain text instead of the page |
| `&format=json` | raw JSON |
| `&push=1` | also send it to the Telegram group |

`&push=1` is how you get a Telegram message on demand, without a scheduled
push cluttering the group all night.

## What counts as spend

Item sales — products only, pre-tax, pre-surcharge, pre-service-charge.

Toast's `check.amount` is **not** this: it is item sales plus the Credit Card
Surcharge, verified against every check on 20260829. DJ1's $1,062.82 in Toast
Web is $1,025.00 of bottles plus $37.82 of surcharge. A card surcharge is not
something the party ordered, so the page reports $1,025.00.

## Verification

Tested against the 1,006 real orders from 20260829: the Worker's aggregation
reproduces the Python tool's item-sales figures exactly on all 13 tables.

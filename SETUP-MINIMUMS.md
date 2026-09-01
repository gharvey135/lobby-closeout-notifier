# Table minimums — setup

Adds mid-shift "table is short" alerts and a nightly summary to the existing
`lobby-closeout` Worker. Not deployed yet — every step below is yours to run.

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

## 3. Set the minimums

```bash
npx wrangler d1 execute lobby-closeout --remote --command \
  "INSERT INTO table_minimum (table_name, minimum, updated_at)
   VALUES ('DJ1',1000,datetime('now')),('DJ2',1000,datetime('now'))
   ON CONFLICT(table_name) DO UPDATE SET minimum=excluded.minimum,
   updated_at=datetime('now')"
```

Change one later with the same statement for a single table. They live in D1
rather than a CSV so they can be changed from a phone during service.

## 4. Deploy

⚠️ **`DRY_RUN` is `"1"` in `wrangler.toml`, but the live Worker is running
with `DRY_RUN=0`.** A plain `npx wrangler deploy` will silence the closeout
notifier. Deploy with the flag:

```bash
npx wrangler deploy --var DRY_RUN:0
```

## What you get

- **00:30 and 01:15 venue time** — a message naming only the tables still
  short, with the gap. Silent when everything is clear. Tables that rang
  nothing are treated as not sold and left out.
- **05:00 venue time** — the full night, every table, hit or miss.
- **On demand** — bookmark this on your phone and tap it any time:
  `https://lobby-closeout.plain-wood-cd17.workers.dev/mins?key=<MINS_TOKEN>`
  Add `&push=1` to send it to the Telegram group instead of just viewing it.
  Add `&date=20260829` to look at a past night.

## Which figure counts

`MINIMUM_BASIS` in `wrangler.toml`, currently `subtotal` (pre-tax,
pre-service-charge). Options: `subtotal`, `subtotal_plus_sc`,
`card_total_less_tip`. For DJ1 on 20260829 those are $1,062.82 / $1,100.64 /
$1,386.26 respectively.

## Verification

The Worker's aggregation was tested against the 1,006 real orders from
20260829 and reproduces the Python tool's numbers exactly on all 13 tables,
across all three bases.

# Live table spend on your phone — setup

Adds a phone-readable live table spend page to the existing `lobby-closeout`
Worker. Deployed and in use by managers during service. The steps below are
how it was set up, and how to redeploy. Commands run from the repo root unless
they say otherwise.

Minimums live in TableList, so minimum alerting is parked. This is Toast data
only: table, spend, server, guests, and what was ordered.

## 1. Create the new D1 tables

```bash
cd worker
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

## Using it

Open the link. That is the whole routine.

```bash
echo "https://lobby-closeout.plain-wood-cd17.workers.dev/tables?key=$(tr -d '\n' < ~/.toast-tablelist/mins_token)"
```

Bookmark it, then **Share -> Add to Home Screen**.

- It works out tonight's business date itself. Do not set the date.
- It reloads every 60 seconds; behind that is a 60-second snapshot, so the
  figure is at most about two minutes old. The timestamp says exactly.
  `&fresh=1` forces a live pull.
- Runs on Cloudflare. Your laptop can be closed.
- The date arrows and the tappable date are for looking back at a past night.
- Table and staff filters persist until you change them.

## What each card shows

Table, guest name (when the server typed one into the tab), the SUBTOTAL,
the server, anyone else who worked the tab, first-ring and close times,
order and check numbers, every item, then tax / service charge / tips /
collected.

- **Amber border** = a check is still open, so the total can still grow.
- **seating 1 of 2** = the table was resold. Separate parties, never combined.
- **(float)** = worked tables that were not their own. Inferred, no setup.
- **card not run yet** = the subtotal excludes the card surcharge until the
  card is settled, so it rises by roughly 3.6% at payment.

## Accuracy

Subtotals are Toast's `check.amount`, so every row ties to Toast Web.
Verified against all 1,006 orders on 20260829: DJ4 $1,755.47, night total
$11,319.72. Server attribution reproduces Toast's own per-server sales in
`/labor/v1/timeEntries` for 11 of 12 servers to the penny.

Excluded: voided and deleted orders and checks, denied and voided payments.
Split bills are summed into one seating and labelled.

## Known limits

- A bottle rung with **no table** is invisible -- there is nothing to credit
  it to. One occurred on 20260829: check 654, a $350 Lalo Silver under the
  Bar revenue centre.
- An individual item cannot be attributed to whoever rang it. Toast records
  no employee on line items (`createdByClientName` is "TOAST" on all 1,457
  items that night). The float appears when she opens a check, takes a
  payment, or rings her own order -- not if she only adds to an open check.
- A resell is detected when a new check opens after every earlier one closed.
  A tab left open past the next party arriving would merge the two.

## Changing things

Hide someone from tables entirely (managers):

```bash
npx wrangler d1 execute lobby-closeout --remote --command \
  "INSERT INTO staff_role (name, role) VALUES ('Their Name','never')
   ON CONFLICT(name) DO UPDATE SET role=excluded.role"
```

Force a specific float for one night, overriding the inference:

```bash
npx wrangler d1 execute lobby-closeout --remote --command \
  "INSERT INTO staff_night (business_date, name, role)
   VALUES ('20260903','Her Name','float')
   ON CONFLICT(business_date,name) DO UPDATE SET role='float'"
```

Redeploy after code changes -- **always with the flag**, or the closeout
notifier goes silent:

```bash
cd worker && npx wrangler deploy --var DRY_RUN:0
```

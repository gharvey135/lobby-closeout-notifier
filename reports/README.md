# Weekend minimums report

Which bottle-service tables spent under the minimum on Friday and Saturday
night, and which bottle girl had them.

## Run it

Easiest: in Claude Code, type `/weekend-minimums` (a local command on the venue's machine, not in this repo). It runs everything below,
shows the tables in chat, and uploads a Google Sheet.

By hand, from the repo root:

```bash
source ~/.toast-tablelist/env
node reports/weekend_minimums.mjs                    # most recent weekend
node reports/weekend_minimums.mjs --fri 2026-09-18   # a specific weekend
reports/.venv/bin/python reports/build_xlsx.py reports/out/2026-09-18
```

Output goes to `reports/out/<friday>/` (`report.md`, `report.json`,
`report.xlsx`). That folder is git-ignored because it has guest names in it.

## Rules — `rules.json`

| Key | Meaning |
|---|---|
| `minimum` | Spend (Subtotal) below this is a miss |
| `window` | Only seatings opened 9 PM–3 AM count |
| `cutoff` | Seatings opened after this are set aside ("Left out") |
| `reopenMergeMinutes` | Same server back on the same table within this many minutes, with no different guest name, is treated as one party |
| `excludeGuests` | Guest names removed from the report entirely |
| `staffNames` | Fix how a name from Toast is shown |
| `itemNames` | Fix how an item from Toast is shown |

Seatings, subtotals and server attribution come from `aggregate()` in
`worker/src/spend.js`, the same code behind the live `/tables` page, so the
figures tie to that page and to Toast Web.

Setup, once: `python3 -m venv reports/.venv && reports/.venv/bin/pip install openpyxl`

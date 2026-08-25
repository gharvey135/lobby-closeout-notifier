#!/usr/bin/env python3
"""
Step 3 validation: can we reliably match a Toast order to a Tablelist reservation?

Pulls real Toast bottle-service orders and real Tablelist reservations for the
same nights, then attempts the join and reports a measured match rate.

Match strategy, in order:
  1. table + business date  (unique candidate after dropping CANCELLED)
  2. ...ambiguous? disambiguate with the guest name parsed from check.tabName
"""
import collections
import datetime as dt
import json
import os
import re
import sys
import time
import urllib.parse
import urllib.request

HOST = os.environ["TOAST_HOST"]
RX = os.environ["TOAST_RESTAURANT_GUID"]
CLIENT_ID = os.environ["TOAST_CLIENT_ID"]
TL_VENUE = os.environ["TL_VENUE_ID"]
CFG = os.path.expanduser("~/.toast-tablelist")
CLIENT_SECRET = open(f"{CFG}/client_secret").read().strip()
TL_KEY = open(f"{CFG}/tablelist_api_key").read().strip()

DATES = sys.argv[1:] or ["20260814", "20260815", "20260821", "20260822"]
DEAD_STATUSES = {"CANCELLED", "DENIED"}


def toast_login():
    body = json.dumps({"clientId": CLIENT_ID, "clientSecret": CLIENT_SECRET,
                       "userAccessType": "TOAST_MACHINE_CLIENT"}).encode()
    r = urllib.request.Request(
        f"https://{HOST}/authentication/v1/authentication/login",
        data=body, headers={"Content-Type": "application/json"}, method="POST")
    with urllib.request.urlopen(r, timeout=30) as resp:
        return json.load(resp)["token"]["accessToken"]


def toast_orders(token, bd):
    out, page = [], 1
    while True:
        qs = urllib.parse.urlencode({"businessDate": bd, "page": page, "pageSize": 100})
        r = urllib.request.Request(
            f"https://{HOST}/orders/v2/ordersBulk?{qs}",
            headers={"Authorization": f"Bearer {token}",
                     "Toast-Restaurant-External-ID": RX})
        with urllib.request.urlopen(r, timeout=60) as resp:
            batch = json.load(resp)
        if not batch:
            return out
        out.extend(batch)
        if len(batch) < 100:
            return out
        page += 1
        time.sleep(0.3)


def tl_reservations(date_start, date_end):
    qs = urllib.parse.urlencode({"type": "TABLE", "dateStart": date_start,
                                 "dateEnd": date_end, "limit": 250})
    r = urllib.request.Request(
        f"https://api.tablelist.com/2025-03/venues/{TL_VENUE}/admission-groups?{qs}",
        headers={"x-tl-api-key": TL_KEY,
                 "User-Agent": "toast-tablelist-sync/1.0",
                 "Accept": "application/json"})
    with urllib.request.urlopen(r, timeout=60) as resp:
        return json.load(resp)["data"]


def norm(s):
    return re.sub(r"[^a-z]", "", (s or "").lower())


def guest_from_tabname(tab, table_name):
    """'S1 Juan Mocada' -> 'Juan Mocada'  |  'Dj5 Sam Hardy' -> 'Sam Hardy'"""
    if not tab:
        return ""
    t = tab.strip()
    lead = t.split()[0] if t.split() else ""
    if norm(lead) == norm(table_name):
        return " ".join(t.split()[1:])
    return t


def main():
    mapping = json.load(open("table_mapping.json"))["tables"]
    toast_to_tl = {g: m["tablelistName"] for g, m in mapping.items()}
    guid_to_toast = {g: m["toastName"] for g, m in mapping.items()}

    token = toast_login()

    # --- Tablelist side, indexed by (date, table name) ---
    ds = sorted(DATES)
    lo = f"{ds[0][:4]}-{ds[0][4:6]}-{ds[0][6:]}"
    hi_d = dt.datetime.strptime(ds[-1], "%Y%m%d").date() + dt.timedelta(days=1)
    res = tl_reservations(lo, hi_d.isoformat())

    by_date_table = collections.defaultdict(list)
    for r in res:
        if (r.get("status") or "").upper() in DEAD_STATUSES:
            continue
        d = (r.get("date") or "")[:10]
        for t in (r.get("tables") or []):
            by_date_table[(d, t["name"])].append(r)

    print(f"Tablelist: {len(res)} reservations "
          f"({sum(1 for r in res if (r.get('status') or '').upper() in DEAD_STATUSES)} "
          f"cancelled/denied dropped)\n")

    stats = collections.Counter()
    unmatched, ambiguous_resolved = [], 0

    for bd in DATES:
        iso = f"{bd[:4]}-{bd[4:6]}-{bd[6:]}"
        orders = [o for o in toast_orders(token, bd)
                  if not o.get("voided") and not o.get("deleted")
                  and (o.get("table") or {}).get("guid") in toast_to_tl]

        print(f"--- {iso} : {len(orders)} Toast bottle orders ---")
        for o in orders:
            tg = o["table"]["guid"]
            tl_name = toast_to_tl[tg]
            toast_name = guid_to_toast[tg]
            cands = by_date_table.get((iso, tl_name), [])

            checks = [c for c in (o.get("checks") or [])
                      if not c.get("voided") and not c.get("deleted")]
            tab = next((c.get("tabName") for c in checks if c.get("tabName")), "")
            guest = guest_from_tabname(tab, toast_name)

            if len(cands) == 1:
                stats["matched_unique"] += 1
            elif len(cands) > 1:
                g = norm(guest)
                hits = [c for c in cands
                        if g and (norm(c.get("name")) == g
                                  or g in norm(c.get("name"))
                                  or norm(c.get("name")) in g
                                  or norm(f"{c.get('firstName')}{c.get('lastName')}") == g)]
                if len(hits) == 1:
                    stats["matched_by_name"] += 1
                    ambiguous_resolved += 1
                else:
                    stats["AMBIGUOUS"] += 1
                    unmatched.append((iso, toast_name, tab,
                                      f"{len(cands)} candidates, name did not resolve"))
            else:
                stats["NO_RESERVATION"] += 1
                unmatched.append((iso, toast_name, tab, "no reservation on that table"))
        time.sleep(0.3)

    total = sum(stats.values())
    print("\n" + "=" * 64)
    print("MATCH RESULTS")
    print("=" * 64)
    for k in ("matched_unique", "matched_by_name", "AMBIGUOUS", "NO_RESERVATION"):
        if stats[k]:
            print(f"   {k:<18} {stats[k]:>4}   ({100*stats[k]/total:.0f}%)")
    ok = stats["matched_unique"] + stats["matched_by_name"]
    print(f"\n   MATCH RATE: {ok}/{total} = {100*ok/total:.0f}%")
    if ambiguous_resolved:
        print(f"   ({ambiguous_resolved} resolved only via tabName guest name)")

    if unmatched:
        print(f"\n--- {len(unmatched)} UNMATCHED ---")
        for d, t, tab, why in unmatched:
            print(f"   {d}  {t:<5} tab={tab!r:<28} {why}")


if __name__ == "__main__":
    main()

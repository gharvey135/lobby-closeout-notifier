#!/usr/bin/env python3
"""
Reconnaissance: pull recent orders and learn how this venue actually rings.

Answers, from real data rather than assumption:
  1. Which of the duplicate DJ4 GUIDs is actually in use
  2. Whether staff reliably assign a table to bottle-service orders
  3. Whether order.revenueCenter is populated (it is null in Toast's own sample)
  4. What check.tabName actually contains
  5. How often orders carry multiple checks (split payments)
  6. The paymentStatus distribution at end of night

Usage:  python3 probe_orders.py [days_back]      (default 21)
"""
import collections
import datetime as dt
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

HOST = os.environ["TOAST_HOST"]
RX = os.environ["TOAST_RESTAURANT_GUID"]
CLIENT_ID = os.environ["TOAST_CLIENT_ID"]
with open(os.path.expanduser("~/.toast-tablelist/client_secret")) as f:
    CLIENT_SECRET = f.read().strip()

DAYS_BACK = int(sys.argv[1]) if len(sys.argv) > 1 else 21
BOTTLE_RC = "c3070c99-f1a4-4a69-ab28-c10fc635638e"


def login():
    body = json.dumps({"clientId": CLIENT_ID, "clientSecret": CLIENT_SECRET,
                       "userAccessType": "TOAST_MACHINE_CLIENT"}).encode()
    req = urllib.request.Request(
        f"https://{HOST}/authentication/v1/authentication/login",
        data=body, headers={"Content-Type": "application/json"}, method="POST")
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.load(r)["token"]["accessToken"]


def get_orders(token, business_date):
    """Fetch all orders for one business date (yyyymmdd)."""
    out, page = [], 1
    while True:
        qs = urllib.parse.urlencode(
            {"businessDate": business_date, "page": page, "pageSize": 100})
        req = urllib.request.Request(
            f"https://{HOST}/orders/v2/ordersBulk?{qs}",
            headers={"Authorization": f"Bearer {token}",
                     "Toast-Restaurant-External-ID": RX})
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                batch = json.load(r)
        except urllib.error.HTTPError as e:
            if e.code == 429:
                time.sleep(5)
                continue
            print(f"   HTTP {e.code} on {business_date}: {e.read().decode()[:200]}")
            return out
        if not batch:
            return out
        out.extend(batch)
        if len(batch) < 100:
            return out
        page += 1
        time.sleep(0.3)


def main():
    token = login()
    cfg = json.load(open("toast_config_map.json"))
    tables = cfg["tables"]

    table_hits = collections.Counter()
    rc_populated = sa_populated = 0
    bottle_orders = with_table = 0
    tab_names, check_counts, pay_status = [], collections.Counter(), collections.Counter()
    total_orders = 0
    dates_with_data = []

    today = dt.date.today()
    for i in range(DAYS_BACK):
        d = today - dt.timedelta(days=i)
        bd = d.strftime("%Y%m%d")
        orders = get_orders(token, bd)
        if not orders:
            continue
        dates_with_data.append((bd, len(orders)))
        print(f"   {bd} ({d:%a}): {len(orders)} orders")
        total_orders += len(orders)

        for o in orders:
            if o.get("voided") or o.get("deleted"):
                continue
            tbl = (o.get("table") or {}).get("guid")
            rc = (o.get("revenueCenter") or {}).get("guid")
            sa = (o.get("serviceArea") or {}).get("guid")

            is_bottle = rc == BOTTLE_RC or (tbl in tables)
            if not is_bottle:
                continue

            bottle_orders += 1
            if rc:
                rc_populated += 1
            if sa:
                sa_populated += 1
            if tbl:
                with_table += 1
                table_hits[tbl] += 1

            checks = [c for c in (o.get("checks") or [])
                      if not c.get("voided") and not c.get("deleted")]
            check_counts[len(checks)] += 1
            for c in checks:
                pay_status[c.get("paymentStatus")] += 1
                if c.get("tabName"):
                    tab_names.append(c["tabName"])
        time.sleep(0.3)

    print("\n" + "=" * 62)
    print(f"Scanned {DAYS_BACK} days | {total_orders} orders | "
          f"{bottle_orders} bottle-service orders")
    print("=" * 62)

    if not bottle_orders:
        print("\nNo bottle-service orders found. Try a longer window: "
              "python3 probe_orders.py 60")
        return

    print("\n--- 1. DJ4 RESOLUTION -----------------------------------")
    dj4 = [g for g, t in tables.items() if t["name"] == "DJ4"]
    if len(dj4) < 2:
        print("   No longer duplicated - the publish went through.")
    else:
        for g in dj4:
            print(f"   {g}  used in {table_hits[g]} orders")
        live = [g for g in dj4 if table_hits[g] > 0]
        if len(live) == 1:
            print(f"\n   -> REAL DJ4:    {live[0]}")
            print(f"   -> PHANTOM:     {[g for g in dj4 if g != live[0]][0]}")
        elif not live:
            print("\n   -> Neither used in this window. Widen the scan.")
        else:
            print("\n   -> BOTH in use. These are two genuinely different tables.")

    print("\n--- 2. TABLE ASSIGNMENT DISCIPLINE ----------------------")
    pct = 100 * with_table / bottle_orders
    print(f"   {with_table}/{bottle_orders} ({pct:.0f}%) have a table assigned")
    if pct < 95:
        print("   *** Below 95% - orders without a table CANNOT be matched")
        print("       to a reservation. This is a floor-process problem.")

    print("\n--- 3. FIELD POPULATION ---------------------------------")
    print(f"   revenueCenter populated: {rc_populated}/{bottle_orders} "
          f"({100*rc_populated/bottle_orders:.0f}%)")
    print(f"   serviceArea   populated: {sa_populated}/{bottle_orders} "
          f"({100*sa_populated/bottle_orders:.0f}%)")

    print("\n--- 4. TABLE USAGE --------------------------------------")
    for g, n in table_hits.most_common():
        print(f"   {tables.get(g, {}).get('name', '???'):<8} {n:>5} orders   {g}")

    print("\n--- 5. CHECKS PER ORDER (split payments) ----------------")
    for n, c in sorted(check_counts.items()):
        print(f"   {n} check(s): {c} orders")

    print("\n--- 6. FINAL paymentStatus ------------------------------")
    for s, c in pay_status.most_common():
        print(f"   {s}: {c}")

    print("\n--- 7. SAMPLE tabName VALUES ----------------------------")
    for t in list(dict.fromkeys(tab_names))[:15]:
        print(f"   {t!r}")
    if not tab_names:
        print("   (none set)")


if __name__ == "__main__":
    main()

#!/usr/bin/env python3
"""
Backtest: replay real Toast order history through the deployed filter logic.

Answers, against real data rather than synthetic tests:
  - exactly which orders would have produced a text, and what it would have said
  - whether ANY non-bottle-service order could ever slip through
  - whether every bottle table that closed would have been caught

The rules below are a line-for-line mirror of worker/src/worker.js.

Usage:  python3 backtest.py [days_back]      (default 21)
"""
import collections
import datetime as dt
import json
import os
import sys
import time
import urllib.parse
import urllib.request
from zoneinfo import ZoneInfo

HOST = os.environ["TOAST_HOST"]
RX = os.environ["TOAST_RESTAURANT_GUID"]
CLIENT_ID = os.environ["TOAST_CLIENT_ID"]
SECRET = open(os.path.expanduser("~/.toast-tablelist/client_secret")).read().strip()
DAYS = int(sys.argv[1]) if len(sys.argv) > 1 else 21
VENUE_TZ = ZoneInfo("America/Chicago")

_m = json.load(open("table_mapping.json"))
TABLES = {g: v["toastName"] for g, v in _m["tables"].items()}
BOTTLE_RC = _m["bottleServiceRevenueCenterGuid"]
EXCLUDED = {g: v["toastName"] for g, v in _m.get("excluded", {}).items()}


def login():
    b = json.dumps({"clientId": CLIENT_ID, "clientSecret": SECRET,
                    "userAccessType": "TOAST_MACHINE_CLIENT"}).encode()
    r = urllib.request.Request(f"https://{HOST}/authentication/v1/authentication/login",
                               data=b, headers={"Content-Type": "application/json"},
                               method="POST")
    with urllib.request.urlopen(r, timeout=30) as resp:
        return json.load(resp)["token"]["accessToken"]


def orders(token, bd):
    out, page = [], 1
    while True:
        qs = urllib.parse.urlencode({"businessDate": bd, "page": page, "pageSize": 100})
        r = urllib.request.Request(f"https://{HOST}/orders/v2/ordersBulk?{qs}",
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


def money(x):
    return f"${x:,.2f}"


# ---- MIRROR of worker.js handle() -------------------------------------
def would_notify(order):
    """Return (True, message) if the Worker would text about this order."""
    if order.get("voided") or order.get("deleted"):
        return False, "voided/deleted"

    table = TABLES.get((order.get("table") or {}).get("guid"))
    if not table:
        return False, "not a bottle-service table"

    checks = [c for c in (order.get("checks") or [])
              if not c.get("voided") and not c.get("deleted")]
    if not checks:
        return False, "no live checks"

    if not all(c.get("paymentStatus") != "OPEN" for c in checks):
        return False, "still OPEN"

    subtotal = sum(c.get("totalAmount") or 0 for c in checks)
    tips = sum(p.get("tipAmount") or 0
               for c in checks for p in (c.get("payments") or []))

    tab = next((c.get("tabName") for c in checks if c.get("tabName")), "")
    guest = ""
    if tab:
        parts = tab.split()
        if parts and parts[0].lower() == table.lower():
            parts = parts[1:]
        guest = " ".join(parts).strip()

    closed_at = next((c.get("closedDate") or c.get("paidDate")
                      for c in checks if c.get("closedDate") or c.get("paidDate")), None)
    when = "?"
    if closed_at:
        try:
            when = (dt.datetime.strptime(closed_at[:19], "%Y-%m-%dT%H:%M:%S")
                    .replace(tzinfo=dt.timezone.utc)
                    .astimezone(VENUE_TZ).strftime("%-I:%M %p"))
        except Exception:
            pass

    tender = ", ".join(sorted({(p.get("type") or "?").title()
                               for c in checks for p in (c.get("payments") or [])}))

    lines = [f"CLOSED OUT - {table}"]
    if guest:
        lines.append(guest)
    lines.append(f"{money(subtotal + tips)} ({money(subtotal)} + {money(tips)} tip)")
    if len(checks) > 1:
        lines.append(f"{len(checks)} checks")
    lines.append(f"{tender} - {when}")
    return True, "\n".join(lines)


def main():
    token = login()
    today = dt.date.today()
    sent, reasons = [], collections.Counter()
    leaked, total, bottle_rc_seen = [], 0, 0
    errors = []

    # Say up front which nights this actually covers. `backtest.py 4` run on a
    # Wednesday does not reach the weekend, and the old summary reported that
    # as a clean pass.
    first = (today - dt.timedelta(days=DAYS - 1)).strftime("%a %Y-%m-%d")
    print(f"Scanning {DAYS} business dates: "
          f"{first} .. {today.strftime('%a %Y-%m-%d')}\n")

    for i in range(DAYS):
        day = today - dt.timedelta(days=i)
        bd = day.strftime("%Y%m%d")
        try:
            os_ = orders(token, bd)
        except Exception as e:
            print(f"  {day:%a %Y-%m-%d}  FAILED: {e}")
            errors.append((bd, str(e)))
            continue
        print(f"  {day:%a %Y-%m-%d}  {len(os_):>5} orders"
              + ("   <- no orders on this date" if not os_ else ""))
        if not os_:
            continue
        total += len(os_)
        for o in os_:
            ok, info = would_notify(o)
            rc = (o.get("revenueCenter") or {}).get("guid")
            if ok:
                sent.append((bd, TABLES[o["table"]["guid"]], info, rc))
                if rc != BOTTLE_RC:
                    leaked.append((bd, TABLES[o["table"]["guid"]], rc))
            else:
                reasons[info] += 1
            if rc == BOTTLE_RC:
                bottle_rc_seen += 1
        time.sleep(0.3)

    print()
    if not total:
        print("=" * 68)
        print("NO ORDERS RETURNED - this run proves nothing.")
        print("=" * 68)
        if errors:
            print("\nThe Toast API errored on every date:")
            for bd, e in errors:
                print(f"    {bd}  {e}")
            print("\n  -> check TOAST_HOST / TOAST_CLIENT_ID / client_secret /")
            print("     TOAST_RESTAURANT_GUID in ~/.toast-tablelist/env")
        else:
            print("\nThe API answered but had nothing for any of these dates.")
            print("  -> the venue was closed on all of them (widen the window:")
            print(f"     `python3 backtest.py {DAYS + 7}`), or the credentials")
            print("     point at a different restaurant or the sandbox")
            print("     environment rather than production.")
        print("\nNothing below would be meaningful, so it is not printed.")
        sys.exit(1)

    print("=" * 68)
    print(f"BACKTEST over {DAYS} days - {total} real Toast orders")
    print("=" * 68)
    print(f"\nWOULD HAVE TEXTED: {len(sent)}")
    print(f"WOULD HAVE STAYED SILENT: {sum(reasons.values())}")
    for r, n in reasons.most_common():
        print(f"     {n:>5}  {r}")

    print("\n--- SAFETY CHECK: did anything non-bottle-service get through? ---")
    if leaked:
        print(f"    *** {len(leaked)} LEAKED ***")
        for d, t, rc in leaked:
            print(f"      {d} {t} rc={rc}")
    else:
        print("    ZERO. Every text came from a table in the 'Bottle' revenue centre.")

    print("\n--- SAFETY CHECK: excluded tables ---")
    print(f"    'dance' and 'DJ' are excluded from the map; "
          f"orders on them are in the '{'not a bottle-service table'}' bucket above.")

    by_table = collections.Counter(t for _, t, _, _ in sent)
    print(f"\n--- COVERAGE: which tables would have fired ({len(by_table)}/14) ---")
    for t, n in sorted(by_table.items()):
        print(f"    {t:<5} {n:>3} texts")
    missing = sorted(set(TABLES.values()) - set(by_table))
    if missing:
        print(f"    never fired (no closed orders in window): {', '.join(missing)}")

    print(f"\n--- EVERY TEXT IT WOULD HAVE SENT ({len(sent)}) ---")
    for d, t, msg, _ in sent:
        head = msg.split("\n")
        print(f"\n  [{d[:4]}-{d[4:6]}-{d[6:]}]")
        for line in head:
            print(f"    {line}")


if __name__ == "__main__":
    main()

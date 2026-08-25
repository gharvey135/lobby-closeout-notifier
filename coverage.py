#!/usr/bin/env python3
"""
The metric that actually matters: of Tablelist reservations that showed up,
how many can we confidently attach a Toast order to?

Toast orders with no reservation are walk-ups - correctly unmatched, not failures.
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
DEAD = {"CANCELLED", "DENIED", "PENDING", "CONFIRMED"}   # never arrived


def toast_login():
    body = json.dumps({"clientId": CLIENT_ID, "clientSecret": CLIENT_SECRET,
                       "userAccessType": "TOAST_MACHINE_CLIENT"}).encode()
    r = urllib.request.Request(f"https://{HOST}/authentication/v1/authentication/login",
                               data=body, headers={"Content-Type": "application/json"},
                               method="POST")
    with urllib.request.urlopen(r, timeout=30) as resp:
        return json.load(resp)["token"]["accessToken"]


def toast_orders(token, bd):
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


def tl_reservations(lo, hi):
    qs = urllib.parse.urlencode({"type": "TABLE", "dateStart": lo,
                                 "dateEnd": hi, "limit": 250})
    r = urllib.request.Request(
        f"https://api.tablelist.com/2025-03/venues/{TL_VENUE}/admission-groups?{qs}",
        headers={"x-tl-api-key": TL_KEY, "User-Agent": "toast-tablelist-sync/1.0"})
    with urllib.request.urlopen(r, timeout=60) as resp:
        return json.load(resp)["data"]


def norm(s):
    return re.sub(r"[^a-z]", "", (s or "").lower())


def name_score(tab, table_name, res_name):
    """0 = no signal, 1 = weak, 2 = strong."""
    if not tab or not res_name:
        return 0
    t = tab.strip().split()
    if t and norm(t[0]) == norm(table_name):
        t = t[1:]
    g, r = norm(" ".join(t)), norm(res_name)
    if not g or not r:
        return 0
    if g == r:
        return 2
    if g in r or r in g:
        return 2
    toks_g = {norm(x) for x in " ".join(t).split() if len(x) > 2}
    toks_r = {norm(x) for x in res_name.split() if len(x) > 2}
    return 1 if toks_g & toks_r else 0


def main():
    mapping = json.load(open("table_mapping.json"))["tables"]
    toast_to_tl = {g: m["tablelistName"] for g, m in mapping.items()}
    guid_to_toast = {g: m["toastName"] for g, m in mapping.items()}
    token = toast_login()

    ds = sorted(DATES)
    lo = f"{ds[0][:4]}-{ds[0][4:6]}-{ds[0][6:]}"
    hi = (dt.datetime.strptime(ds[-1], "%Y%m%d").date() + dt.timedelta(days=1)).isoformat()
    res_all = tl_reservations(lo, hi)

    orders_by_date = {}
    for bd in DATES:
        iso = f"{bd[:4]}-{bd[4:6]}-{bd[6:]}"
        orders_by_date[iso] = [
            o for o in toast_orders(token, bd)
            if not o.get("voided") and not o.get("deleted")
            and (o.get("table") or {}).get("guid") in toast_to_tl]
        time.sleep(0.3)

    arrived = [r for r in res_all
               if (r.get("status") or "").upper() not in DEAD
               and (r.get("date") or "")[:10] in orders_by_date]

    stats = collections.Counter()
    detail = []

    for r in arrived:
        iso = r["date"][:10]
        tl_names = {t["name"] for t in (r.get("tables") or [])}
        if not tl_names:
            stats["no_table_on_reservation"] += 1
            detail.append((iso, "-", r.get("name"), "reservation has no table assigned"))
            continue

        cands = [o for o in orders_by_date[iso]
                 if toast_to_tl[o["table"]["guid"]] in tl_names]

        if not cands:
            stats["no_toast_order"] += 1
            detail.append((iso, ",".join(sorted(tl_names)), r.get("name"),
                           "arrived in Tablelist but no Toast order on that table"))
        elif len(cands) == 1:
            stats["unique"] += 1
        else:
            scored = []
            for o in cands:
                tn = guid_to_toast[o["table"]["guid"]]
                tab = next((c.get("tabName") for c in (o.get("checks") or [])
                            if c.get("tabName")), "")
                scored.append((name_score(tab, tn, r.get("name")), tab, o))
            best = max(s for s, _, _ in scored)
            if best >= 2 and sum(1 for s, _, _ in scored if s == best) == 1:
                stats["resolved_by_name"] += 1
            else:
                stats["AMBIGUOUS"] += 1
                detail.append((iso, ",".join(sorted(tl_names)), r.get("name"),
                               f"{len(cands)} Toast orders, tabs="
                               f"{[t for _, t, _ in scored]}"))

    tot = sum(stats.values())
    print("=" * 68)
    print(f"RESERVATION-SIDE COVERAGE   ({tot} reservations that arrived)")
    print("=" * 68)
    for k in ("unique", "resolved_by_name", "AMBIGUOUS",
              "no_toast_order", "no_table_on_reservation"):
        if stats[k]:
            print(f"   {k:<26} {stats[k]:>4}  ({100*stats[k]/tot:.0f}%)")
    ok = stats["unique"] + stats["resolved_by_name"]
    print(f"\n   CONFIDENTLY MATCHED: {ok}/{tot} = {100*ok/tot:.0f}%")

    n_orders = sum(len(v) for v in orders_by_date.values())
    print(f"\n   Toast bottle orders: {n_orders}   Reservations arrived: {tot}")
    print(f"   -> ~{n_orders - tot} Toast orders are walk-ups with no reservation")

    print("\n--- needs attention ---")
    for d, t, n, why in detail:
        print(f"   {d}  {t:<8} {str(n)[:22]:<24} {why}")


if __name__ == "__main__":
    main()

#!/usr/bin/env python3
"""
Coverage v2 - global assignment instead of per-reservation greedy.

The v1 bug: each reservation was matched independently, so when two parties
shared a table on one night, neither could be resolved even when one of them
had an obvious name match. Solving the whole night at once lets a confident
match on one reservation eliminate that order as a candidate for the other.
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
DEAD = {"CANCELLED", "DENIED", "PENDING", "CONFIRMED"}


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


def strip_table(tab, table_name):
    t = (tab or "").strip().split()
    if t and norm(t[0]) == norm(table_name):
        t = t[1:]
    return " ".join(t)


def score(guest, res_name):
    """3 strong, 2 first-name, 0 nothing."""
    g, r = norm(guest), norm(res_name)
    if not g or not r:
        return 0
    if g == r or g in r or r in g:
        return 3
    gt = {norm(x) for x in guest.split() if len(norm(x)) > 2}
    rt = {norm(x) for x in res_name.split() if len(norm(x)) > 2}
    return 2 if gt & rt else 0


def main():
    mapping = json.load(open("table_mapping.json"))["tables"]
    to_tl = {g: m["tablelistName"] for g, m in mapping.items()}
    to_toast = {g: m["toastName"] for g, m in mapping.items()}
    token = toast_login()

    ds = sorted(DATES)
    lo = f"{ds[0][:4]}-{ds[0][4:6]}-{ds[0][6:]}"
    hi = (dt.datetime.strptime(ds[-1], "%Y%m%d").date() + dt.timedelta(days=1)).isoformat()
    res_all = tl_reservations(lo, hi)

    orders_by_date, tabs_empty, tabs_total = {}, 0, 0
    for bd in DATES:
        iso = f"{bd[:4]}-{bd[4:6]}-{bd[6:]}"
        os_ = [o for o in toast_orders(token, bd)
               if not o.get("voided") and not o.get("deleted")
               and (o.get("table") or {}).get("guid") in to_tl]
        for o in os_:
            tabs_total += 1
            if not any(c.get("tabName") for c in (o.get("checks") or [])):
                tabs_empty += 1
        orders_by_date[iso] = os_
        time.sleep(0.3)

    stats = collections.Counter()
    problems = []

    for iso, orders in orders_by_date.items():
        arrived = [r for r in res_all
                   if (r.get("date") or "")[:10] == iso
                   and (r.get("status") or "").upper() not in DEAD]

        # candidate edges: reservation <-> order sharing a table
        edges = []
        for ri, r in enumerate(arrived):
            names = {t["name"] for t in (r.get("tables") or [])}
            if not names:
                stats["no_table_on_reservation"] += 1
                continue
            for oi, o in enumerate(orders):
                if to_tl[o["table"]["guid"]] not in names:
                    continue
                tab = next((c.get("tabName") for c in (o.get("checks") or [])
                            if c.get("tabName")), "")
                guest = strip_table(tab, to_toast[o["table"]["guid"]])
                edges.append((score(guest, r.get("name")), ri, oi))

        # 1. assign confident name matches first, highest score wins
        taken_r, taken_o, assigned = set(), set(), {}
        for s, ri, oi in sorted(edges, key=lambda e: -e[0]):
            if s < 2 or ri in taken_r or oi in taken_o:
                continue
            assigned[ri] = oi
            taken_r.add(ri); taken_o.add(oi)
            stats["by_name"] += 1

        # 2. elimination: reservation with exactly one remaining candidate order
        changed = True
        while changed:
            changed = False
            for ri, r in enumerate(arrived):
                if ri in taken_r:
                    continue
                free = [oi for s, rr, oi in edges
                        if rr == ri and oi not in taken_o]
                free = list(dict.fromkeys(free))
                if len(free) == 1:
                    assigned[ri] = free[0]
                    taken_r.add(ri); taken_o.add(free[0])
                    stats["by_elimination"] += 1
                    changed = True

        for ri, r in enumerate(arrived):
            if ri in taken_r or not (r.get("tables") or []):
                continue
            free = [oi for s, rr, oi in edges if rr == ri and oi not in taken_o]
            if not free:
                stats["no_toast_order"] += 1
                problems.append((iso, r.get("name"), "no unclaimed Toast order"))
            else:
                stats["AMBIGUOUS"] += 1
                problems.append((iso, r.get("name"),
                                 f"{len(set(free))} indistinguishable orders"))

    tot = sum(stats.values())
    ok = stats["by_name"] + stats["by_elimination"]
    print("=" * 66)
    print(f"COVERAGE v2 - global assignment   ({tot} arrived reservations)")
    print("=" * 66)
    for k in ("by_name", "by_elimination", "AMBIGUOUS",
              "no_toast_order", "no_table_on_reservation"):
        if stats[k]:
            print(f"   {k:<26} {stats[k]:>4}  ({100*stats[k]/tot:.0f}%)")
    print(f"\n   CONFIDENTLY MATCHED: {ok}/{tot} = {100*ok/tot:.0f}%")
    print(f"   (v1 per-reservation greedy was 72%)")

    print(f"\n   Toast tabName empty on {tabs_empty}/{tabs_total} "
          f"bottle orders ({100*tabs_empty/tabs_total:.0f}%)")

    if problems:
        print("\n--- still unresolved ---")
        for d, n, why in problems:
            print(f"   {d}  {str(n)[:24]:<26} {why}")


if __name__ == "__main__":
    main()

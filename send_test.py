#!/usr/bin/env python3
"""
Replay a synthetic Toast order_updated webhook against the local service.

  python3 send_test.py                 # F3, closed, one check  -> should notify
  python3 send_test.py --table DJ5 --guest "Sam Hardy"
  python3 send_test.py --open          # still OPEN             -> should stay silent
  python3 send_test.py --bar           # a bar order            -> should be filtered
  python3 send_test.py --split         # two checks             -> should notify once
  python3 send_test.py --no-table      # order with table=null  -> should be filtered
  python3 send_test.py --sig body      # sign body only, not body+timestamp
  python3 send_test.py --sig none      # send a wrong signature -> should 401
"""
import argparse
import base64
import hashlib
import hmac
import json
import os
import urllib.error
import urllib.request
import uuid
from datetime import datetime, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
SECRET = os.environ.get("TOAST_WEBHOOK_SECRET", "")
URL = os.environ.get("TEST_URL", "http://127.0.0.1:8080/toast/orders")

p = argparse.ArgumentParser()
p.add_argument("--table", default="F3")
p.add_argument("--guest", default="Spencer")
p.add_argument("--open", action="store_true", help="leave the check OPEN")
p.add_argument("--bar", action="store_true", help="send a non-bottle order")
p.add_argument("--split", action="store_true", help="two checks on the order")
p.add_argument("--reuse-order", default=None, help="reuse an order GUID (dedupe test)")
p.add_argument("--decline", type=float, default=None,
               help="add a DENIED payment of this amount")
p.add_argument("--card", default="VISA", help="card brand for the declined payment")
p.add_argument("--last4", default="4242", help="last4 for the declined payment")
p.add_argument("--no-table", action="store_true",
               help="send the order with table=null, as Toast does for orders "
                    "that were never assigned to a table")
p.add_argument("--sig", choices=("body+timestamp", "body", "none"),
               default="body+timestamp", help="how to compute Toast-Signature")
a = p.parse_args()

mapping = json.load(open(os.path.join(HERE, "table_mapping.json")))
by_name = {v["toastName"]: g for g, v in mapping["tables"].items()}

if a.no_table:
    table_ref = None
    rc = {"guid": mapping["bottleServiceRevenueCenterGuid"],
          "entityType": "RevenueCenter"}
elif a.bar:
    table_ref = {"guid": "97498c69-0000-0000-0000-000000000000",
                 "entityType": "Table", "externalId": None}
    rc = {"guid": "bb7bd2db-42f1-4c55-a024-2b4337febb01", "entityType": "RevenueCenter"}
else:
    if a.table not in by_name:
        raise SystemExit(f"unknown table {a.table!r}; have {sorted(by_name)}")
    table_ref = {"guid": by_name[a.table], "entityType": "Table", "externalId": None}
    rc = {"guid": mapping["bottleServiceRevenueCenterGuid"],
          "entityType": "RevenueCenter"}

status = "OPEN" if (a.open or a.decline is not None) else "CLOSED"
now = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000+0000")


def payment(amount, tip, status="CAPTURED", card=None, last4=None):
    p_ = {
        "guid": str(uuid.uuid4()), "entityType": "OrderPayment",
        "amount": amount, "tipAmount": tip, "type": "CREDIT",
        "paymentStatus": status, "last4Digits": last4 or "4242",
        "paidDate": None if a.open else now,
    }
    if card:
        p_["cardType"] = card
    return p_


def check(num, amount, tip, tab):
    return {
        "guid": str(uuid.uuid4()), "entityType": "Check", "displayNumber": str(num),
        "tabName": tab, "paymentStatus": status, "voided": False, "deleted": False,
        "amount": amount, "taxAmount": 0.0, "totalAmount": amount,
        "openedDate": now, "closedDate": None if a.open else now,
        "paidDate": None if a.open else now,
        "appliedDiscounts": [], "appliedServiceCharges": [], "selections": [],
        "payments": ([payment(a.decline, 0.0, "DENIED", a.card, a.last4)]
                     if a.decline is not None
                     else [payment(amount, tip, "CAPTURED", "VISA", "4242")]),
    }


tab = f"{a.table} {a.guest}" if a.guest and not a.bar else ""
checks = [check(1, 2400.00, 480.00, tab)]
if a.split:
    checks.append(check(2, 1150.00, 230.00, ""))

body = json.dumps({
    "timestamp": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z",
    "eventCategory": "order_updated",
    "eventType": "order_updated",
    "guid": str(uuid.uuid4()),
    "details": {
        "restaurantGuid": os.environ.get("TOAST_RESTAURANT_GUID", "test-rx"),
        "order": {
            "guid": a.reuse_order or str(uuid.uuid4()),
            "entityType": "Order", "externalId": None,
            "voided": False, "deleted": False,
            "businessDate": int(datetime.now().strftime("%Y%m%d")),
            "numberOfGuests": 6,
            "table": table_ref, "revenueCenter": rc,
            "serviceArea": {"guid": "026624fd-e686-4fbb-a39d-65a0515e3b98"},
            "server": {"guid": str(uuid.uuid4())},
            "openedDate": now, "closedDate": None if a.open else now,
            "checks": checks,
        },
    },
}).encode()

msg = json.loads(body)
if not SECRET:
    sig = ""
elif a.sig == "none":
    sig = base64.b64encode(b"x" * 32).decode()          # deliberately wrong
else:
    signed = body + (str(msg["timestamp"]).encode() if a.sig == "body+timestamp"
                     else b"")
    sig = base64.b64encode(
        hmac.new(SECRET.encode(), signed, hashlib.sha256).digest()).decode()

req = urllib.request.Request(URL, data=body, method="POST", headers={
    "Content-Type": "application/json",
    "Toast-Signature": sig,
    "Toast-Event-Type": "order_updated",
    "Toast-Event-Category": "order_updated",
    "Toast-Attempt-Number": "1",
    "Toast-Restaurant-External-ID": os.environ.get("TOAST_RESTAURANT_GUID", "test-rx"),
    # Toast's real webhook UA, per their HTTP headers docs - test what they actually send
    "User-Agent": "Apache-HttpClient/4.5.10 (Java/1.8.0_212)",
    "Accept-Encoding": "gzip,deflate",
    "Connection": "close",
})
label = "NO-TABLE" if a.no_table else "BAR" if a.bar else a.table
kind = f"DECLINE ${a.decline:,.2f} {a.card} {a.last4}" if a.decline is not None \
    else f"status={status} split={a.split}"
# A rejected signature is the answer, not an error - print the code either way.
try:
    with urllib.request.urlopen(req, timeout=15) as r:
        code = r.status
except urllib.error.HTTPError as e:
    code = e.code
print(f"POST {label} {kind} sig={a.sig} -> HTTP {code}")
print(f"   order guid: {msg['details']['order']['guid']}")

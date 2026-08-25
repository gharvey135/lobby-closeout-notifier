#!/usr/bin/env python3
"""
Prove Twilio works, independently of the webhook service.

  source ~/.toast-tablelist/twilio_env
  export TWILIO_FROM=+1512XXXXXXX
  python3 twilio_test.py +1512YYYYYYY

With no argument it reports account state instead of sending.
"""
import base64
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request

SID = os.environ["TWILIO_ACCOUNT_SID"]
TOK = os.environ["TWILIO_AUTH_TOKEN"]
FROM = os.environ.get("TWILIO_FROM", "")
BASE = f"https://api.twilio.com/2010-04-01/Accounts/{SID}"
AUTH = base64.b64encode(f"{SID}:{TOK}".encode()).decode()


def api(path, data=None, soft=False):
    req = urllib.request.Request(
        f"{BASE}{path}",
        data=urllib.parse.urlencode(data).encode() if data else None,
        method="POST" if data else "GET")
    req.add_header("Authorization", f"Basic {AUTH}")
    if data:
        req.add_header("Content-Type", "application/x-www-form-urlencoded")
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return json.load(r)
    except urllib.error.HTTPError as e:
        body = e.read().decode()
        try:
            j = json.loads(body)
        except Exception:
            j = {}
        if soft:
            return {"_error": j.get("code"), "_msg": j.get("message", body[:200])}
        print(f"  Twilio error {j.get('code')}: {j.get('message', body[:200])}")
        if j.get("more_info"):
            print(f"  {j['more_info']}")
        sys.exit(1)


def status():
    nums = api("/IncomingPhoneNumbers.json").get("incoming_phone_numbers", [])
    ver = api("/OutgoingCallerIds.json", soft=True)
    acct = api(".json")
    print(f"account : {acct.get('friendly_name')}  [{acct.get('type')}]")
    print(f"numbers : {len(nums)}")
    for n in nums:
        print(f"          {n['phone_number']}  sms={n.get('capabilities', {}).get('sms')}")
    if "_error" in ver:
        print("verified: (not listable on a Trial account - check the console)")
    else:
        vs = ver.get("outgoing_caller_ids", [])
        print(f"verified: {len(vs)}")
        for v in vs:
            print(f"          {v['phone_number']}  {v.get('friendly_name')}")
    if acct.get("type") == "Trial":
        print("\nTrial account: you can only text the verified numbers above,")
        print("and every message is prefixed with a Twilio trial notice.")
    if not nums:
        print("\nNo sending number yet - buy one in the console first.")


def send(to):
    if not FROM:
        sys.exit("Set TWILIO_FROM to your Twilio number first.")
    body = ("CLOSED OUT - F3\nSpencer\n$2,880.00 ($2,400.00 + $480.00 tip)\n"
            "Credit - 1:47 AM\n\n(test from toast-tablelist)")
    r = api("/Messages.json", {"From": FROM, "To": to, "Body": body})
    print(f"queued  : {r.get('sid')}")
    print(f"status  : {r.get('status')}")
    print(f"to      : {r.get('to')}")
    print("\nCheck the phone. If nothing arrives in ~30s, run:")
    print(f"  python3 twilio_test.py --check {r.get('sid')}")


def check(sid):
    r = api(f"/Messages/{sid}.json")
    print(f"status      : {r.get('status')}")
    print(f"error_code  : {r.get('error_code')}")
    print(f"error_msg   : {r.get('error_message')}")


if __name__ == "__main__":
    if len(sys.argv) == 1:
        status()
    elif sys.argv[1] == "--check":
        check(sys.argv[2])
    else:
        send(sys.argv[1])

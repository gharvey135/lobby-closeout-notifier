#!/usr/bin/env python3
"""
Ask the live service what it has actually seen. No Cloudflare login needed.

The morning after a shift this is the fastest way to tell the four silences
apart - "Toast never called", "the signature was rejected", "no bottle table
closed", "Telegram refused the message" - which previously all looked the
same from outside.

  python3 check_live.py                    # counters from /health
  python3 check_live.py --diag             # + the recent decision tail
  DIAG_TOKEN=... python3 check_live.py --diag

Set BASE to point somewhere else (a preview deploy, say).
"""
import argparse
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request

BASE = os.environ.get(
    "BASE", "https://lobby-closeout-notify.plain-wood-cd17.workers.dev").rstrip("/")

p = argparse.ArgumentParser()
p.add_argument("--diag", action="store_true", help="also dump recent decisions")
p.add_argument("-n", type=int, default=30, help="how many decisions")
a = p.parse_args()


def get(path):
    try:
        with urllib.request.urlopen(BASE + path, timeout=20) as r:
            return json.load(r)
    except urllib.error.HTTPError as e:
        sys.exit(f"{path} -> HTTP {e.code} {e.reason}")
    except Exception as e:
        sys.exit(f"{path} -> {e}")


h = get("/health")

print(f"{BASE}\n" + "=" * 60)
print(f"  tables watched     {h.get('tables')}")
print(f"  sending            {'NO - DRY RUN' if h.get('dryRun') else 'yes'}")
print(f"  signature enforced {h.get('signatureEnforced')}")
print(f"  telegram chat      {h.get('chatId')}")
print(f"  webhooks received  {h.get('webhooksReceived')}")
print(f"  poll (safety net)  {'on' if h.get('pollEnabled') else 'OFF'}"
      f"   last run {h.get('lastPollAt') or 'never'}")
print(f"  messages sent      {h.get('sentViaWebhook')} by webhook, "
      f"{h.get('sentViaPoll')} by poll")
print(f"  last webhook       {h.get('lastWebhookAt') or 'NEVER'}")
print(f"  last message sent  {h.get('lastSentAt') or 'never'}")
if h.get("lastTelegramError"):
    print(f"  last telegram err  {h['lastTelegramError']} "
          f"({h.get('lastTelegramErrorAt')})")

outcomes = h.get("outcomes") or {}
if outcomes:
    print("\n  what happened to each webhook:")
    for k, v in sorted(outcomes.items(), key=lambda kv: -kv[1]):
        print(f"     {v:>7}  {k}")

# The diagnosis, spelled out, so nobody has to remember what the counters mean.
print("\n" + "=" * 60)
if not h.get("webhooksReceived"):
    print("  Toast has NEVER reached this endpoint.")
    print("  -> the webhook subscription is the problem, not this code.")
    print("     Check the URL, that the subscription is active, and that the")
    print("     Toast config change was PUBLISHED.")
elif outcomes.get("bad_signature"):
    print("  Toast is reaching us but the signature does not verify.")
    print("  -> TOAST_WEBHOOK_SECRET does not match the subscription's key.")
    print("     npx wrangler secret put TOAST_WEBHOOK_SECRET")
elif outcomes.get("send_failed"):
    print("  Tables closed and we tried to text, but Telegram refused.")
    print(f"  -> {h.get('lastTelegramError')}")
elif h.get("dryRun"):
    print("  Running in DRY RUN - close-outs are detected but nothing is sent.")
    print("  -> set DRY_RUN = \"0\" in worker/wrangler.toml and redeploy.")
elif outcomes.get("no_table"):
    print("  Orders are arriving with no table attached.")
    print("  -> staff are not assigning tables in Toast, or the floor plan")
    print("     changed. Re-run toast_config_map.py / build_mapping.py.")
elif h.get("sentViaPoll") and not h.get("sentViaWebhook"):
    print("  Messages ARE going out, but only the poll is finding closes.")
    print("  -> the group is being notified, so nothing is on fire; but the")
    print("     webhook subscription for this endpoint is not delivering.")
    print("     Ask Toast to point an order_updated subscription here.")
elif not outcomes.get("sent"):
    print("  Toast is reaching us and everything is being filtered out.")
    print("  -> run with --diag to see the reasons.")
else:
    print(f"  Healthy: {outcomes.get('sent')} messages sent.")

if a.diag:
    token = os.environ.get("DIAG_TOKEN", "")
    if not token:
        sys.exit("\n--diag needs DIAG_TOKEN set (the same value as the "
                 "worker secret).")
    d = get(f"/diag?token={urllib.parse.quote(token)}&n={a.n}")
    print("\n--- recent decisions " + "-" * 39)
    for row in d.get("decisions", []):
        print(f"  {row['at']}  {row['outcome']:<17} "
              f"{row.get('table_name') or '':<5} {row.get('detail') or ''}")

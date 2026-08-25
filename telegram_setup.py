#!/usr/bin/env python3
"""
Find the chat ID for your Telegram group.

  export TELEGRAM_BOT_TOKEN=123456:ABC-your-token
  python3 telegram_setup.py

Run it after you have created the group and added the bot, then sent
any message in the group. It prints the chat ID to put in TELEGRAM_CHAT_ID.

  python3 telegram_setup.py --send -1001234567890    # send a test message
"""
import json
import os
import sys
import urllib.parse
import urllib.request

TOKEN = os.environ.get("TELEGRAM_BOT_TOKEN", "")
if not TOKEN:
    sys.exit("Set TELEGRAM_BOT_TOKEN first (get it from @BotFather).")
BASE = f"https://api.telegram.org/bot{TOKEN}"


def api(method, params=None):
    url = f"{BASE}/{method}"
    data = urllib.parse.urlencode(params).encode() if params else None
    req = urllib.request.Request(url, data=data,
                                 method="POST" if params else "GET")
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return json.load(r)
    except urllib.error.HTTPError as e:
        return json.loads(e.read().decode())


def main():
    me = api("getMe")
    if not me.get("ok"):
        sys.exit(f"Bad token: {me.get('description')}")
    bot = me["result"]
    print(f"bot: @{bot['username']}  ({bot.get('first_name')})\n")

    if len(sys.argv) > 2 and sys.argv[1] == "--send":
        body = ("CLOSED OUT - F3\nSpencer\n$2,880.00 ($2,400.00 + $480.00 tip)\n"
                "Credit - 1:47 AM\n\n(test from toast-tablelist)")
        r = api("sendMessage", {"chat_id": sys.argv[2], "text": body})
        print("sent OK" if r.get("ok") else f"FAILED: {r.get('description')}")
        return

    up = api("getUpdates", {"timeout": "0", "limit": "100"})
    if not up.get("ok"):
        sys.exit(f"getUpdates failed: {up.get('description')}")

    chats = {}
    for u in up.get("result", []):
        for key in ("message", "my_chat_member", "channel_post",
                    "edited_message"):
            c = (u.get(key) or {}).get("chat")
            if c:
                chats[c["id"]] = c

    if not chats:
        print("No chats seen yet. Do this, then re-run:")
        print(f"  1. In Telegram, create a group")
        print(f"  2. Add @{bot['username']} to it")
        print(f"  3. Send any message in the group (e.g. /start)")
        return

    print("chats this bot can reach:\n")
    for cid, c in chats.items():
        kind = c.get("type")
        title = c.get("title") or c.get("username") or c.get("first_name") or ""
        star = "  <-- use this one" if kind in ("group", "supergroup") else ""
        print(f"   {cid:<18} {kind:<12} {title}{star}")

    groups = [cid for cid, c in chats.items()
              if c.get("type") in ("group", "supergroup")]
    if groups:
        print(f"\nexport TELEGRAM_CHAT_ID={groups[0]}")
        print(f"python3 telegram_setup.py --send {groups[0]}   # test it")


if __name__ == "__main__":
    import urllib.error
    main()

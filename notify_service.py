#!/usr/bin/env python3
"""
Toast close-out notifier.

Receives Toast `order_updated` webhooks, keeps only bottle-service tables,
and sends one SMS the moment every check on an order is paid.

Zero third-party dependencies - stdlib only.

Env:
  TOAST_WEBHOOK_SECRET   signing secret from the webhook subscription page
  PORT                   default 8080
  DRY_RUN                "1" = log the SMS instead of sending (default 1)
  TWILIO_ACCOUNT_SID     required unless DRY_RUN
  TWILIO_AUTH_TOKEN
  TWILIO_FROM            e.g. +15125550123
  SMS_TO                 comma-separated recipients
"""
import base64
import hashlib
import hmac
import json
import logging
import os
import queue
import sqlite3
import sys
import threading
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from zoneinfo import ZoneInfo

HERE = os.path.dirname(os.path.abspath(__file__))
STATE = os.environ.get("STATE_DIR") or os.path.expanduser("~/.toast-tablelist")
os.makedirs(STATE, exist_ok=True)
VENUE_TZ = ZoneInfo("America/Chicago")

SECRET = os.environ.get("TOAST_WEBHOOK_SECRET", "")
PORT = int(os.environ.get("PORT", "8080"))
DRY_RUN = os.environ.get("DRY_RUN", "1") == "1"
BACKEND = os.environ.get("NOTIFY_BACKEND", "telegram").lower()  # telegram | twilio | imessage
TW_SID = os.environ.get("TWILIO_ACCOUNT_SID", "")
TW_TOKEN = os.environ.get("TWILIO_AUTH_TOKEN", "")
TW_FROM = os.environ.get("TWILIO_FROM", "")
SMS_TO = [n.strip() for n in os.environ.get("SMS_TO", "").split(",") if n.strip()]
TG_TOKEN = os.environ.get("TELEGRAM_BOT_TOKEN", "")
TG_CHAT = os.environ.get("TELEGRAM_CHAT_ID", "")

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s  %(levelname)-7s %(message)s",
    handlers=[logging.StreamHandler(sys.stdout),
              logging.FileHandler(os.path.join(HERE, "notify.log"))])
log = logging.getLogger("notify")

with open(os.path.join(HERE, "table_mapping.json")) as f:
    _m = json.load(f)
TABLES = {g: v["toastName"] for g, v in _m["tables"].items()}
BOTTLE_RC = _m["bottleServiceRevenueCenterGuid"]
log.info("Watching %d bottle-service tables: %s",
         len(TABLES), ", ".join(sorted(TABLES.values())))

work = queue.Queue()

# ---------------------------------------------------------------- persistence
db = sqlite3.connect(os.path.join(STATE, "notify.db"),
                     check_same_thread=False, isolation_level=None)
db.execute("CREATE TABLE IF NOT EXISTS seen_event (guid TEXT PRIMARY KEY)")
db.execute("CREATE TABLE IF NOT EXISTS notified (order_guid TEXT PRIMARY KEY, at TEXT)")
_lock = threading.Lock()


def first_time(table, key):
    """True if this key has not been recorded before."""
    with _lock:
        try:
            if table == "seen_event":
                db.execute("INSERT INTO seen_event VALUES (?)", (key,))
            else:
                db.execute("INSERT INTO notified VALUES (?, ?)",
                           (key, datetime.now(timezone.utc).isoformat()))
            return True
        except sqlite3.IntegrityError:
            return False


# ------------------------------------------------------------ notification
def _send_imessage(body):
    """Send via Messages.app on this Mac. Texts come from the owner's number.

    Only works while this Mac is awake, unlocked and signed into Messages.
    If the recipient is not on iMessage, delivery relays through the paired
    iPhone, which must be reachable. Never use this from a cloud host.
    """
    import subprocess
    ok = True
    for to in SMS_TO:
        script = f'''
        on run
          set msg to {json.dumps(body)}
          set dest to {json.dumps(to)}
          tell application "Messages"
            try
              set svc to 1st account whose service type = iMessage
              send msg to participant dest of svc
            on error
              set svc to 1st account whose service type = SMS
              send msg to participant dest of svc
            end try
          end tell
        end run'''
        r = subprocess.run(["osascript", "-e", script],
                           capture_output=True, text=True, timeout=30)
        if r.returncode == 0:
            log.info("iMessage -> %s", to)
        else:
            ok = False
            log.error("iMessage to %s FAILED: %s", to, r.stderr.strip())
    if not ok:
        log.error("Check: Messages signed in? Automation permission granted to "
                  "Terminal under System Settings > Privacy & Security > Automation?")


def _send_telegram(body):
    """Post to a Telegram group. Everyone in the group gets a push."""
    data = urllib.parse.urlencode({"chat_id": TG_CHAT, "text": body}).encode()
    req = urllib.request.Request(
        f"https://api.telegram.org/bot{TG_TOKEN}/sendMessage",
        data=data, method="POST")
    req.add_header("Content-Type", "application/x-www-form-urlencoded")
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            if json.load(r).get("ok"):
                log.info("telegram -> chat %s", TG_CHAT)
            else:
                log.error("telegram rejected the message")
    except Exception as e:
        log.error("telegram FAILED: %s", e)


def send_sms(body):
    if DRY_RUN:
        log.info("[DRY RUN] would notify %s via %s:\n%s",
                 SMS_TO or "(no recipients configured)", BACKEND, body)
        return
    if BACKEND == "telegram":
        return _send_telegram(body)
    if BACKEND == "imessage":
        return _send_imessage(body)
    for to in SMS_TO:
        data = urllib.parse.urlencode(
            {"From": TW_FROM, "To": to, "Body": body}).encode()
        req = urllib.request.Request(
            f"https://api.twilio.com/2010-04-01/Accounts/{TW_SID}/Messages.json",
            data=data, method="POST")
        auth = base64.b64encode(f"{TW_SID}:{TW_TOKEN}".encode()).decode()
        req.add_header("Authorization", f"Basic {auth}")
        req.add_header("Content-Type", "application/x-www-form-urlencoded")
        try:
            with urllib.request.urlopen(req, timeout=20) as r:
                log.info("SMS -> %s (%s)", to, r.status)
        except Exception as e:
            log.error("SMS to %s FAILED: %s", to, e)


# ------------------------------------------------------------------- logic
def money(x):
    return f"${x:,.2f}"


def handle(msg):
    # Only dedupe when there is an event GUID to dedupe on. An empty key would
    # be inserted once and then silently swallow every later webhook.
    event_guid = msg.get("guid") or ""
    if event_guid and not first_time("seen_event", event_guid):
        return                                        # Toast retry

    order = (msg.get("details") or {}).get("order") or {}
    if order.get("voided") or order.get("deleted"):
        return

    tguid = (order.get("table") or {}).get("guid")
    if tguid not in TABLES:
        return                                        # bar, patio, anything else
    table = TABLES[tguid]

    checks = [c for c in (order.get("checks") or [])
              if not c.get("voided") and not c.get("deleted")]
    if not checks:
        return

    # closed out == every check has moved off OPEN.
    # (cash/no-tip checks sit at PAID until the nightly batch sets closedDate,
    #  so waiting for CLOSED would delay those until ~4am)
    if not all(c.get("paymentStatus") != "OPEN" for c in checks):
        return

    if not first_time("notified", order.get("guid", "")):
        return                                        # already texted; reopened check

    subtotal = sum(c.get("totalAmount") or 0 for c in checks)
    tips = sum(p.get("tipAmount") or 0
               for c in checks for p in (c.get("payments") or []))
    total = subtotal + tips

    tab = next((c.get("tabName") for c in checks if c.get("tabName")), "")
    guest = ""
    if tab:
        parts = tab.split()
        if parts and parts[0].lower() == table.lower():
            parts = parts[1:]
        guest = " ".join(parts).strip()

    when = datetime.now(VENUE_TZ).strftime("%-I:%M %p")
    tender = ", ".join(sorted({(p.get("type") or "?").title()
                               for c in checks for p in (c.get("payments") or [])}))

    lines = [f"CLOSED OUT - {table}"]
    if guest:
        lines.append(guest)
    lines.append(f"{money(total)} ({money(subtotal)} + {money(tips)} tip)")
    if len(checks) > 1:
        lines.append(f"{len(checks)} checks")
    lines.append(f"{tender} - {when}")
    body = "\n".join(lines)

    log.info("CLOSE %s | %s | %s", table, money(total), guest or "(no name)")
    send_sms(body)


def worker():
    while True:
        msg = work.get()
        try:
            handle(msg)
        except Exception:
            log.exception("handler error")
        finally:
            work.task_done()


# ------------------------------------------------------------------ server
class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *a):
        pass                                          # quiet default access log

    def _reply(self, code):
        self.send_response(code)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):
        if self.path == "/health":
            body = b'{"ok":true}'
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        else:
            self._reply(404)

    def do_POST(self):
        n = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(n)

        try:
            msg = json.loads(raw)
        except Exception:
            log.warning("non-JSON body, %d bytes", n)
            return self._reply(400)

        if SECRET:
            expect = base64.b64encode(hmac.new(
                SECRET.encode(),
                raw + str(msg.get("timestamp", "")).encode(),
                hashlib.sha256).digest()).decode()
            got = self.headers.get("Toast-Signature", "")
            if not hmac.compare_digest(expect, got):
                log.warning("BAD SIGNATURE (event %s)", msg.get("guid"))
                return self._reply(401)
        else:
            log.warning("TOAST_WEBHOOK_SECRET unset - signature NOT verified")

        # ACK first, work after. Toast enforces timeouts.
        self._reply(200)
        work.put(msg)


if __name__ == "__main__":
    if not DRY_RUN and BACKEND == "twilio" and not (TW_SID and TW_TOKEN and TW_FROM and SMS_TO):
        sys.exit("DRY_RUN=0 with NOTIFY_BACKEND=twilio but Twilio env vars are incomplete.")
    if not DRY_RUN and BACKEND == "telegram" and not (TG_TOKEN and TG_CHAT):
        sys.exit("DRY_RUN=0 with NOTIFY_BACKEND=telegram but "
                 "TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID are not set.")
    if not DRY_RUN and BACKEND == "imessage" and not SMS_TO:
        sys.exit("DRY_RUN=0 with NOTIFY_BACKEND=imessage but SMS_TO is empty.")
    threading.Thread(target=worker, daemon=True).start()
    dest = TG_CHAT if BACKEND == "telegram" else ", ".join(SMS_TO)
    mode = "DRY RUN (nothing sent)" if DRY_RUN else f"LIVE via {BACKEND} -> {dest}"
    log.info("listening on :%d  [%s]", PORT, mode)
    ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()

CREATE TABLE IF NOT EXISTS seen_event (
  guid TEXT PRIMARY KEY
);
CREATE TABLE IF NOT EXISTS notified (
  order_guid TEXT PRIMARY KEY,
  at TEXT
);

CREATE TABLE IF NOT EXISTS decline (
  payment_guid  TEXT PRIMARY KEY,
  order_guid    TEXT,
  business_date TEXT,
  place         TEXT,
  is_table      INTEGER,
  amount        REAL,
  card          TEXT,
  last4         TEXT,
  tab_name      TEXT,
  status        TEXT,
  at            TEXT
);
CREATE INDEX IF NOT EXISTS decline_by_order ON decline(order_guid);
CREATE INDEX IF NOT EXISTS decline_by_date  ON decline(business_date);

-- Table minimums, set from Telegram or wrangler. Kept here rather than in a
-- CSV so they can be changed from a phone during service.
CREATE TABLE IF NOT EXISTS table_minimum (
  table_name TEXT PRIMARY KEY,
  minimum    REAL NOT NULL,
  updated_at TEXT
);

-- One alert per checkpoint per night.
CREATE TABLE IF NOT EXISTS min_alert (
  business_date TEXT,
  checkpoint    TEXT,
  at            TEXT,
  PRIMARY KEY (business_date, checkpoint)
);

-- Cached Toast bearer token; the login endpoint is rate-limited.
CREATE TABLE IF NOT EXISTS toast_token (
  id         INTEGER PRIMARY KEY,
  token      TEXT,
  expires_at INTEGER
);

-- Generic lookup cache (employees, etc). Config data changes rarely.
CREATE TABLE IF NOT EXISTS lookup_cache (
  name    TEXT PRIMARY KEY,
  payload TEXT,
  at      TEXT
);

-- Who is a float on a given night is a staffing fact, not something the order
-- data reveals. role: 'float' to label them, 'never' to exclude them.
CREATE TABLE IF NOT EXISTS staff_role (
  name TEXT PRIMARY KEY,
  role TEXT NOT NULL
);

-- Per-night float overrides. A row here beats the standing staff_role entry,
-- because who floats can change from one night to the next.
CREATE TABLE IF NOT EXISTS staff_night (
  business_date TEXT,
  name          TEXT,
  role          TEXT NOT NULL,
  PRIMARY KEY (business_date, name)
);

-- Short-lived snapshot of a night's computed rows. Makes repeat loads instant
-- and keeps a busy shift from hammering the Toast API.
CREATE TABLE IF NOT EXISTS spend_cache (
  business_date TEXT PRIMARY KEY,
  payload       TEXT,
  at            TEXT
);

-- ---------------------------------------------------------------- diagnostics
-- Counters and last-seen timestamps, so "did Toast reach us at all?" can be
-- answered from /health without a live `wrangler tail`. Added after three
-- nights of close-out silence that nothing on the box could explain.
CREATE TABLE IF NOT EXISTS meta (
  k TEXT PRIMARY KEY,
  v TEXT
);

-- A rolling tail of the webhook decisions worth explaining: anything rejected
-- at the door, anything on a watched table, anything that arrived with no
-- table. Trimmed to the last 500 rows by the nightly cron.
CREATE TABLE IF NOT EXISTS decisions (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  at         TEXT,
  event_guid TEXT,
  order_guid TEXT,
  table_name TEXT,
  outcome    TEXT,
  detail     TEXT
);
CREATE INDEX IF NOT EXISTS decisions_at ON decisions (at);

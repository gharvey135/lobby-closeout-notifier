CREATE TABLE IF NOT EXISTS seen_event (
  guid TEXT PRIMARY KEY
);
CREATE TABLE IF NOT EXISTS notified (
  order_guid TEXT PRIMARY KEY,
  at TEXT
);

-- Counters and last-seen timestamps, so "did Toast reach us at all?" can be
-- answered from /health without a live `wrangler tail`.
CREATE TABLE IF NOT EXISTS meta (
  k TEXT PRIMARY KEY,
  v TEXT
);

-- A rolling tail of the decisions worth explaining: anything rejected at the
-- door, anything on a watched table, anything that arrived with no table.
-- Trimmed to the last 500 rows by the nightly cron.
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

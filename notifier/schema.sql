-- Lobby close-out notifier. Its own database - shares nothing with the
-- `lobby-closeout` worker's D1.

-- Toast retries an event; the guid tells us we have seen it.
CREATE TABLE IF NOT EXISTS seen_event (
  guid TEXT PRIMARY KEY
);

-- One message per order, ever. Shared by the webhook path and the poll, so a
-- table cannot be announced twice no matter which one notices it first.
CREATE TABLE IF NOT EXISTS notified (
  order_guid TEXT PRIMARY KEY,
  at         TEXT,
  via        TEXT          -- 'webhook' or 'poll', so you can see which works
);

-- Counters and last-seen timestamps, so "did Toast reach us at all?" can be
-- answered from /health without a live `wrangler tail`.
CREATE TABLE IF NOT EXISTS meta (
  k TEXT PRIMARY KEY,
  v TEXT
);

-- A rolling tail of the decisions worth explaining: anything rejected at the
-- door, anything on a watched table, anything that arrived with no table.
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

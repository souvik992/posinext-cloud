-- 0023_menu_times.sql — Menu timings (product owner, 2026-12-01). New table only.
-- A row: that category or dish sells only in these windows (JSON, shared menuTimesSchema: days 0 = Sunday, "HH:MM"
-- from/to in outlet time, past midnight allowed). No row: all day. A dish needs its own windows and its categories'.
CREATE TABLE menu_times (
  kind TEXT NOT NULL CHECK (kind IN ('category', 'item')),
  ref_id TEXT NOT NULL,
  windows_json TEXT NOT NULL,
  PRIMARY KEY (kind, ref_id)
) WITHOUT ROWID;

-- 0022_menu_channel_off.sql — Menu on/off per channel (product owner, 2026-11-29). New table only.
-- A row: the dish is switched off on that channel (POS, website, app, Swiggy, Zomato) and stays on elsewhere.
-- No row: it sells there (unless menu_item.available = 0, sold out everywhere). Rows are removed when it goes back on.
CREATE TABLE menu_item_channel_off (
  item_id TEXT NOT NULL REFERENCES menu_item(id),
  channel TEXT NOT NULL CHECK (channel IN ('pos', 'website', 'app', 'swiggy', 'zomato')),
  off_at  TEXT NOT NULL,
  off_by  TEXT,
  PRIMARY KEY (item_id, channel)
) WITHOUT ROWID;

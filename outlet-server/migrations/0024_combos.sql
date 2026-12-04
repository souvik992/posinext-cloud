-- 0024_combos.sql — Combos (product owner, 2026-12-01). New tables only.
-- A menu item with combo groups is a combo: sold at its own price and GST rate. A fixed group's dishes always come; a
-- choice group offers options to choose (min..max). Options keep their ids: online orders name them (cmb:<id>).
CREATE TABLE combo_group (
  id TEXT PRIMARY KEY,
  combo_item_id TEXT NOT NULL REFERENCES menu_item(id),
  name TEXT NOT NULL,
  fixed INTEGER NOT NULL DEFAULT 0,
  min_select INTEGER NOT NULL DEFAULT 1,
  max_select INTEGER NOT NULL DEFAULT 1,
  sort INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_combo_group_item ON combo_group (combo_item_id);

CREATE TABLE combo_option (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL REFERENCES combo_group(id),
  item_id TEXT NOT NULL REFERENCES menu_item(id),
  variant_id TEXT REFERENCES variant(id),
  qty INTEGER NOT NULL DEFAULT 1 CHECK (qty BETWEEN 1 AND 20),
  extra_paise INTEGER NOT NULL DEFAULT 0 CHECK (extra_paise >= 0),
  sort INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_combo_option_group ON combo_option (group_id);

-- On an order a combo is its own priced line (the parent) plus one ₹0 line per dish it brings (the components), so
-- every dish goes to its own kitchen, uses its own recipe and shows on the kitchen screens. A row links a component.
CREATE TABLE order_item_combo (
  order_item_id TEXT PRIMARY KEY REFERENCES order_item(id),
  parent_id TEXT NOT NULL REFERENCES order_item(id),
  option_id TEXT,
  qty_per INTEGER NOT NULL CHECK (qty_per >= 1)
);
CREATE INDEX idx_order_item_combo_parent ON order_item_combo (parent_id);

-- השוואת מחירי סופרמרקט: קטלוג מוצרים, מחירים לפי סניף, התאמות והגדרת עיר.
-- בטוח להרצה חוזרת.

CREATE TABLE IF NOT EXISTS price_stores (
  chain      TEXT NOT NULL,
  store_id   TEXT NOT NULL,
  store_name TEXT,
  address    TEXT,
  city_code  TEXT,
  city_name  TEXT,
  PRIMARY KEY (chain, store_id)
);

CREATE TABLE IF NOT EXISTS price_catalog (
  item_code    TEXT PRIMARY KEY,
  item_name    TEXT NOT NULL,
  manufacturer TEXT,
  quantity     TEXT,
  unit         TEXT,
  is_weighted  BOOLEAN DEFAULT false,
  store_count  INT DEFAULT 0
);
CREATE INDEX IF NOT EXISTS price_catalog_name_idx ON price_catalog (item_name);

CREATE TABLE IF NOT EXISTS store_prices (
  chain       TEXT NOT NULL,
  store_id    TEXT NOT NULL,
  item_code   TEXT NOT NULL,
  price       NUMERIC,
  unit_price  NUMERIC,
  promo_price NUMERIC,
  promo_text  TEXT,
  updated_at  TIMESTAMPTZ DEFAULT now(),
  PRIMARY KEY (chain, store_id, item_code)
);
CREATE INDEX IF NOT EXISTS store_prices_item_idx ON store_prices (item_code);

CREATE TABLE IF NOT EXISTS price_matches (
  household_id UUID NOT NULL,
  item_key     TEXT NOT NULL,
  item_code    TEXT NOT NULL,
  PRIMARY KEY (household_id, item_key)
);

CREATE TABLE IF NOT EXISTS price_settings (
  household_id UUID PRIMARY KEY,
  city_code    TEXT NOT NULL DEFAULT '70',
  city_name    TEXT NOT NULL DEFAULT 'אשדוד'
);
INSERT INTO price_settings (household_id) VALUES ('92e1a987-99b7-41ec-93fb-ae2ada2bcf72')
  ON CONFLICT DO NOTHING;

-- הרשאות: מחירים לקריאה בלבד מהאפליקציה (הכתיבה רק מהמשימה היומית עם מפתח שירות)
GRANT SELECT ON price_stores, price_catalog, store_prices TO anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON price_matches, price_settings TO anon, authenticated;

ALTER TABLE price_stores   ENABLE ROW LEVEL SECURITY;
ALTER TABLE price_catalog  ENABLE ROW LEVEL SECURITY;
ALTER TABLE store_prices   ENABLE ROW LEVEL SECURITY;
ALTER TABLE price_matches  ENABLE ROW LEVEL SECURITY;
ALTER TABLE price_settings ENABLE ROW LEVEL SECURITY;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE policyname='pc_read' AND tablename='price_stores') THEN
    CREATE POLICY pc_read ON price_stores FOR SELECT USING (true); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE policyname='pc_read' AND tablename='price_catalog') THEN
    CREATE POLICY pc_read ON price_catalog FOR SELECT USING (true); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE policyname='pc_read' AND tablename='store_prices') THEN
    CREATE POLICY pc_read ON store_prices FOR SELECT USING (true); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE policyname='pc_all' AND tablename='price_matches') THEN
    CREATE POLICY pc_all ON price_matches FOR ALL USING (true) WITH CHECK (true); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE policyname='pc_all' AND tablename='price_settings') THEN
    CREATE POLICY pc_all ON price_settings FOR ALL USING (true) WITH CHECK (true); END IF;
END $$;

-- rbx-pulse 0.2.0: streams (write-once stores of item batches) and the tenant guard.
-- Idempotent: safe to re-run.

-- ---------------------------------------------------------------- tenant

-- The universe this database holds. One row, claimed by the first sync; a config for
-- another universe is refused, so two universes never mix in one database.
CREATE TABLE IF NOT EXISTS tenant (
  universe_id TEXT PRIMARY KEY,
  claimed_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------- streams
-- Write-once stores whose keys each hold a batch of items for many players (session
-- telemetry, logs). stream_batch and stream_item are what was read; every other stream
-- table is rebuilt from them by `pulse extract`.

-- One row per key read. A key is never fetched again once it has a row.
CREATE TABLE IF NOT EXISTS stream_batch (
  id                  BIGSERIAL PRIMARY KEY,
  stream              TEXT NOT NULL,
  key                 TEXT NOT NULL,
  header              JSONB NOT NULL,                   -- the value without its item list
  item_count          INTEGER NOT NULL,                 -- items stored from this key
  skipped_test        INTEGER NOT NULL DEFAULT 0,       -- test items dropped (includeTest: false)
  bytes               INTEGER NOT NULL,
  revision_id         TEXT,
  revision_created_at TIMESTAMPTZ,
  entry_created_at    TIMESTAMPTZ,
  fetched_at          TIMESTAMPTZ NOT NULL,
  sync_run_id         BIGINT REFERENCES sync_run(id) ON DELETE SET NULL,
  UNIQUE (stream, key)
);

-- One row per item, upserted on its configured id. Columns other than body are derived.
CREATE TABLE IF NOT EXISTS stream_item (
  id             BIGSERIAL PRIMARY KEY,
  stream         TEXT NOT NULL,
  item_id        TEXT NOT NULL,
  batch_id       BIGINT NOT NULL REFERENCES stream_batch(id) ON DELETE CASCADE,
  user_id        BIGINT,
  is_test        BOOLEAN NOT NULL DEFAULT false,
  group_id       TEXT,
  seq            INTEGER,
  is_final       BOOLEAN NOT NULL DEFAULT false,
  start_at       TIMESTAMPTZ,
  end_at         TIMESTAMPTZ,
  content_hash   TEXT NOT NULL,
  body           JSONB NOT NULL,
  extracted_hash TEXT,                                  -- stream config hash it was extracted with
  UNIQUE (stream, item_id)
);
CREATE INDEX IF NOT EXISTS stream_item_start ON stream_item (stream, start_at);
CREATE INDEX IF NOT EXISTS stream_item_group ON stream_item (stream, group_id);
CREATE INDEX IF NOT EXISTS stream_item_user ON stream_item (user_id);
CREATE INDEX IF NOT EXISTS stream_item_batch ON stream_item (batch_id);

-- Every scalar leaf of an item: path {economy,gold,ins,Sell} -> 120.
CREATE TABLE IF NOT EXISTS stream_value (
  item_id BIGINT NOT NULL REFERENCES stream_item(id) ON DELETE CASCADE,
  path    TEXT[] NOT NULL,
  num     DOUBLE PRECISION,
  text    TEXT,
  PRIMARY KEY (item_id, path)
);
CREATE INDEX IF NOT EXISTS stream_value_path ON stream_value (path);

-- Lists inside items, harvested by the stream's `events` definitions.
CREATE TABLE IF NOT EXISTS stream_event (
  id      BIGSERIAL PRIMARY KEY,
  item_id BIGINT NOT NULL REFERENCES stream_item(id) ON DELETE CASCADE,
  key     TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  type    TEXT NOT NULL,
  data    TEXT NOT NULL DEFAULT '',
  ts      TIMESTAMPTZ NOT NULL,
  attrs   JSONB,
  UNIQUE (item_id, key, ordinal)
);
CREATE INDEX IF NOT EXISTS stream_event_type_ts ON stream_event (type, ts);

-- Items sharing a group id, combined (a session from its segments).
CREATE TABLE IF NOT EXISTS stream_group (
  stream     TEXT NOT NULL,
  group_id   TEXT NOT NULL,
  user_id    BIGINT,
  is_test    BOOLEAN NOT NULL,
  items      INTEGER NOT NULL,
  first_seq  INTEGER,
  last_seq   INTEGER,
  missing    INTEGER,                                   -- seq numbers absent between first and last
  complete   BOOLEAN NOT NULL,                          -- the final item is present
  start_at   TIMESTAMPTZ,
  end_at     TIMESTAMPTZ,
  PRIMARY KEY (stream, group_id)
);
CREATE INDEX IF NOT EXISTS stream_group_start ON stream_group (stream, start_at);
CREATE INDEX IF NOT EXISTS stream_group_user ON stream_group (user_id);

-- A group's values, combined by the stream's rollup rules.
CREATE TABLE IF NOT EXISTS stream_group_value (
  stream   TEXT NOT NULL,
  group_id TEXT NOT NULL,
  path     TEXT[] NOT NULL,
  num      DOUBLE PRECISION,
  text     TEXT,
  PRIMARY KEY (stream, group_id, path),
  FOREIGN KEY (stream, group_id) REFERENCES stream_group (stream, group_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS stream_group_value_path ON stream_group_value (path);

-- Values with their item's columns and a dotted `key`, for ad hoc SQL and dashboards.
CREATE OR REPLACE VIEW v_stream_value AS
  SELECT i.stream, i.id AS item_pk, i.item_id, i.user_id, i.is_test, i.group_id, i.seq,
         i.start_at, i.end_at, array_to_string(v.path, '.') AS key, v.path, v.num, v.text
    FROM stream_value v
    JOIN stream_item i ON i.id = v.item_id;

CREATE OR REPLACE VIEW v_stream_group_value AS
  SELECT g.stream, g.group_id, g.user_id, g.is_test, g.complete, g.items, g.start_at, g.end_at,
         array_to_string(v.path, '.') AS key, v.path, v.num, v.text
    FROM stream_group_value v
    JOIN stream_group g ON g.stream = v.stream AND g.group_id = v.group_id;

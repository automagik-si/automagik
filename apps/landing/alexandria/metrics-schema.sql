-- Dedicated Public Metrics DB for Alexandria (Cloudflare D1 binding: ALEXANDRIA_METRICS_DB).
-- Strictly isolated from EU WAITLIST_DB PII. Zero private hostnames, zero IPs, zero user data.

CREATE TABLE IF NOT EXISTS metrics_feeds (
  feed_name TEXT PRIMARY KEY,
  payload_json TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  schema_version TEXT NOT NULL,
  updated_at_utc TEXT NOT NULL,
  published_at_utc TEXT NOT NULL,
  source_repo TEXT NOT NULL DEFAULT '',
  source_commit TEXT NOT NULL DEFAULT '',
  published_by TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS metrics_feed_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  feed_name TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  schema_version TEXT NOT NULL,
  updated_at_utc TEXT NOT NULL,
  published_at_utc TEXT NOT NULL,
  source_repo TEXT NOT NULL DEFAULT '',
  source_commit TEXT NOT NULL DEFAULT '',
  published_by TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_metrics_feed_history_lookup
  ON metrics_feed_history (feed_name, published_at_utc DESC);

CREATE TABLE IF NOT EXISTS benchmark_runs (
  run_id TEXT PRIMARY KEY,
  suite TEXT NOT NULL,
  model_id TEXT NOT NULL,
  recipe_id TEXT,
  metric_name TEXT NOT NULL,
  metric_value REAL NOT NULL,
  unit TEXT NOT NULL,
  wh_per_1m REAL,
  usd_per_1m_blended REAL,
  verified_at_utc TEXT NOT NULL,
  receipt_url TEXT,
  raw_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_benchmark_runs_suite_time
  ON benchmark_runs (suite, verified_at_utc DESC);

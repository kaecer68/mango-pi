-- Marketing OS tenant-level catalog.db schema (M2)
-- 每個租戶各自持有獨立的 catalog.db，實體隔離。

CREATE TABLE IF NOT EXISTS campaigns (
  id TEXT PRIMARY KEY,
  brand_id TEXT NOT NULL,
  mode TEXT NOT NULL,
  pipeline_id TEXT NOT NULL,
  current_stage TEXT,
  status TEXT NOT NULL,
  total_cost_usd REAL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS assets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sha256 TEXT UNIQUE NOT NULL,
  tenant_id TEXT NOT NULL,
  brand_id TEXT NOT NULL,
  campaign_id TEXT,
  brief_id TEXT,
  file_path TEXT NOT NULL,
  media_type TEXT NOT NULL,
  asset_type TEXT,
  aspect_ratio TEXT,
  width INTEGER,
  height INTEGER,
  duration_sec REAL,
  generator_adapter TEXT,
  render_strategy TEXT,
  selling_axis TEXT,
  status TEXT NOT NULL,
  human_score INTEGER,
  human_notes TEXT,
  license_type TEXT NOT NULL,
  commercial_cleared INTEGER NOT NULL DEFAULT 0,
  vlm_tags_json TEXT,
  lineage_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS usage_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  timestamp TEXT NOT NULL,
  campaign_id TEXT,
  task_id TEXT,
  role_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  input_tokens INTEGER DEFAULT 0,
  cached_tokens INTEGER DEFAULT 0,
  output_tokens INTEGER DEFAULT 0,
  media_units INTEGER DEFAULT 0,
  estimated_usd REAL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS loop_locks (
  tenant_id TEXT NOT NULL,
  brand_id TEXT NOT NULL,
  loop_id TEXT NOT NULL,
  acquired_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  owner TEXT NOT NULL,
  PRIMARY KEY (tenant_id, brand_id, loop_id)
);

CREATE TABLE IF NOT EXISTS performance_metrics (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_id INTEGER,
  campaign_id TEXT,
  brand_id TEXT NOT NULL,
  channel TEXT NOT NULL,
  selling_axis TEXT,
  utm_campaign TEXT,
  impressions INTEGER DEFAULT 0,
  clicks INTEGER DEFAULT 0,
  conversions INTEGER DEFAULT 0,
  ctr REAL DEFAULT 0,
  recorded_at TEXT NOT NULL
);

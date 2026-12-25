-- MANGO-PI tenant-level catalog.db schema (M2)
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


-- Stage 4A：logical asset 的 immutable version / blob / durable job
CREATE TABLE IF NOT EXISTS asset_blobs (
  sha256 TEXT PRIMARY KEY,
  file_path TEXT NOT NULL,
  media_type TEXT NOT NULL,
  bytes INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS asset_versions (
  version_id TEXT PRIMARY KEY,
  asset_id INTEGER NOT NULL,
  version_number INTEGER NOT NULL,
  parent_version_id TEXT,
  sha256 TEXT NOT NULL,
  file_path TEXT NOT NULL,
  media_type TEXT NOT NULL,
  width INTEGER,
  height INTEGER,
  operation TEXT NOT NULL DEFAULT 'legacy_import',
  generator_spec_json TEXT,
  qa_report_json TEXT,
  proposal_id TEXT,
  task_id TEXT,
  variant_index INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'draft',
  commercial_cleared INTEGER NOT NULL DEFAULT 0,
  license_type TEXT NOT NULL DEFAULT 'owned',
  metadata_json TEXT,
  is_current INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  UNIQUE(asset_id, version_number)
);

CREATE INDEX IF NOT EXISTS idx_asset_versions_asset ON asset_versions(asset_id, version_number);
CREATE INDEX IF NOT EXISTS idx_asset_versions_parent ON asset_versions(parent_version_id);

CREATE TABLE IF NOT EXISTS asset_jobs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  brand_id TEXT NOT NULL,
  campaign_id TEXT,
  asset_id INTEGER NOT NULL,
  source_version_id TEXT,
  source_sha256 TEXT,
  operation TEXT NOT NULL,
  status TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  proposal_id TEXT,
  profile_id TEXT,
  profile_revision INTEGER,
  route_fingerprint TEXT,
  source_scope_json TEXT,
  write_target_json TEXT,
  adapter_name TEXT,
  adapter_operations_json TEXT,
  adapter_supports_abort_signal INTEGER NOT NULL DEFAULT 0,
  adapter_supports_idempotency INTEGER NOT NULL DEFAULT 0,
  prompt TEXT NOT NULL,
  width INTEGER,
  height INTEGER,
  aspect_ratio TEXT,
  variant_count INTEGER NOT NULL DEFAULT 1,
  max_generations INTEGER NOT NULL DEFAULT 1,
  max_qa_checks INTEGER NOT NULL DEFAULT 1,
  cost_limit_usd REAL,
  currency TEXT NOT NULL DEFAULT 'USD',
  estimated_cost_usd REAL,
  actual_cost_usd REAL NOT NULL DEFAULT 0,
  actual_cost_unknown INTEGER NOT NULL DEFAULT 0,
  media_units INTEGER NOT NULL DEFAULT 0,
  staging_dir TEXT,
  staging_files_json TEXT,
  committed_version_ids_json TEXT,
  staging_manifest_json TEXT,
  qa_report_json TEXT,
  error_code TEXT,
  error_message TEXT,
  usage_recorded INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_asset_jobs_asset ON asset_jobs(asset_id, created_at);
CREATE INDEX IF NOT EXISTS idx_asset_jobs_status ON asset_jobs(status);

CREATE TABLE IF NOT EXISTS asset_job_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id TEXT NOT NULL,
  at TEXT NOT NULL,
  status TEXT NOT NULL,
  detail_json TEXT
);

CREATE INDEX IF NOT EXISTS idx_asset_job_events_job ON asset_job_events(job_id, id);


CREATE TABLE IF NOT EXISTS asset_job_usage (
  job_id TEXT NOT NULL,
  variant_index INTEGER NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  media_units INTEGER NOT NULL DEFAULT 0,
  estimated_usd REAL,
  cost_known INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  PRIMARY KEY (job_id, variant_index)
);

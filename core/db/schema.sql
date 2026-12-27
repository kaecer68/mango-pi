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
  -- 未知成本必須保持 NULL（proposal §10.1；不得 ?? 0 偽裝）
  estimated_usd REAL,
  -- Phase 1 bot attribution columns（舊 DB 由 migrateBotColumns 補欄）
  actor_type TEXT,
  actor_id TEXT,
  bot_id TEXT,
  bot_revision INTEGER,
  effective_bot_digest TEXT,
  resolved_model_digest TEXT,
  project_config_digest TEXT,
  role_execution_context_digest TEXT,
  policy_digest TEXT,
  purpose TEXT,
  model_source TEXT,
  conversation_id TEXT,
  request_id TEXT,
  proposal_id TEXT,
  a2a_task_id TEXT,
  attempt_id TEXT,
  call_index INTEGER,
  journal_id TEXT,
  cost_unknown INTEGER NOT NULL DEFAULT 0,
  CHECK (
    actor_type IS NULL OR actor_type NOT IN ('bot','orchestrator') OR (
      role_execution_context_digest IS NOT NULL AND policy_digest IS NOT NULL
    )
  )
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
  bot_id TEXT,
  effective_bot_digest TEXT,
  resolved_model_digest TEXT,
  role_execution_context_digest TEXT,
  policy_digest TEXT,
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
  finished_at TEXT,
  bot_id TEXT,
  bot_revision INTEGER,
  effective_bot_digest TEXT,
  resolved_model_digest TEXT,
  project_config_digest TEXT,
  role_execution_context_digest TEXT,
  policy_digest TEXT,
  conversation_id TEXT,
  a2a_task_id TEXT,
  purpose TEXT,
  model_source TEXT,
  attempt_id TEXT,
  fence_token INTEGER NOT NULL DEFAULT 0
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

-- ═══════════════════════════════════════════════════════════════════════════
-- Phase 1：Role Agent Bot（pre-cutover）durable 表
-- 全部 IF NOT EXISTS；舊 DB 重開時 schema.sql 會自動建立新表。
-- 注意：不可在此預先建立依賴「舊表新欄位」的 index（舊 DB 欄位由 migrateBotColumns 補）。
-- ═══════════════════════════════════════════════════════════════════════════

-- bot 修訂觀測（append-only 歷史投影；不是設定來源）
CREATE TABLE IF NOT EXISTS bot_revisions (
  bot_id TEXT NOT NULL,
  effective_bot_digest TEXT NOT NULL,
  base_digest TEXT,
  override_digest TEXT,
  bot_revision INTEGER NOT NULL,
  sanitized_snapshot_json TEXT NOT NULL,
  model_section_digest TEXT NOT NULL,
  capability_section_digest TEXT NOT NULL,
  a2a_section_digest TEXT NOT NULL,
  prompt_section_digest TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  PRIMARY KEY (bot_id, effective_bot_digest)
);

CREATE TABLE IF NOT EXISTS bot_conversations (
  conversation_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  bot_revision INTEGER NOT NULL,
  effective_bot_digest TEXT NOT NULL,
  scope_kind TEXT NOT NULL CHECK (scope_kind IN ('tenant','brand','campaign')),
  brand_id TEXT,
  campaign_id TEXT,
  created_scope_key TEXT NOT NULL,
  title TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','archived','deleted')),
  retention_until TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (
    (scope_kind = 'tenant'   AND brand_id IS NULL AND campaign_id IS NULL) OR
    (scope_kind = 'brand'    AND brand_id IS NOT NULL AND campaign_id IS NULL) OR
    (scope_kind = 'campaign' AND brand_id IS NOT NULL AND campaign_id IS NOT NULL)
  )
);
CREATE INDEX IF NOT EXISTS idx_bot_conversations_bot
  ON bot_conversations(tenant_id, bot_id, status, updated_at);

CREATE TABLE IF NOT EXISTS bot_chat_requests (
  request_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  idempotency_digest TEXT NOT NULL,
  execution_binding_digest TEXT,
  status TEXT NOT NULL CHECK (status IN
    ('pending','in_progress','completed','failed','needs_reconcile','cancelled')),
  attempt_id TEXT,
  attempt_no INTEGER NOT NULL DEFAULT 0,
  fence_token INTEGER NOT NULL DEFAULT 0,
  lease_owner TEXT,
  lease_expires_at TEXT,
  response_json TEXT,
  error_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  UNIQUE (tenant_id, conversation_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_bot_chat_requests_conv
  ON bot_chat_requests(tenant_id, conversation_id, created_at);

CREATE TABLE IF NOT EXISTS bot_messages (
  message_id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  message_seq INTEGER NOT NULL DEFAULT 0,
  role TEXT NOT NULL CHECK (role IN ('user','assistant','tool','system')),
  content_text TEXT,
  content_json TEXT,
  scope_key TEXT NOT NULL,
  source_scope_json TEXT NOT NULL,
  write_target_json TEXT,
  route_fingerprint TEXT,
  role_execution_context_digest TEXT,
  policy_digest TEXT,
  profile_id TEXT,
  profile_revision INTEGER,
  effective_bot_digest TEXT NOT NULL,
  resolved_model_digest TEXT,
  project_config_digest TEXT,
  model_provider TEXT,
  model_id TEXT,
  model_purpose TEXT,
  model_source TEXT,
  idempotency_digest TEXT NOT NULL,
  execution_binding_digest TEXT,
  input_tokens INTEGER,
  cached_tokens INTEGER,
  output_tokens INTEGER,
  estimated_usd REAL,
  cost_unknown INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  UNIQUE (conversation_id, seq),
  UNIQUE (request_id, role, message_seq)
);
CREATE INDEX IF NOT EXISTS idx_bot_messages_conv ON bot_messages(conversation_id, seq);
CREATE INDEX IF NOT EXISTS idx_bot_messages_req ON bot_messages(request_id, message_seq);

CREATE TABLE IF NOT EXISTS bot_proposals (
  proposal_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  bot_revision INTEGER NOT NULL,
  effective_bot_digest TEXT NOT NULL,
  resolved_model_digest TEXT,
  project_config_digest TEXT,
  role_execution_context_digest TEXT NOT NULL,
  policy_digest TEXT NOT NULL,
  conversation_id TEXT,
  a2a_task_id TEXT,
  kind TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  source_scope_json TEXT NOT NULL,
  write_target_json TEXT,
  profile_id TEXT NOT NULL,
  profile_revision INTEGER NOT NULL,
  route_fingerprint TEXT NOT NULL,
  target_json TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  confirmation_json TEXT NOT NULL,
  idempotency_digest TEXT NOT NULL,
  confirmation_digest TEXT,
  execution_digest TEXT,
  confirmed_by TEXT,
  confirmed_at TEXT,
  grantor_principal TEXT,
  grantor_scope_json TEXT,
  grantor_route_fingerprint TEXT,
  grantor_grant_count INTEGER NOT NULL DEFAULT 0,
  to_bot_id TEXT,
  to_bot_digest TEXT,
  to_resolved_model_digest TEXT,
  recipient_route_fingerprint TEXT,
  recipient_policy_digest TEXT,
  recipient_role_execution_context_digest TEXT,
  recipient_profile_id TEXT,
  recipient_profile_revision INTEGER,
  idempotency_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempt_id TEXT,
  attempt_no INTEGER NOT NULL DEFAULT 0,
  fence_token INTEGER NOT NULL DEFAULT 0,
  lease_owner TEXT,
  lease_expires_at TEXT,
  result_json TEXT,
  error_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  CHECK (grantor_grant_count = 0 OR grantor_route_fingerprint IS NOT NULL),
  CHECK (kind <> 'dispatch_a2a_task' OR (
    to_bot_id IS NOT NULL AND
    to_bot_digest IS NOT NULL AND
    to_resolved_model_digest IS NOT NULL AND
    recipient_route_fingerprint IS NOT NULL AND
    recipient_policy_digest IS NOT NULL AND
    recipient_role_execution_context_digest IS NOT NULL AND
    recipient_profile_id IS NOT NULL AND
    recipient_profile_revision IS NOT NULL
  )),
  UNIQUE (tenant_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_bot_proposals_bot ON bot_proposals(tenant_id, bot_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_bot_proposals_task ON bot_proposals(tenant_id, a2a_task_id, status);

CREATE TABLE IF NOT EXISTS a2a_tasks (
  task_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  from_bot_id TEXT NOT NULL,
  from_bot_digest TEXT NOT NULL,
  from_resolved_model_digest TEXT NOT NULL,
  to_bot_id TEXT NOT NULL,
  to_bot_digest TEXT NOT NULL,
  to_resolved_model_digest TEXT NOT NULL,
  grantor_principal TEXT NOT NULL,
  grantor_scope_json TEXT NOT NULL,
  grantor_route_fingerprint TEXT,
  grantor_grant_count INTEGER NOT NULL DEFAULT 0,
  sender_policy_digest TEXT NOT NULL,
  recipient_policy_digest TEXT NOT NULL,
  sender_role_execution_context_digest TEXT NOT NULL,
  recipient_role_execution_context_digest TEXT NOT NULL,
  parent_task_id TEXT,
  hop INTEGER NOT NULL DEFAULT 0,
  visited_bots_json TEXT NOT NULL,
  origin_conversation_id TEXT,
  recipient_conversation_id TEXT,
  source_scope_json TEXT NOT NULL,
  write_target_json TEXT,
  handoff_brief TEXT NOT NULL,
  requested_tools_json TEXT NOT NULL,
  requested_proposal_kinds_json TEXT NOT NULL,
  output_contract_json TEXT NOT NULL,
  artifact_grants_json TEXT NOT NULL,
  purpose TEXT NOT NULL,
  budget_json TEXT NOT NULL,
  max_calls INTEGER NOT NULL CHECK (max_calls >= 1),
  idempotency_digest TEXT NOT NULL,
  confirmation_digest TEXT NOT NULL,
  execution_digest TEXT NOT NULL,
  confirmed_by TEXT NOT NULL,
  confirmed_at TEXT NOT NULL,
  requires_human_confirm INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'awaiting_confirmation',
  attempt_id TEXT,
  attempt_no INTEGER NOT NULL DEFAULT 0,
  fence_token INTEGER NOT NULL DEFAULT 0,
  lease_owner TEXT,
  lease_expires_at TEXT,
  calls_started INTEGER NOT NULL DEFAULT 0,
  pending_proposal_id TEXT,
  pending_job_id TEXT,
  idempotency_key TEXT NOT NULL,
  sender_route_fingerprint TEXT NOT NULL,
  recipient_route_fingerprint TEXT NOT NULL,
  recipient_profile_id TEXT NOT NULL,
  recipient_profile_revision INTEGER NOT NULL,
  error_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  CHECK (grantor_grant_count = 0 OR grantor_route_fingerprint IS NOT NULL),
  UNIQUE (tenant_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_a2a_tasks_inbox ON a2a_tasks(tenant_id, to_bot_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_a2a_tasks_outbox ON a2a_tasks(tenant_id, from_bot_id, created_at);

CREATE TABLE IF NOT EXISTS a2a_messages (
  message_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  sender_bot_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  content_text TEXT,
  content_json TEXT,
  reply_to TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (task_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_a2a_messages_task ON a2a_messages(task_id, seq);

CREATE TABLE IF NOT EXISTS a2a_artifacts (
  artifact_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('input','output')),
  kind TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  brand_id TEXT,
  campaign_id TEXT,
  ref_id TEXT NOT NULL,
  version_id TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  grant_source TEXT NOT NULL CHECK (grant_source IN ('human_confirmed','recipient_scope')),
  created_at TEXT NOT NULL,
  CHECK (
    (direction = 'input' AND grant_source = 'human_confirmed') OR
    (direction = 'output' AND grant_source = 'recipient_scope')
  )
);
CREATE INDEX IF NOT EXISTS idx_a2a_artifacts_task ON a2a_artifacts(task_id, direction);

CREATE TABLE IF NOT EXISTS bot_call_journal (
  journal_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  owner_type TEXT NOT NULL CHECK (owner_type IN ('chat','proposal','a2a_task','asset_job','headless')),
  owner_id TEXT NOT NULL,
  owner_attempt_id TEXT NOT NULL,
  purpose TEXT NOT NULL,
  call_index INTEGER NOT NULL,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('bot','executor','orchestrator','system')),
  actor_id TEXT NOT NULL,
  bot_id TEXT,
  effective_bot_digest TEXT,
  resolved_model_digest TEXT,
  project_config_digest TEXT,
  role_execution_context_digest TEXT,
  policy_digest TEXT,
  route_fingerprint TEXT,
  source_scope_json TEXT,
  write_target_json TEXT,
  task_id TEXT,
  proposal_id TEXT,
  conversation_id TEXT,
  request_id TEXT,
  asset_job_id TEXT,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  thinking TEXT,
  max_tokens INTEGER,
  model_source TEXT NOT NULL,
  fence_token INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('started','finished','unknown','failed','reconciled')),
  input_tokens INTEGER,
  cached_tokens INTEGER,
  output_tokens INTEGER,
  media_units INTEGER,
  estimated_usd REAL,
  cost_unknown INTEGER NOT NULL DEFAULT 0,
  provider_idempotency_key TEXT,
  usage_ledger_id INTEGER,
  error_code TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  UNIQUE (owner_type, owner_id, owner_attempt_id, purpose, call_index),
  CHECK (actor_type NOT IN ('bot','orchestrator') OR (
    role_execution_context_digest IS NOT NULL AND policy_digest IS NOT NULL
  ))
);
CREATE INDEX IF NOT EXISTS idx_bot_call_journal_bot ON bot_call_journal(tenant_id, bot_id, started_at);
CREATE INDEX IF NOT EXISTS idx_bot_call_journal_owner ON bot_call_journal(owner_type, owner_id, status);

CREATE TABLE IF NOT EXISTS bot_audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  bot_id TEXT,
  effective_bot_digest TEXT,
  resolved_model_digest TEXT,
  project_config_digest TEXT,
  role_execution_context_digest TEXT,
  policy_digest TEXT,
  actor_type TEXT NOT NULL,
  actor_id TEXT,
  action TEXT NOT NULL,
  scope_key TEXT,
  route_fingerprint TEXT,
  decision TEXT NOT NULL,
  reason_code TEXT,
  detail_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_bot_audit_bot ON bot_audit_log(tenant_id, bot_id, at);

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

export interface CampaignRecordInput {
  id: string;
  brand_id: string;
  mode: string;
  pipeline_id: string;
  current_stage?: string | null;
  status: string;
  total_cost_usd?: number;
  created_at: string;
  updated_at: string;
}

export interface UsageLedgerEntryInput {
  timestamp?: string;
  campaign_id?: string | null;
  task_id?: string | null;
  role_id: string;
  provider: string;
  model: string;
  input_tokens?: number;
  cached_tokens?: number;
  output_tokens?: number;
  media_units?: number;
  /** 未知成本必須保持 null/undefined → 寫入 NULL，不得 ?? 0（proposal §10.1）。 */
  estimated_usd?: number | null;
  actor_type?: string | null;
  actor_id?: string | null;
  bot_id?: string | null;
  bot_revision?: number | null;
  effective_bot_digest?: string | null;
  resolved_model_digest?: string | null;
  project_config_digest?: string | null;
  role_execution_context_digest?: string | null;
  policy_digest?: string | null;
  purpose?: string | null;
  model_source?: string | null;
  conversation_id?: string | null;
  request_id?: string | null;
  proposal_id?: string | null;
  a2a_task_id?: string | null;
  attempt_id?: string | null;
  call_index?: number | null;
  journal_id?: string | null;
  cost_unknown?: boolean;
}

export interface UsageLedgerRow {
  id: number;
  timestamp: string;
  campaign_id: string | null;
  task_id: string | null;
  role_id: string;
  provider: string;
  model: string;
  input_tokens: number;
  cached_tokens: number;
  output_tokens: number;
  media_units: number;
  estimated_usd: number | null;
  cost_unknown: boolean;
  actor_type?: string | null;
  actor_id?: string | null;
  bot_id?: string | null;
  bot_revision?: number | null;
  effective_bot_digest?: string | null;
  resolved_model_digest?: string | null;
  project_config_digest?: string | null;
  role_execution_context_digest?: string | null;
  policy_digest?: string | null;
  purpose?: string | null;
  model_source?: string | null;
  conversation_id?: string | null;
  request_id?: string | null;
  proposal_id?: string | null;
  a2a_task_id?: string | null;
  attempt_id?: string | null;
  call_index?: number | null;
  journal_id?: string | null;
}

export interface UsageRoleSummary {
  input_tokens: number;
  cached_tokens: number;
  output_tokens: number;
  media_units: number;
  estimated_usd: number;
  entries: number;
}

export interface UsageSummary {
  input_tokens: number;
  cached_tokens: number;
  output_tokens: number;
  media_units: number;
  estimated_usd: number;
  entries: UsageLedgerRow[];
  byRole: Record<string, UsageRoleSummary>;
  byActor?: Record<string, UsageRoleSummary>;
  byBot?: Record<string, UsageRoleSummary>;
  byPurpose?: Record<string, UsageRoleSummary>;
  cost_unknown_entries: number;
  /** 任一筆成本未知即 true；UI 不得把未知成本顯示為 0（§10.3）。 */
  cost_unknown?: boolean;
}

export interface PerformanceMetricInput {
  asset_id?: number | null;
  campaign_id?: string | null;
  brand_id: string;
  channel: string;
  selling_axis?: string | null;
  utm_campaign?: string | null;
  impressions?: number;
  clicks?: number;
  conversions?: number;
  ctr?: number;
  recorded_at?: string;
}

export interface PerformanceMetricRow {
  id: number;
  asset_id: number | null;
  campaign_id: string | null;
  brand_id: string;
  channel: string;
  selling_axis: string | null;
  utm_campaign: string | null;
  impressions: number;
  clicks: number;
  conversions: number;
  ctr: number;
  recorded_at: string;
}

export interface PerformanceMetricFilter {
  brandId?: string;
  campaignId?: string;
  channel?: string;
  sellingAxis?: string;
  utmCampaign?: string;
}

export interface LoopLockRow {
  tenant_id: string;
  brand_id: string;
  loop_id: string;
  acquired_at: string;
  expires_at: string;
  owner: string;
}

export interface AssetQueryFilter {
  brandId?: string;
  campaignId?: string;
  axis?: string;
  ratio?: string;
  status?: string;
  minScore?: number;
  commercialClearedOnly?: boolean;
}

export interface AssetRecord {
  id: number;
  sha256: string;
  tenant_id: string;
  brand_id: string;
  campaign_id: string | null;
  brief_id: string | null;
  file_path: string;
  media_type: string;
  asset_type: string | null;
  aspect_ratio: string | null;
  width: number | null;
  height: number | null;
  duration_sec: number | null;
  generator_adapter: string | null;
  render_strategy: string | null;
  selling_axis: string | null;
  status: string;
  human_score: number | null;
  human_notes: string | null;
  license_type: string;
  commercial_cleared: boolean;
  vlm_tags_json: string | null;
  vlm_tags: string[];
  lineage_json: string;
  lineage: Record<string, unknown>;
  created_at: string;
  [key: string]: unknown;
}

export interface AssetInsertInput {
  sha256: string;
  tenant_id: string;
  brand_id: string;
  campaign_id?: string | null;
  brief_id?: string | null;
  file_path: string;
  media_type: string;
  asset_type?: string | null;
  aspect_ratio?: string | null;
  width?: number | null;
  height?: number | null;
  duration_sec?: number | null;
  generator_adapter?: string | null;
  render_strategy?: string | null;
  selling_axis?: string | null;
  status: string;
  human_score?: number | null;
  human_notes?: string | null;
  license_type: string;
  commercial_cleared: boolean | number;
  vlm_tags_json?: string | null;
  lineage_json: string;
  created_at: string;
}

export interface AssetVersionRecord {
  version_id: string;
  asset_id: number;
  version_number: number;
  parent_version_id: string | null;
  sha256: string;
  file_path: string;
  media_type: string;
  width: number | null;
  height: number | null;
  operation: string;
  generator_spec_json: string | null;
  generator_spec: Record<string, unknown>;
  qa_report_json: string | null;
  qa_report: Record<string, unknown>;
  proposal_id: string | null;
  task_id: string | null;
  variant_index: number;
  status: string;
  commercial_cleared: boolean;
  license_type: string;
  metadata_json: string | null;
  metadata: Record<string, unknown>;
  is_current: boolean;
  created_at: string;
  [key: string]: unknown;
}

export interface CreateAssetVersionInput {
  assetId: number;
  parentVersionId?: string | null;
  sha256: string;
  filePath: string;
  mediaType: string;
  width?: number | null;
  height?: number | null;
  operation: string;
  generatorSpec?: Record<string, unknown> | null;
  qaReport?: Record<string, unknown> | null;
  proposalId?: string | null;
  taskId?: string | null;
  variantIndex?: number;
  status?: string;
  commercialCleared?: boolean;
  licenseType?: string;
  metadata?: Record<string, unknown> | null;
  makeCurrent?: boolean;
  createdAt?: string;
}

export interface AssetBlobRecord {
  sha256: string;
  file_path: string;
  media_type: string;
  bytes: number;
  created_at: string;
}

export type AssetJobStatus =
  | "planned"
  | "staged"
  | "generating"
  | "generated"
  | "qa"
  | "needs_reconcile"
  | "committed"
  | "quarantined"
  | "failed"
  | "cancelled";

export interface AssetJobRecord {
  id: string;
  tenant_id: string;
  brand_id: string;
  campaign_id: string | null;
  asset_id: number;
  source_version_id: string | null;
  source_sha256: string | null;
  operation: string;
  status: AssetJobStatus;
  idempotency_key: string;
  proposal_id: string | null;
  profile_id: string | null;
  profile_revision: number | null;
  route_fingerprint: string | null;
  source_scope: Record<string, unknown> | null;
  write_target: Record<string, unknown> | null;
  adapter_name: string | null;
  adapter_operations: string[];
  adapter_supports_abort_signal: boolean;
  adapter_supports_idempotency: boolean;
  prompt: string;
  width: number | null;
  height: number | null;
  aspect_ratio: string | null;
  variant_count: number;
  max_generations: number;
  max_qa_checks: number;
  cost_limit_usd: number | null;
  currency: string;
  estimated_cost_usd: number | null;
  actual_cost_usd: number;
  actual_cost_unknown: boolean;
  media_units: number;
  staging_dir: string | null;
  staging_files: string[];
  staging_manifest: Array<{
    path: string;
    mimeType?: string;
    width?: number | null;
    height?: number | null;
  }>;
  committed_version_ids: string[];
  qa_report: Record<string, unknown> | null;
  error_code: string | null;
  error_message: string | null;
  usage_recorded: boolean;
  /** Phase 2C：cutover drain 前的最後非終態狀態（needs_reconcile 時才能人工重驗恢復）。 */
  reconcile_from_status: AssetJobStatus | null;
  // §7.6：付費 job 的 actor / bot / model / role context 綁定（executor job 的 bot 欄為 null）。
  bot_id: string | null;
  bot_revision: number | null;
  effective_bot_digest: string | null;
  resolved_model_digest: string | null;
  project_config_digest: string | null;
  role_execution_context_digest: string | null;
  policy_digest: string | null;
  conversation_id: string | null;
  a2a_task_id: string | null;
  purpose: string | null;
  model_source: string | null;
  attempt_id: string | null;
  fence_token: number;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  finished_at: string | null;
}

export interface CreateAssetJobInput {
  id?: string;
  tenantId: string;
  brandId: string;
  campaignId?: string | null;
  assetId: number;
  sourceVersionId?: string | null;
  sourceSha256?: string | null;
  operation: string;
  idempotencyKey: string;
  proposalId?: string | null;
  profileId?: string | null;
  profileRevision?: number | null;
  routeFingerprint?: string | null;
  sourceScope?: Record<string, unknown> | null;
  writeTarget?: Record<string, unknown> | null;
  adapterName?: string | null;
  adapterOperations?: string[];
  adapterSupportsAbortSignal?: boolean;
  adapterSupportsIdempotency?: boolean;
  prompt: string;
  width?: number | null;
  height?: number | null;
  aspectRatio?: string | null;
  variantCount?: number;
  maxGenerations?: number;
  maxQaChecks?: number;
  costLimitUsd?: number | null;
  currency?: string;
  estimatedCostUsd?: number | null;
  /** §7.6：付費 job 的 actor / bot / model / role context 綁定（executor job 可全部留空）。 */
  botId?: string | null;
  botRevision?: number | null;
  effectiveBotDigest?: string | null;
  resolvedModelDigest?: string | null;
  projectConfigDigest?: string | null;
  roleExecutionContextDigest?: string | null;
  policyDigest?: string | null;
  conversationId?: string | null;
  a2aTaskId?: string | null;
  purpose?: string | null;
  modelSource?: string | null;
  attemptId?: string | null;
  createdAt?: string;
}

export class AssetMetadataError extends Error {
  readonly code = "ASSET_METADATA_FIELD_NOT_ALLOWED";
  constructor(message: string) {
    super(message);
    this.name = "AssetMetadataError";
  }
}

const ASSET_METADATA_WHITELIST = new Set(["human_notes", "vlm_tags_json"]);

const ASSET_JOB_UPDATE_COLUMNS = [
  "campaign_id",
  "source_version_id",
  "source_sha256",
  "operation",
  "status",
  "proposal_id",
  "adapter_name",
  "adapter_operations_json",
  "adapter_supports_abort_signal",
  "adapter_supports_idempotency",
  "prompt",
  "width",
  "height",
  "aspect_ratio",
  "variant_count",
  "max_generations",
  "max_qa_checks",
  "cost_limit_usd",
  "currency",
  "estimated_cost_usd",
  "actual_cost_usd",
  "media_units",
  "staging_dir",
  "staging_files_json",
  "staging_manifest_json",
  "committed_version_ids_json",
  "qa_report_json",
  "actual_cost_unknown",
  "error_code",
  "error_message",
  "reconcile_from_status",
  "usage_recorded",
  "bot_id",
  "bot_revision",
  "effective_bot_digest",
  "resolved_model_digest",
  "project_config_digest",
  "role_execution_context_digest",
  "policy_digest",
  "conversation_id",
  "a2a_task_id",
  "purpose",
  "model_source",
  "attempt_id",
  "updated_at",
  "started_at",
  "finished_at",
] as const;

const ASSET_UPDATE_COLUMNS = [
  "campaign_id",
  "brief_id",
  "file_path",
  "media_type",
  "asset_type",
  "aspect_ratio",
  "width",
  "height",
  "duration_sec",
  "generator_adapter",
  "render_strategy",
  "selling_axis",
  "status",
  "human_score",
  "human_notes",
  "license_type",
  "commercial_cleared",
  "vlm_tags_json",
  "lineage_json",
] as const;

function schemaFilePath(): string {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), "schema.sql");
}

function parseJsonObject(value: unknown): Record<string, unknown> {
  if (typeof value !== "string" || value.trim().length === 0) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function parseJsonStringArray(value: unknown): string[] {
  if (typeof value !== "string" || value.trim().length === 0) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map((item) => String(item)) : [];
  } catch {
    return [];
  }
}

function parseJsonObjectNullable(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "string" || value.trim().length === 0) return null;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function toNumberOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

export function mapAssetVersionRow(row: Record<string, unknown>): AssetVersionRecord {
  const raw = { ...row };
  return {
    ...raw,
    version_id: String(raw.version_id),
    asset_id: Number(raw.asset_id),
    version_number: Number(raw.version_number),
    parent_version_id:
      raw.parent_version_id === null || raw.parent_version_id === undefined
        ? null
        : String(raw.parent_version_id),
    sha256: String(raw.sha256),
    file_path: String(raw.file_path),
    media_type: String(raw.media_type),
    width: toNumberOrNull(raw.width),
    height: toNumberOrNull(raw.height),
    operation: String(raw.operation ?? "legacy_import"),
    generator_spec_json:
      raw.generator_spec_json === null || raw.generator_spec_json === undefined
        ? null
        : String(raw.generator_spec_json),
    generator_spec: parseJsonObjectNullable(raw.generator_spec_json) ?? {},
    qa_report_json:
      raw.qa_report_json === null || raw.qa_report_json === undefined
        ? null
        : String(raw.qa_report_json),
    qa_report: parseJsonObjectNullable(raw.qa_report_json) ?? {},
    proposal_id:
      raw.proposal_id === null || raw.proposal_id === undefined ? null : String(raw.proposal_id),
    task_id: raw.task_id === null || raw.task_id === undefined ? null : String(raw.task_id),
    variant_index: Number(raw.variant_index ?? 0),
    status: String(raw.status ?? "draft"),
    commercial_cleared: Boolean(Number(raw.commercial_cleared ?? 0)),
    license_type: String(raw.license_type ?? "owned"),
    metadata_json:
      raw.metadata_json === null || raw.metadata_json === undefined
        ? null
        : String(raw.metadata_json),
    metadata: parseJsonObjectNullable(raw.metadata_json) ?? {},
    is_current: Boolean(Number(raw.is_current ?? 0)),
    created_at: String(raw.created_at),
  };
}

export function mapAssetJobRow(row: Record<string, unknown>): AssetJobRecord {
  const raw = { ...row };
  const parseArray = (value: unknown): string[] => {
    if (typeof value !== "string" || !value.trim()) return [];
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed.map((item) => String(item)) : [];
    } catch {
      return [];
    }
  };
  return {
    ...raw,
    id: String(raw.id),
    tenant_id: String(raw.tenant_id),
    brand_id: String(raw.brand_id),
    campaign_id:
      raw.campaign_id === null || raw.campaign_id === undefined ? null : String(raw.campaign_id),
    asset_id: Number(raw.asset_id),
    source_version_id:
      raw.source_version_id === null || raw.source_version_id === undefined
        ? null
        : String(raw.source_version_id),
    source_sha256:
      raw.source_sha256 === null || raw.source_sha256 === undefined
        ? null
        : String(raw.source_sha256),
    operation: String(raw.operation),
    status: String(raw.status) as AssetJobStatus,
    reconcile_from_status:
      raw.reconcile_from_status === null || raw.reconcile_from_status === undefined
        ? null
        : (String(raw.reconcile_from_status) as AssetJobStatus),
    idempotency_key: String(raw.idempotency_key),
    proposal_id:
      raw.proposal_id === null || raw.proposal_id === undefined ? null : String(raw.proposal_id),
    profile_id:
      raw.profile_id === null || raw.profile_id === undefined ? null : String(raw.profile_id),
    profile_revision: toNumberOrNull(raw.profile_revision),
    route_fingerprint:
      raw.route_fingerprint === null || raw.route_fingerprint === undefined
        ? null
        : String(raw.route_fingerprint),
    source_scope: parseJsonObjectNullable(raw.source_scope_json),
    write_target: parseJsonObjectNullable(raw.write_target_json),
    adapter_name:
      raw.adapter_name === null || raw.adapter_name === undefined ? null : String(raw.adapter_name),
    adapter_operations: parseArray(raw.adapter_operations_json),
    adapter_supports_abort_signal: Boolean(Number(raw.adapter_supports_abort_signal ?? 0)),
    adapter_supports_idempotency: Boolean(Number(raw.adapter_supports_idempotency ?? 0)),
    prompt: String(raw.prompt ?? ""),
    width: toNumberOrNull(raw.width),
    height: toNumberOrNull(raw.height),
    aspect_ratio:
      raw.aspect_ratio === null || raw.aspect_ratio === undefined ? null : String(raw.aspect_ratio),
    variant_count: Number(raw.variant_count ?? 1),
    max_generations: Number(raw.max_generations ?? 1),
    max_qa_checks: Number(raw.max_qa_checks ?? 1),
    cost_limit_usd: toNumberOrNull(raw.cost_limit_usd),
    currency: String(raw.currency ?? "USD"),
    estimated_cost_usd: toNumberOrNull(raw.estimated_cost_usd),
    actual_cost_usd: Number(raw.actual_cost_usd ?? 0),
    actual_cost_unknown: Boolean(Number(raw.actual_cost_unknown ?? 0)),
    media_units: Number(raw.media_units ?? 0),
    staging_dir:
      raw.staging_dir === null || raw.staging_dir === undefined ? null : String(raw.staging_dir),
    staging_files: parseArray(raw.staging_files_json),
    staging_manifest: (() => {
      if (typeof raw.staging_manifest_json !== "string" || !raw.staging_manifest_json.trim()) return [];
      try {
        const parsed = JSON.parse(raw.staging_manifest_json);
        return Array.isArray(parsed)
          ? parsed
              .filter((item) => item && typeof item === "object" && typeof (item as any).path === "string")
              .map((item) => {
                const rec = item as Record<string, unknown>;
                return {
                  path: String(rec.path),
                  ...(typeof rec.mimeType === "string" ? { mimeType: rec.mimeType } : {}),
                  ...(rec.width !== undefined ? { width: toNumberOrNull(rec.width) } : {}),
                  ...(rec.height !== undefined ? { height: toNumberOrNull(rec.height) } : {}),
                };
              })
          : [];
      } catch {
        return [];
      }
    })(),
    committed_version_ids: parseArray(raw.committed_version_ids_json),
    qa_report: parseJsonObjectNullable(raw.qa_report_json),
    error_code:
      raw.error_code === null || raw.error_code === undefined ? null : String(raw.error_code),
    error_message:
      raw.error_message === null || raw.error_message === undefined
        ? null
        : String(raw.error_message),
    usage_recorded: Boolean(Number(raw.usage_recorded ?? 0)),
    bot_id: raw.bot_id === null || raw.bot_id === undefined ? null : String(raw.bot_id),
    bot_revision: toNumberOrNull(raw.bot_revision),
    effective_bot_digest:
      raw.effective_bot_digest === null || raw.effective_bot_digest === undefined
        ? null
        : String(raw.effective_bot_digest),
    resolved_model_digest:
      raw.resolved_model_digest === null || raw.resolved_model_digest === undefined
        ? null
        : String(raw.resolved_model_digest),
    project_config_digest:
      raw.project_config_digest === null || raw.project_config_digest === undefined
        ? null
        : String(raw.project_config_digest),
    role_execution_context_digest:
      raw.role_execution_context_digest === null || raw.role_execution_context_digest === undefined
        ? null
        : String(raw.role_execution_context_digest),
    policy_digest:
      raw.policy_digest === null || raw.policy_digest === undefined ? null : String(raw.policy_digest),
    conversation_id:
      raw.conversation_id === null || raw.conversation_id === undefined
        ? null
        : String(raw.conversation_id),
    a2a_task_id:
      raw.a2a_task_id === null || raw.a2a_task_id === undefined ? null : String(raw.a2a_task_id),
    purpose: raw.purpose === null || raw.purpose === undefined ? null : String(raw.purpose),
    model_source:
      raw.model_source === null || raw.model_source === undefined ? null : String(raw.model_source),
    attempt_id: raw.attempt_id === null || raw.attempt_id === undefined ? null : String(raw.attempt_id),
    fence_token: toNumberOrNull(raw.fence_token) ?? 0,
    created_at: String(raw.created_at),
    updated_at: String(raw.updated_at),
    started_at:
      raw.started_at === null || raw.started_at === undefined ? null : String(raw.started_at),
    finished_at:
      raw.finished_at === null || raw.finished_at === undefined ? null : String(raw.finished_at),
  };
}

export function mapAssetRow(row: Record<string, unknown>): AssetRecord {
  const raw = { ...row };
  return {
    ...raw,
    id: Number(raw.id),
    sha256: String(raw.sha256),
    tenant_id: String(raw.tenant_id),
    brand_id: String(raw.brand_id),
    campaign_id: raw.campaign_id === null || raw.campaign_id === undefined ? null : String(raw.campaign_id),
    brief_id: raw.brief_id === null || raw.brief_id === undefined ? null : String(raw.brief_id),
    file_path: String(raw.file_path),
    media_type: String(raw.media_type),
    asset_type: raw.asset_type === null || raw.asset_type === undefined ? null : String(raw.asset_type),
    aspect_ratio:
      raw.aspect_ratio === null || raw.aspect_ratio === undefined ? null : String(raw.aspect_ratio),
    width: raw.width === null || raw.width === undefined ? null : Number(raw.width),
    height: raw.height === null || raw.height === undefined ? null : Number(raw.height),
    duration_sec:
      raw.duration_sec === null || raw.duration_sec === undefined ? null : Number(raw.duration_sec),
    generator_adapter:
      raw.generator_adapter === null || raw.generator_adapter === undefined
        ? null
        : String(raw.generator_adapter),
    render_strategy:
      raw.render_strategy === null || raw.render_strategy === undefined
        ? null
        : String(raw.render_strategy),
    selling_axis:
      raw.selling_axis === null || raw.selling_axis === undefined ? null : String(raw.selling_axis),
    status: String(raw.status),
    human_score:
      raw.human_score === null || raw.human_score === undefined ? null : Number(raw.human_score),
    human_notes:
      raw.human_notes === null || raw.human_notes === undefined ? null : String(raw.human_notes),
    license_type: String(raw.license_type),
    commercial_cleared: Boolean(Number(raw.commercial_cleared)),
    vlm_tags_json:
      raw.vlm_tags_json === null || raw.vlm_tags_json === undefined
        ? null
        : String(raw.vlm_tags_json),
    vlm_tags: parseJsonStringArray(raw.vlm_tags_json),
    lineage_json: String(raw.lineage_json ?? "{}"),
    lineage: parseJsonObject(raw.lineage_json),
    created_at: String(raw.created_at),
  };
}

function buildAssetJobUpdate(
  patch: Record<string, unknown>,
  now: string,
): { assignments: string[]; values: Array<string | number | null> } {
  const keyMap: Record<string, string> = {
    adapterOperations: "adapter_operations_json",
    adapter_operations: "adapter_operations_json",
    stagingFiles: "staging_files_json",
    staging_files: "staging_files_json",
    staging_manifest: "staging_manifest_json",
    committedVersionIds: "committed_version_ids_json",
    committed_version_ids: "committed_version_ids_json",
    qaReport: "qa_report_json",
    qa_report: "qa_report_json",
    adapterSupportsAbortSignal: "adapter_supports_abort_signal",
    adapterSupportsIdempotency: "adapter_supports_idempotency",
  };
  const assignments: string[] = [];
  const values: Array<string | number | null> = [];
  for (const [rawKey, rawValue] of Object.entries(patch)) {
    const key = keyMap[rawKey] ?? rawKey;
    if (!(ASSET_JOB_UPDATE_COLUMNS as readonly string[]).includes(key)) continue;
    if (rawValue === undefined) continue;
    let value: string | number | null;
    if (
      key === "adapter_operations_json" ||
      key === "staging_files_json" ||
      key === "staging_manifest_json" ||
      key === "committed_version_ids_json" ||
      key === "qa_report_json"
    ) {
      value = rawValue === null ? null : JSON.stringify(rawValue);
    } else if (
      key === "adapter_supports_abort_signal" ||
      key === "adapter_supports_idempotency" ||
      key === "actual_cost_unknown" ||
      key === "usage_recorded"
    ) {
      value = rawValue ? 1 : 0;
    } else if (typeof rawValue === "number") {
      value = Number.isFinite(rawValue) ? rawValue : null;
    } else if (typeof rawValue === "boolean") {
      value = rawValue ? 1 : 0;
    } else if (rawValue === null) {
      value = null;
    } else {
      value = String(rawValue);
    }
    assignments.push(`${key} = ?`);
    values.push(value);
  }
  assignments.push("updated_at = ?");
  values.push(now);
  return { assignments, values };
}

/**
 * §7.6／§10.2：asset job 付費呼叫的 actor 歸屬。
 * - job 有 bot_id → bot actor（orchestrator bot → orchestrator），兩個 digest 必填（不得造假）。
 * - 無 bot_id → executor actor（bot 欄全 NULL；role/policy context 有值才填）。
 */
const ASSET_JOB_EXECUTOR_ACTOR_ID = "image-adapter";

function roleIdProjectionForBotId(botId: string): string {
  if (botId === "orchestrator") return "orchestrator";
  if (botId === "workspace-assistant") return "workspace-assistant";
  if (botId.startsWith("role:")) return botId.slice("role:".length);
  return botId;
}

interface AssetJobCallAttribution {
  actorType: "bot" | "executor" | "orchestrator";
  actorId: string;
  botId: string | null;
  botRevision: number | null;
  effectiveBotDigest: string | null;
  roleId: string;
  roleExecutionContextDigest: string | null;
  policyDigest: string | null;
  purpose: string;
  modelSource: string;
}

function resolveAssetJobCallAttribution(job: AssetJobRecord): AssetJobCallAttribution {
  const botId = job.bot_id && job.bot_id.trim().length > 0 ? job.bot_id : null;
  if (botId) {
    const actorType = botId === "orchestrator" ? "orchestrator" : "bot";
    if (!job.role_execution_context_digest || !job.policy_digest) {
      throw new Error(
        `asset_job id=${job.id} actor=${actorType} 必須同時寫入 role_execution_context_digest 與 policy_digest（§7.5、§10.2）`,
      );
    }
    return {
      actorType,
      actorId: botId,
      botId,
      botRevision: job.bot_revision ?? null,
      effectiveBotDigest: job.effective_bot_digest ?? null,
      roleId: roleIdProjectionForBotId(botId),
      roleExecutionContextDigest: job.role_execution_context_digest,
      policyDigest: job.policy_digest,
      purpose: job.purpose ?? "asset_generation",
      modelSource: job.model_source ?? "bot_primary",
    };
  }
  return {
    actorType: "executor",
    actorId: ASSET_JOB_EXECUTOR_ACTOR_ID,
    botId: null,
    botRevision: null,
    effectiveBotDigest: null,
    // 既有 asset job usage 的相容 role_id 保留原值（§10.2）。
    roleId: "image-adapter",
    roleExecutionContextDigest: job.role_execution_context_digest ?? null,
    policyDigest: job.policy_digest ?? null,
    purpose: job.purpose ?? "asset_generation",
    modelSource: job.model_source ?? "executor_alias",
  };
}

export class CatalogDb {
  readonly tenantDir: string;
  readonly dbPath: string;
  readonly db: DatabaseSync;

  private constructor(tenantDir: string) {
    this.tenantDir = path.resolve(tenantDir);
    fs.mkdirSync(path.join(this.tenantDir, "assets"), { recursive: true });
    this.dbPath = path.join(this.tenantDir, "assets", "catalog.db");
    this.db = new DatabaseSync(this.dbPath);
    // busy_timeout 必須先設，跨 process 同時開啟時才不會因 journal_mode/schema pragma 立刻 SQLITE_BUSY。
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA journal_mode = DELETE;");
    this.db.exec(fs.readFileSync(schemaFilePath(), "utf8"));
    this.migrateStage4AColumns();
    this.migrateBotColumns();
    this.backfillLegacyAssetVersions();
  }

  private ensureTableColumn(table: string, column: string, definition: string): void {
    const rows = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<Record<string, unknown>>;
    if (rows.some((row) => String(row.name) === column)) return;
    this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }

  /** 讓 c73aae0 之前建立的 catalog.db 也能升級到 Stage 4A 後續欄位。 */
  private migrateStage4AColumns(): void {
    this.ensureTableColumn("asset_versions", "variant_index", "INTEGER NOT NULL DEFAULT 0");
    this.ensureTableColumn("asset_jobs", "profile_id", "TEXT");
    this.ensureTableColumn("asset_jobs", "profile_revision", "INTEGER");
    this.ensureTableColumn("asset_jobs", "route_fingerprint", "TEXT");
    this.ensureTableColumn("asset_jobs", "source_scope_json", "TEXT");
    this.ensureTableColumn("asset_jobs", "write_target_json", "TEXT");
    this.ensureTableColumn("asset_jobs", "staging_manifest_json", "TEXT");
    this.ensureTableColumn("asset_jobs", "actual_cost_unknown", "INTEGER NOT NULL DEFAULT 0");
    // Phase 2C cutover drain：needs_reconcile 前的最後非終態狀態（加欄在 index 之前）
    this.ensureTableColumn("asset_jobs", "reconcile_from_status", "TEXT");
    try {
      this.db.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_asset_versions_task_variant ON asset_versions(task_id, variant_index) WHERE task_id IS NOT NULL",
      );
    } catch {
      // 舊資料若已有重複 task_id/variant_index，保留既有資料；新 commit 仍由交易與檢查阻擋。
    }
  }

  /**
   * Phase 1 bot columns（proposal §12.5）：舊 DB 重開自動補欄。
   * 先補欄位，再建立依賴新欄位的 index（避免舊 DB 先建 index 失敗）。
   */
  private migrateBotColumns(): void {
    // usage_ledger：actor/bot 歸屬 + journal 對帳（journal_id 不跨型別 join）
    this.ensureTableColumn("usage_ledger", "actor_type", "TEXT");
    this.ensureTableColumn("usage_ledger", "actor_id", "TEXT");
    this.ensureTableColumn("usage_ledger", "bot_id", "TEXT");
    this.ensureTableColumn("usage_ledger", "bot_revision", "INTEGER");
    this.ensureTableColumn("usage_ledger", "effective_bot_digest", "TEXT");
    this.ensureTableColumn("usage_ledger", "resolved_model_digest", "TEXT");
    this.ensureTableColumn("usage_ledger", "project_config_digest", "TEXT");
    this.ensureTableColumn("usage_ledger", "role_execution_context_digest", "TEXT");
    this.ensureTableColumn("usage_ledger", "policy_digest", "TEXT");
    this.ensureTableColumn("usage_ledger", "purpose", "TEXT");
    this.ensureTableColumn("usage_ledger", "model_source", "TEXT");
    this.ensureTableColumn("usage_ledger", "conversation_id", "TEXT");
    this.ensureTableColumn("usage_ledger", "request_id", "TEXT");
    this.ensureTableColumn("usage_ledger", "proposal_id", "TEXT");
    this.ensureTableColumn("usage_ledger", "a2a_task_id", "TEXT");
    this.ensureTableColumn("usage_ledger", "attempt_id", "TEXT");
    this.ensureTableColumn("usage_ledger", "call_index", "INTEGER");
    this.ensureTableColumn("usage_ledger", "journal_id", "TEXT");
    this.ensureTableColumn("usage_ledger", "cost_unknown", "INTEGER NOT NULL DEFAULT 0");
    // 不得靜默失去防護：若舊資料已有重複 journal_id，unique index 建立失敗必須讓 migration fail。
    this.db.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_usage_ledger_journal ON usage_ledger(journal_id) WHERE journal_id IS NOT NULL",
    );

    // asset_jobs：durable job 的 bot / resolved model / role context / policy 綁定
    this.ensureTableColumn("asset_jobs", "bot_id", "TEXT");
    this.ensureTableColumn("asset_jobs", "bot_revision", "INTEGER");
    this.ensureTableColumn("asset_jobs", "effective_bot_digest", "TEXT");
    this.ensureTableColumn("asset_jobs", "resolved_model_digest", "TEXT");
    this.ensureTableColumn("asset_jobs", "project_config_digest", "TEXT");
    this.ensureTableColumn("asset_jobs", "role_execution_context_digest", "TEXT");
    this.ensureTableColumn("asset_jobs", "policy_digest", "TEXT");
    this.ensureTableColumn("asset_jobs", "conversation_id", "TEXT");
    this.ensureTableColumn("asset_jobs", "a2a_task_id", "TEXT");
    this.ensureTableColumn("asset_jobs", "purpose", "TEXT");
    this.ensureTableColumn("asset_jobs", "model_source", "TEXT");
    this.ensureTableColumn("asset_jobs", "attempt_id", "TEXT");
    this.ensureTableColumn("asset_jobs", "fence_token", "INTEGER NOT NULL DEFAULT 0");

    // asset_versions：版本來源 bot / 模型绑定（provenance）
    this.ensureTableColumn("asset_versions", "bot_id", "TEXT");
    this.ensureTableColumn("asset_versions", "effective_bot_digest", "TEXT");
    this.ensureTableColumn("asset_versions", "resolved_model_digest", "TEXT");
    this.ensureTableColumn("asset_versions", "role_execution_context_digest", "TEXT");
    this.ensureTableColumn("asset_versions", "policy_digest", "TEXT");
  }

  /** 把舊 DB 的 assets row 映射成 immutable version 1（可重複執行、不覆寫）。 */
  private backfillLegacyAssetVersions(): void {
    const rows = this.db.prepare("SELECT * FROM assets").all() as Array<Record<string, unknown>>;
    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO asset_versions (
        version_id, asset_id, version_number, parent_version_id, sha256, file_path, media_type,
        width, height, operation, generator_spec_json, qa_report_json, proposal_id, task_id,
        status, commercial_cleared, license_type, metadata_json, is_current, created_at
      ) VALUES (?, ?, 1, NULL, ?, ?, ?, ?, ?, 'legacy_import', ?, NULL, NULL, NULL, ?, ?, ?, ?, 1, ?)
    `);
    for (const row of rows) {
      const assetId = Number(row.id);
      if (!Number.isInteger(assetId)) continue;
      stmt.run(
        `asset:${assetId}:v1`,
        assetId,
        String(row.sha256),
        String(row.file_path),
        String(row.media_type),
        toNumberOrNull(row.width),
        toNumberOrNull(row.height),
        JSON.stringify({ migrated: true, source: "assets_row" }),
        String(row.status ?? "draft"),
        Number(row.commercial_cleared ?? 0) ? 1 : 0,
        String(row.license_type ?? "owned"),
        typeof row.lineage_json === "string" ? row.lineage_json : "{}",
        String(row.created_at ?? new Date().toISOString()),
      );
    }
  }

  static open(tenantDir: string): CatalogDb {
    return new CatalogDb(tenantDir);
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      // 重複關閉時忽略
    }
  }

  private ensureVersionOneForAsset(asset: AssetRecord): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO asset_versions (
          version_id, asset_id, version_number, parent_version_id, sha256, file_path, media_type,
          width, height, operation, generator_spec_json, qa_report_json, proposal_id, task_id,
          status, commercial_cleared, license_type, metadata_json, is_current, created_at
        ) VALUES (?, ?, 1, NULL, ?, ?, ?, ?, ?, 'legacy_import', ?, NULL, NULL, NULL, ?, ?, ?, ?, 1, ?)`,
      )
      .run(
        `asset:${asset.id}:v1`,
        asset.id,
        asset.sha256,
        asset.file_path,
        asset.media_type,
        asset.width,
        asset.height,
        JSON.stringify({ migrated: false, source: "insertAsset" }),
        asset.status,
        asset.commercial_cleared ? 1 : 0,
        asset.license_type,
        asset.lineage_json,
        asset.created_at,
      );
  }

  upsertCampaign(record: CampaignRecordInput): void {
    const stmt = this.db.prepare(`
      INSERT INTO campaigns (id, brand_id, mode, pipeline_id, current_stage, status, total_cost_usd, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        brand_id = excluded.brand_id,
        mode = excluded.mode,
        pipeline_id = excluded.pipeline_id,
        current_stage = excluded.current_stage,
        status = excluded.status,
        total_cost_usd = excluded.total_cost_usd,
        updated_at = excluded.updated_at
    `);
    stmt.run(
      record.id,
      record.brand_id,
      record.mode,
      record.pipeline_id,
      record.current_stage ?? null,
      record.status,
      record.total_cost_usd ?? 0,
      record.created_at,
      record.updated_at,
    );
  }

  private assertUsageActorInvariant(entry: UsageLedgerEntryInput): void {
    const actorType = entry.actor_type ?? null;
    if (actorType === "bot" || actorType === "orchestrator") {
      if (!entry.bot_id) {
        throw new Error(`usage_ledger actor=${actorType} 必須有 bot_id`);
      }
      if (!entry.role_execution_context_digest || !entry.policy_digest) {
        throw new Error(
          `usage_ledger actor=${actorType} 必須同時寫入 role_execution_context_digest 與 policy_digest（§10.2）`,
        );
      }
    } else if (actorType !== null && entry.bot_id) {
      throw new Error(`usage_ledger actor=${actorType} 不得填 bot_id（executor/system 無 bot 歸屬）`);
    }
  }

  recordUsage(entry: UsageLedgerEntryInput): number {
    this.assertUsageActorInvariant(entry);
    const stmt = this.db.prepare(`
      INSERT INTO usage_ledger (
        timestamp, campaign_id, task_id, role_id, provider, model,
        input_tokens, cached_tokens, output_tokens, media_units, estimated_usd,
        actor_type, actor_id, bot_id, bot_revision, effective_bot_digest,
        resolved_model_digest, project_config_digest, role_execution_context_digest,
        policy_digest, purpose, model_source, conversation_id, request_id,
        proposal_id, a2a_task_id, attempt_id, call_index, journal_id, cost_unknown
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const costKnown =
      entry.cost_unknown !== true &&
      typeof entry.estimated_usd === "number" &&
      Number.isFinite(entry.estimated_usd);
    const info = stmt.run(
      entry.timestamp ?? new Date().toISOString(),
      entry.campaign_id ?? null,
      entry.task_id ?? null,
      entry.role_id,
      entry.provider,
      entry.model,
      entry.input_tokens ?? 0,
      entry.cached_tokens ?? 0,
      entry.output_tokens ?? 0,
      entry.media_units ?? 0,
      costKnown ? (entry.estimated_usd as number) : null,
      entry.actor_type ?? null,
      entry.actor_id ?? null,
      entry.bot_id ?? null,
      entry.bot_revision ?? null,
      entry.effective_bot_digest ?? null,
      entry.resolved_model_digest ?? null,
      entry.project_config_digest ?? null,
      entry.role_execution_context_digest ?? null,
      entry.policy_digest ?? null,
      entry.purpose ?? null,
      entry.model_source ?? null,
      entry.conversation_id ?? null,
      entry.request_id ?? null,
      entry.proposal_id ?? null,
      entry.a2a_task_id ?? null,
      entry.attempt_id ?? null,
      entry.call_index ?? null,
      entry.journal_id ?? null,
      costKnown ? 0 : 1,
    );
    return Number(info.lastInsertRowid);
  }

  private queryUsageRows(where: string[], params: Array<string | number>): UsageLedgerRow[] {
    const sql = `SELECT id, timestamp, campaign_id, task_id, role_id, provider, model,
      COALESCE(input_tokens, 0) AS input_tokens,
      COALESCE(cached_tokens, 0) AS cached_tokens,
      COALESCE(output_tokens, 0) AS output_tokens,
      COALESCE(media_units, 0) AS media_units,
      estimated_usd AS estimated_usd,
      cost_unknown AS cost_unknown,
      actor_type, actor_id, bot_id, bot_revision, effective_bot_digest,
      resolved_model_digest, project_config_digest, role_execution_context_digest,
      policy_digest, purpose, model_source, conversation_id, request_id,
      proposal_id, a2a_task_id, attempt_id, call_index, journal_id
      FROM usage_ledger ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id ASC`;
    const rows = this.db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
    const nullableString = (value: unknown): string | null =>
      value === null || value === undefined ? null : String(value);
    return rows.map((row) => {
      const estimatedNull = row.estimated_usd === null || row.estimated_usd === undefined;
      return {
        id: Number(row.id),
        timestamp: String(row.timestamp),
        campaign_id: nullableString(row.campaign_id),
        task_id: nullableString(row.task_id),
        role_id: String(row.role_id),
        provider: String(row.provider),
        model: String(row.model),
        input_tokens: Number(row.input_tokens ?? 0),
        cached_tokens: Number(row.cached_tokens ?? 0),
        output_tokens: Number(row.output_tokens ?? 0),
        media_units: Number(row.media_units ?? 0),
        estimated_usd: estimatedNull ? null : Number(row.estimated_usd),
        cost_unknown: estimatedNull || Number(row.cost_unknown ?? 0) === 1,
        actor_type: nullableString(row.actor_type),
        actor_id: nullableString(row.actor_id),
        bot_id: nullableString(row.bot_id),
        bot_revision: toNumberOrNull(row.bot_revision),
        effective_bot_digest: nullableString(row.effective_bot_digest),
        resolved_model_digest: nullableString(row.resolved_model_digest),
        project_config_digest: nullableString(row.project_config_digest),
        role_execution_context_digest: nullableString(row.role_execution_context_digest),
        policy_digest: nullableString(row.policy_digest),
        purpose: nullableString(row.purpose),
        model_source: nullableString(row.model_source),
        conversation_id: nullableString(row.conversation_id),
        request_id: nullableString(row.request_id),
        proposal_id: nullableString(row.proposal_id),
        a2a_task_id: nullableString(row.a2a_task_id),
        attempt_id: nullableString(row.attempt_id),
        call_index: toNumberOrNull(row.call_index),
        journal_id: nullableString(row.journal_id),
      };
    });
  }

  private summarizeUsageRows(entries: UsageLedgerRow[]): UsageSummary {
    const totals: UsageSummary = {
      input_tokens: 0,
      cached_tokens: 0,
      output_tokens: 0,
      media_units: 0,
      estimated_usd: 0,
      entries,
      byRole: {},
      byActor: {},
      byBot: {},
      byPurpose: {},
      cost_unknown_entries: 0,
      cost_unknown: false,
    };
    const addTo = (bucket: Record<string, UsageRoleSummary>, key: string | null, row: UsageLedgerRow): void => {
      if (!key) return;
      const entry =
        bucket[key] ??
        (bucket[key] = {
          input_tokens: 0,
          cached_tokens: 0,
          output_tokens: 0,
          media_units: 0,
          estimated_usd: 0,
          entries: 0,
        });
      entry.input_tokens += row.input_tokens;
      entry.cached_tokens += row.cached_tokens;
      entry.output_tokens += row.output_tokens;
      entry.media_units += row.media_units;
      if (row.estimated_usd !== null) entry.estimated_usd += row.estimated_usd;
      entry.entries += 1;
    };
    for (const row of entries) {
      totals.input_tokens += row.input_tokens;
      totals.cached_tokens += row.cached_tokens;
      totals.output_tokens += row.output_tokens;
      totals.media_units += row.media_units;
      if (row.estimated_usd === null) totals.cost_unknown_entries += 1;
      else totals.estimated_usd += row.estimated_usd;
      addTo(totals.byRole, row.role_id, row);
      addTo(totals.byActor!, row.actor_type ? `${row.actor_type}:${row.actor_id ?? ""}` : null, row);
      addTo(totals.byBot!, row.bot_id ?? null, row);
      addTo(totals.byPurpose!, row.purpose ?? null, row);
    }
    totals.cost_unknown = totals.cost_unknown_entries > 0;
    return totals;
  }

  summarizeUsage(filter: { campaignId?: string; taskId?: string; roleId?: string } = {}): UsageSummary {
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (filter.campaignId !== undefined) {
      where.push("campaign_id = ?");
      params.push(filter.campaignId);
    }
    if (filter.taskId !== undefined) {
      where.push("task_id = ?");
      params.push(filter.taskId);
    }
    if (filter.roleId !== undefined) {
      where.push("role_id = ?");
      params.push(filter.roleId);
    }
    return this.summarizeUsageRows(this.queryUsageRows(where, params));
  }

  /**
   * 某 bot 的唯讀用量彙總（Phase 1）：journal-backed 新資料以 bot_id 歸屬；
   * 舊資料沒有 bot_id 時以 role_id 相容 projection 對應（role bot → role_ref；
   * workspace-assistant → workspace-assistant；orchestrator → orchestrator）。
   */
  summarizeBotUsage(filter: { botId: string; roleIdProjection: string }): UsageSummary {
    return this.summarizeUsageRows(
      this.queryUsageRows(["bot_id = ? OR (bot_id IS NULL AND role_id = ?)"], [
        filter.botId,
        filter.roleIdProjection,
      ]),
    );
  }

  getAssetById(id: number): AssetRecord | null {
    const row = this.db.prepare("SELECT * FROM assets WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? mapAssetRow(row) : null;
  }

  getAssetBySha(sha256: string): AssetRecord | null {
    const row = this.db.prepare("SELECT * FROM assets WHERE sha256 = ?").get(sha256) as
      | Record<string, unknown>
      | undefined;
    return row ? mapAssetRow(row) : null;
  }

  insertAsset(asset: AssetInsertInput): AssetRecord {
    const stmt = this.db.prepare(`
      INSERT INTO assets (
        sha256, tenant_id, brand_id, campaign_id, brief_id, file_path, media_type,
        asset_type, aspect_ratio, width, height, duration_sec, generator_adapter,
        render_strategy, selling_axis, status, human_score, human_notes,
        license_type, commercial_cleared, vlm_tags_json, lineage_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const info = stmt.run(
      asset.sha256,
      asset.tenant_id,
      asset.brand_id,
      asset.campaign_id ?? null,
      asset.brief_id ?? null,
      asset.file_path,
      asset.media_type,
      asset.asset_type ?? null,
      asset.aspect_ratio ?? null,
      asset.width ?? null,
      asset.height ?? null,
      asset.duration_sec ?? null,
      asset.generator_adapter ?? null,
      asset.render_strategy ?? null,
      asset.selling_axis ?? null,
      asset.status,
      asset.human_score ?? null,
      asset.human_notes ?? null,
      asset.license_type,
      asset.commercial_cleared ? 1 : 0,
      asset.vlm_tags_json ?? null,
      asset.lineage_json,
      asset.created_at,
    );
    const created = this.getAssetById(Number(info.lastInsertRowid));
    if (!created) throw new Error("寫入 assets 資料表後找不到紀錄");
    this.ensureVersionOneForAsset(created);
    return created;
  }

  updateAsset(id: number, fields: Record<string, unknown>): AssetRecord {
    const keys = Object.keys(fields).filter((key) =>
      (ASSET_UPDATE_COLUMNS as readonly string[]).includes(key),
    );
    if (keys.length > 0) {
      const assignments = keys.map((key) => `${key} = ?`).join(", ");
      const values = keys.map((key) => {
        const value = fields[key];
        if (key === "commercial_cleared") return value ? 1 : 0;
        if (value === undefined) return null;
        return value as string | number | null;
      });
      this.db.prepare(`UPDATE assets SET ${assignments} WHERE id = ?`).run(...values, id);
    }
    const updated = this.getAssetById(id);
    if (!updated) throw new Error(`找不到 asset id=${id}`);
    return updated;
  }

  recordPerformanceMetric(entry: PerformanceMetricInput): number {
    const impressions = Number(entry.impressions ?? 0);
    const clicks = Number(entry.clicks ?? 0);
    const conversions = Number(entry.conversions ?? 0);
    const ctr =
      entry.ctr !== undefined
        ? Number(entry.ctr)
        : impressions > 0
          ? clicks / impressions
          : 0;
    const stmt = this.db.prepare(`
      INSERT INTO performance_metrics (
        asset_id, campaign_id, brand_id, channel, selling_axis, utm_campaign,
        impressions, clicks, conversions, ctr, recorded_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const info = stmt.run(
      entry.asset_id ?? null,
      entry.campaign_id ?? null,
      entry.brand_id,
      entry.channel,
      entry.selling_axis ?? null,
      entry.utm_campaign ?? null,
      impressions,
      clicks,
      conversions,
      ctr,
      entry.recorded_at ?? new Date().toISOString(),
    );
    return Number(info.lastInsertRowid);
  }

  queryPerformanceMetrics(filter: PerformanceMetricFilter = {}): PerformanceMetricRow[] {
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (filter.brandId !== undefined) {
      where.push("brand_id = ?");
      params.push(filter.brandId);
    }
    if (filter.campaignId !== undefined) {
      where.push("campaign_id = ?");
      params.push(filter.campaignId);
    }
    if (filter.channel !== undefined) {
      where.push("channel = ?");
      params.push(filter.channel);
    }
    if (filter.sellingAxis !== undefined) {
      where.push("selling_axis = ?");
      params.push(filter.sellingAxis);
    }
    if (filter.utmCampaign !== undefined) {
      where.push("utm_campaign = ?");
      params.push(filter.utmCampaign);
    }
    const sql = `SELECT * FROM performance_metrics ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id ASC`;
    const rows = this.db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: Number(row.id),
      asset_id: row.asset_id === null || row.asset_id === undefined ? null : Number(row.asset_id),
      campaign_id:
        row.campaign_id === null || row.campaign_id === undefined ? null : String(row.campaign_id),
      brand_id: String(row.brand_id),
      channel: String(row.channel),
      selling_axis:
        row.selling_axis === null || row.selling_axis === undefined ? null : String(row.selling_axis),
      utm_campaign:
        row.utm_campaign === null || row.utm_campaign === undefined ? null : String(row.utm_campaign),
      impressions: Number(row.impressions ?? 0),
      clicks: Number(row.clicks ?? 0),
      conversions: Number(row.conversions ?? 0),
      ctr: Number(row.ctr ?? 0),
      recorded_at: String(row.recorded_at),
    }));
  }

  acquireLoopLock(
    tenantId: string,
    brandId: string,
    loopId: string,
    owner: string,
    ttlSec = 300,
    now: Date = new Date(),
  ): boolean {
    const nowIso = now.toISOString();
    const expiresIso = new Date(now.getTime() + ttlSec * 1000).toISOString();
    const existing = this.db
      .prepare("SELECT expires_at FROM loop_locks WHERE tenant_id = ? AND brand_id = ? AND loop_id = ?")
      .get(tenantId, brandId, loopId) as { expires_at?: string } | undefined;
    if (!existing) {
      this.db
        .prepare(
          "INSERT INTO loop_locks (tenant_id, brand_id, loop_id, acquired_at, expires_at, owner) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(tenantId, brandId, loopId, nowIso, expiresIso, owner);
      return true;
    }
    if (existing.expires_at && existing.expires_at <= nowIso) {
      this.db
        .prepare(
          "UPDATE loop_locks SET acquired_at = ?, expires_at = ?, owner = ? WHERE tenant_id = ? AND brand_id = ? AND loop_id = ?",
        )
        .run(nowIso, expiresIso, owner, tenantId, brandId, loopId);
      return true;
    }
    return false;
  }

  releaseLoopLock(tenantId: string, brandId: string, loopId: string, owner: string): void {
    this.db
      .prepare("DELETE FROM loop_locks WHERE tenant_id = ? AND brand_id = ? AND loop_id = ? AND owner = ?")
      .run(tenantId, brandId, loopId, owner);
  }

  // ── Stage 4A：Asset Version / Blob / Durable Job ─────────────────────

  getAssetVersion(versionId: string): AssetVersionRecord | null {
    const row = this.db
      .prepare("SELECT * FROM asset_versions WHERE version_id = ?")
      .get(versionId) as Record<string, unknown> | undefined;
    return row ? mapAssetVersionRow(row) : null;
  }

  getAssetVersionByNumber(assetId: number, versionNumber: number): AssetVersionRecord | null {
    const row = this.db
      .prepare("SELECT * FROM asset_versions WHERE asset_id = ? AND version_number = ?")
      .get(assetId, versionNumber) as Record<string, unknown> | undefined;
    return row ? mapAssetVersionRow(row) : null;
  }

  listAssetVersions(assetId: number): AssetVersionRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM asset_versions WHERE asset_id = ? ORDER BY version_number ASC")
      .all(assetId) as Array<Record<string, unknown>>;
    return rows.map(mapAssetVersionRow);
  }

  getCurrentAssetVersion(assetId: number): AssetVersionRecord | null {
    const row = this.db
      .prepare(
        "SELECT * FROM asset_versions WHERE asset_id = ? ORDER BY is_current DESC, version_number DESC LIMIT 1",
      )
      .get(assetId) as Record<string, unknown> | undefined;
    return row ? mapAssetVersionRow(row) : null;
  }

  getAssetVersionByTask(taskId: string, variantIndex: number): AssetVersionRecord | null {
    const row = this.db
      .prepare("SELECT * FROM asset_versions WHERE task_id = ? AND variant_index = ?")
      .get(taskId, variantIndex) as Record<string, unknown> | undefined;
    return row ? mapAssetVersionRow(row) : null;
  }

  createAssetVersion(input: CreateAssetVersionInput): AssetVersionRecord {
    if (!this.getAssetById(input.assetId)) throw new Error(`找不到 asset id=${input.assetId}`);
    if (input.parentVersionId) {
      const parent = this.getAssetVersion(input.parentVersionId);
      if (!parent || parent.asset_id !== input.assetId) {
        throw new Error(`parentVersionId 不屬於 asset id=${input.assetId}`);
      }
    }
    const now = input.createdAt ?? new Date().toISOString();
    const versionId = `av_${crypto.randomUUID()}`;
    const makeCurrent = input.makeCurrent !== false;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const maxRow = this.db
        .prepare("SELECT COALESCE(MAX(version_number), 0) AS max FROM asset_versions WHERE asset_id = ?")
        .get(input.assetId) as { max?: number } | undefined;
      const versionNumber = Number(maxRow?.max ?? 0) + 1;
      if (makeCurrent) {
        this.db.prepare("UPDATE asset_versions SET is_current = 0 WHERE asset_id = ?").run(input.assetId);
      }
      this.db
        .prepare(
          `INSERT INTO asset_versions (
            version_id, asset_id, version_number, parent_version_id, sha256, file_path, media_type,
            width, height, operation, generator_spec_json, qa_report_json, proposal_id, task_id,
            variant_index, status, commercial_cleared, license_type, metadata_json, is_current, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          versionId,
          input.assetId,
          versionNumber,
          input.parentVersionId ?? null,
          input.sha256,
          input.filePath,
          input.mediaType,
          input.width ?? null,
          input.height ?? null,
          input.operation,
          input.generatorSpec ? JSON.stringify(input.generatorSpec) : null,
          input.qaReport ? JSON.stringify(input.qaReport) : null,
          input.proposalId ?? null,
          input.taskId ?? null,
          input.variantIndex ?? 0,
          input.status ?? "draft",
          input.commercialCleared ? 1 : 0,
          input.licenseType ?? "owned",
          input.metadata ? JSON.stringify(input.metadata) : null,
          makeCurrent ? 1 : 0,
          now,
        );
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    const created = this.getAssetVersion(versionId);
    if (!created) throw new Error("寫入 asset_versions 後找不到紀錄");
    return created;
  }

  /**
   * 把 job 的全部 versions 與 job→committed 放在同一交易。
   * - 只有 job 仍為 qa 才能 commit；cancelled/其他狀態不建立任何版本。
   * - 同 task_id + variant_index 已存在時重用（crash 後重試不重複建 version）。
   */
  commitAssetJobWithVersions(
    jobId: string,
    qaReport: Record<string, unknown>,
    versions: Array<Omit<CreateAssetVersionInput, "assetId" | "taskId" | "parentVersionId"> & { parentVersionId?: string | null }>,
    assetId: number,
    committedAt: string = new Date().toISOString(),
  ): { job: AssetJobRecord; versions: AssetVersionRecord[] } | null {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const jobRow = this.db
        .prepare("SELECT * FROM asset_jobs WHERE id = ?")
        .get(jobId) as Record<string, unknown> | undefined;
      if (!jobRow) {
        this.db.exec("ROLLBACK");
        return null;
      }
      const job = mapAssetJobRow(jobRow);
      if (job.status !== "qa") {
        this.db.exec("ROLLBACK");
        return null;
      }
      const created: AssetVersionRecord[] = [];
      const existingCurrent = this.db
        .prepare("SELECT version_id FROM asset_versions WHERE asset_id = ? AND is_current = 1")
        .all(assetId) as Array<Record<string, unknown>>;
      if (existingCurrent.length > 0) {
        this.db.prepare("UPDATE asset_versions SET is_current = 0 WHERE asset_id = ?").run(assetId);
      }
      for (let index = 0; index < versions.length; index += 1) {
        const input = versions[index]!;
        const existing = this.db
          .prepare("SELECT * FROM asset_versions WHERE task_id = ? AND variant_index = ?")
          .get(jobId, index) as Record<string, unknown> | undefined;
        if (existing) {
          const row = mapAssetVersionRow(existing);
          this.db
            .prepare("UPDATE asset_versions SET is_current = ? WHERE version_id = ?")
            .run(index === versions.length - 1 ? 1 : 0, row.version_id);
          created.push({ ...row, is_current: index === versions.length - 1 });
          continue;
        }
        const maxRow = this.db
          .prepare("SELECT COALESCE(MAX(version_number), 0) AS max FROM asset_versions WHERE asset_id = ?")
          .get(assetId) as { max?: number } | undefined;
        const versionNumber = Number(maxRow?.max ?? 0) + 1;
        const versionId = `av_${crypto.randomUUID()}`;
        const parentVersionId = input.parentVersionId ?? job.source_version_id ?? null;
        this.db
          .prepare(
            `INSERT INTO asset_versions (
              version_id, asset_id, version_number, parent_version_id, sha256, file_path, media_type,
              width, height, operation, generator_spec_json, qa_report_json, proposal_id, task_id,
              variant_index, status, commercial_cleared, license_type, metadata_json, is_current, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            versionId,
            assetId,
            versionNumber,
            parentVersionId,
            input.sha256,
            input.filePath,
            input.mediaType,
            input.width ?? null,
            input.height ?? null,
            input.operation,
            input.generatorSpec ? JSON.stringify(input.generatorSpec) : null,
            input.qaReport ? JSON.stringify(input.qaReport) : qaReport ? JSON.stringify(qaReport) : null,
            input.proposalId ?? job.proposal_id ?? null,
            jobId,
            index,
            input.status ?? "draft",
            input.commercialCleared ? 1 : 0,
            input.licenseType ?? "owned",
            input.metadata ? JSON.stringify(input.metadata) : null,
            index === versions.length - 1 ? 1 : 0,
            committedAt,
          );
        const row = this.db
          .prepare("SELECT * FROM asset_versions WHERE version_id = ?")
          .get(versionId) as Record<string, unknown> | undefined;
        if (!row) throw new Error("commit asset version 後找不到紀錄");
        created.push(mapAssetVersionRow(row));
      }
      const info = this.db
        .prepare(
          `UPDATE asset_jobs SET status = 'committed', qa_report_json = ?,
             committed_version_ids_json = ?, updated_at = ?, finished_at = ?
           WHERE id = ? AND status = 'qa'`,
        )
        .run(
          JSON.stringify(qaReport),
          JSON.stringify(created.map((v) => v.version_id)),
          committedAt,
          committedAt,
          jobId,
        );
      if (Number(info.changes) === 0) {
        this.db.exec("ROLLBACK");
        return null;
      }
      this.db
        .prepare("INSERT INTO asset_job_events (job_id, at, status, detail_json) VALUES (?, ?, 'committed', ?)")
        .run(jobId, committedAt, JSON.stringify({ version_ids: created.map((v) => v.version_id) }));
      this.db.exec("COMMIT");
      const jobAfter = this.getAssetJob(jobId);
      if (!jobAfter) throw new Error("commit 後找不到 asset job");
      return { job: jobAfter, versions: created };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  getAssetBlob(sha256: string): AssetBlobRecord | null {
    const row = this.db
      .prepare("SELECT * FROM asset_blobs WHERE sha256 = ?")
      .get(sha256) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      sha256: String(row.sha256),
      file_path: String(row.file_path),
      media_type: String(row.media_type),
      bytes: Number(row.bytes ?? 0),
      created_at: String(row.created_at),
    };
  }

  upsertAssetBlob(blob: AssetBlobRecord): void {
    this.db
      .prepare(
        `INSERT INTO asset_blobs (sha256, file_path, media_type, bytes, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(sha256) DO NOTHING`,
      )
      .run(blob.sha256, blob.file_path, blob.media_type, blob.bytes, blob.created_at);
  }

  /** update_asset_metadata 只允許白名單欄位；任何 status/license/hash/file/lineage 變更一律拒絕。 */
  updateAssetMetadata(assetId: number, patch: Record<string, unknown>): AssetRecord {
    const rawKeys = Object.keys(patch);
    const forbidden = rawKeys.filter(
      (key) => key !== "vlm_tags" && !ASSET_METADATA_WHITELIST.has(key),
    );
    if (forbidden.length > 0) {
      throw new AssetMetadataError(`不允許透過 metadata 更新欄位：${forbidden.join(", ")}`);
    }
    if (!this.getAssetById(assetId)) throw new Error(`找不到 asset id=${assetId}`);
    const fields: Record<string, unknown> = {};
    if ("human_notes" in patch) {
      fields.human_notes = patch.human_notes === null ? null : String(patch.human_notes ?? "");
    }
    if ("vlm_tags_json" in patch || "vlm_tags" in patch) {
      const raw = "vlm_tags" in patch ? patch.vlm_tags : patch.vlm_tags_json;
      fields.vlm_tags_json =
        raw === null || raw === undefined
          ? null
          : Array.isArray(raw)
            ? JSON.stringify(raw.map((item) => String(item)))
            : typeof raw === "string"
              ? raw
              : JSON.stringify(raw);
    }
    return this.updateAsset(assetId, fields);
  }

  createAssetJob(input: CreateAssetJobInput): AssetJobRecord {
    const now = input.createdAt ?? new Date().toISOString();
    const id = input.id ?? `job_${crypto.randomUUID()}`;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          `INSERT INTO asset_jobs (
            id, tenant_id, brand_id, campaign_id, asset_id, source_version_id, source_sha256,
            operation, status, idempotency_key, proposal_id, profile_id, profile_revision,
            route_fingerprint, source_scope_json, write_target_json, adapter_name, adapter_operations_json,
            adapter_supports_abort_signal, adapter_supports_idempotency, prompt, width, height,
            aspect_ratio, variant_count, max_generations, max_qa_checks, cost_limit_usd, currency,
            estimated_cost_usd, actual_cost_usd, actual_cost_unknown, media_units,
            bot_id, bot_revision, effective_bot_digest, resolved_model_digest, project_config_digest,
            role_execution_context_digest, policy_digest, conversation_id, a2a_task_id, purpose,
            model_source, attempt_id, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'planned', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.tenantId,
          input.brandId,
          input.campaignId ?? null,
          input.assetId,
          input.sourceVersionId ?? null,
          input.sourceSha256 ?? null,
          input.operation,
          input.idempotencyKey,
          input.proposalId ?? null,
          input.profileId ?? null,
          input.profileRevision ?? null,
          input.routeFingerprint ?? null,
          input.sourceScope ? JSON.stringify(input.sourceScope) : null,
          input.writeTarget ? JSON.stringify(input.writeTarget) : null,
          input.adapterName ?? null,
          JSON.stringify(input.adapterOperations ?? []),
          input.adapterSupportsAbortSignal ? 1 : 0,
          input.adapterSupportsIdempotency ? 1 : 0,
          input.prompt,
          input.width ?? null,
          input.height ?? null,
          input.aspectRatio ?? null,
          input.variantCount ?? 1,
          input.maxGenerations ?? 1,
          input.maxQaChecks ?? 1,
          input.costLimitUsd ?? null,
          input.currency ?? "USD",
          input.estimatedCostUsd ?? null,
          input.botId ?? null,
          input.botRevision ?? null,
          input.effectiveBotDigest ?? null,
          input.resolvedModelDigest ?? null,
          input.projectConfigDigest ?? null,
          input.roleExecutionContextDigest ?? null,
          input.policyDigest ?? null,
          input.conversationId ?? null,
          input.a2aTaskId ?? null,
          input.purpose ?? null,
          input.modelSource ?? null,
          input.attemptId ?? null,
          now,
          now,
        );
      this.db
        .prepare("INSERT INTO asset_job_events (job_id, at, status, detail_json) VALUES (?, ?, 'planned', ?)")
        .run(id, now, JSON.stringify({ idempotency_key: input.idempotencyKey }));
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    const created = this.getAssetJob(id);
    if (!created) throw new Error("寫入 asset_jobs 後找不到紀錄");
    return created;
  }

  getAssetJob(id: string): AssetJobRecord | null {
    const row = this.db
      .prepare("SELECT * FROM asset_jobs WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return row ? mapAssetJobRow(row) : null;
  }

  getAssetJobByIdempotencyKey(key: string): AssetJobRecord | null {
    const row = this.db
      .prepare("SELECT * FROM asset_jobs WHERE idempotency_key = ?")
      .get(key) as Record<string, unknown> | undefined;
    return row ? mapAssetJobRow(row) : null;
  }

  listAssetJobs(assetId?: number): AssetJobRecord[] {
    const rows = (
      assetId === undefined
        ? this.db.prepare("SELECT * FROM asset_jobs ORDER BY created_at ASC").all()
        : this.db
            .prepare("SELECT * FROM asset_jobs WHERE asset_id = ? ORDER BY created_at ASC")
            .all(assetId)
    ) as Array<Record<string, unknown>>;
    return rows.map(mapAssetJobRow);
  }

  appendAssetJobEvent(jobId: string, status: string, detail?: Record<string, unknown>): void {
    this.db
      .prepare("INSERT INTO asset_job_events (job_id, at, status, detail_json) VALUES (?, ?, ?, ?)")
      .run(jobId, new Date().toISOString(), status, detail ? JSON.stringify(detail) : null);
  }

  listAssetJobEvents(jobId: string): Array<{ id: number; job_id: string; at: string; status: string; detail: Record<string, unknown> | null }> {
    const rows = this.db
      .prepare("SELECT * FROM asset_job_events WHERE job_id = ? ORDER BY id ASC")
      .all(jobId) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: Number(row.id),
      job_id: String(row.job_id),
      at: String(row.at),
      status: String(row.status),
      detail: parseJsonObjectNullable(row.detail_json),
    }));
  }

  updateAssetJob(jobId: string, patch: Record<string, unknown>): AssetJobRecord {
    const now = new Date().toISOString();
    const { assignments, values } = buildAssetJobUpdate(patch, now);
    if (assignments.length > 1) {
      this.db
        .prepare(`UPDATE asset_jobs SET ${assignments.join(", ")} WHERE id = ?`)
        .run(...values, jobId);
    }
    const updated = this.getAssetJob(jobId);
    if (!updated) throw new Error(`找不到 asset job id=${jobId}`);
    return updated;
  }

  /**
   * Phase 2C cutover drain（proposal §12.3）：所有非終態 asset job（planned/staged/generating/
   * generated/qa）一律標 needs_reconcile，記下 reconcile_from_status；終態不變；冪等可重入。
   * 不呼叫 provider、不 commit、不沿舊 fingerprint 繼續。
   */
  drainInFlightAssetJobsForCutover(now: string): Array<{
    job_id: string;
    from_status: AssetJobStatus;
    tenant_id: string;
    a2a_task_id: string | null;
  }> {
    const inFlight: AssetJobStatus[] = ["planned", "staged", "generating", "generated", "qa"];
    const placeholders = inFlight.map(() => "?").join(", ");
    const updated: Array<{
      job_id: string;
      from_status: AssetJobStatus;
      tenant_id: string;
      a2a_task_id: string | null;
    }> = [];
    // 單一 BEGIN IMMEDIATE 交易內完成 SELECT + UPDATE（P0-1：drain 查詢與狀態更新不可分離）。
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const rows = this.db
        .prepare(
          `SELECT id, status, tenant_id, a2a_task_id FROM asset_jobs WHERE status IN (${placeholders}) ORDER BY created_at ASC`,
        )
        .all(...inFlight) as Array<{
        id: string;
        status: AssetJobStatus;
        tenant_id: string;
        a2a_task_id: string | null;
      }>;
      const stmt = this.db.prepare(
        `UPDATE asset_jobs SET status = 'needs_reconcile', reconcile_from_status = ?,
           fence_token = COALESCE(fence_token, 0) + 1,
           error_code = COALESCE(error_code, 'CUTOVER_NEEDS_RECONCILE'), error_message = ?, updated_at = ?
         WHERE id = ? AND status = ?`,
      );
      for (const row of rows) {
        const info = stmt.run(
          row.status,
          "bot authority cutover：非終態 job 停止並標記 needs_reconcile；恢復前必須以當前 route/digest/cost/確認重新驗證。",
          now,
          row.id,
          row.status,
        );
        if (Number(info.changes) > 0) {
          updated.push({
            job_id: row.id,
            from_status: row.status,
            tenant_id: row.tenant_id,
            a2a_task_id: row.a2a_task_id ?? null,
          });
          this.db
            .prepare("INSERT INTO asset_job_events (job_id, at, status, detail_json) VALUES (?, ?, ?, ?)")
            .run(
              row.id,
              now,
              "needs_reconcile",
              JSON.stringify({ from: row.status, reason: "CUTOVER_NEEDS_RECONCILE" }),
            );
        }
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return updated;
  }

  /**
   * Phase 2C P0-1：每次付費 adapter 呼叫前的 fence CAS。
   * 只有 job 仍為 generating 且 fence_token 與執行者持有的值相同時才成功（並遞增 fence_token）；
   * drain 會在同一 UPDATE 改 status→needs_reconcile 並遞增 fence_token → 舊 worker 之後的 CAS 必失敗。
   */
  claimAssetJobGenerationStep(jobId: string, expectedFenceToken: number): boolean {
    const now = new Date().toISOString();
    const info = this.db
      .prepare(
        `UPDATE asset_jobs SET fence_token = COALESCE(fence_token, 0) + 1, updated_at = ?
         WHERE id = ? AND status = 'generating' AND COALESCE(fence_token, 0) = ?`,
      )
      .run(now, jobId, expectedFenceToken);
    return Number(info.changes) > 0;
  }

  /**
   * 進入 needs_reconcile 的統一入口：保留 reconcile_from_status（第一次進入時記錄原狀態）、
   * 遞增 fence_token 讓舊 worker 的 CAS 失效，並寫 audit event；不呼叫 provider。
   */
  markAssetJobNeedsReconcile(
    jobId: string,
    input: {
      fromStatuses: AssetJobStatus[];
      errorCode: string;
      errorMessage: string;
      now?: string;
    },
  ): AssetJobRecord | null {
    const job = this.getAssetJob(jobId);
    if (!job) return null;
    if (!input.fromStatuses.includes(job.status)) return null;
    const now = input.now ?? new Date().toISOString();
    const reconcileFrom =
      job.status === "needs_reconcile" ? job.reconcile_from_status : job.status;
    const info = this.db
      .prepare(
        `UPDATE asset_jobs
         SET status = 'needs_reconcile',
             reconcile_from_status = COALESCE(reconcile_from_status, ?),
             fence_token = COALESCE(fence_token, 0) + 1,
             error_code = ?, error_message = ?, updated_at = ?
         WHERE id = ? AND status = ?`,
      )
      .run(reconcileFrom, input.errorCode, input.errorMessage, now, jobId, job.status);
    if (Number(info.changes) === 0) return null;
    this.db
      .prepare("INSERT INTO asset_job_events (job_id, at, status, detail_json) VALUES (?, ?, ?, ?)")
      .run(
        jobId,
        now,
        "needs_reconcile",
        JSON.stringify({
          from: job.status,
          error_code: input.errorCode,
          error_message: input.errorMessage,
        }),
      );
    return this.getAssetJob(jobId);
  }

  transitionAssetJob(
    jobId: string,
    fromStatuses: AssetJobStatus[],
    toStatus: AssetJobStatus,
    patch: Record<string, unknown> = {},
    expectedFenceToken?: number,
  ): AssetJobRecord | null {
    if (fromStatuses.length === 0) return null;
    const now = new Date().toISOString();
    const built = buildAssetJobUpdate(patch, now);
    const assignments = ["status = ?", ...built.assignments];
    const values: Array<string | number | null> = [toStatus, ...built.values];
    const placeholders = fromStatuses.map(() => "?").join(", ");
    const fenceClause =
      expectedFenceToken !== undefined ? " AND COALESCE(fence_token, 0) = ?" : "";
    const fenceValues =
      expectedFenceToken !== undefined ? [expectedFenceToken] : [];
    const info = this.db
      .prepare(
        `UPDATE asset_jobs SET ${assignments.join(", ")}
         WHERE id = ? AND status IN (${placeholders})${fenceClause}`,
      )
      .run(...values, jobId, ...fromStatuses, ...fenceValues);
    if (Number(info.changes) === 0) return null;
    this.db
      .prepare("INSERT INTO asset_job_events (job_id, at, status, detail_json) VALUES (?, ?, ?, ?)")
      .run(jobId, now, toStatus, JSON.stringify(patch));
    return this.getAssetJob(jobId);
  }

  /**
   * 每個 job/variant 的付費呼叫只記一次 usage/成本。
   * 同一交易寫齊：asset_job_usage + bot_call_journal（finished）+ usage_ledger（journal_id 對齊）
   * + job 成本欄位（§7.5、§7.6、§10.2）。任一寫入失敗整筆 rollback 並 throw（fail closed）。
   */
  recordAssetJobCall(
    jobId: string,
    variantIndex: number,
    entry: {
      provider: string;
      model: string;
      mediaUnits?: number;
      estimatedUsd?: number | null;
      costKnown?: boolean;
      timestamp?: string;
      guard?: { status: "generating"; fenceToken: number };
    },
    patch: Record<string, unknown> = {},
  ): boolean {
    const job = this.getAssetJob(jobId);
    if (!job) throw new Error(`找不到 asset job id=${jobId}`);
    const attribution = resolveAssetJobCallAttribution(job);
    const now = entry.timestamp ?? new Date().toISOString();
    const costKnown = entry.costKnown !== false && typeof entry.estimatedUsd === "number" && Number.isFinite(entry.estimatedUsd);
    const knownCost = costKnown ? Math.max(0, entry.estimatedUsd ?? 0) : 0;
    const mediaUnits =
      typeof entry.mediaUnits === "number" && Number.isFinite(entry.mediaUnits)
        ? Math.max(0, entry.mediaUnits)
        : 0;
    const journalId = `jrn_${crypto.randomUUID()}`;
    const callIndex = variantIndex;
    const ownerAttemptId = job.attempt_id ?? "attempt-default";
    const providerIdempotencyKey = crypto
      .createHash("sha256")
      .update(`${job.tenant_id}|asset_job|${job.id}|${job.id}:${variantIndex}`)
      .digest("hex");
    const resolvedModelDigest = job.resolved_model_digest ?? null;
    const projectConfigDigest = job.project_config_digest ?? null;
    const sourceScopeJson = job.source_scope ? JSON.stringify(job.source_scope) : null;
    const writeTargetJson = job.write_target ? JSON.stringify(job.write_target) : null;
    const usageEntry: UsageLedgerEntryInput = {
      timestamp: now,
      campaign_id: job.campaign_id,
      task_id: job.id,
      role_id: attribution.roleId,
      provider: entry.provider,
      model: entry.model,
      input_tokens: 0,
      cached_tokens: 0,
      output_tokens: 0,
      media_units: mediaUnits,
      estimated_usd: costKnown ? knownCost : null,
      cost_unknown: !costKnown,
      actor_type: attribution.actorType,
      actor_id: attribution.actorId,
      bot_id: attribution.botId,
      bot_revision: attribution.botRevision,
      effective_bot_digest: attribution.effectiveBotDigest,
      resolved_model_digest: resolvedModelDigest,
      project_config_digest: projectConfigDigest,
      role_execution_context_digest: attribution.roleExecutionContextDigest,
      policy_digest: attribution.policyDigest,
      purpose: attribution.purpose,
      model_source: attribution.modelSource,
      conversation_id: job.conversation_id ?? null,
      proposal_id: job.proposal_id ?? null,
      a2a_task_id: job.a2a_task_id ?? null,
      attempt_id: job.attempt_id ?? null,
      call_index: callIndex,
      journal_id: journalId,
    };
    this.assertUsageActorInvariant(usageEntry);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const exists = this.db
        .prepare("SELECT 1 AS ok FROM asset_job_usage WHERE job_id = ? AND variant_index = ?")
        .get(jobId, variantIndex) as { ok?: number } | undefined;
      if (exists) {
        this.db.exec("ROLLBACK");
        return false;
      }
      this.db
        .prepare(
          `INSERT INTO asset_job_usage (job_id, variant_index, provider, model, media_units, estimated_usd, cost_known, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(jobId, variantIndex, entry.provider, entry.model, mediaUnits, costKnown ? knownCost : null, costKnown ? 1 : 0, now);
      this.db
        .prepare(
          `INSERT INTO bot_call_journal (
            journal_id, tenant_id, owner_type, owner_id, owner_attempt_id, purpose, call_index,
            actor_type, actor_id, bot_id, effective_bot_digest, resolved_model_digest,
            project_config_digest, role_execution_context_digest, policy_digest, route_fingerprint,
            source_scope_json, write_target_json, task_id, proposal_id, conversation_id,
            request_id, asset_job_id, provider, model, thinking, max_tokens, model_source,
            fence_token, status, input_tokens, cached_tokens, output_tokens, media_units,
            estimated_usd, cost_unknown, provider_idempotency_key, error_code, started_at, finished_at
          ) VALUES (?, ?, 'asset_job', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, NULL, NULL, ?, ?, 'finished', ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
        )
        .run(
          journalId,
          job.tenant_id,
          job.id,
          ownerAttemptId,
          attribution.purpose,
          callIndex,
          attribution.actorType,
          attribution.actorId,
          attribution.botId,
          attribution.effectiveBotDigest,
          resolvedModelDigest,
          projectConfigDigest,
          attribution.roleExecutionContextDigest,
          attribution.policyDigest,
          job.route_fingerprint ?? null,
          sourceScopeJson,
          writeTargetJson,
          job.a2a_task_id ?? null,
          job.proposal_id ?? null,
          job.conversation_id ?? null,
          job.id,
          entry.provider,
          entry.model,
          attribution.modelSource,
          job.fence_token ?? 0,
          0,
          0,
          0,
          mediaUnits,
          costKnown ? knownCost : null,
          costKnown ? 0 : 1,
          providerIdempotencyKey,
          now,
          now,
        );
      const usageId = this.recordUsage(usageEntry);
      this.db
        .prepare("UPDATE bot_call_journal SET usage_ledger_id = ? WHERE journal_id = ?")
        .run(usageId, journalId);
      const currentJob = this.db
        .prepare("SELECT status, COALESCE(fence_token, 0) AS fence_token FROM asset_jobs WHERE id = ?")
        .get(jobId) as { status?: string; fence_token?: number } | undefined;
      const guardSatisfied =
        !entry.guard ||
        (currentJob?.status === entry.guard.status &&
          Number(currentJob?.fence_token) === entry.guard.fenceToken);
      // N13：late adapter 結果若 job 已被 drain／TTL sweep 改狀態或 fence 變更，只記實際成本，
      // 不把 staging patch 寫到 failed／needs_reconcile job 上。
      const extra = buildAssetJobUpdate(guardSatisfied ? patch : {}, now);
      this.db
        .prepare(
          `UPDATE asset_jobs SET usage_recorded = 1,
             actual_cost_usd = actual_cost_usd + ?,
             actual_cost_unknown = CASE WHEN ? = 1 OR actual_cost_unknown = 1 THEN 1 ELSE 0 END,
             media_units = media_units + ?${extra.assignments.length ? `, ${extra.assignments.join(", ")}` : ""}
           WHERE id = ?`,
        )
        .run(knownCost, costKnown ? 0 : 1, mediaUnits, ...extra.values, jobId);
      this.db.exec("COMMIT");
      return true;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /**
   * W5：付費 adapter 呼叫前先落盤 started journal；只有 journal 存在才允許呼叫 provider。
   * 同 owner_attempt_id/purpose/call_index 重複 begin 回 null（fail closed，不重複付費）。
   */
  beginAssetJobCall(
    jobId: string,
    variantIndex: number,
    entry: {
      provider: string;
      model: string;
      timestamp?: string;
      guard?: { status: "generating"; fenceToken: number };
    },
  ): string | null {
    const job = this.getAssetJob(jobId);
    if (!job) throw new Error(`找不到 asset job id=${jobId}`);
    const attribution = resolveAssetJobCallAttribution(job);
    const actorType = attribution.actorType;
    if (
      (actorType === "bot" || actorType === "orchestrator") &&
      (!attribution.botId || !attribution.roleExecutionContextDigest || !attribution.policyDigest)
    ) {
      throw new Error(`asset job call actor=${actorType} 缺少必要 bot/digest 欄位`);
    }
    if (actorType !== "bot" && actorType !== "orchestrator" && attribution.botId) {
      throw new Error(`asset job call actor=${actorType} 不得填 bot_id`);
    }
    if (
      entry.guard &&
      (job.status !== entry.guard.status || (job.fence_token ?? 0) !== entry.guard.fenceToken)
    ) {
      return null;
    }
    const now = entry.timestamp ?? new Date().toISOString();
    const journalId = `jrn_${crypto.randomUUID()}`;
    const callIndex = variantIndex;
    const ownerAttemptId = job.attempt_id ?? "attempt-default";
    const providerIdempotencyKey = crypto
      .createHash("sha256")
      .update(`${job.tenant_id}|asset_job|${job.id}|${job.id}:${variantIndex}`)
      .digest("hex");
    const resolvedModelDigest = job.resolved_model_digest ?? null;
    const projectConfigDigest = job.project_config_digest ?? null;
    const sourceScopeJson = job.source_scope ? JSON.stringify(job.source_scope) : null;
    const writeTargetJson = job.write_target ? JSON.stringify(job.write_target) : null;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.db
        .prepare(
          `SELECT journal_id FROM bot_call_journal
           WHERE owner_type = 'asset_job' AND owner_id = ? AND owner_attempt_id = ?
             AND purpose = ? AND call_index = ?`,
        )
        .get(job.id, ownerAttemptId, attribution.purpose, callIndex) as
        | { journal_id?: string }
        | undefined;
      if (existing) {
        this.db.exec("ROLLBACK");
        return null;
      }
      this.db
        .prepare(
          `INSERT INTO bot_call_journal (
            journal_id, tenant_id, owner_type, owner_id, owner_attempt_id, purpose, call_index,
            actor_type, actor_id, bot_id, effective_bot_digest, resolved_model_digest,
            project_config_digest, role_execution_context_digest, policy_digest, route_fingerprint,
            source_scope_json, write_target_json, task_id, proposal_id, conversation_id,
            request_id, asset_job_id, provider, model, thinking, max_tokens, model_source,
            fence_token, status, input_tokens, cached_tokens, output_tokens, media_units,
            estimated_usd, cost_unknown, provider_idempotency_key, error_code, started_at, finished_at
          ) VALUES (?, ?, 'asset_job', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, 'started', NULL, NULL, NULL, NULL, NULL, 1, ?, NULL, ?, NULL)`,
        )
        .run(
          journalId,
          job.tenant_id,
          job.id,
          ownerAttemptId,
          attribution.purpose,
          callIndex,
          attribution.actorType,
          attribution.actorId,
          attribution.botId,
          attribution.effectiveBotDigest,
          resolvedModelDigest,
          projectConfigDigest,
          attribution.roleExecutionContextDigest,
          attribution.policyDigest,
          job.route_fingerprint ?? null,
          sourceScopeJson,
          writeTargetJson,
          job.a2a_task_id ?? null,
          job.proposal_id ?? null,
          job.conversation_id ?? null,
          job.id,
          job.id,
          entry.provider,
          entry.model,
          attribution.modelSource,
          job.fence_token ?? 0,
          providerIdempotencyKey,
          now,
        );
      this.db.exec("COMMIT");
      return journalId;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // 交易已回滾
      }
      if (/UNIQUE constraint failed/i.test(error instanceof Error ? error.message : String(error))) {
        return null;
      }
      throw error;
    }
  }

  /** W5：adapter 完成後把 started journal 補成 finished，並寫齊 usage/ledger/job 成本欄位。 */
  finishAssetJobCall(
    journalId: string,
    jobId: string,
    variantIndex: number,
    entry: {
      provider: string;
      model: string;
      mediaUnits?: number;
      estimatedUsd?: number | null;
      costKnown?: boolean;
      timestamp?: string;
      guard?: { status: "generating"; fenceToken: number };
    },
    patch: Record<string, unknown> = {},
  ): boolean {
    const job = this.getAssetJob(jobId);
    if (!job) throw new Error(`找不到 asset job id=${jobId}`);
    const attribution = resolveAssetJobCallAttribution(job);
    const now = entry.timestamp ?? new Date().toISOString();
    const costKnown =
      entry.costKnown !== false &&
      typeof entry.estimatedUsd === "number" &&
      Number.isFinite(entry.estimatedUsd);
    const knownCost = costKnown ? Math.max(0, entry.estimatedUsd ?? 0) : 0;
    const mediaUnits =
      typeof entry.mediaUnits === "number" && Number.isFinite(entry.mediaUnits)
        ? Math.max(0, entry.mediaUnits)
        : 0;
    const ownerAttemptId = job.attempt_id ?? "attempt-default";
    const resolvedModelDigest = job.resolved_model_digest ?? null;
    const projectConfigDigest = job.project_config_digest ?? null;
    const usageEntry: UsageLedgerEntryInput = {
      timestamp: now,
      campaign_id: job.campaign_id,
      task_id: job.id,
      role_id: attribution.roleId,
      provider: entry.provider,
      model: entry.model,
      input_tokens: 0,
      cached_tokens: 0,
      output_tokens: 0,
      media_units: mediaUnits,
      estimated_usd: costKnown ? knownCost : null,
      cost_unknown: !costKnown,
      actor_type: attribution.actorType,
      actor_id: attribution.actorId,
      bot_id: attribution.botId,
      bot_revision: attribution.botRevision,
      effective_bot_digest: attribution.effectiveBotDigest,
      resolved_model_digest: resolvedModelDigest,
      project_config_digest: projectConfigDigest,
      role_execution_context_digest: attribution.roleExecutionContextDigest,
      policy_digest: attribution.policyDigest,
      purpose: attribution.purpose,
      model_source: attribution.modelSource,
      conversation_id: job.conversation_id ?? null,
      proposal_id: job.proposal_id ?? null,
      a2a_task_id: job.a2a_task_id ?? null,
      attempt_id: job.attempt_id ?? null,
      call_index: variantIndex,
      journal_id: journalId,
    };
    this.assertUsageActorInvariant(usageEntry);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const journal = this.db
        .prepare(
          `SELECT * FROM bot_call_journal
           WHERE journal_id = ? AND owner_type = 'asset_job' AND owner_id = ?
             AND owner_attempt_id = ? AND purpose = ? AND call_index = ?
             AND status = 'started'`,
        )
        .get(journalId, job.id, ownerAttemptId, attribution.purpose, variantIndex) as
        | Record<string, unknown>
        | undefined;
      if (!journal) {
        this.db.exec("ROLLBACK");
        return false;
      }
      const exists = this.db
        .prepare("SELECT 1 AS ok FROM asset_job_usage WHERE job_id = ? AND variant_index = ?")
        .get(jobId, variantIndex) as { ok?: number } | undefined;
      if (exists) {
        this.db.exec("ROLLBACK");
        return false;
      }
      this.db
        .prepare(
          `INSERT INTO asset_job_usage (job_id, variant_index, provider, model, media_units, estimated_usd, cost_known, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          jobId,
          variantIndex,
          entry.provider,
          entry.model,
          mediaUnits,
          costKnown ? knownCost : null,
          costKnown ? 1 : 0,
          now,
        );
      const info = this.db
        .prepare(
          `UPDATE bot_call_journal
           SET status = 'finished', input_tokens = 0, cached_tokens = 0, output_tokens = 0,
               media_units = ?, estimated_usd = ?, cost_unknown = ?, error_code = NULL, finished_at = ?
           WHERE journal_id = ? AND status = 'started'`,
        )
        .run(
          mediaUnits,
          costKnown ? knownCost : null,
          costKnown ? 0 : 1,
          now,
          journalId,
        );
      if (Number(info.changes) === 0) {
        this.db.exec("ROLLBACK");
        return false;
      }
      const usageId = this.recordUsage(usageEntry);
      this.db
        .prepare("UPDATE bot_call_journal SET usage_ledger_id = ? WHERE journal_id = ?")
        .run(usageId, journalId);
      const currentJob = this.db
        .prepare("SELECT status, COALESCE(fence_token, 0) AS fence_token FROM asset_jobs WHERE id = ?")
        .get(jobId) as { status?: string; fence_token?: number } | undefined;
      const guardSatisfied =
        !entry.guard ||
        (currentJob?.status === entry.guard.status &&
          Number(currentJob?.fence_token) === entry.guard.fenceToken);
      const extra = buildAssetJobUpdate(guardSatisfied ? patch : {}, now);
      this.db
        .prepare(
          `UPDATE asset_jobs SET usage_recorded = 1,
             actual_cost_usd = actual_cost_usd + ?,
             actual_cost_unknown = CASE WHEN ? = 1 OR actual_cost_unknown = 1 THEN 1 ELSE 0 END,
             media_units = media_units + ?${extra.assignments.length ? `, ${extra.assignments.join(", ")}` : ""}
           WHERE id = ?`,
        )
        .run(knownCost, costKnown ? 0 : 1, mediaUnits, ...extra.values, jobId);
      this.db.exec("COMMIT");
      return true;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** W5：adapter 已在呼叫後失敗／中斷時，將 started journal 標 unknown 並寫未知成本 usage。 */
  markAssetJobCallUnknown(
    journalId: string,
    params: { errorCode?: string | null; timestamp?: string } = {},
  ): boolean {
    const now = params.timestamp ?? new Date().toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const journal = this.db
        .prepare(
          `SELECT * FROM bot_call_journal
           WHERE journal_id = ? AND owner_type = 'asset_job' AND status = 'started'`,
        )
        .get(journalId) as Record<string, unknown> | undefined;
      if (!journal) {
        this.db.exec("ROLLBACK");
        return false;
      }
      const jobId = String(journal.owner_id ?? "");
      const job = this.getAssetJob(jobId);
      if (!job) {
        this.db.exec("ROLLBACK");
        return false;
      }
      const attribution = resolveAssetJobCallAttribution(job);
      const usageEntry: UsageLedgerEntryInput = {
        timestamp: now,
        campaign_id: job.campaign_id,
        task_id: job.id,
        role_id: attribution.roleId,
        provider: String(journal.provider ?? "unknown"),
        model: String(journal.model ?? "unknown"),
        input_tokens: 0,
        cached_tokens: 0,
        output_tokens: 0,
        media_units: 0,
        estimated_usd: null,
        cost_unknown: true,
        actor_type: attribution.actorType,
        actor_id: attribution.actorId,
        bot_id: attribution.botId,
        bot_revision: attribution.botRevision,
        effective_bot_digest: attribution.effectiveBotDigest,
        resolved_model_digest: job.resolved_model_digest ?? null,
        project_config_digest: job.project_config_digest ?? null,
        role_execution_context_digest: attribution.roleExecutionContextDigest,
        policy_digest: attribution.policyDigest,
        purpose: attribution.purpose,
        model_source: attribution.modelSource,
        conversation_id: job.conversation_id ?? null,
        proposal_id: job.proposal_id ?? null,
        a2a_task_id: job.a2a_task_id ?? null,
        attempt_id: job.attempt_id ?? null,
        call_index: typeof journal.call_index === "number" ? journal.call_index : 0,
        journal_id: journalId,
      };
      this.assertUsageActorInvariant(usageEntry);
      const info = this.db
        .prepare(
          `UPDATE bot_call_journal
           SET status = 'unknown', input_tokens = 0, cached_tokens = 0, output_tokens = 0,
               media_units = 0, estimated_usd = NULL, cost_unknown = 1,
               error_code = ?, finished_at = ?
           WHERE journal_id = ? AND status = 'started'`,
        )
        .run(params.errorCode ?? null, now, journalId);
      if (Number(info.changes) === 0) {
        this.db.exec("ROLLBACK");
        return false;
      }
      const usageId = this.recordUsage(usageEntry);
      this.db
        .prepare("UPDATE bot_call_journal SET usage_ledger_id = ? WHERE journal_id = ?")
        .run(usageId, journalId);
      this.db
        .prepare(
          `UPDATE asset_jobs
           SET usage_recorded = 1, actual_cost_unknown = 1
           WHERE id = ?`,
        )
        .run(jobId);
      this.db.exec("COMMIT");
      return true;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // 交易已回滾
      }
      throw error;
    }
  }

  /** W5：crash／reconcile 時將指定 job（或全部）仍停在 started 的 asset journal 標為未知成本。 */
  reconcileAssetJobCallJournals(params: { jobId?: string; now?: string } = {}): number {
    const rows = params.jobId
      ? (this.db
          .prepare(
            `SELECT journal_id FROM bot_call_journal
             WHERE owner_type = 'asset_job' AND owner_id = ? AND status = 'started'`,
          )
          .all(params.jobId) as Array<{ journal_id?: unknown }>)
      : (this.db
          .prepare(
            `SELECT journal_id FROM bot_call_journal
             WHERE owner_type = 'asset_job' AND status = 'started'`,
          )
          .all() as Array<{ journal_id?: unknown }>);
    let changed = 0;
    for (const row of rows) {
      if (
        typeof row.journal_id === "string" &&
        row.journal_id &&
        this.markAssetJobCallUnknown(row.journal_id, {
          errorCode: "ASSET_JOB_CALL_INTERRUPTED",
          timestamp: params.now,
        })
      ) {
        changed += 1;
      }
    }
    return changed;
  }

  recordAssetJobUsage(
    jobId: string,
    entry: {
      provider: string;
      model: string;
      mediaUnits?: number;
      estimatedUsd?: number;
      variantIndex?: number;
      costKnown?: boolean;
      timestamp?: string;
    },
  ): boolean {
    return this.recordAssetJobCall(jobId, entry.variantIndex ?? 0, entry);
  }

  queryAssets(filter: AssetQueryFilter = {}): AssetRecord[] {
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (filter.brandId !== undefined) {
      where.push("brand_id = ?");
      params.push(filter.brandId);
    }
    if (filter.campaignId !== undefined) {
      where.push("campaign_id = ?");
      params.push(filter.campaignId);
    }
    if (filter.axis !== undefined) {
      where.push("selling_axis = ?");
      params.push(filter.axis);
    }
    if (filter.ratio !== undefined) {
      where.push("aspect_ratio = ?");
      params.push(filter.ratio);
    }
    if (filter.status !== undefined) {
      where.push("status = ?");
      params.push(filter.status);
    }
    if (filter.minScore !== undefined) {
      where.push("human_score >= ?");
      params.push(filter.minScore);
    }
    if (filter.commercialClearedOnly) {
      where.push("commercial_cleared = 1");
    }
    const sql = `SELECT * FROM assets ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC`;
    const rows = this.db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
    return rows.map(mapAssetRow);
  }
}

// 前後端共用 DTO（M4A Part 1）— 不依賴 Node 專屬模組，可供未來 React SPA 直接 import。

export type StageStatus =
  | "pending"
  | "running"
  | "waiting_gate"
  | "approved"
  | "revised"
  | "stale"
  | "halted"
  | "interrupted"
  | "skipped";

export interface ProductCatalogItem {
  product_id: string;
  name: string;
  category?: string;
  description?: string;
  source_urls?: string[];
  [key: string]: unknown;
}

export interface BrandSummary {
  tenant_id?: string;
  brand_id: string;
  name: string;
  display_name?: string;
  domain?: string;
  compliance_level?: string;
  product_count?: number;
  campaigns?: CampaignSummary[];
}

export interface BrandDetail extends BrandSummary {
  base_url?: string;
  planned_urls?: string[];
  public_contacts?: string[];
  primary_cta?: string;
  secondary_cta?: string;
  entity_rules?: Record<string, unknown>;
  gate_rules?: Record<string, unknown>;
  design_tokens?: Record<string, unknown>;
  products_catalog?: ProductCatalogItem[];
  products?: ProductCatalogItem[];
  status?: string;
  sources?: string[];
}

export interface UsageSummaryDto {
  input_tokens: number;
  cached_tokens?: number;
  output_tokens: number;
  media_units: number;
  estimated_usd: number;
  entries_count?: number;
  by_role?: Record<
    string,
    {
      input_tokens?: number;
      output_tokens?: number;
      media_units?: number;
      estimated_usd?: number;
      calls?: number;
    }
  >;
}

export interface TenantSummary {
  tenant_id: string;
  name?: string;
  credential_namespace?: string;
  loops_enabled?: boolean;
  compliance_level?: string;
  default_budget?: Record<string, unknown>;
  brands: BrandSummary[];
  campaigns?: CampaignSummary[];
  usage?: UsageSummaryDto | null;
}

export interface GateCheckItem {
  id?: string;
  category?: string;
  severity: "INFO" | "WARN" | "BLOCK";
  message: string;
  evidence?: string;
  path?: string;
  channel?: string;
}

export interface GateSummaryDto {
  verdict: "PASS" | "WARN" | "BLOCK";
  blockingCount?: number;
  warnCount?: number;
  checks?: GateCheckItem[];
}

export interface ReviewIssueDto {
  severity: "info" | "warn" | "blocker" | string;
  category?: string;
  location?: string;
  message: string;
  suggestion?: string;
}

export interface ReviewVerdictDto {
  verdict: "PASS" | "REVISE" | "FAIL";
  summary: string;
  issues: ReviewIssueDto[];
  score?: number;
  artifact_path?: string;
  stage_id?: string;
  attempt?: number;
  [key: string]: unknown;
}

export interface DraftFileDto {
  path: string;
  content: string;
  sha256: string;
  size?: number;
}

export interface TraceSummaryItem {
  timestamp?: string;
  run_id?: string;
  role_id?: string;
  model?: string;
  status?: string;
  turns?: number;
  input_tokens?: number;
  output_tokens?: number;
  estimated_usd?: number;
  output_hashes?: Record<string, string>;
  [key: string]: unknown;
}

export interface StageDetail {
  stage_id: string;
  status: StageStatus;
  role?: string;
  schema?: string;
  artifact_name?: string;
  artifact_path?: string;
  artifact?: unknown;
  requires_contracts?: string[];
  provides?: string;
  attempts?: number;
  revision_count?: number;
  input_hashes?: Record<string, string>;
  output_hashes?: Record<string, string>;
  output_paths?: string[];
  inputs?: Array<Record<string, unknown>>;
  drafts?: DraftFileDto[];
  gate1a?: GateSummaryDto | Record<string, unknown> | null;
  reviews?: ReviewVerdictDto[];
  gate_history?: unknown[];
  revision_notes?: unknown[];
  trace?: TraceSummaryItem[];
  started_at?: string;
  completed_at?: string;
  approved_at?: string;
  last_error?: string;
  forced_keep?: boolean;
  forced_keep_reason?: string;
}

export interface CampaignSummary {
  campaign_id: string;
  tenant_id: string;
  brand_id: string;
  mode: "pro" | "lite";
  pipeline_id: string;
  status?: string;
  current_stage?: string | null;
  created_at?: string;
  updated_at?: string;
  url?: string | null;
  product_id?: string | null;
  stages?: Record<string, { status: StageStatus }>;
  waiting_stages?: string[];
}

export interface CampaignDetail extends Omit<CampaignSummary, "stages"> {
  stages: Record<string, StageDetail>;
  inputs_snapshot?: unknown[];
  seed_contracts?: unknown[];
}

export type RunStatus = "running" | "completed" | "failed" | "aborted" | "interrupted";

export interface RunInfo {
  run_id: string;
  tenant_id?: string;
  brand_id?: string;
  campaign_id?: string;
  action?: string;
  stage_id?: string | null;
  status: RunStatus;
  pid?: number;
  started_at: string;
  ended_at?: string | null;
  events_count?: number;
  error?: string | null;
  [key: string]: unknown;
}

export type RunEventType =
  | "run_start"
  | "run_end"
  | "stage_start"
  | "stage_end"
  | "turn_start"
  | "tool_start"
  | "tool_end"
  | "turn_end"
  | "abort_requested"
  | "heartbeat"
  | "log"
  | "error"
  | (string & {});

export interface RunEvent {
  seq: number;
  ts: string;
  type: RunEventType;
  run_id?: string;
  data?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface LaunchPreviewRequest {
  tenantId: string;
  brandId: string;
  mode: "pro" | "lite";
  url?: string;
  from?: string;
  productId?: string;
}

export interface StageBudgetHint {
  max_turns?: number;
  checker_max_turns?: number;
  max_tokens?: number;
  max_cost_usd?: number;
}

export interface LaunchPreviewStage {
  id: string;
  stage_id: string;
  name?: string;
  role?: string;
  executor?: string;
  skills?: string[];
  requires_contracts?: string[];
  provides?: string;
  human_gate?: boolean;
  checker_role?: string | null;
  checker_skills?: string[];
  deterministic_gate?: boolean;
  schema?: string;
  artifact?: string;
  model_alias?: string;
  max_auto_revisions?: number;
  max_turns?: number;
  checker_max_turns?: number;
  budget?: StageBudgetHint;
  instructions?: string;
  gate_group?: string;
  satisfied?: boolean;
  skipped?: boolean;
  blocker?: string;
}

export interface LaunchPreviewResponse {
  ok: true;
  tenant_id: string;
  brand_id: string;
  mode: "pro" | "lite";
  pipeline_id: string;
  from?: string | null;
  product_id?: string | null;
  stages: LaunchPreviewStage[];
  warnings: string[];
  errors: string[];
}

export interface LaunchRequest {
  tenantId: string;
  brandId: string;
  mode: "pro" | "lite";
  url?: string;
  from?: string;
  productId?: string;
  campaignId?: string;
}

export interface LaunchResponse {
  ok: true;
  campaign_id: string;
  run_id: string;
}

export interface RoleSummary {
  ref: string;
  role_ref?: string;
  id: string;
  name?: string;
  display_name?: string;
  stage?: string;
  description?: string;
  skills: string[];
  has_override: boolean;
  default_model_alias?: string;
  default_max_turns?: number;
  ref_vlm_optional?: boolean;
  internal_probe?: boolean;
  role_meta?: RoleMeta;
}

export interface RoleMeta {
  stage_home?: string;
  owns?: string[];
  handoff?: string[];
  intel_type?: string;
  [key: string]: unknown;
}

export interface RoleProfileFields {
  id?: string;
  name?: string;
  display_name?: string;
  stage?: string;
  description?: string;
  skills?: string[];
  default_model_alias?: string;
  default_max_turns?: number;
  ref_vlm_optional?: boolean;
  ref_vlm?: boolean;
  internal_probe?: boolean;
  role_meta?: RoleMeta;
  output_rules?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface RoleDetail extends RoleSummary {
  profile: Record<string, unknown>;
  base_profile: Record<string, unknown>;
  overlay: string;
  base_overlay: string;
  override_path?: string | null;
  append_override_path?: string | null;
  overridden_fields: string[];
  forbidden_tools_locked: string[];
  referenced_by?: string[];
}

export interface SkillSummary {
  name: string;
  source: "home" | "registry" | string;
  path?: string;
  description?: string;
  interaction_conflicts: string[];
  interaction_warnings?: string[];
  mounted_roles: string[];
}

export interface SkillDetail extends SkillSummary {
  content: string;
  references: string[];
  metadata?: Record<string, unknown>;
}

export interface WorkflowStageDto {
  id: string;
  name?: string;
  role: string;
  executor?: string;
  skills: string[];
  requires_contracts: string[];
  provides?: string;
  human_gate?: boolean;
  checker_role?: string | null;
  checker_skills?: string[];
  deterministic_gate?: boolean;
  schema?: string;
  artifact?: string;
  model_alias?: string;
  max_auto_revisions?: number;
  max_turns?: number;
  checker_max_turns?: number;
  instructions?: string;
  gate_group?: string;
}

export interface TaskFlowItem {
  id: string;
  kind?: "task";
  name?: string;
  role: string;
  skills: string[];
  schema: string;
  artifact: string;
  pointer_fields?: string[];
  deterministic_gate?: boolean;
  checker_role?: string | null;
  checker_skills?: string[];
  max_auto_revisions?: number;
  model_alias?: string;
  description?: string;
  instructions?: string;
}

export interface LoopFlowItem {
  id: string;
  kind?: "loop";
  name?: string;
  check_cadence?: string;
  acts_when?: string;
  purpose?: string;
  skills?: string[];
  steps?: string[];
  self_check?: string;
  state_idempotency?: string;
  stop_bailout?: string;
  output?: string;
  cooldown_sec?: number;
  handler?: string;
  probe?: string;
  [key: string]: unknown;
}

export interface WorkflowSummary {
  id: string;
  pipeline_id?: string;
  name?: string;
  mode?: string;
  description?: string;
  default_model_alias?: string;
  max_auto_revisions?: number;
  stage_count: number;
  stages: WorkflowStageDto[];
}

export interface WorkflowsResponse {
  ok: true;
  tenant?: string | null;
  workflows: WorkflowSummary[];
  tasks?: TaskFlowItem[];
  loops?: LoopFlowItem[];
}

export interface StalePreviewResponse {
  target: string;
  affected: string[];
}

export interface DraftUpdateRequest {
  content: string;
  expectedSha256?: string;
}

export interface DraftUpdateResponse {
  ok: true;
  path: string;
  sha256: string;
  gate1a: GateSummaryDto | Record<string, unknown>;
}

export interface ArtBriefItemDto {
  brief_id: string;
  source_copy_ref?: string;
  asset_type?: string;
  render_strategy?: string;
  aspect_ratio?: string;
  dimensions?: { width: number; height: number };
  layout_grammar?: Record<string, unknown>;
  visual_concept?: Record<string, unknown>;
  typography_overlay?: Record<string, unknown>;
  selling_axis?: string;
  [key: string]: unknown;
}

export interface ArtBriefUpdateRequest {
  expectedSha256?: string;
  patch?: Partial<
    Pick<
      ArtBriefItemDto,
      | "asset_type"
      | "render_strategy"
      | "aspect_ratio"
      | "dimensions"
      | "layout_grammar"
      | "visual_concept"
      | "typography_overlay"
      | "selling_axis"
    >
  >;
  [key: string]: unknown;
}

export interface ArtBriefUpdateResponse {
  ok: true;
  brief_id: string;
  sha256: string;
  brief_item: ArtBriefItemDto;
  gate1a?: GateSummaryDto | Record<string, unknown> | null;
}

export interface ArtBriefReviseRequest {
  note: string;
  expectedSha256?: string;
}

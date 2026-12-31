// 前後端共用 DTO（M4A Part 1）— 不依賴 Node 專屬模組，可供未來 React SPA 直接 import。

export type RiskAppetite = "safe" | "bold" | "wild";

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
  risk_appetite?: RiskAppetite;
  product_count?: number;
  campaigns?: CampaignSummary[];
}

export interface BrandCreateRequest {
  brand_id: string;
  name?: string;
  display_name?: string;
  base_url?: string;
  domain?: string;
  compliance_level?: string;
  risk_appetite?: RiskAppetite;
  owner_scale_goal?: string;
  mode?: string;
  description?: string;
  plan_source?: string;
  source?: string;
}

export interface BrandDetail extends BrandSummary {
  risk_appetite?: RiskAppetite;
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
  owner_scale_goal?: "300k" | "10m" | "100m" | string;
  mode?: "url" | "product" | string;
  description?: string;
  source?: string;
  sha256?: string;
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
  name?: string;
  note?: string;
  stages?: Record<string, { status: StageStatus; last_error?: string }>;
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
  pipelineId?: string;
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
  pipelineId?: string;
  url?: string;
  from?: string;
  fromStage?: string;
  productId?: string;
  campaignId?: string;
  name?: string;
  note?: string;
}

export interface LaunchResponse {
  ok: true;
  campaign_id: string;
  run_id: string;
  name?: string;
  note?: string;
}

export interface BrandCreateResponse {
  ok: true;
  tenant_id: string;
  brand_id: string;
  created: boolean;
  brand: BrandDetail;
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
  /** legacy/相容欄位：runtime 角色執行不再使用（SSOT §9.1）。 */
  model_binding?: ModelBinding;
  /** Phase 2C additive：model_binding 的來源（cutover 後為 bot_store，不是舊 role YAML）。 */
  model_binding_source?: "legacy_role_profile" | "bot_store";
  default_max_turns?: number;
  ref_vlm_optional?: boolean;
  internal_probe?: boolean;
  role_meta?: RoleMeta;
  sha256?: string;
  disabled?: boolean;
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
  model_binding?: ModelBinding;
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

export interface ComicPanelDto {
  panel_no: number;
  beat: string;
  scene_visual: string;
  caption: string;
  dialogue_or_vo: string;
}

export interface TypographyOverlayDto {
  enabled?: boolean;
  headline?: string;
  subheadline?: string;
  cta_badge?: string;
  show_logo?: boolean;
  required_disclaimer?: string;
  required_cta_question?: string;
  [key: string]: unknown;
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
  typography_overlay?: TypographyOverlayDto;
  selling_axis?: string;
  derived_from_master_id?: string;
  source_item_id?: string;
  comic_panels?: ComicPanelDto[];
  storyboard_bridge?: Record<string, unknown>;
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
      | "derived_from_master_id"
      | "source_item_id"
      | "comic_panels"
      | "storyboard_bridge"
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


// ── Phase 2 API DTOs ────────────────────────────────────────────────

export type RoleWriteScope = "tenant" | "engine";

export interface RolePatchFields {
  display_name?: string;
  description?: string;
  model_binding?: ModelBinding;
  default_model_alias?: string;
  default_max_turns?: number;
  ref_vlm_optional?: boolean;
  skills_add?: string[];
  skills_remove?: string[];
  role_meta?: RoleMeta;
  forbidden_tools?: string[];
  allowed_tools?: string[];
  overlay_append?: string;
  disabled?: boolean;
  [key: string]: unknown;
}

export interface RoleUpdateRequest {
  scope?: RoleWriteScope;
  tenant?: string;
  expected_sha256?: string;
  confirm_engine_edit?: boolean;
  patch?: RolePatchFields;
}

export interface RoleWriteResponse {
  ok: true;
  role: RoleSummary & { sha256: string; [key: string]: unknown };
  path?: string;
  appended_overlay?: string | null;
}

export interface CustomRoleCreateRequest {
  tenant?: string;
  slug?: string;
  id?: string;
  role_id?: string;
  name?: string;
  display_name?: string;
  description?: string;
  kind?: "exec" | "review" | string;
  schema?: string;
  stage?: string;
  skills?: string[];
  model_binding?: ModelBinding;
  default_model_alias?: string;
  default_max_turns?: number;
  forbidden_tools?: string[];
  role_meta?: RoleMeta;
  overlay?: string;
  overlay_md?: string;
  [key: string]: unknown;
}

export interface RoleMetricsEntry {
  role_id: string;
  active_count: number;
  total_count: number;
  pass_rate: number;
  intercept_rate: number;
  avg_cost_usd: number;
  total_cost_usd: number;
  top_rejection_reasons: Array<{ reason: string; count: number }>;
}

export interface RoleMetricsResponse {
  ok: true;
  tenant: string;
  roles: Record<string, RoleMetricsEntry>;
  entries: RoleMetricsEntry[];
  totals: {
    active_count: number;
    total_count: number;
    total_cost_usd: number;
  };
}

export interface BrandSubjectUpdateRequest {
  owner_scale_goal?: "300k" | "10m" | "100m";
  mode?: "url" | "product";
  base_url?: string;
  products?: ProductCatalogItem[];
  expected_sha256?: string;
}

export interface BrandSubjectUpdateResponse {
  ok: true;
  tenant_id: string;
  brand_id: string;
  sha256: string;
  brand_sha256: string;
  catalog_sha256?: string;
  brand: Record<string, unknown>;
  products: ProductCatalogItem[];
}

export interface BrandRedlinesUpdateRequest {
  banned_words?: string[];
  blocked_channels?: string[];
  tone?: string | Record<string, unknown>;
  public_contacts?: string[];
  colors?: string[];
  font_note?: string;
  expected_sha256?: string;
}

export interface BrandRedlinesUpdateResponse {
  ok: true;
  tenant_id: string;
  brand_id: string;
  sha256: string;
  gate_rules_sha256: string;
  brand_sha256: string;
  design_tokens_sha256: string;
}

export interface TargetProbeRequest {
  url: string;
  maxLinks?: number;
  tenant_id?: string;
  brand_id?: string;
}

export interface TargetProbeResponse {
  ok: boolean;
  probe: Record<string, unknown>;
  [key: string]: unknown;
}

export interface CampaignCloneRequest {
  name?: string;
  product_id?: string;
  note?: string;
  [key: string]: unknown;
}

export interface CampaignCloneResponse {
  ok: true;
  campaign_id: string;
  source_campaign_id: string;
  tenant_id: string;
  brand_id: string;
  mode: "pro" | "lite";
  pipeline_id: string;
  status: string;
  name?: string;
  note?: string;
  product_id?: string | null;
  campaign: CampaignSummary & { [key: string]: unknown };
}

export interface RejectUpstreamRequest {
  target_stage_id: string;
  reason: string;
}

export interface RejectUpstreamResponse {
  ok: true;
  target_stage_id: string;
  revised_stages: string[];
  stale_stages: string[];
  campaign: Record<string, unknown>;
}

export interface FunnelMetrics {
  impressions?: number;
  ctr?: number;
  bounce_3s?: number;
  scroll_depth?: number;
  add_to_cart?: number;
  checkout?: number;
  [key: string]: unknown;
}

export interface FunnelBreakpoint {
  metric: string;
  value: number;
  threshold: string;
  owner_stage: "S1" | "S2" | "S3" | "S4" | "S5" | "S6";
  reason: string;
  recommended_action: string;
}

export interface CorrectiveTicket {
  ticket_id: string;
  stage_id: string;
  owner_stage: string;
  metric: string;
  title: string;
  reason: string;
  action: string;
  status: "open" | "needs_attention" | string;
  created_at: string;
}

export interface FunnelDiagnoseRequest {
  funnel_metrics: FunnelMetrics;
  feedback_notes?: string;
  dispatch_ticket?: boolean;
}

export interface FunnelAttributionReport {
  report_path: string;
  generated_at: string;
  summary: string;
  funnel_metrics: FunnelMetrics;
  breakpoints: FunnelBreakpoint[];
  primary_owner_stage: "S1" | "S2" | "S3" | "S4" | "S5" | "S6";
  corrective_tickets: CorrectiveTicket[];
  evidence?: string[];
  [key: string]: unknown;
}

export interface FunnelDiagnoseResponse {
  ok: true;
  report: FunnelAttributionReport;
  artifact_path: string;
  primary_owner_stage: string;
  dispatched: boolean;
}

export type EvolutionLayer = "rule" | "skill" | "strategy_weight";

export interface EvolutionProposal {
  id: string;
  layer: EvolutionLayer | string;
  title?: string;
  description?: string;
  tenant_id?: string;
  brand_id?: string;
  status: "proposed" | "adopted" | string;
  adopted_at?: string;
  [key: string]: unknown;
}

export interface EvolutionsResponse {
  ok: true;
  tenant: string;
  evolutions: EvolutionProposal[];
  proposals: EvolutionProposal[];
  initialized?: boolean;
}

export interface EvolutionAdoptResponse {
  ok: true;
  already_applied: boolean;
  evolution: EvolutionProposal;
  proposal: EvolutionProposal;
  applied?: Record<string, unknown>;
}

/** legacy v1 snapshot（相容保留；新 UI 請用 HarnessSnapshotV2）。 */
export interface HarnessSnapshot {
  role_id: string;
  role_name: string;
  model_alias: string;
  /**
   * legacy v1 相容：responder 實際使用獨立全域 assistant_model（SSOT §9.3），
   * 此欄僅為解析後顯示名（provider/model）；未設定時省略。
   */
  assistant_model?: string;
  locked_truths: string[];
  active_skills: string[];
  hard_boundaries: string[];
  active_harness_preset?: string;
  harness_scope?: "engine" | "tenant" | "brand" | "campaign";
  enabled_capabilities?: string[];
  [key: string]: unknown;
}

export interface HarnessProposal {
  kind:
    | "backfill_objection"
    | "backfill_pain_stakes"
    | "backfill_market_gap"
    | "normalize_creative_brief"
    | "route_s3_traffic"
    | "install_skill"
    | "update_s4_copy"
    | string;
  title?: string;
  description?: string;
  stage_id?: string;
  [key: string]: unknown;
}

/** legacy v1：僅保證 target validation，不宣稱 page isolation；新 UI 請用 HarnessV2ChatRequest。 */
export interface HarnessChatRequest {
  tenant: string;
  brand: string;
  campId?: string;
  stageId?: string;
  roleId?: string;
  mode: "intel" | "collab" | string;
  message: string;
}

export interface HarnessChatResponse {
  ok?: boolean;
  harness: HarnessSnapshot;
  reply: string;
  guard?: boolean;
  proposal?: HarnessProposal;
  [key: string]: unknown;
}

/** legacy v1：僅保證 target validation，不宣稱 page isolation；新 UI 請用 HarnessV2ApplyRequest。 */
export interface HarnessApplyRequest {
  tenant: string;
  brand: string;
  campId?: string;
  proposal: HarnessProposal;
}

export interface HarnessApplyResponse {
  ok: true;
  kind: string;
  applied: boolean;
  result?: Record<string, unknown>;
  gate1a?: GateSummaryDto | Record<string, unknown>;
  [key: string]: unknown;
}

export interface SetupStorageInfo {
  tenantsRoot: string;
  path: string;
  exists: boolean;
}

export interface BackupSnapshotMeta {
  id: string;
  created_at: string;
  size_bytes: number;
  note: string;
  tenant_count: number;
  tenants?: string[];
}

export interface BackupCreateResponse {
  ok: true;
  backup: BackupSnapshotMeta;
}

export interface BackupListResponse {
  ok: true;
  backups: BackupSnapshotMeta[];
  backups_dir: string;
}

export interface RestoreBackupResponse {
  ok: true;
  backup_id: string;
  restored_tenants: string[];
  restored_files: number;
  skipped_files: number;
}


export type StoryMasterPerspectiveLens =
  | "contrarian"
  | "practitioner"
  | "futurist"
  | "empathy"
  | "simplifier";

export type StoryMasterSourceTrigger =
  | "evergreen_scene"
  | "newsjack"
  | "audience_qa"
  | "product_launch";

export interface StoryMasterDerivativeDto {
  item_id?: string;
  channel?: string;
  platform?: string;
  carrier_type?: string;
  content_path?: string;
  content?: string;
  derived_from_master_id?: string;
  spice_tier?: "safe" | "bold" | "wild" | string;
  variant_group?: string;
  panels?: Array<Record<string, unknown>>;
  visual_assets?: StoryMasterTreeVisualAssetDto[];
  [key: string]: unknown;
}

export interface StoryMasterTreeVisualAssetDto {
  id?: number;
  file_path?: string;
  media_type?: string;
  asset_type?: string | null;
  status?: string;
  human_score?: number | null;
  commercial_cleared?: boolean;
  campaign_id?: string | null;
  brand_id?: string;
  lineage?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface StoryMasterTreeDto {
  master_id: string;
  content_path: string;
  content?: string;
  variant_group?: string;
  spice_tier?: "safe" | "bold" | "wild" | string;
  selling_axis?: string;
  target_scene_id?: string;
  recommended_derivatives?: string[];
  pillar?: string;
  perspective_lens?: StoryMasterPerspectiveLens | string;
  source_trigger?: StoryMasterSourceTrigger | string;
  topic_fingerprint?: string;
  tenant_id?: string;
  brand_id?: string;
  campaign_id?: string;
  campaign_name?: string;
  derivatives: StoryMasterDerivativeDto[];
  visual_assets?: StoryMasterTreeVisualAssetDto[];
  [key: string]: unknown;
}

export interface StoryMasterTreeCampaignDto {
  campaign_id: string;
  brand_id: string;
  campaign_name?: string;
  masters: StoryMasterTreeDto[];
  unlinked_copy_items: StoryMasterDerivativeDto[];
  visual_assets?: StoryMasterTreeVisualAssetDto[];
  [key: string]: unknown;
}

export interface AssetTreeResponse {
  ok: true;
  tenant: string;
  trees: StoryMasterTreeDto[];
  tree?: StoryMasterTreeDto[];
  masters: StoryMasterTreeDto[];
  story_masters: StoryMasterTreeDto[];
  campaigns: StoryMasterTreeCampaignDto[];
  visual_assets: StoryMasterTreeVisualAssetDto[];
  [key: string]: unknown;
}


// ── M8 Always-On / Newsjacking DTOs ────────────────────────────────

export type EditorialTier = "hero" | "hub" | "hygiene";
export type PerspectiveLens = "contrarian" | "practitioner" | "futurist" | "empathy" | "simplifier";
export type SourceTrigger = "evergreen_scene" | "newsjack" | "audience_qa" | "product_launch";

export interface EditorialPillarDto {
  id: string;
  name: string;
  description: string;
  target_ratio_pct: number;
}

export interface EditorialMixRatioDto {
  value_empathy_pct: number;
  trend_interact_pct: number;
  direct_offer_pct: number;
}

export interface EditorialWeeklySlotDto {
  day: "mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun";
  tier: EditorialTier;
  pillar_id: string;
  preferred_lens: PerspectiveLens;
  preferred_carriers: string[];
  source_trigger: SourceTrigger;
}

export interface EditorialPlanDto {
  version?: number;
  pillars: EditorialPillarDto[];
  mix_ratio: EditorialMixRatioDto;
  weekly_slots: EditorialWeeklySlotDto[];
  cooldown_days: number;
  newsjack_keywords: string[];
  newsjack_forbidden_topics: string[];
  [key: string]: unknown;
}

export interface EditorialPlanResponse {
  ok: true;
  plan: EditorialPlanDto;
  pillars?: EditorialPillarDto[];
  mix_ratio?: EditorialMixRatioDto;
  weekly_slots?: EditorialWeeklySlotDto[];
  cooldown_days?: number;
  newsjack_keywords?: string[];
  newsjack_forbidden_topics?: string[];
  sha256: string;
  is_default: boolean;
  defaults: EditorialPlanDto;
  path?: string;
}

export interface AntiFatigueRecentItemDto {
  campaign_id?: string | null;
  master_id?: string | null;
  date?: string | null;
  pillar?: string | null;
  target_scene_id?: string | null;
  selling_axis?: string | null;
  perspective_lens?: string | null;
  source_trigger?: string | null;
  topic_fingerprint?: string | null;
  source?: "campaign" | "loop" | string;
  [key: string]: unknown;
}

export interface RecommendedNextSlotDto {
  day: string;
  tier?: EditorialTier;
  pillar_id?: string;
  pillar_name?: string;
  perspective_lens: PerspectiveLens;
  preferred_carriers: string[];
  source_trigger?: SourceTrigger;
  reason?: string;
}

export interface AntiFatigueSnapshotDto {
  brand_id?: string;
  cooldown_days: number;
  window_start: string;
  scanned_campaigns: number;
  recent_items: AntiFatigueRecentItemDto[];
  blocked_fingerprints: string[];
  lens_counts: Record<string, number>;
  overused_lenses: string[];
  recommended_next_slot: RecommendedNextSlotDto;
  exclude_prompt_block: string;
  generated_at?: string;
  [key: string]: unknown;
}

export interface AntiFatigueResponse extends AntiFatigueSnapshotDto {
  ok: true;
  snapshot: AntiFatigueSnapshotDto;
}

export interface NewsjackCandidateDto {
  title: string;
  summary?: string;
  source?: string;
  url?: string;
  published_at?: string;
  fingerprint?: string;
  [key: string]: unknown;
}

export interface NewsjackBriefDto {
  title: string;
  angle: string;
  pillar_id: string;
  pillar_name: string;
  perspective_lens: PerspectiveLens;
  source_trigger: "newsjack";
  topic_fingerprint: string;
  suggested_carriers: string[];
  safety_note: string;
  draft_only: true;
  [key: string]: unknown;
}

export interface NewsjackEvaluationDto {
  status: "approved_brief" | "rejected_crisis" | "rejected_low_relevance" | "rejected_cooldown";
  reason: string;
  candidate: NewsjackCandidateDto;
  fingerprint: string;
  matched_keywords?: string[];
  matched_forbidden?: string[];
  matched_crisis_term?: string;
  matched_blocked_fingerprint?: string;
  newsjack_brief?: NewsjackBriefDto;
}

export interface NewsjackEvaluateRequest {
  candidates?: NewsjackCandidateDto[];
  items?: NewsjackCandidateDto[];
  now?: string;
}

export interface NewsjackEvaluateResponse {
  ok: true;
  results: NewsjackEvaluationDto[];
  evaluations?: NewsjackEvaluationDto[];
  approved_briefs: NewsjackBriefDto[];
  counts: Record<string, number>;
}


export interface ProductionManifestItemDto {
  brief_id: string;
  asset_type?: string;
  generator_adapter?: string;
  final_strategy?: string;
  background_path?: string;
  panel_paths?: string[];
  is_mock_placeholder?: boolean;
  final_path?: string;
  width?: number;
  height?: number;
  vlm_verdict?: string;
  vlm_score?: number;
  vlm_summary?: string;
  vlm_issues?: Array<Record<string, unknown>>;
  vlm_flags?: Record<string, unknown>;
  [key: string]: unknown;
}


// ── M10A Provider Settings Center DTOs ──────────────────────────────

export type ProviderKind = "llm" | "image";
export type CredentialSource = "credentials" | "env" | "mmx_config" | "none";
/** 能力標籤為選擇提示（SSOT §9.4），不代表評測保證；無資料時前端顯示「未標示」。 */
export type ProviderModelCapability =
  | "text"
  | "reasoning"
  | "vision"
  | "image_gen"
  | "video_gen"
  | "audio"
  | "tool_calling"
  | "long_context"
  | "structured_output"
  | "coding"
  | "frontend_ui"
  | "zh_tw"
  | "creative_copy"
  | "visual_design"
  | "video_storyboard"
  | "strategy"
  | "fast_cheap"
  | (string & {});
export type ProviderRefreshStrategy =
  | "openai_models"
  | "anthropic_models"
  | "google_models"
  | "pi_catalog"
  | "none";

export interface ProviderCredentialStatus {
  configured: boolean;
  source: CredentialSource;
  env_var?: string | null;
  masked_hint?: string | null;
}

export interface ProviderModelView {
  id: string;
  name: string;
  source: "builtin" | "live" | "custom" | string;
  capabilities: ProviderModelCapability[];
  visible: boolean;
  context_window?: number;
  max_tokens?: number;
  [key: string]: unknown;
}

export interface ProviderCustomModelInput {
  id: string;
  name?: string;
  vision?: boolean;
  reasoning?: boolean;
  image_gen?: boolean;
  /** 自訂能力標籤（SSOT §9.4 允許使用者補上；不代表已完成能力驗證）。 */
  capabilities?: string[];
  [key: string]: unknown;
}

export interface ProviderSnapshotItem {
  id: string;
  name: string;
  kind: ProviderKind;
  api?: string;
  base_url?: string;
  region?: "cn" | "global" | string;
  env_vars: string[];
  enabled: boolean;
  /** 使用者是否已把這個供應商加入設定；未加入者只作新增流程的目錄選項。 */
  configured?: boolean;
  /** 由使用者自訂 API 建立的供應商。 */
  is_custom?: boolean;
  supports_refresh: boolean;
  refresh_strategy?: ProviderRefreshStrategy | string;
  models: ProviderModelView[];
  last_refreshed_at?: string | null;
  enabled_count: number;
  total_count: number;
  credential: ProviderCredentialStatus;
  requires_api_key: boolean;
  display_name?: string;
  notes?: string;
  [key: string]: unknown;
}

/**
 * 明確模型綁定（SSOT §9.1）：角色與 AI 工作區助理一律使用自己的 binding，
 * 禁止 runtime follow global alias fallback。
 */
export interface ModelBinding {
  provider: string;
  model: string;
  thinking?: string;
  max_tokens?: number;
}


export interface CampaignProjectOverrides {
  role_bindings?: Record<string, ModelBinding>;
  role_skills?: Record<string, string[]>;
  stage_skills?: Record<string, string[]>;
  stage_checker_skills?: Record<string, string[]>;
  stage_models?: Record<string, ModelBinding>;
  checker_stage_models?: Record<string, ModelBinding>;
  harness?: Pick<
    HarnessEffectiveConfig,
    "preset_id" | "preset_name" | "capabilities" | "params"
  >;
}

export interface CampaignProjectConfig {
  version: 1 | 2;
  workflow_id: string;
  workflow_mode: "pro" | "lite";
  url?: string;
  product_id?: string;
  note?: string;
  overrides?: CampaignProjectOverrides;
  imported_from?: Record<string, unknown>;
  updated_at?: string;
}

export interface CampaignConfigUpdateRequest {
  name?: string;
  note?: string;
  url?: string;
  product_id?: string | null;
  workflow_id?: string;
  pipeline_id?: string;
  reset_overrides?: boolean;
  stage_models?: Record<string, ModelBinding | null>;
  checker_stage_models?: Record<string, ModelBinding | null>;
}

export interface CampaignConfigUpdateResponse {
  ok: true;
  campaign_id: string;
  project_config: CampaignProjectConfig;
  name?: string;
  note?: string;
  url?: string | null;
  product_id?: string | null;
  mode: "pro" | "lite";
  pipeline_id: string;
}

export interface CampaignConfigResponse {
  ok: true;
  campaign_id: string;
  name?: string;
  note?: string;
  project_config: CampaignProjectConfig;
  effective: {
    workflow_id: string;
    workflow_mode: "pro" | "lite";
    url?: string | null;
    product_id?: string | null;
    harness: Pick<HarnessEffectiveConfig, "preset_id" | "preset_name" | "capabilities" | "params">;
    roles: Record<string, { model_binding: ModelBinding | null; skills: string[] }>;
    stage_skills: Record<string, string[]>;
    stage_checker_skills: Record<string, string[]>;
    stage_models: Record<string, ModelBinding>;
    checker_stage_models: Record<string, ModelBinding>;
    stages: Array<{ id: string; name?: string; role?: string; checker_role?: string | null }>;
  };
}

export interface CampaignConfigBundle {
  format: "mango-pi-project-config";
  version: 1;
  exported_at: string;
  source: {
    tenant_id: string;
    brand_id: string;
    campaign_id: string;
    name?: string;
  };
  workflow: { id: string; mode: "pro" | "lite" };
  project: { url?: string; product_id?: string; note?: string };
  harness: Pick<
    HarnessEffectiveConfig,
    "preset_id" | "preset_name" | "capabilities" | "params"
  >;
  roles: Record<string, { model_binding: ModelBinding; skills: string[] }>;
  stage_skills: Record<string, string[]>;
  stage_checker_skills: Record<string, string[]>;
  stage_models: Record<string, ModelBinding>;
  checker_stage_models: Record<string, ModelBinding>;
}

export interface CampaignConfigExportResponse {
  ok: true;
  file_name: string;
  bundle: CampaignConfigBundle;
}

export interface CampaignConfigImportRequest {
  tenantId: string;
  brandId: string;
  name: string;
  note?: string;
  productId?: string;
  bundle: CampaignConfigBundle;
}

export interface ModelSlotBinding {
  slot: string;
  label: string;
  description?: string;
  provider: string;
  model: string;
  thinking: string;
  max_tokens?: number;
  compatible_aliases: string[];
  credential_ready: boolean;
  vision_ready: boolean;
}

export interface ImageSlotBinding {
  adapter: string;
  model: string;
  provider_id: string;
  credential_ready: boolean;
}

export interface EnabledModelOption {
  provider: string;
  model: string;
  label: string;
  capabilities: ProviderModelCapability[];
  credential_ready: boolean;
  region?: string;
}

/** AI 工作區助理模型（SSOT §9.3）：獨立全域 binding，不是角色槽位 alias。 */
export interface AssistantModelBindingView {
  slot: "assistant";
  label: string;
  description?: string;
  provider: string;
  model: string;
  thinking: string;
  max_tokens?: number;
  configured: boolean;
  credential_ready: boolean;
  vision_ready: boolean;
  capabilities: ProviderModelCapability[];
}

export interface ProviderCenterSnapshot {
  config_path: string;
  config_sha256: string;
  credentials_path_hint: string;
  providers: ProviderSnapshotItem[];
  llm_slots: ModelSlotBinding[];
  assistant_model: AssistantModelBindingView;
  /** Phase 2C：cutover 後 assistant_model 現值在 workspace-assistant bot store；legacy snapshot 僅唯讀投影。 */
  assistant_model_authority?: "bot_store" | "legacy_config";
  image_slot: ImageSlotBinding;
  enabled_llm_models: EnabledModelOption[];
  enabled_image_models: EnabledModelOption[];
}

export interface ProviderUpdatePayload {
  expected_sha256?: string;
  api_key?: string;
  clear_api_key?: boolean;
  base_url?: string;
  api?: string;
  region?: string;
  enabled?: boolean;
  visible_models?: string[] | null;
  hidden_models?: string[];
  custom_models?: ProviderCustomModelInput[];
  display_name?: string;
  [key: string]: unknown;
}

export interface ProviderRefreshResponse {
  provider_id: string;
  refresh_mode: "live_api" | "catalog_fallback";
  message: string;
  added_count: number;
  models: ProviderModelView[];
  snapshot: ProviderCenterSnapshot;
}

export interface ProviderTestResponse {
  ok: boolean;
  provider_id: string;
  status_code?: number;
  latency_ms: number;
  message: string;
}

export interface ModelSlotUpdateItem {
  provider: string;
  model: string;
  thinking?: string;
  max_tokens?: number;
  [key: string]: unknown;
}

export interface ImageSlotUpdateItem {
  adapter: string;
  model?: string;
  provider_id?: string;
  [key: string]: unknown;
}

export interface ModelSlotsUpdatePayload {
  expected_sha256?: string;
  llm_slots?: Record<string, ModelSlotUpdateItem> | ModelSlotUpdateItem[];
  /** AI 工作區助理模型（獨立全域 binding；SSOT §9.3）。 */
  assistant_model?: ModelSlotUpdateItem;
  image_slot?: ImageSlotUpdateItem;
  [key: string]: unknown;
}

export interface ModelSlotsUpdateResponse {
  ok: true;
  config_sha256: string;
  snapshot: ProviderCenterSnapshot;
}

export interface ProviderUpdateResponse {
  ok: true;
  config_sha256: string;
  snapshot: ProviderCenterSnapshot;
}


// ── M10B：可插拔 Pi 底座裝配與 Durable Checkpoints ───────────────────────────

export type HarnessLayer = "core" | "context" | "gates" | "tools" | "resilience";

export interface HarnessCapabilityDef {
  id: string;
  layer: HarnessLayer;
  name: string;
  description: string;
  immutable: boolean;
  depends_on: string[];
  cost_hint: string;
  default_enabled: boolean;
  params_schema?: Record<string, unknown>;
}

export interface HarnessParams {
  vlm_min_score: number;
  vlm_mode: "blocking" | "warn_only";
  max_auto_revisions: number;
  default_risk_appetite: "safe" | "bold" | "wild";
  max_turns_override?: number | null;
  max_cost_usd_override?: number | null;
  [key: string]: unknown;
}

export interface HarnessPresetSummary {
  id: string;
  name: string;
  description: string;
  is_default?: boolean;
  capabilities: Record<string, boolean>;
  params: HarnessParams;
}

export interface HarnessEffectiveConfig {
  preset_id: string;
  preset_name: string;
  source_scope: "engine" | "tenant" | "brand" | "campaign";
  capabilities: Record<string, boolean>;
  params: HarnessParams;
  tenant_sha256: string | null;
  brand_sha256: string | null;
  tenant_override_exists: boolean;
  brand_override_exists: boolean;
}

export interface HarnessAssemblySnapshot {
  presets: HarnessPresetSummary[];
  catalog: HarnessCapabilityDef[];
  effective: HarnessEffectiveConfig;
}

export interface HarnessAssemblyUpdatePayload {
  tenant: string;
  brand?: string;
  scope: "tenant" | "brand";
  preset_id?: string;
  capabilities?: Record<string, boolean>;
  params?: Partial<HarnessParams>;
  expected_sha256?: string;
  [key: string]: unknown;
}

export interface HarnessAssemblyUpdateResponse {
  ok: true;
  config_sha256: string;
  snapshot: HarnessAssemblySnapshot;
}

export interface DurableCheckpointItem {
  item_id: string;
  input_hash: string;
  status: "completed" | "failed";
  artifact_paths: string[];
  manifest_item?: Record<string, unknown>;
  updated_at: string;
}

export interface DurableCheckpointsFile {
  version: 1;
  updated_at: string;
  stages: Record<string, { items: Record<string, DurableCheckpointItem> }>;
}

export interface DurableCheckpointItemSummary {
  item_id: string;
  status: "completed" | "failed";
  input_hash: string;
  artifact_paths: string[];
  updated_at: string;
}

export interface DurableCheckpointStageSummary {
  stage_id: string;
  completed_count: number;
  items: DurableCheckpointItemSummary[];
}

export interface DurableCheckpointsResponse {
  campaign_id?: string;
  stages: DurableCheckpointStageSummary[];
  total_completed: number;
  [key: string]: unknown;
}

export interface DurableCheckpointsClearResponse {
  ok: true;
  cleared: number;
  stages: DurableCheckpointStageSummary[];
  total_completed: number;
}

// ─────────────────────────────────────────────────────────────
// Harness v2（scoped HarnessChatRail；規劃 v3 §1–§2）
// legacy v1（HarnessChatRequest/HarnessApplyRequest 上方）保留給舊 caller：
// 只保證 target validation，不宣稱 page isolation。新 UI 一律使用 v2。
// ─────────────────────────────────────────────────────────────

import type {
  CanonicalStageId,
  HarnessActorType,
  HarnessPageKey,
  HarnessProposalKind,
  HarnessSourceScope,
  HarnessToolId,
  HarnessWriteTarget,
  HarnessWriteTargetInput,
  ModelAliasSource,
} from "./harness-scope";

export interface AssistantRouteWarningView {
  code: string;
  message: string;
  severity: "info" | "warn" | "block";
}

export interface AssistantRouteDeniedView {
  capability: string;
  reason: string;
}

export interface AssistantRouteView {
  route_id: string;
  profile_id: string;
  profile_revision: number;
  profile_name: string;
  source: "auto" | "user_selected";
  scope_key: string;
  source_scope?: HarnessSourceScope;
  write_target?: HarnessWriteTarget;
  layers: Array<"scope" | "profile" | "context" | "pi_base">;
  advisory_only: boolean;
  modules: string[];
  skills: string[];
  tools: HarnessToolId[];
  proposal_kinds: HarnessProposalKind[];
  prompt_modules: string[];
  constraints: {
    max_prompt_tokens: number;
    require_confirmation_for_mutation: boolean;
    no_destructive_overwrite: boolean;
  };
  explain: Array<{ layer: string; rule_id: string; result: string; input_digest: string }>;
  warnings: AssistantRouteWarningView[];
  denied: AssistantRouteDeniedView[];
  fingerprint: string;
}

export interface AssistantProfileSummaryView {
  id: string;
  name: string;
  description: string;
  profile_revision: number;
  priority: number;
}

export interface HarnessScopeInputV2 {
  tenant: string;
  brand?: string;
  /** 原始 pathname；server 換算 HarnessPageKey。 */
  page: string;
  campaignId?: string;
  stageId?: CanonicalStageId;
  roleIntent?: string;
  workflowId?: string;
  mode?: string;
  assetId?: string;
  writeTarget?: HarnessWriteTargetInput;
  harnessProfileId?: string;
}

export interface HarnessScopeV2 {
  scopeVersion: 2;
  scopeKey: string;
  tenant: string;
  brand: string | null;
  page: HarnessPageKey;
  campaignId: string | null;
  stageId: CanonicalStageId | null;
  roleId: string | null;
  actorType: HarnessActorType;
  mode: string;
  workflowId: string | null;
  sourceScope?: HarnessSourceScope;
  writeTarget?: HarnessWriteTarget;
  allowedTools: HarnessToolId[];
  allowedProposalKinds: HarnessProposalKind[];
  availableActions: string[];
  advisoryOnly: boolean;
  model: {
    requested: string | null;
    resolved: string;
    source: ModelAliasSource;
  };
}

/** per-kind discriminated union：install_skill 是 tenant/role 層級（無需 campaignId）。 */
export interface HarnessTargetTenantRoleSkill {
  kind: "tenant_role_skill";
  tenant: string;
  roleId: string;
  slug: string;
  skillPath: string;
}

/** campaign-scoped kinds：必須有 campaignId + canonical stage + role + artifact/path。 */
export interface HarnessTargetCampaignArtifact {
  kind: "campaign_artifact";
  tenant: string;
  brand: string;
  campaignId: string;
  stageId: CanonicalStageId;
  roleId: string;
  /** artifacts/ 下的檔名（例如 02b_positioning.json）。 */
  artifact: string;
  /** draft 相對路徑（update_s4_copy 時必填，drafts/*.md）。 */
  path?: string;
}

export interface HarnessTargetCampaignStage {
  kind: "campaign_stage";
  tenant: string;
  brand: string;
  campaignId: string;
  stageId: CanonicalStageId;
  roleId: string;
}

export interface HarnessTargetA2ATask {
  kind: "a2a_task";
  tenant: string;
  fromBotId: "orchestrator";
  toBotId: string;
}

export interface HarnessTargetAssetAction {
  kind: "asset_action";
  tenant: string;
  brand: string;
  campaignId: string | null;
  assetId: number;
  roleId: string;
  mode: string;
  proposalKind: "revise_asset" | "regenerate_asset" | "create_asset_variant" | "update_asset_metadata";
  operation: string;
}

export interface HarnessTargetAssistantModel {
  kind: "assistant_model";
}

export interface HarnessTargetTenantRoleModel {
  kind: "tenant_role_model";
  tenant: string;
  roleId: string;
}

export type HarnessProposalTargetV2 =
  | HarnessTargetTenantRoleSkill
  | HarnessTargetCampaignArtifact
  | HarnessTargetCampaignStage
  | HarnessTargetAssetAction
  | HarnessTargetAssistantModel
  | HarnessTargetTenantRoleModel
  | HarnessTargetA2ATask;

/** 人類確認所需完整內容/diff（v2 chat response 攜帶，apply 不重信 client 渲染）。 */
export interface HarnessProposalConfirmationV2 {
  type: "full_content" | "unified_diff" | "entries" | "json_preview";
  /** 人類可讀的目標描述（campaign/stage/role/path 或 tenant/role/slug）。 */
  targetLabel: string;
  /** unified_diff：現有內容。 */
  before?: string;
  /** unified_diff / full_content：提案內容。 */
  after?: string;
  diff?: string;
  /** entries / json_preview：將寫入的資料。 */
  entries?: unknown[];
  beforeJson?: unknown;
  afterJson?: unknown;
}

export interface HarnessProposalV2 {
  /** server 核發，模型不可偽造；apply v2 必填。 */
  proposalId: string;
  kind: HarnessProposalKind;
  profileId?: string;
  profileRevision?: number;
  routeFingerprint?: string;
  title: string;
  description: string;
  sourceScope: HarnessScopeV2;
  target: HarnessProposalTargetV2;
  payload: Record<string, unknown>;
  confirmation: HarnessProposalConfirmationV2;
}

/** 此 scope 的「角色執行模型」（SSOT §9.3 與助理模型分欄顯示）。 */
export interface HarnessRoleExecutionModel {
  role_id: string | null;
  provider: string | null;
  model: string | null;
  thinking?: string;
  /** 解析後顯示名（provider/model）；無法解析時 null。 */
  resolved: string | null;
  source: "role_binding" | "stage_alias" | "pipeline_alias" | "config_alias" | "none";
  /** Phase 2A（MANGO_BOT_ROUTER=1）additive：實際生效的 bot 模型來源。 */
  model_source?: string;
  /** Phase 2A additive：解析此執行模型所屬的 bot id。 */
  bot_id?: string;
  /** Phase 2C additive：此值來自 bot store（cutover 後）或舊 role YAML（pre-cutover）。 */
  authority_source?: "legacy_authority" | "bot_store";
}

/** AI 工作區助理模型檢視（獨立全域 binding；不得用角色模型代替）。 */
export interface HarnessAssistantModelView {
  provider: string;
  model: string;
  thinking: string;
  configured: boolean;
  credential_ready: boolean;
  vision_ready: boolean;
  capabilities: ProviderModelCapability[];
  /** 未設定／金鑰未就緒時的繁中原因。 */
  missing_reason?: string;
  /** Phase 2A（MANGO_BOT_ROUTER=1）additive：同一 ResolvedBotModel(chat) 的識別與 digest。 */
  bot_id?: string;
  purpose?: "chat";
  model_source?: string;
  resolved_model_digest?: string;
  /** Phase 2C additive：此值來自 bot store（cutover 後）或舊 authority（pre-cutover）。 */
  authority_source?: "legacy_authority" | "bot_store";
}

export interface HarnessSnapshotV2 {
  role_id: string | null;
  role_name: string;
  actor_type: HarnessActorType;
  page: HarnessPageKey;
  stage_id: CanonicalStageId | null;
  /** legacy alias 顯示（virtual executor fallback 用）；角色執行模型見 role_execution_model。 */
  model: { requested: string | null; resolved: string; source: ModelAliasSource };
  role_execution_model?: HarnessRoleExecutionModel | null;
  assistant_model?: HarnessAssistantModelView | null;
  assistant_warnings?: string[];
  model_warnings?: string[];
  locked_truths: string[];
  hard_boundaries: string[];
  active_skills: string[];
  active_harness_preset?: string;
  harness_scope?: "engine" | "tenant" | "brand" | "campaign";
  enabled_capabilities?: string[];
  allowed_tools?: HarnessToolId[];
  allowed_proposal_kinds: HarnessProposalKind[];
  available_actions: string[];
  advisory_only: boolean;
  quick_prompts: string[];
}

/**
 * Phase 2A（MANGO_BOT_ROUTER=1）additive：實際提供服務的 bot 與其 digests。
 * 只在 flag 開啟時出現；舊 client 可忽略。scopeVersion 仍是 2（API DTO 版本與內部
 * fingerprint domain 分開版本化）。
 */
export interface HarnessV2BotView {
  id: string;
  kind: "role" | "orchestrator" | "workspace-assistant";
  role_ref: string | null;
  actor_class: "legacy_workspace" | "role" | "orchestrator" | "workspace-assistant";
  effective_bot_digest: string;
  resolved_model_digest: {
    chat: string;
    execute: string | null;
    review: string | null;
    a2a_summary: string;
  };
  project_config_digest: string;
  role_execution_context_digest: string;
  policy_digest: string;
}

export interface HarnessV2ContextResponse {
  ok: true;
  scope: HarnessScopeV2;
  snapshot: HarnessSnapshotV2;
  resolved_route?: AssistantRouteView;
  available_profiles?: AssistantProfileSummaryView[];
  /** stale detector（非授權）：由 scopeKey + 資料指紋雜湊而得。 */
  contextKey: string;
  responderMode: "model" | "offline_rules";
  /** Phase 2A additive（flag on）：實際 bot 與 digests。 */
  bot?: HarnessV2BotView;
  /** Phase 2A additive（flag on）：bot-aware 內部 scopeKey（v3 domain；非對外 scopeVersion）。 */
  internal_scope_key?: string;
}

export interface HarnessV2ChatRequest {
  scopeVersion: 2;
  tenant: string;
  brand?: string;
  page: string;
  campaignId?: string;
  stageId?: CanonicalStageId;
  roleIntent?: string;
  workflowId?: string;
  mode?: string;
  assetId?: string;
  writeTarget?: HarnessWriteTargetInput;
  harnessProfileId?: string;
  /** Phase 2A（flag MANGO_BOT_ROUTER=1）additive：明確 bot-aware 路徑；缺省維持 legacy workspace-assistant 映射。 */
  botId?: string;
  message: string;
  /** 僅限 user/assistant 純文字；untrusted data，不參與授權或 apply。 */
  history?: Array<{ role: string; content: string }>;
  /** client 上次取得的 scope；server 重解析後逐項比對。 */
  sourceScope: HarnessScopeV2;
  contextKey?: string;
}

export interface HarnessV2ChatResponse {
  ok: true;
  scope: HarnessScopeV2;
  resolved_route?: AssistantRouteView;
  contextKey: string;
  responderMode: "model" | "offline_rules";
  reply: string;
  guard?: boolean;
  proposal?: HarnessProposalV2;
  /** 模型失敗或離線規則降級時的繁中說明。 */
  error?: string;
  /** Phase 2A additive（flag on）：實際 bot 與 digests。 */
  bot?: HarnessV2BotView;
  /** Phase 2A additive（flag on）：bot-aware 內部 scopeKey（v3 domain）。 */
  internal_scope_key?: string;
  /** Phase 2A additive（flag on）：此次模型呼叫的 usage 是否已寫入 usage_ledger（bot 歸屬）。 */
  usage_recorded?: boolean;
}

export interface HarnessV2ApplyRequest {
  scopeVersion: 2;
  tenant: string;
  brand?: string;
  page: string;
  campaignId?: string;
  stageId?: CanonicalStageId;
  roleIntent?: string;
  workflowId?: string;
  /** 與 chat/context 相同的 mode（scopeKey 含 mode；不得省略成預設 intel）。 */
  mode?: string;
  assetId?: string;
  writeTarget?: HarnessWriteTargetInput;
  harnessProfileId?: string;
  /** Phase 2A（flag MANGO_BOT_ROUTER=1）additive：必須與核發提案的 bot-aware route 相同。 */
  botId?: string;
  sourceScope: HarnessScopeV2;
  contextKey?: string;
  /** server 於 chat 核發；同 process 重試同 proposalId 回同結果。 */
  proposalId: string;
  target: HarnessProposalTargetV2;
}

export interface HarnessV2ApplyResponse {
  ok: true;
  proposalId: string;
  kind: HarnessProposalKind;
  /** 本次是否真正寫入；重試同 proposalId → false + already_applied。 */
  applied: boolean;
  already_applied?: boolean;
  result?: Record<string, unknown>;
}

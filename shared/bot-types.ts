/**
 * 角色 Agent Bot（Phase 1 pre-cutover）共用型別。
 *
 * Phase 1 不變量：
 * - 舊 role YAML（含 tenant override）與全域 assistant_model 仍是唯一寫入／執行權威。
 * - bot store 只是 derived read-only projection；本檔型別描述投影、解析結果與 API DTO。
 * - 不包含任何金鑰／憑證欄位；bot.yaml 與 override 本設計不含秘密。
 */
import type { ModelBinding } from "./types";

export const BOT_API_VERSION = 1 as const;

export const BOT_PURPOSES = ["chat", "execute", "review", "a2a_summary"] as const;
export type BotPurpose = (typeof BOT_PURPOSES)[number];

export const BOT_THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
] as const;
export type BotThinkingLevel = (typeof BOT_THINKING_LEVELS)[number];

export type BotKind = "role" | "orchestrator" | "workspace-assistant";
export type BotStatus = "active" | "disabled" | "deleted";

export interface BotCapabilities {
  tools: string[];
  proposal_kinds: string[];
}

/** final route 警告（flag on capabilities 回應的 final_route.warnings 子集；UI 只用 code）。 */
export interface BotCapabilitiesWarningView {
  code: string;
  message: string;
  severity?: string;
}

/** GET /api/bots/:botId/capabilities（Phase 2A flag on 回 final route；flag off 回 declared）。 */
export interface BotCapabilitiesResponseDto {
  ok: true;
  botApiVersion: typeof BOT_API_VERSION;
  tenant: string;
  bot_id: string;
  source: "final_route" | "declared";
  allowed_tools: string[] | null;
  allowed_proposal_kinds: string[] | null;
  advisory_only: boolean | null;
  warnings: string[];
  /** additive：server A2A 多角色協作是否已啟用（Bot UI 據此避免對未掛載路由發請求）。 */
  a2a_enabled?: boolean;
  /** additive：flag on 時為 bot+scope 解析的 purposes 模型（含專案 execute/review 覆寫）。 */
  models?: BotPurposeModelsView;
  /** additive：flag on 時為 final route 原始警告（含 code）；UI 只以 code 對照白話提示。 */
  final_route?: {
    warnings?: BotCapabilitiesWarningView[];
    advisory_only?: boolean;
  } | null;
}

export interface BotA2AConfig {
  inbox: { allow: string[]; max_hops: number };
  outbox: { allow: string[] };
  auto_reply: false;
}

export interface BotBudget {
  max_cost_usd_per_day?: number;
  max_turns?: number;
}

/** 合併後的 effective bot 設定（canonical merged config；不落盤為設定）。 */
export interface BotMergedConfig {
  id: string;
  kind: BotKind;
  role_ref: string | null;
  status: BotStatus;
  model_binding: ModelBinding | null;
  purpose_overrides: Partial<Record<BotPurpose, ModelBinding>>;
  profiles: string[];
  prompt_modules: string[];
  skills: string[];
  capabilities: BotCapabilities;
  a2a: BotA2AConfig;
  budget: BotBudget;
}

export interface BotSectionDigests {
  model_section_digest: string;
  capability_section_digest: string;
  a2a_section_digest: string;
  prompt_section_digest: string;
}

export interface LoadedBot {
  id: string;
  kind: BotKind;
  role_ref: string | null;
  display_name: string;
  description: string;
  status: BotStatus;
  bot_revision: number;
  base_digest: string | null;
  override_digest: string | null;
  effective_bot_digest: string;
  display_digest: string;
  section_digests: BotSectionDigests;
  config: BotMergedConfig;
  base_path: string;
  override_path: string | null;
  custom: boolean;
  /** pending_rebuild marker（若有）：此時 bot 不可執行，必須重建並驗證。 */
  projection_state: "pending_rebuild" | null;
}

export type BotQuarantineReasonCode =
  | "INVALID_BOT_REGISTRY"
  | "INVALID_BOT_OVERRIDE"
  | "INVALID_BOT_ID_PATH"
  | "PROVISIONING_INCOMPLETE"
  | "PROJECTION_PENDING_REBUILD"
  | "BOT_NOT_FOUND";

export interface BotQuarantinedEntry {
  bot_id: string;
  available: false;
  reason_code: BotQuarantineReasonCode;
  message: string;
  projection_state: "pending_rebuild" | null;
  base_path?: string;
  override_path?: string | null;
}

export interface BotAvailableEntry {
  bot_id: string;
  available: true;
  bot: LoadedBot;
}

export type BotEntry = BotAvailableEntry | BotQuarantinedEntry;

export type BotModelUnavailableReason =
  | "BOT_UNAVAILABLE"
  | "BOT_MODEL_NOT_CONFIGURED"
  | "PROJECT_MODEL_OVERRIDE_INVALID"
  | "MODEL_DISABLED"
  | "CREDENTIAL_NOT_READY";

export type BotModelSource =
  | "bot_purpose_override"
  | "bot_primary"
  | "project_stage_model"
  | "project_role_binding";

/** §4.1 ResolvedBotModel：所有消費者共用的唯一解析結果。 */
export interface ResolvedBotModel {
  tenant_id: string;
  bot_id: string;
  effective_bot_digest: string;
  resolved_model_digest: string;
  project_config_digest: string;
  purpose: BotPurpose;
  provider: string;
  model: string;
  thinking: BotThinkingLevel;
  max_tokens?: number;
  model_source: BotModelSource;
  source_ref: string;
  capabilities: string[];
  credential_ready: boolean;
}

export interface BotModelResolutionAvailable {
  available: true;
  model: ResolvedBotModel;
}

/** 已選定但 runtime unavailable 時的名義 binding（只供 legacy DTO 顯示投影；不可拿去執行）。 */
export interface BotModelNominalBinding {
  provider: string;
  model: string;
  thinking: BotThinkingLevel;
  max_tokens?: number;
}

export interface BotModelResolutionUnavailable {
  available: false;
  reason_code: BotModelUnavailableReason;
  purpose: BotPurpose;
  effective_bot_digest: string;
  project_config_digest: string;
  source_ref?: string;
  message: string;
  /** 隔離的原始原因（例：INVALID_BOT_OVERRIDE）；不取代 reason_code。 */
  detail_code?: string;
  /** MODEL_DISABLED／CREDENTIAL_NOT_READY 時仍保留已選定的名義 binding（顯示投影用）。 */
  nominal_binding?: BotModelNominalBinding;
  model_source?: BotModelSource;
}

export type BotModelResolution = BotModelResolutionAvailable | BotModelResolutionUnavailable;

/** API DTO：模型解析視圖（不泄漏任何金鑰；provider/model 不是秘密）。 */
export type BotModelResolutionView =
  | { available: true; model: ResolvedBotModel }
  | {
      available: false;
      reason_code: BotModelUnavailableReason;
      purpose: BotPurpose;
      effective_bot_digest: string;
      project_config_digest: string;
      source_ref?: string;
      message: string;
      detail_code?: string;
      nominal_binding?: BotModelNominalBinding;
      model_source?: BotModelSource;
    };

export interface BotPurposeModelsView {
  chat: BotModelResolutionView;
  execute: BotModelResolutionView | null;
  review: BotModelResolutionView | null;
  a2a_summary: BotModelResolutionView;
}

export interface BotSnapshotView {
  botApiVersion: typeof BOT_API_VERSION;
  tenant: string;
  id: string;
  kind: BotKind;
  role_ref: string | null;
  display_name: string;
  description: string;
  status: BotStatus;
  bot_revision: number;
  effective_bot_digest: string;
  display_digest: string;
  section_digests: BotSectionDigests;
  projection_state: "pending_rebuild" | null;
  projection: "derived_readonly" | "bot_store";
  available: boolean;
  quarantine_reason_code?: BotQuarantineReasonCode;
  quarantine_message?: string;
  declared_capabilities: BotCapabilities;
  profiles: string[];
  prompt_modules: string[];
  skills: string[];
  models: BotPurposeModelsView;
  responder_mode: "model" | "offline_rules";
  /** 實際是否注入 chat responder runtime（responder_mode 必須與實際 chat 行為一致）。 */
  responder_configured: boolean;
}

/** Phase 4 UI 切片用：bot conversations / messages / chat 回應的最小 DTO（server 回應的超集子集）。 */
export interface BotConversationDto {
  conversation_id: string;
  tenant_id: string;
  bot_id: string;
  scope_kind: string;
  brand_id: string | null;
  campaign_id: string | null;
  title: string | null;
  status: string;
  created_at: string;
  updated_at: string;
}

export interface BotMessageDto {
  message_id: string;
  conversation_id: string;
  seq: number;
  role: string;
  content_text?: string | null;
  content_json?: unknown;
  created_at: string;
}

export interface BotChatResponseDto {
  ok: true;
  bot_id: string;
  conversation_id: string;
  request_id: string;
  status: string;
  responder_mode: "model" | "offline_rules";
  message: {
    message_id: string;
    role: string;
    content_text: string;
    seq: number;
    message_seq: number;
    created_at: string;
  };
  tool_messages?: Array<{
    message_id: string;
    seq: number;
    message_seq: number;
    content_text?: string | null;
    content_json?: unknown;
  }>;
}

/** Phase 4 UI：durable bot proposal 的顯示 DTO（不暴露金鑰；digest 留作內部）。 */
export interface BotProposalDto {
  proposal_id: string;
  tenant_id: string;
  bot_id: string;
  kind: string;
  status: string;
  scope_key: string;
  target: unknown;
  payload: unknown;
  confirmation: unknown;
  confirmed_by: string | null;
  confirmed_at: string | null;
  result: unknown;
  error_code: string | null;
  created_at: string;
  updated_at: string;
  expires_at: string;
}

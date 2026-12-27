/**
 * MANGO-PI AI 助理 Harness Router（Stage 1：Layer 0 + 純 Router Core）
 *
 * - Server 唯一權威；前端不能直接送完整 route。
 * - Layer 0 scope/permission 來自 shared/harness-scope.ts。
 * - Layer 1 profile 選擇（明確選擇或 auto priority）。
 * - Layer 2 deterministic rules（內建 rule ids；unknown fail closed）。
 * - Fingerprint 用 canonical serialization + SHA-256；不含隨機時間。
 *
 * 注意：Stage 1 尚未接入 responder / tool executor；tool manifest 已備契約，
 * 真正的 handler 與 Asset durable job 在 Stage 2/4 實作。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import {
  HARNESS_ASSET_PROPOSAL_KINDS,
  HARNESS_PROPOSAL_KINDS,
  HARNESS_TOOL_IDS,
  type HarnessPageKey,
  type HarnessProposalKind,
  type HarnessToolId,
  type ResolvedHarnessScope,
} from "../../shared/harness-scope";
import type { BotPurpose } from "../../shared/bot-types";

export const ASSISTANT_HARNESS_SCHEMA_VERSION = 1 as const;

export const ASSISTANT_MODULE_IDS = [
  "safe-advisory",
  "existing-proposals",
  "harness-context",
  "model-settings",
  "role-config",
  "asset-context",
  "image-generation",
  "visual-qa",
  "version-history",
  "lineage",
] as const;
export type AssistantModuleId = (typeof ASSISTANT_MODULE_IDS)[number];

export const ASSISTANT_PROMPT_MODULE_IDS = [
  "base-assistant",
  "scope-boundary",
  "asset-workspace-system",
  "brand-visual-rules",
  "asset-qa-system",
  "config-assistant-system",
] as const;
export type AssistantPromptModuleId = (typeof ASSISTANT_PROMPT_MODULE_IDS)[number];

export const ASSISTANT_PROMPT_MODULE_TEXT: Record<AssistantPromptModuleId, string> = {
  "base-assistant":
    "你是 MANGO-PI 的 AI 工作區助理，只能依據目前 scope、route allowlist 與已提供的 server 證據工作；不得捏造未查證事實。",
  "scope-boundary":
    "不可跨越目前工作範圍，不可假裝呼叫未允許的工具，也不可直接修改檔案或設定；任何 mutation 必須是經確認的 action proposal。",
  "asset-workspace-system":
    "目前是 Assets 視覺資產工作區：可協助看圖、分析、修改、重生、建立 variant 與比較版本；原圖不可覆寫，任何生成或修改都需要 proposal 與確認。",
  "brand-visual-rules":
    "遵守品牌紅線、渠道限制與視覺規範；不得產生違規承諾、虛假證據或未授權的商業宣稱。",
  "asset-qa-system":
    "目前是視覺品檢模式：只做檢查、評分與建議，不可修改或生成資產；正式 QA 使用 checker 自己的 vision binding。",
  "config-assistant-system":
    "目前是配置助理模式：可協助模型、角色、技能與專案配置提案；提案須使用已啟用模型並等待使用者確認，不可偷偷套用。",
};

export function compileAssistantPromptModules(
  ids: readonly AssistantPromptModuleId[],
): Array<{ id: AssistantPromptModuleId; text: string }> {
  return ids.map((id) => ({ id, text: ASSISTANT_PROMPT_MODULE_TEXT[id] }));
}

export const ASSISTANT_LAYER2_RULE_IDS = [
  "selected_asset_required",
  "asset_capability_guard",
  "pi_base_gate",
  "checker_readonly",
] as const;
export type AssistantLayer2RuleId = (typeof ASSISTANT_LAYER2_RULE_IDS)[number];

const ASSISTANT_RULE_VERSIONS: Record<AssistantLayer2RuleId, number> = {
  selected_asset_required: 1,
  asset_capability_guard: 1,
  pi_base_gate: 1,
  checker_readonly: 1,
};

/**
 * proposal §5.3：bot 路徑無條件規則（固定順序、deny 優先；profile 漏列也不能失去保護）。
 * 只在 bot-aware route（flag MANGO_BOT_ROUTER=1）套用；legacy_workspace 舊頁面維持舊矩陣。
 */
export const BOT_UNCONDITIONAL_RULE_IDS = [
  "bot_capability_ceiling",
  "bot_model_capability_guard",
  "a2a_handoff_scope_guard",
  "orchestrator_no_mutation",
  "bot_budget_guard",
  "checker_readonly",
] as const;
export type BotUnconditionalRuleId = (typeof BOT_UNCONDITIONAL_RULE_IDS)[number];

/** 內部 fingerprint domain version（與對外 API DTO scopeVersion 分開版本化，proposal §9.2／§12.1）。 */
export const BOT_HARNESS_ROUTE_FINGERPRINT_VERSION = "bot-harness-route-v1" as const;

export type BotRouterActorClass = "legacy_workspace" | "role" | "orchestrator" | "workspace-assistant";

/**
 * bot_budget_guard 的輸入狀態（D11 best-effort；unknown／DB 故障一律保守 fail closed）。
 * - no_budget：bot 未設定每日上限 → 不限制。
 * - within：已知合計低於上限且當日沒有未知成本紀錄。
 * - exhausted：已知合計已達上限。
 * - unknown_cost：當日存在未知成本紀錄（estimated_usd IS NULL / cost_unknown=1）→ 保守視為耗盡。
 * - unavailable：無法讀取 usage（DB 損壞／鎖定／查詢失敗）→ 保守視為不可用。
 */
export type AssistantRouterBotBudgetState =
  | { status: "no_budget" }
  | { status: "within"; limit_usd: number; known_cost_usd: number }
  | { status: "exhausted"; limit_usd: number; known_cost_usd: number }
  | { status: "unknown_cost"; limit_usd: number; known_cost_usd: number | null; unknown_entries: number }
  | { status: "unavailable"; limit_usd: number; reason: string };

/**
 * bot-aware Router 的已解析事實（server 由 resolveBotModel / digest resolver 取得後傳入；
 * Router 不自行讀設定檔）。所有 digest 都是「已解析後」的值。
 */
export interface AssistantRouterBotContext {
  id: string;
  kind: "role" | "orchestrator" | "workspace-assistant";
  actor_class: BotRouterActorClass;
  role_ref: string | null;
  effective_bot_digest: string;
  /** §9.2：resolved_model_digest.{chat,execute,review,a2a_summary}；unavailable 以 reason_code + digest token 納入。 */
  resolved_model_digest: Record<BotPurpose, string | null>;
  project_config_digest: string;
  role_execution_context_digest: string;
  policy_digest: string;
  /** bot 定義的 profiles（Layer 1 必須 ⊆ 此集合；legacy_workspace 不套用）。 */
  profiles: readonly string[];
  capabilities: { tools: readonly string[]; proposal_kinds: readonly string[] };
  /** ResolvedBotModel(chat).capabilities；決定 vision gate。 */
  chat_model_capabilities: readonly string[];
  chat_model_available: boolean;
  /** bot.budget.max_cost_usd_per_day 當日狀態（D11 best-effort 呼叫前檢查；unknown／fault 保守封鎖）。 */
  budget: AssistantRouterBotBudgetState;
  /**
   * legacy_workspace 在 role scope 時，另外納入 scope 對應 role bot 的 execute/review 與其
   * role execution context（僅供 digest／fingerprint；not execution authority）。
   */
  scoped_role?: {
    bot_id: string;
    role_ref: string;
    role_execution_context_digest: string;
  } | null;
  /** bot-aware 內部 scopeKey（v3 domain）；只用於 fingerprint，不作對外 DTO。 */
  internal_scope_key: string;
}

const HARNESS_PAGE_KEYS: readonly HarnessPageKey[] = [
  "home",
  "team",
  "target",
  "workflow",
  "verify",
  "campaign",
  "assets",
  "setup",
];

const PAGES_SET = new Set<string>(HARNESS_PAGE_KEYS);
const TOOLS_SET = new Set<string>(HARNESS_TOOL_IDS);
const PROPOSAL_KINDS_SET = new Set<string>(HARNESS_PROPOSAL_KINDS);
const MODULES_SET = new Set<string>(ASSISTANT_MODULE_IDS);
const PROMPT_MODULES_SET = new Set<string>(ASSISTANT_PROMPT_MODULE_IDS);
const RULES_SET = new Set<string>(ASSISTANT_LAYER2_RULE_IDS);

export class AssistantHarnessRouterError extends Error {
  readonly code: string;
  readonly statusCode: number;
  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.name = "AssistantHarnessRouterError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function assertAllowedKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw new AssistantHarnessRouterError(
        "INVALID_REGISTRY",
        `${label} 含未知欄位：${key}`,
      );
    }
  }
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new AssistantHarnessRouterError("INVALID_REGISTRY", `${label} 必須是非空字串`);
  }
  return value.trim();
}

function optionalStringArray(value: unknown, label: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new AssistantHarnessRouterError("INVALID_REGISTRY", `${label} 必須是陣列`);
  }
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.trim() === "") {
      throw new AssistantHarnessRouterError("INVALID_REGISTRY", `${label} 項目必須是非空字串`);
    }
    const next = item.trim();
    if (out.includes(next)) {
      throw new AssistantHarnessRouterError("INVALID_REGISTRY", `${label} 不可重複：${next}`);
    }
    out.push(next);
  }
  return out;
}

function requireStringArray(value: unknown, label: string): string[] {
  const out = optionalStringArray(value, label);
  if (!out) {
    throw new AssistantHarnessRouterError("INVALID_REGISTRY", `${label} 必須是陣列`);
  }
  return out;
}

function requireBoolean(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") {
    throw new AssistantHarnessRouterError("INVALID_REGISTRY", `${label} 必須是 boolean`);
  }
  return value;
}

function requireNonNegativeInt(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new AssistantHarnessRouterError("INVALID_REGISTRY", `${label} 必須是非負整數`);
  }
  return value;
}

export interface AssistantToolManifest {
  id: HarnessToolId;
  name: string;
  description: string;
  read_only: boolean;
  effects: "none" | "local_write" | "paid_external" | "asset_commit";
  handler: string;
  requires_confirmation: boolean;
  scope_requirements: string[];
  input_schema: Record<string, unknown>;
}

export interface AssistantHarnessProfile {
  schema_version: 1;
  profile_revision: number;
  id: string;
  name: string;
  description: string;
  priority: number;
  pages?: string[];
  roles?: string[];
  modes?: string[];
  workflow_ids?: string[];
  modules: AssistantModuleId[];
  skills: string[];
  tools: HarnessToolId[];
  proposal_kinds: HarnessProposalKind[];
  prompt_modules: AssistantPromptModuleId[];
  constraints: {
    max_prompt_tokens: number;
    require_confirmation_for_mutation: boolean;
    no_destructive_overwrite: boolean;
  };
  layer2_rules: AssistantLayer2RuleId[];
}

export interface AssistantHarnessRegistry {
  schema_version: 1;
  registry_revision: string;
  profiles: AssistantHarnessProfile[];
  tools: AssistantToolManifest[];
}

export interface AssistantRouterContext {
  assistant_vision?: boolean;
  adapter_operations?: string[];
  pi_base_gates?: {
    image_generation?: boolean;
    vlm_visual_qa?: boolean;
    step_budget_guard?: boolean;
  };
  brand_rules_digest?: string | null;
  assistant_model_digest?: string | null;
  adapter_id?: string | null;
  extra_facts_digest?: string | null;
}

export interface ResolveAssistantHarnessRouteInput {
  scope: ResolvedHarnessScope;
  registry: AssistantHarnessRegistry;
  requestedProfileId?: string | null;
  context?: AssistantRouterContext;
  /**
   * Phase 2A bot-aware read path（flag MANGO_BOT_ROUTER=1）：提供時使用
   * bot-harness-route-v1 fingerprint domain，並套用 profile ⊆ bot.profiles 與 bot 無條件規則。
   * actor_class=legacy_workspace 映射保留舊 v2 Router 能力矩陣（只加入 bot digests）。
   */
  bot?: AssistantRouterBotContext | null;
}

export interface AssistantRouteWarning {
  code: string;
  message: string;
  severity: "info" | "warn" | "block";
}

export interface AssistantRouteDenied {
  capability: string;
  reason: string;
}

export interface AssistantResolvedRoute {
  route_id: string;
  profile_id: string;
  profile_revision: number;
  profile_name: string;
  source: "auto" | "user_selected";
  scope_key: string;
  source_scope: ResolvedHarnessScope["sourceScope"];
  write_target?: ResolvedHarnessScope["writeTarget"];
  layers: Array<"scope" | "profile" | "context" | "pi_base">;
  advisory_only: boolean;
  modules: AssistantModuleId[];
  skills: string[];
  tools: HarnessToolId[];
  proposal_kinds: HarnessProposalKind[];
  prompt_modules: AssistantPromptModuleId[];
  constraints: AssistantHarnessProfile["constraints"];
  explain: Array<{ layer: string; rule_id: string; result: string; input_digest: string }>;
  warnings: AssistantRouteWarning[];
  denied: AssistantRouteDenied[];
  fingerprint: string;
  /** 內部 fingerprint domain version（僅 bot-aware 路徑 additive；flag off 保持舊 DTO 不輸出）。 */
  fingerprint_domain?: typeof BOT_HARNESS_ROUTE_FINGERPRINT_VERSION;
  /** bot-aware 路徑（flag on）additive：已解析 bot digests（供稽核與測試斷言）。 */
  bot_digests?: {
    id: string;
    kind: "role" | "orchestrator" | "workspace-assistant";
    actor_class: BotRouterActorClass;
    role_ref: string | null;
    effective_bot_digest: string;
    resolved_model_digest: {
      chat: string | null;
      execute: string | null;
      review: string | null;
      a2a_summary: string | null;
    };
    project_config_digest: string;
    role_execution_context_digest: string;
    policy_digest: string;
    profile_id: string;
    profile_revision: number;
    internal_scope_key: string;
    scoped_role: {
      bot_id: string;
      role_ref: string;
      role_execution_context_digest: string;
    } | null;
    capabilities_digest: string;
  };
}

function parseToolsFile(raw: unknown): AssistantToolManifest[] {
  if (!isPlainObject(raw)) {
    throw new AssistantHarnessRouterError("INVALID_REGISTRY", "tools.yaml 根目錄必須是物件");
  }
  assertAllowedKeys(raw, ["schema_version", "tools"], "tools.yaml");
  if (raw.schema_version !== 1) {
    throw new AssistantHarnessRouterError("INVALID_REGISTRY", "tools.yaml schema_version 必須為 1");
  }
  if (!Array.isArray(raw.tools) || raw.tools.length === 0) {
    throw new AssistantHarnessRouterError("INVALID_REGISTRY", "tools.yaml 缺少 tools 陣列");
  }
  const out: AssistantToolManifest[] = [];
  const seen = new Set<string>();
  for (const item of raw.tools) {
    if (!isPlainObject(item)) {
      throw new AssistantHarnessRouterError("INVALID_REGISTRY", "tool manifest 必須是物件");
    }
    assertAllowedKeys(
      item,
      [
        "id",
        "name",
        "description",
        "read_only",
        "effects",
        "handler",
        "requires_confirmation",
        "scope_requirements",
        "input_schema",
      ],
      "tool manifest",
    );
    const id = requireString(item.id, "tool.id");
    if (!TOOLS_SET.has(id)) {
      throw new AssistantHarnessRouterError("INVALID_REGISTRY", `未知 tool id：${id}`);
    }
    if (seen.has(id)) {
      throw new AssistantHarnessRouterError("INVALID_REGISTRY", `tool id 重複：${id}`);
    }
    seen.add(id);
    const effects = requireString(item.effects, `${id}.effects`);
    if (!["none", "local_write", "paid_external", "asset_commit"].includes(effects)) {
      throw new AssistantHarnessRouterError("INVALID_REGISTRY", `${id}.effects 不合法`);
    }
    const readOnly = requireBoolean(item.read_only, `${id}.read_only`);
    if (readOnly && effects !== "none") {
      throw new AssistantHarnessRouterError("INVALID_REGISTRY", `${id} read_only=true 時 effects 必須為 none`);
    }
    const inputSchema = item.input_schema;
    if (!isPlainObject(inputSchema)) {
      throw new AssistantHarnessRouterError("INVALID_REGISTRY", `${id}.input_schema 必須是物件`);
    }
    out.push({
      id: id as HarnessToolId,
      name: requireString(item.name, `${id}.name`),
      description: requireString(item.description, `${id}.description`),
      read_only: readOnly,
      effects: effects as AssistantToolManifest["effects"],
      handler: requireString(item.handler, `${id}.handler`),
      requires_confirmation: requireBoolean(item.requires_confirmation, `${id}.requires_confirmation`),
      scope_requirements: requireStringArray(item.scope_requirements, `${id}.scope_requirements`),
      input_schema: inputSchema,
    });
  }
  for (const expected of HARNESS_TOOL_IDS) {
    if (!seen.has(expected)) {
      throw new AssistantHarnessRouterError("INVALID_REGISTRY", `tools.yaml 缺少工具：${expected}`);
    }
  }
  return out;
}

function parseProfile(raw: unknown, knownTools: Set<string>, fileName: string): AssistantHarnessProfile {
  if (!isPlainObject(raw)) {
    throw new AssistantHarnessRouterError("INVALID_REGISTRY", `${fileName} 必須是物件`);
  }
  assertAllowedKeys(
    raw,
    [
      "schema_version",
      "profile_revision",
      "id",
      "name",
      "description",
      "priority",
      "pages",
      "roles",
      "modes",
      "workflow_ids",
      "modules",
      "skills",
      "tools",
      "proposal_kinds",
      "prompt_modules",
      "constraints",
      "layer2_rules",
    ],
    fileName,
  );
  if (raw.schema_version !== 1) {
    throw new AssistantHarnessRouterError("INVALID_REGISTRY", `${fileName} schema_version 必須為 1`);
  }
  const revision = requireNonNegativeInt(raw.profile_revision, `${fileName}.profile_revision`);
  if (revision < 1) {
    throw new AssistantHarnessRouterError("INVALID_REGISTRY", `${fileName}.profile_revision 必須 >= 1`);
  }
  const id = requireString(raw.id, `${fileName}.id`);
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(id)) {
    throw new AssistantHarnessRouterError("INVALID_REGISTRY", `${fileName}.id 格式不合法`);
  }
  const pages = optionalStringArray(raw.pages, `${fileName}.pages`);
  if (pages) {
    for (const page of pages) {
      if (!PAGES_SET.has(page)) {
        throw new AssistantHarnessRouterError("INVALID_REGISTRY", `${fileName}.pages 含未知 page：${page}`);
      }
    }
  }
  const modules = requireStringArray(raw.modules, `${fileName}.modules`);
  for (const moduleId of modules) {
    if (!MODULES_SET.has(moduleId)) {
      throw new AssistantHarnessRouterError("INVALID_REGISTRY", `${fileName}.modules 含未知 module：${moduleId}`);
    }
  }
  const skills = requireStringArray(raw.skills, `${fileName}.skills`);
  const tools = requireStringArray(raw.tools, `${fileName}.tools`);
  for (const toolId of tools) {
    if (!knownTools.has(toolId)) {
      throw new AssistantHarnessRouterError("INVALID_REGISTRY", `${fileName}.tools 引用未知 tool：${toolId}`);
    }
  }
  const proposalKinds = requireStringArray(raw.proposal_kinds, `${fileName}.proposal_kinds`);
  for (const kind of proposalKinds) {
    if (!PROPOSAL_KINDS_SET.has(kind)) {
      throw new AssistantHarnessRouterError("INVALID_REGISTRY", `${fileName}.proposal_kinds 含未知 kind：${kind}`);
    }
  }
  const promptModules = requireStringArray(raw.prompt_modules, `${fileName}.prompt_modules`);
  for (const promptModule of promptModules) {
    if (!PROMPT_MODULES_SET.has(promptModule)) {
      throw new AssistantHarnessRouterError(
        "INVALID_REGISTRY",
        `${fileName}.prompt_modules 含未知 module：${promptModule}`,
      );
    }
  }
  const constraintsRaw = raw.constraints;
  if (!isPlainObject(constraintsRaw)) {
    throw new AssistantHarnessRouterError("INVALID_REGISTRY", `${fileName}.constraints 必須是物件`);
  }
  assertAllowedKeys(
    constraintsRaw,
    ["max_prompt_tokens", "require_confirmation_for_mutation", "no_destructive_overwrite"],
    `${fileName}.constraints`,
  );
  const maxPromptTokens = requireNonNegativeInt(
    constraintsRaw.max_prompt_tokens,
    `${fileName}.constraints.max_prompt_tokens`,
  );
  if (maxPromptTokens < 1000) {
    throw new AssistantHarnessRouterError("INVALID_REGISTRY", `${fileName}.constraints.max_prompt_tokens 過小`);
  }
  const layer2Rules = requireStringArray(raw.layer2_rules, `${fileName}.layer2_rules`);
  for (const ruleId of layer2Rules) {
    if (!RULES_SET.has(ruleId)) {
      throw new AssistantHarnessRouterError("INVALID_REGISTRY", `${fileName}.layer2_rules 含未知 rule：${ruleId}`);
    }
  }
  const priority =
    raw.priority === undefined ? 0 : requireNonNegativeInt(raw.priority, `${fileName}.priority`);
  return {
    schema_version: 1,
    profile_revision: revision,
    id,
    name: requireString(raw.name, `${fileName}.name`),
    description: requireString(raw.description, `${fileName}.description`),
    priority,
    ...(pages !== undefined ? { pages } : {}),
    ...(raw.roles !== undefined ? { roles: requireStringArray(raw.roles, `${fileName}.roles`) } : {}),
    ...(raw.modes !== undefined ? { modes: requireStringArray(raw.modes, `${fileName}.modes`) } : {}),
    ...(raw.workflow_ids !== undefined
      ? { workflow_ids: requireStringArray(raw.workflow_ids, `${fileName}.workflow_ids`) }
      : {}),
    modules: modules as AssistantModuleId[],
    skills,
    tools: tools as HarnessToolId[],
    proposal_kinds: proposalKinds as HarnessProposalKind[],
    prompt_modules: promptModules as AssistantPromptModuleId[],
    constraints: {
      max_prompt_tokens: maxPromptTokens,
      require_confirmation_for_mutation: requireBoolean(
        constraintsRaw.require_confirmation_for_mutation,
        `${fileName}.constraints.require_confirmation_for_mutation`,
      ),
      no_destructive_overwrite: requireBoolean(
        constraintsRaw.no_destructive_overwrite,
        `${fileName}.constraints.no_destructive_overwrite`,
      ),
    },
    layer2_rules: layer2Rules as AssistantLayer2RuleId[],
  };
}

export function loadAssistantHarnessRegistry(registryDir: string): AssistantHarnessRegistry {
  const root = path.join(registryDir, "harness-router");
  const toolsPath = path.join(root, "tools.yaml");
  const profilesDir = path.join(root, "profiles");
  if (!fs.existsSync(toolsPath) || !fs.existsSync(profilesDir)) {
    throw new AssistantHarnessRouterError(
      "INVALID_REGISTRY",
      `找不到 harness-router registry：${root}`,
    );
  }
  const toolsRaw = parseYaml(fs.readFileSync(toolsPath, "utf8"));
  const tools = parseToolsFile(toolsRaw);
  const knownTools = new Set(tools.map((tool) => tool.id as string));
  const profileFiles = fs
    .readdirSync(profilesDir)
    .filter((name) => name.endsWith(".yaml") || name.endsWith(".yml"))
    .sort();
  if (profileFiles.length === 0) {
    throw new AssistantHarnessRouterError("INVALID_REGISTRY", "profiles 目錄沒有任何 profile");
  }
  const profiles: AssistantHarnessProfile[] = [];
  const seenIds = new Set<string>();
  for (const fileName of profileFiles) {
    const raw = parseYaml(fs.readFileSync(path.join(profilesDir, fileName), "utf8"));
    const profile = parseProfile(raw, knownTools, fileName);
    if (seenIds.has(profile.id)) {
      throw new AssistantHarnessRouterError("INVALID_REGISTRY", `profile id 重複：${profile.id}`);
    }
    seenIds.add(profile.id);
    profiles.push(profile);
  }
  const revisionHash = crypto.createHash("sha256");
  revisionHash.update(fs.readFileSync(toolsPath, "utf8"));
  for (const fileName of profileFiles) {
    revisionHash.update(fileName);
    revisionHash.update(fs.readFileSync(path.join(profilesDir, fileName), "utf8"));
  }
  return {
    schema_version: 1,
    registry_revision: revisionHash.digest("hex"),
    profiles,
    tools,
  };
}

function matchesOptionalArray(list: string[] | undefined, value: string | null): boolean {
  if (list === undefined) return true;
  if (!value) return false;
  return list.includes(value);
}

export function assistantProfileMatchesScope(
  profile: AssistantHarnessProfile,
  scope: ResolvedHarnessScope,
): boolean {
  return (
    matchesOptionalArray(profile.pages, scope.page) &&
    matchesOptionalArray(profile.roles, scope.roleId) &&
    matchesOptionalArray(profile.modes, scope.mode) &&
    matchesOptionalArray(profile.workflow_ids, scope.workflowId)
  );
}

export function availableAssistantProfiles(
  scope: ResolvedHarnessScope,
  registry: AssistantHarnessRegistry,
): AssistantHarnessProfile[] {
  return registry.profiles
    .filter((profile) => assistantProfileMatchesScope(profile, scope))
    .sort((a, b) => {
      if (b.priority !== a.priority) return b.priority - a.priority;
      return a.id.localeCompare(b.id);
    });
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => canonicalize(item));
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(obj).sort()) {
      const next = obj[key];
      if (next !== undefined) out[key] = canonicalize(next);
    }
    return out;
  }
  return value;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

function sha256(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function digestOf(value: unknown): string {
  return sha256(canonicalJson(value)).slice(0, 16);
}

function profileById(registry: AssistantHarnessRegistry, profileId: string): AssistantHarnessProfile | undefined {
  return registry.profiles.find((profile) => profile.id === profileId);
}

function removeCapability<T extends string>(
  list: T[],
  target: T,
  denied: AssistantRouteDenied[],
  warnings: AssistantRouteWarning[],
  reason: string,
  warningMessage?: string,
): void {
  const idx = list.indexOf(target);
  if (idx >= 0) {
    list.splice(idx, 1);
    denied.push({ capability: target, reason });
    if (warningMessage) {
      warnings.push({ code: reason, message: warningMessage, severity: "warn" });
    }
  }
}

interface Layer2State {
  tools: HarnessToolId[];
  proposals: HarnessProposalKind[];
  warnings: AssistantRouteWarning[];
  denied: AssistantRouteDenied[];
  explain: Array<{ layer: string; rule_id: string; result: string; input_digest: string }>;
}

function applyLayer2Rule(
  ruleId: AssistantLayer2RuleId,
  state: Layer2State,
  scope: ResolvedHarnessScope,
  profile: AssistantHarnessProfile,
  context: {
    assistant_vision: boolean;
    adapter_operations: Set<string>;
    pi_base_gates: { image_generation: boolean; vlm_visual_qa: boolean; step_budget_guard: boolean };
  },
): void {
  switch (ruleId) {
    case "selected_asset_required": {
      if (scope.page === "assets" && !scope.sourceScope.assetId) {
        const before = state.tools.length + state.proposals.length;
        state.tools.splice(0, state.tools.length);
        state.proposals.splice(0, state.proposals.length);
        if (before > 0) {
          state.denied.push({ capability: "asset_workspace", reason: "asset_selection_required" });
          state.warnings.push({
            code: "asset_selection_required",
            message: "請先在 Assets 選取資產，才能使用資產工具與修改提案。",
            severity: "warn",
          });
        }
      }
      state.explain.push({
        layer: "context",
        rule_id: ruleId,
        result: scope.sourceScope.assetId ? "asset_selected" : "asset_not_selected",
        input_digest: digestOf({ scopeKey: scope.scopeKey, assetId: scope.sourceScope.assetId ?? null }),
      });
      return;
    }
    case "asset_capability_guard": {
      if (scope.page !== "assets") return;
      if (!context.assistant_vision) {
        removeCapability(
          state.tools,
          "analyze_visual",
          state.denied,
          state.warnings,
          "assistant_vision_unavailable",
          "目前助理模型沒有 vision 能力，只能讀取資產 metadata，不能看圖分析。",
        );
      }
      if (!context.adapter_operations.has("image_edit")) {
        removeCapability(
          state.proposals,
          "revise_asset",
          state.denied,
          state.warnings,
          "adapter_missing:image_edit",
          "目前 RenderAdapter 不支援 image edit，無法修改既有圖片。",
        );
      }
      if (!context.adapter_operations.has("text_to_image")) {
        removeCapability(
          state.proposals,
          "regenerate_asset",
          state.denied,
          state.warnings,
          "adapter_missing:text_to_image",
          "目前 RenderAdapter 不支援 text-to-image，無法重新生成圖片。",
        );
      }
      if (
        !context.adapter_operations.has("text_to_image") &&
        !context.adapter_operations.has("image_edit")
      ) {
        removeCapability(
          state.proposals,
          "create_asset_variant",
          state.denied,
          state.warnings,
          "adapter_missing:image_generation",
          "目前 RenderAdapter 沒有可用的圖片生成或編輯能力，無法建立新版本。",
        );
      }
      state.explain.push({
        layer: "context",
        rule_id: ruleId,
        result: `vision=${context.assistant_vision};adapters=${[...context.adapter_operations].sort().join(",") || "-"}`,
        input_digest: digestOf({
          assistant_vision: context.assistant_vision,
          adapter_operations: [...context.adapter_operations].sort(),
        }),
      });
      return;
    }
    case "pi_base_gate": {
      if (scope.page !== "assets") return;
      if (!context.pi_base_gates.image_generation) {
        for (const kind of [
          "revise_asset",
          "regenerate_asset",
          "create_asset_variant",
        ] as const) {
          removeCapability(
            state.proposals,
            kind,
            state.denied,
            state.warnings,
            "pi_base_image_generation_disabled",
            "Pi 底座目前關閉 image_generation，不能執行圖片生成／修改。",
          );
        }
      }
      if (!context.pi_base_gates.vlm_visual_qa) {
        removeCapability(
          state.tools,
          "analyze_visual",
          state.denied,
          state.warnings,
          "pi_base_vlm_visual_qa_disabled",
          "Pi 底座目前關閉 vlm_visual_qa，不能執行視覺分析。",
        );
      }
      state.explain.push({
        layer: "pi_base",
        rule_id: ruleId,
        result: `image_generation=${context.pi_base_gates.image_generation};vlm_visual_qa=${context.pi_base_gates.vlm_visual_qa};step_budget_guard=${context.pi_base_gates.step_budget_guard}`,
        input_digest: digestOf(context.pi_base_gates),
      });
      return;
    }
    case "checker_readonly": {
      if (scope.roleId?.startsWith("reviewers/") || scope.actorType === "virtual") {
        for (const kind of HARNESS_ASSET_PROPOSAL_KINDS) {
          removeCapability(
            state.proposals,
            kind,
            state.denied,
            state.warnings,
            "checker_or_virtual_no_asset_mutation",
          );
        }
      }
      state.explain.push({
        layer: "context",
        rule_id: ruleId,
        result:
          scope.roleId?.startsWith("reviewers/") || scope.actorType === "virtual"
            ? "mutation_blocked"
            : "no_op",
        input_digest: digestOf({
          roleId: scope.roleId,
          actorType: scope.actorType,
        }),
      });
      return;
    }
    default: {
      const neverRule: never = ruleId;
      throw new AssistantHarnessRouterError(
        "ROUTER_RULE_UNKNOWN",
        `Layer 2 rule 未知：${String(neverRule)}`,
      );
    }
  }
}

interface BotRuleContext {
  assistant_vision: boolean;
  adapter_operations: Set<string>;
  pi_base_gates: { image_generation: boolean; vlm_visual_qa: boolean; step_budget_guard: boolean };
}

const BOT_RULE_VERSIONS: Record<BotUnconditionalRuleId, number> = {
  bot_capability_ceiling: 1,
  bot_model_capability_guard: 1,
  a2a_handoff_scope_guard: 1,
  orchestrator_no_mutation: 1,
  bot_budget_guard: 1,
  checker_readonly: 1,
};

/**
 * proposal §5.3：bot 無條件規則（固定順序、deny 優先）。
 * profile 宣告的 layer2_rules 只能再加規則，不能關掉這六條。
 */
function applyBotUnconditionalRule(
  ruleId: BotUnconditionalRuleId,
  state: Layer2State,
  scope: ResolvedHarnessScope,
  bot: AssistantRouterBotContext,
  context: BotRuleContext,
  profile: AssistantHarnessProfile,
): void {
  switch (ruleId) {
    case "bot_capability_ceiling": {
      const allowedTools = new Set(bot.capabilities.tools);
      const allowedProposals = new Set(bot.capabilities.proposal_kinds);
      const keptTools: HarnessToolId[] = [];
      for (const tool of state.tools) {
        if (allowedTools.has(tool)) keptTools.push(tool);
        else state.denied.push({ capability: tool, reason: "bot_capability_ceiling" });
      }
      state.tools.splice(0, state.tools.length, ...keptTools);
      const keptProposals: HarnessProposalKind[] = [];
      for (const kind of state.proposals) {
        if (allowedProposals.has(kind)) keptProposals.push(kind);
        else state.denied.push({ capability: kind, reason: "bot_capability_ceiling" });
      }
      state.proposals.splice(0, state.proposals.length, ...keptProposals);
      state.explain.push({
        layer: "bot",
        rule_id: ruleId,
        result: `tools=${[...bot.capabilities.tools].sort().join(",") || "-"};proposals=${[...bot.capabilities.proposal_kinds].sort().join(",") || "-"}`,
        input_digest: digestOf({
          bot_id: bot.id,
          effective_bot_digest: bot.effective_bot_digest,
          tools: [...bot.capabilities.tools].sort(),
          proposal_kinds: [...bot.capabilities.proposal_kinds].sort(),
        }),
      });
      return;
    }
    case "bot_model_capability_guard": {
      const vision =
        bot.chat_model_available && bot.chat_model_capabilities.includes("vision");
      if (!vision) {
        removeCapability(
          state.tools,
          "analyze_visual",
          state.denied,
          state.warnings,
          "bot_model_capability_missing:vision",
          bot.chat_model_available
            ? `bot「${bot.id}」的 chat 模型沒有 vision 能力，無法看圖分析。`
            : `bot「${bot.id}」的 chat 模型目前不可用（沒有 vision 能力），無法看圖分析。`,
        );
      }
      state.explain.push({
        layer: "bot",
        rule_id: ruleId,
        result: vision ? "vision_available" : "vision_missing",
        input_digest: digestOf({
          chat_model_available: bot.chat_model_available,
          capabilities: [...bot.chat_model_capabilities].sort(),
        }),
      });
      return;
    }
    case "a2a_handoff_scope_guard": {
      // Phase 2A 沒有任何 A2A inbound 路徑；recipient 不可能沿用 sender route。
      // rule 仍固定出現於 explain（Phase 3 才會接上 inbound 檢查）。
      state.explain.push({
        layer: "bot",
        rule_id: ruleId,
        result: "no_a2a_inbound",
        input_digest: digestOf({
          actor_class: bot.actor_class,
          role_ref: bot.role_ref,
          bot_id: bot.id,
        }),
      });
      return;
    }
    case "orchestrator_no_mutation": {
      const isOrchestrator = bot.actor_class === "orchestrator";
      if (isOrchestrator && state.proposals.length > 0) {
        const kept = state.proposals.filter((kind) => kind === "dispatch_a2a_task");
        const removed = state.proposals.filter((kind) => kind !== "dispatch_a2a_task");
        state.proposals.splice(0, state.proposals.length, ...kept);
        for (const kind of removed) {
          state.denied.push({ capability: kind, reason: "orchestrator_no_mutation" });
        }
      }
      state.explain.push({
        layer: "bot",
        rule_id: ruleId,
        result: isOrchestrator ? "mutation_cleared" : "no_op",
        input_digest: digestOf({ actor_class: bot.actor_class, bot_id: bot.id }),
      });
      return;
    }
    case "bot_budget_guard": {
      const budget = bot.budget;
      const blocked =
        budget.status === "exhausted" ||
        budget.status === "unknown_cost" ||
        budget.status === "unavailable";
      if (blocked) {
        const reason =
          budget.status === "exhausted"
            ? "bot_budget_exhausted"
            : budget.status === "unknown_cost"
              ? "bot_budget_unknown_cost"
              : "bot_budget_check_unavailable";
        const warning =
          budget.status === "exhausted"
            ? `bot「${bot.id}」今日成本已達上限，已移除付費生成提案。`
            : budget.status === "unknown_cost"
              ? `bot「${bot.id}」今日存在未知成本紀錄，無法確認預算，已保守移除付費生成提案。`
              : `bot「${bot.id}」目前無法讀取用量（${(budget as { reason: string }).reason}），已保守移除付費生成提案。`;
        for (const kind of HARNESS_ASSET_PROPOSAL_KINDS) {
          removeCapability(state.proposals, kind, state.denied, state.warnings, reason);
        }
        // 不論 route 當下是否有付費 kind，都要在 warnings 明確告知預算封鎖（不得只靠 explain）。
        if (!state.warnings.some((item) => item.code === reason)) {
          state.warnings.push({ code: reason, message: warning, severity: "warn" });
        }
      }
      state.explain.push({
        layer: "bot",
        rule_id: ruleId,
        result: budget.status,
        input_digest: digestOf({ budget, bot_id: bot.id }),
      });
      return;
    }
    case "checker_readonly": {
      const checker = Boolean(
        scope.roleId?.startsWith("reviewers/") || scope.actorType === "virtual",
      );
      if (checker) {
        for (const kind of HARNESS_ASSET_PROPOSAL_KINDS) {
          removeCapability(
            state.proposals,
            kind,
            state.denied,
            state.warnings,
            "checker_or_virtual_no_asset_mutation",
          );
        }
      }
      state.explain.push({
        layer: "bot",
        rule_id: ruleId,
        result: checker ? "mutation_blocked" : "no_op",
        input_digest: digestOf({ roleId: scope.roleId, actorType: scope.actorType }),
      });
      return;
    }
    default: {
      const neverRule: never = ruleId;
      throw new AssistantHarnessRouterError(
        "ROUTER_RULE_UNKNOWN",
        `bot 無條件規則未知：${String(neverRule)}`,
      );
    }
  }
}

export function resolveAssistantHarnessRoute(
  input: ResolveAssistantHarnessRouteInput,
): AssistantResolvedRoute {
  const { scope, registry } = input;
  const bot = input.bot ?? null;
  // legacy_workspace 是舊 /api/harness/v2/* 的相容映射：保留舊 v2 能力矩陣，不套 bot ceiling
  // 或 profile 限制（proposal §5.1(6)、§13 H12）；只加入 bot digests 與 chat 模型解析。
  const botEnforced = Boolean(bot && bot.actor_class !== "legacy_workspace");
  const allAvailable = availableAssistantProfiles(scope, registry);
  // proposal §3.4 / A15：bot.profiles 是保序欄位，也是 Layer 1 auto 選序；
  // 以 bot.profiles 順序過濾 scope-available profiles（legacy_workspace 維持舊 registry 順序）。
  const available = botEnforced
    ? bot!.profiles
        .map((id) => allAvailable.find((profile) => profile.id === id))
        .filter((profile): profile is AssistantHarnessProfile => Boolean(profile))
    : allAvailable;
  let profile: AssistantHarnessProfile | undefined;
  let source: "auto" | "user_selected" = "auto";
  const requestedProfileId = input.requestedProfileId?.trim() || null;
  if (requestedProfileId) {
    source = "user_selected";
    profile = profileById(registry, requestedProfileId);
    if (!profile) {
      throw new AssistantHarnessRouterError(
        "PROFILE_NOT_ALLOWED",
        `找不到 Harness Profile：${requestedProfileId}`,
      );
    }
    if (!assistantProfileMatchesScope(profile, scope)) {
      throw new AssistantHarnessRouterError(
        "PROFILE_NOT_ALLOWED",
        `Harness Profile ${requestedProfileId} 不適用於目前工作範圍`,
      );
    }
    if (botEnforced && !bot!.profiles.includes(profile.id)) {
      throw new AssistantHarnessRouterError(
        "PROFILE_NOT_ALLOWED",
        `Harness Profile ${requestedProfileId} 不在 bot「${bot!.id}」允許的 profiles 內`,
      );
    }
  } else {
    profile = available[0];
    if (!profile) {
      throw new AssistantHarnessRouterError(
        "NO_PROFILE_MATCHED",
        "目前工作範圍沒有可用的 Harness Profile",
      );
    }
  }

  const warnings: AssistantRouteWarning[] = [];
  const denied: AssistantRouteDenied[] = [];
  const explain: AssistantResolvedRoute["explain"] = [];
  explain.push({
    layer: "scope",
    rule_id: "layer0_scope_policy",
    result: `tools=${[...scope.allowedTools].sort().join(",") || "-"};proposals=${[...scope.allowedProposalKinds].sort().join(",") || "-"}`,
    input_digest: digestOf({
      scopeKey: scope.scopeKey,
      allowedTools: scope.allowedTools,
      allowedProposalKinds: scope.allowedProposalKinds,
    }),
  });
  explain.push({
    layer: "profile",
    rule_id: "layer1_profile_selection",
    result: `${profile.id}@${profile.profile_revision} (${source})`,
    input_digest: digestOf({
      requestedProfileId,
      available: available.map((item) => item.id),
    }),
  });

  const tools = profile.tools.filter((tool) => {
    if (scope.allowedTools.includes(tool)) return true;
    denied.push({ capability: tool, reason: "layer0_tool_not_allowed" });
    return false;
  });
  const proposals = profile.proposal_kinds.filter((kind) => {
    if (scope.allowedProposalKinds.includes(kind)) return true;
    denied.push({ capability: kind, reason: "layer0_proposal_not_allowed" });
    return false;
  });

  const context = input.context ?? {};
  const assistantVision = context.assistant_vision === true;
  const adapterOperations = new Set((context.adapter_operations ?? []).filter(Boolean));
  const piBaseGates = {
    image_generation: context.pi_base_gates?.image_generation !== false,
    vlm_visual_qa: context.pi_base_gates?.vlm_visual_qa !== false,
    step_budget_guard: context.pi_base_gates?.step_budget_guard !== false,
  };
  const state: Layer2State = {
    tools,
    proposals,
    warnings,
    denied,
    explain,
  };
  const ruleContext = {
    assistant_vision: assistantVision,
    adapter_operations: adapterOperations,
    pi_base_gates: piBaseGates,
  };
  for (const ruleId of profile.layer2_rules) {
    // bot 路徑的 checker_readonly 由無條件規則固定順序套用（避免重複 explain）。
    if (botEnforced && ruleId === "checker_readonly") continue;
    applyLayer2Rule(ruleId, state, scope, profile, ruleContext);
  }
  if (botEnforced) {
    for (const ruleId of BOT_UNCONDITIONAL_RULE_IDS) {
      applyBotUnconditionalRule(ruleId, state, scope, bot!, ruleContext, profile);
    }
  } else if (!profile.layer2_rules.includes("checker_readonly")) {
    applyLayer2Rule("checker_readonly", state, scope, profile, ruleContext);
  }

  const finalTools = [...state.tools];
  const finalProposals = [...state.proposals];
  const contextDigest = {
    assistant_vision: assistantVision,
    adapter_operations: [...adapterOperations].sort(),
    pi_base_gates: piBaseGates,
    brand_rules_digest: context.brand_rules_digest ?? null,
    assistant_model_digest: context.assistant_model_digest ?? null,
    adapter_id: context.adapter_id ?? null,
    extra_facts_digest: context.extra_facts_digest ?? null,
  };
  const scopeSection = {
    scopeKey: scope.scopeKey,
    tenant: scope.tenant,
    brand: scope.brand,
    page: scope.page,
    campaignId: scope.campaignId,
    stageId: scope.stageId,
    roleId: scope.roleId,
    actorType: scope.actorType,
    mode: scope.mode,
    workflowId: scope.workflowId,
    sourceScope: scope.sourceScope,
    writeTarget: scope.writeTarget ?? null,
    allowedTools: [...scope.allowedTools].sort(),
    allowedProposalKinds: [...scope.allowedProposalKinds].sort(),
  };
  const ruleVersions: Record<string, number> = Object.fromEntries(
    profile.layer2_rules.map((ruleId) => [ruleId, ASSISTANT_RULE_VERSIONS[ruleId]]),
  );
  if (botEnforced) {
    for (const ruleId of BOT_UNCONDITIONAL_RULE_IDS) ruleVersions[ruleId] = BOT_RULE_VERSIONS[ruleId];
  }
  const profileSection = {
    id: profile.id,
    revision: profile.profile_revision,
    priority: profile.priority,
    layer2_rules: profile.layer2_rules,
    rule_versions: ruleVersions,
  };
  const effectiveSection = {
    modules: profile.modules,
    skills: profile.skills,
    prompt_modules: profile.prompt_modules,
    tools: finalTools,
    proposal_kinds: finalProposals,
    constraints: profile.constraints,
  };
  const botDigests = bot
    ? {
        id: bot.id,
        kind: bot.kind,
        actor_class: bot.actor_class,
        role_ref: bot.role_ref,
        effective_bot_digest: bot.effective_bot_digest,
        resolved_model_digest: {
          chat: bot.resolved_model_digest.chat,
          execute: bot.resolved_model_digest.execute,
          review: bot.resolved_model_digest.review,
          a2a_summary: bot.resolved_model_digest.a2a_summary,
        },
        project_config_digest: bot.project_config_digest,
        role_execution_context_digest: bot.role_execution_context_digest,
        policy_digest: bot.policy_digest,
        profile_id: profile.id,
        profile_revision: profile.profile_revision,
        internal_scope_key: bot.internal_scope_key,
        scoped_role: bot.scoped_role ?? null,
        capabilities_digest: sha256(
          canonicalJson({
            tools: [...new Set(finalTools)].sort(),
            proposal_kinds: [...new Set(finalProposals)].sort(),
          }),
        ),
      }
    : null;
  const fingerprintDomain = bot ? BOT_HARNESS_ROUTE_FINGERPRINT_VERSION : "assistant-harness-route-v1";
  const fingerprintMaterial = bot
    ? {
        version: fingerprintDomain,
        registry_revision: registry.registry_revision,
        scope: scopeSection,
        profile: profileSection,
        effective: effectiveSection,
        context: contextDigest,
        bot: botDigests,
      }
    : {
        version: fingerprintDomain,
        registry_revision: registry.registry_revision,
        scope: scopeSection,
        profile: profileSection,
        effective: effectiveSection,
        context: contextDigest,
      };
  const fingerprint = sha256(canonicalJson(fingerprintMaterial));
  const routeId = `route:${profile.id}:${fingerprint.slice(0, 12)}`;
  const layers: AssistantResolvedRoute["layers"] = ["scope", "profile", "context"];
  if (profile.layer2_rules.includes("pi_base_gate")) layers.push("pi_base");

  return {
    route_id: routeId,
    profile_id: profile.id,
    profile_revision: profile.profile_revision,
    profile_name: profile.name,
    source,
    scope_key: scope.scopeKey,
    source_scope: scope.sourceScope,
    ...(scope.writeTarget ? { write_target: scope.writeTarget } : {}),
    layers,
    advisory_only: finalProposals.length === 0,
    modules: [...profile.modules],
    skills: [...profile.skills],
    tools: finalTools,
    proposal_kinds: finalProposals,
    prompt_modules: [...profile.prompt_modules],
    constraints: { ...profile.constraints },
    explain: state.explain,
    warnings: state.warnings,
    denied: state.denied,
    fingerprint,
    // flag off（無 bot context）：route shape 保持舊 DTO，不新增 fingerprint_domain。
    ...(botDigests
      ? { fingerprint_domain: BOT_HARNESS_ROUTE_FINGERPRINT_VERSION, bot_digests: botDigests }
      : {}),
  };
}

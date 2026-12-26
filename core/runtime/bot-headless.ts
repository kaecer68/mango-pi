/**
 * Phase 2B：headless model resolution 收斂（feature flag MANGO_BOT_ROUTER，預設關閉）。
 *
 * 範圍（pre-cutover）：
 * - flag on 時，以角色身分呼叫模型的路徑（state-machine maker/checker、task-runner、video-pipeline、
 *   eval-runner、visual-production 的 vlm-visual-qa review）都走同一個 resolveBotModel()。
 * - flag off 時不呼叫本模組；舊 headless 行為完全不變（回滾手段）。
 * - bot resolver 只用 Phase 1 derived projection；若 role projection 與舊權威（role YAML）
 *   漂移或 pending_rebuild 一律 fail closed（零 provider 呼叫）。
 * - execute/review 的專案覆寫、purpose_overrides 與 bot primary 的 precedence 由 resolveBotModel 決定
 *   （D10）；本模組不重實作，也不把 execute/review 覆寫帶進 chat/a2a_summary。
 * - 本模組不寫任何權威、不停止 projection、不改 Team/composer 寫入面（Phase 2C 範圍）。
 */
import type { Model } from "@mariozechner/pi-ai";
import type { ThinkingLevel as AgentThinkingLevel } from "@mariozechner/pi-agent-core";
import type {
  CampaignProjectOverrides,
  ModelBinding,
  ProviderCenterSnapshot,
} from "../../shared/types";
import type {
  BotModelSource,
  BotPurpose,
  LoadedBot,
  ResolvedBotModel,
} from "../../shared/bot-types";
import { isBotRouterEnabled } from "../../shared/feature-flags";
import type { RoleRunResult } from "./agent-factory";
import type { PricingTable } from "./circuit-breaker";
import type { ProviderCenterOptions } from "./model-catalog";
import type { MktConfig } from "./agent-factory";
import {
  resolveBotModel,
  type ProjectModelContext,
} from "./bot-model";
import { verifyRoleBotProjection } from "./bot-projection";
import {
  computePolicyDigest,
  computeRoleExecutionContextDigest,
} from "./bot-digest";
import { resolveBinding, type ResolvedBindingModel } from "./model-binding";

export interface HeadlessBotRouterConfig {
  /** 明確注入（測試用）；未設定時讀環境變數 MANGO_BOT_ROUTER=1。 */
  botRouterEnabled?: boolean;
  /** provider center 快照設定（與 Phase 2A 相同）；不改變 flag off 的 mktConfig 載入。 */
  configPath?: string;
  credentialsPath?: string;
  modelCatalogCachePath?: string;
  providerCenterEnv?: Record<string, string | undefined>;
}

export function isHeadlessBotRouterEnabled(
  config: Pick<HeadlessBotRouterConfig, "botRouterEnabled">,
): boolean {
  return isBotRouterEnabled(
    config.botRouterEnabled !== undefined ? { botRouterEnabled: config.botRouterEnabled } : {},
    process.env,
  );
}

export function headlessProviderOptions(
  config: HeadlessBotRouterConfig,
): ProviderCenterOptions {
  const options: ProviderCenterOptions = {};
  if (config.configPath) options.configPath = config.configPath;
  if (config.credentialsPath) options.credentialsPath = config.credentialsPath;
  if (config.modelCatalogCachePath) options.modelCatalogCachePath = config.modelCatalogCachePath;
  if (config.providerCenterEnv) options.env = config.providerCenterEnv;
  return options;
}

/** fail-closed 錯誤：headless 在 provider 呼叫前就必須停止。 */
export class HeadlessBotModelError extends Error {
  /** BOT_MODEL_NOT_CONFIGURED | PROJECT_MODEL_OVERRIDE_INVALID | MODEL_DISABLED |
   *  CREDENTIAL_NOT_READY | BOT_UNAVAILABLE | ROLE_EXECUTION_CONTEXT_INVALID */
  readonly code: string;
  readonly detailCode?: string;
  readonly purpose: BotPurpose;
  readonly sourceRef?: string;
  readonly reasonCode?: string;
  constructor(params: {
    code: string;
    purpose: BotPurpose;
    message: string;
    detailCode?: string;
    sourceRef?: string;
    reasonCode?: string;
  }) {
    super(params.message);
    this.name = "HeadlessBotModelError";
    this.code = params.code;
    this.purpose = params.purpose;
    this.detailCode = params.detailCode;
    this.sourceRef = params.sourceRef;
    this.reasonCode = params.reasonCode;
  }
}

export interface HeadlessUsageAttribution {
  actor_type: "bot";
  actor_id: string;
  bot_id: string;
  bot_revision: number;
  effective_bot_digest: string;
  resolved_model_digest: string;
  project_config_digest: string;
  role_execution_context_digest: string;
  policy_digest: string;
  purpose: BotPurpose;
  model_source: BotModelSource;
}

/** headless flag on 的解析結果：與 ResolvedBindingModel 相容，另帶 ResolvedBotModel 與 usage 歸屬。 */
export interface HeadlessResolvedRoleModel extends ResolvedBindingModel {
  mode: "bot";
  resolved: ResolvedBotModel;
  bot: LoadedBot;
  usage: HeadlessUsageAttribution;
}

export type EngineResolvedRoleModel = ResolvedBindingModel | HeadlessResolvedRoleModel;

export function isHeadlessResolvedRoleModel(
  value: EngineResolvedRoleModel | null | undefined,
): value is HeadlessResolvedRoleModel {
  return Boolean(value) && (value as { mode?: unknown }).mode === "bot";
}

export interface HeadlessProjectScope {
  brandId?: string | null;
  campaignId?: string | null;
  stageId?: string | null;
}

export interface ResolveHeadlessRoleModelInput extends HeadlessBotRouterConfig {
  tenantId: string;
  roleRef: string;
  purpose: "execute" | "review";
  registryDir: string;
  tenantDir: string;
  mktConfig?: MktConfig;
  providerOptions?: ProviderCenterOptions;
  providerSnapshot?: ProviderCenterSnapshot;
  project?: HeadlessProjectScope;
  /** 專案 overrides；undefined 時由 resolveBotModel 讀 campaign_state.json（影片／CLI 路徑）。 */
  projectOverrides?: CampaignProjectOverrides | null;
  mode?: string | null;
  /** 實際編譯進 prompt 的 skills 名稱（role_execution_context_digest 用）。 */
  skills?: readonly string[];
  promptModules?: readonly string[];
}

function projectSkillOverridesForDigest(
  overrides: CampaignProjectOverrides | null | undefined,
  purpose: "execute" | "review",
  stageId: string | null,
): Record<string, unknown> | null {
  if (!overrides) return null;
  const out: Record<string, unknown> = {};
  if (overrides.role_skills) out.role_skills = overrides.role_skills;
  if (purpose === "execute") {
    if (
      stageId &&
      overrides.stage_skills &&
      Object.prototype.hasOwnProperty.call(overrides.stage_skills, stageId)
    ) {
      out.stage_skills = { [stageId]: overrides.stage_skills[stageId] };
    }
  } else if (
    stageId &&
    overrides.stage_checker_skills &&
    Object.prototype.hasOwnProperty.call(overrides.stage_checker_skills, stageId)
  ) {
    out.stage_checker_skills = { [stageId]: overrides.stage_checker_skills[stageId] };
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * 以角色身分（execute/review）解析 headless 模型：唯一出口。
 * 失敗一律 throw HeadlessBotModelError（fail closed）；此處不呼叫任何 provider。
 */
export function resolveHeadlessRoleModel(
  input: ResolveHeadlessRoleModelInput,
): HeadlessResolvedRoleModel {
  const botId = `role:${input.roleRef}`;

  // 1) projection authority：role bot 的 derived projection 必須與舊權威一致；pending_rebuild 由 loader 隔離。
  let bot: LoadedBot;
  try {
    bot = verifyRoleBotProjection({
      registryDir: input.registryDir,
      tenantDir: input.tenantDir,
      roleRef: input.roleRef,
    });
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error);
    const pending = raw.includes("pending_rebuild") || raw.includes("PROJECTION_PENDING_REBUILD");
    const detailCode = pending ? "PROJECTION_PENDING_REBUILD" : "ROLE_PROJECTION_DRIFT";
    throw new HeadlessBotModelError({
      code: "BOT_UNAVAILABLE",
      detailCode,
      reasonCode: detailCode,
      purpose: input.purpose,
      sourceRef: `bot:${botId}`,
      message: `角色 bot 投影與舊權威不一致或待重建（fail closed，未呼叫模型）：${raw}`,
    });
  }

  // 2) 單一 resolver：D10 precedence + 無效 override fail closed（不落到下一層）。
  const hasProject = Boolean(input.project?.brandId && input.project?.campaignId);
  const project: ProjectModelContext | undefined = hasProject
    ? {
        brandId: input.project?.brandId ?? null,
        campaignId: input.project?.campaignId ?? null,
        stageId: input.project?.stageId ?? null,
        roleRef: input.roleRef,
      }
    : undefined;
  const providerOptions = input.providerOptions ?? headlessProviderOptions(input);
  const resolution = resolveBotModel({
    tenant: input.tenantId,
    botId,
    purpose: input.purpose,
    ...(project ? { project } : {}),
    registryDir: input.registryDir,
    tenantDir: input.tenantDir,
    ...(input.projectOverrides !== undefined ? { projectOverrides: input.projectOverrides } : {}),
    ...(Object.keys(providerOptions).length > 0 ? { providerOptions } : {}),
    ...(input.providerSnapshot ? { providerSnapshot: input.providerSnapshot } : {}),
  });
  if (!resolution.available) {
    throw new HeadlessBotModelError({
      code: resolution.reason_code,
      ...(resolution.detail_code ? { detailCode: resolution.detail_code } : {}),
      purpose: input.purpose,
      ...(resolution.source_ref ? { sourceRef: resolution.source_ref } : {}),
      message: `headless 角色模型解析失敗（${resolution.reason_code}${
        resolution.detail_code ? `/${resolution.detail_code}` : ""
      }；purpose=${input.purpose}）：${resolution.message}`,
    });
  }
  const resolved = resolution.model;

  // 3) 實際模型呼叫 binding = ResolvedBotModel（provider/model/thinking/max_tokens）。
  const binding: ModelBinding = {
    provider: resolved.provider,
    model: resolved.model,
    thinking: resolved.thinking,
    ...(resolved.max_tokens !== undefined ? { max_tokens: resolved.max_tokens } : {}),
  };
  const built = resolveBinding(binding, input.mktConfig);

  // 4) role execution context digest / policy digest（usage/audit 歸屬）。
  let roleExecutionContextDigest: string;
  try {
    roleExecutionContextDigest = computeRoleExecutionContextDigest({
      tenant: input.tenantId,
      bot_id: resolved.bot_id,
      role_ref: bot.role_ref,
      purpose: input.purpose,
      scope: {
        brand: project?.brandId ?? null,
        campaign: project?.campaignId ?? null,
        stage: project?.stageId ?? null,
        mode: input.mode ?? null,
      },
      prompt_modules: input.promptModules ?? [],
      skills: input.skills ?? bot.config.skills,
      tenantDir: input.tenantDir,
      registryDir: input.registryDir,
      project_skill_overrides: projectSkillOverridesForDigest(
        input.projectOverrides,
        input.purpose,
        project?.stageId ?? null,
      ),
    });
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error);
    const code = raw.startsWith("SKILL_CONTENT_MISSING")
      ? "SKILL_CONTENT_MISSING"
      : "ROLE_EXECUTION_CONTEXT_INVALID";
    throw new HeadlessBotModelError({
      code,
      purpose: input.purpose,
      sourceRef: `bot:${botId}`,
      message: `無法建立 role execution context（fail closed，未呼叫模型）：${raw}`,
    });
  }
  const policyDigest = computePolicyDigest({
    registryDir: input.registryDir,
    tenantDir: input.tenantDir,
    brand: project?.brandId ?? null,
  });

  const usage: HeadlessUsageAttribution = {
    actor_type: "bot",
    actor_id: resolved.bot_id,
    bot_id: resolved.bot_id,
    bot_revision: bot.bot_revision,
    effective_bot_digest: resolved.effective_bot_digest,
    resolved_model_digest: resolved.resolved_model_digest,
    project_config_digest: resolved.project_config_digest,
    role_execution_context_digest: roleExecutionContextDigest,
    policy_digest: policyDigest,
    purpose: input.purpose,
    model_source: resolved.model_source,
  };

  return {
    mode: "bot",
    model: built.model,
    thinking: built.thinking as AgentThinkingLevel,
    label: built.label,
    binding: built.binding,
    resolved,
    bot,
    usage,
  };
}

/**
 * 成本未知判定：任一必要回合沒有可用 usage（也沒有可套用的價格）→ 成本 unknown（不得 ?? 0）。
 * 已知成本才回傳 circuit 的 estimatedUsd。
 */
export function headlessRunCostFields(
  run: Pick<RoleRunResult, "circuit">,
  pricing?: PricingTable,
): { estimated_usd: number | null; cost_unknown: boolean } {
  const records = run.circuit.usageRecords ?? [];
  if (records.length === 0) return { estimated_usd: null, cost_unknown: true };
  const hasPriceFor = (provider: string, model: string): boolean => {
    const models = pricing?.models;
    if (!models) return false;
    return Boolean(models[`${provider}/${model}`] ?? models[model] ?? models.default);
  };
  for (const record of records) {
    const raw = record.raw;
    if (!raw) return { estimated_usd: null, cost_unknown: true };
    const providerReported =
      typeof raw.cost === "number" ? raw.cost : Number(raw.cost?.total ?? 0) || 0;
    const hasTokens = [raw.input, raw.output, raw.cacheRead, raw.cacheWrite, raw.cached].some(
      (value) => typeof value === "number" && Number.isFinite(value),
    );
    if (!(providerReported > 0 || (hasTokens && hasPriceFor(record.provider, record.model)))) {
      return { estimated_usd: null, cost_unknown: true };
    }
  }
  return { estimated_usd: run.circuit.estimatedUsd, cost_unknown: false };
}

/** usage_ledger 歸屬欄位（flag on）；flag off 不應呼叫此函式。 */
export function headlessUsageFields(
  info: HeadlessResolvedRoleModel,
  run: Pick<RoleRunResult, "circuit">,
  pricing?: PricingTable,
): Record<string, unknown> {
  return {
    ...info.usage,
    ...headlessRunCostFields(run, pricing),
  };
}

/** trace/audit additive 欄位（flag on）：讓 trace 與實際執行的 binding 一致。 */
export function headlessTraceFields(
  info: EngineResolvedRoleModel | null | undefined,
): Record<string, unknown> {
  if (!isHeadlessResolvedRoleModel(info)) return {};
  return {
    bot_id: info.usage.bot_id,
    purpose: info.usage.purpose,
    model_source: info.usage.model_source,
    effective_bot_digest: info.usage.effective_bot_digest,
    resolved_model_digest: info.usage.resolved_model_digest,
    project_config_digest: info.usage.project_config_digest,
    role_execution_context_digest: info.usage.role_execution_context_digest,
    policy_digest: info.usage.policy_digest,
  };
}

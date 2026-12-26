/**
 * Effective Bot Model SSOT（proposal §4.1 / §4.2 / §4.4 / §4.5）。
 *
 * 唯一解析入口：resolveBotModel()。所有結果為 discriminated result：
 *   { available: true, model: ResolvedBotModel } | { available: false, reason_code, ... }
 *
 * Phase 1（pre-cutover）：bot 設定是 derived projection，舊 role YAML／assistant_model 仍是
 * 執行權威；本 resolver 只用於 Phase 1 bot API／conversation／usage 與投影驗證，不切換舊
 * headless / responder 路徑。
 *
 * Precedence（寫死，第一個「已配置」者勝出；選中後無效立即 unavailable，不得落到下一層）：
 *   chat / a2a_summary：bot purpose_overrides[purpose] → bot primary（不讀專案／stage／全域）
 *   execute：project stage_models[stage] → project role_bindings[role] → bot purpose_overrides.execute → bot primary
 *   review ：project checker_stage_models[stage] → project role_bindings[checker] → bot purpose_overrides.review → bot primary
 */
import fs from "node:fs";
import path from "node:path";
import type { ModelBinding, CampaignProjectOverrides, ProviderCenterSnapshot } from "../../shared/types";
import type {
  BotModelResolution,
  BotModelSource,
  BotModelUnavailableReason,
  BotPurpose,
  BotThinkingLevel,
  LoadedBot,
  ResolvedBotModel,
} from "../../shared/bot-types";
import { validateBotModelBinding } from "../../shared/bot-model-binding";
import { BOT_THINKING_LEVELS } from "../../shared/bot-types";
import { loadBotEntry } from "./bot-registry";
import { readBotCutoverState, tenantsRootForTenantDir } from "./bot-cutover-state";
import {
  EMPTY_PROJECT_CONFIG_DIGEST,
  computeProjectConfigDigest,
  computeResolvedModelDigest,
  sortUniqueStrings,
} from "./bot-digest";
import {
  buildProviderCenterSnapshot,
  type ProviderCenterOptions,
} from "./model-catalog";

export interface ProjectModelContext {
  brandId?: string | null;
  campaignId?: string | null;
  stageId?: string | null;
  roleRef?: string | null;
}

export interface SelectBotModelInput {
  bot: LoadedBot;
  purpose: BotPurpose;
  project?: ProjectModelContext;
  overrides?: CampaignProjectOverrides | null;
}

export interface SelectedBotModelOk {
  ok: true;
  binding: ModelBinding;
  model_source: BotModelSource;
  source_ref: string;
}

export interface SelectedBotModelError {
  ok: false;
  reason_code: "BOT_MODEL_NOT_CONFIGURED" | "PROJECT_MODEL_OVERRIDE_INVALID";
  source_ref?: string;
  message: string;
}

export type SelectedBotModel = SelectedBotModelOk | SelectedBotModelError;

function hasOwn(record: Record<string, unknown> | undefined | null, key: string): boolean {
  return Boolean(record) && Object.prototype.hasOwnProperty.call(record, key);
}

function pickProjectOverride(
  raw: unknown,
  sourceRef: string,
  label: string,
): { configured: false } | { configured: true; ok: true; binding: ModelBinding } | { configured: true; ok: false; message: string; source_ref: string } {
  if (raw === undefined || raw === null) return { configured: false };
  const validated = validateBotModelBinding(raw, { label });
  if (!validated.ok) {
    return {
      configured: true,
      ok: false,
      message: `專案模型覆寫 ${label} 無效：${validated.message}`,
      source_ref: sourceRef,
    };
  }
  return { configured: true, ok: true, binding: validated.binding };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

type ProjectOverridesValidation =
  | { ok: true; overrides: CampaignProjectOverrides | null }
  | { ok: false; message: string; source_ref: string };

/** 專案 overrides 容器嚴格驗證（malformed map/array/string 一律 fail closed）。 */
export function validateProjectOverridesContainer(
  raw: unknown,
  campaignLabel: string,
): ProjectOverridesValidation {
  if (raw === undefined || raw === null) return { ok: true, overrides: null };
  if (!isPlainRecord(raw)) {
    return {
      ok: false,
      message: "專案 overrides 必須是物件（不可為字串／陣列）",
      source_ref: `project:${campaignLabel}#overrides`,
    };
  }
  for (const mapName of ["role_bindings", "stage_models", "checker_stage_models"] as const) {
    if (!Object.prototype.hasOwnProperty.call(raw, mapName)) continue;
    const value = raw[mapName];
    if (value === undefined || value === null) continue;
    if (!isPlainRecord(value)) {
      return {
        ok: false,
        message: `專案 overrides.${mapName} 必須是物件（不可為字串／陣列）`,
        source_ref: `project:${campaignLabel}#${mapName}`,
      };
    }
  }
  return { ok: true, overrides: raw as CampaignProjectOverrides };
}

/** 只做 Layer 1 的 precedence 選擇（不查 provider center 可用性）；供 projection 驗證與 resolver 共用。 */
export function selectBotModelForPurpose(input: SelectBotModelInput): SelectedBotModel {
  const { bot, purpose } = input;
  const project = purpose === "execute" || purpose === "review" ? input.project : undefined;
  const campaignLabel = project?.campaignId ?? "-";
  if (project) {
    const container = validateProjectOverridesContainer(input.overrides ?? null, campaignLabel);
    if (!container.ok) {
      return {
        ok: false,
        reason_code: "PROJECT_MODEL_OVERRIDE_INVALID",
        source_ref: container.source_ref,
        message: container.message,
      };
    }
  }
  const overrides = project ? ((input.overrides ?? null) as CampaignProjectOverrides | null) : null;
  // canonical role 只能由 bot 定義推導，不得借 project.roleRef 取其他角色的 binding。
  const roleRef = bot.role_ref;

  if (purpose === "execute" || purpose === "review") {
    const stageMapKey = purpose === "execute" ? "stage_models" : "checker_stage_models";
    const stageMap = overrides ? (overrides as Record<string, unknown>)[stageMapKey] : undefined;
    if (project?.stageId && hasOwn(stageMap as Record<string, unknown> | undefined, project.stageId)) {
      const sourceRef = `project:${campaignLabel}#${stageMapKey}.${project.stageId}`;
      const picked = pickProjectOverride(
        (stageMap as Record<string, unknown>)[project.stageId],
        sourceRef,
        `${stageMapKey}.${project.stageId}`,
      );
      if (picked.configured) {
        if (!picked.ok) {
          return {
            ok: false,
            reason_code: "PROJECT_MODEL_OVERRIDE_INVALID",
            source_ref: picked.source_ref,
            message: picked.message,
          };
        }
        return { ok: true, binding: picked.binding, model_source: "project_stage_model", source_ref: sourceRef };
      }
    }
    const roleBindings = overrides ? (overrides.role_bindings as Record<string, unknown> | undefined) : undefined;
    if (roleRef && hasOwn(roleBindings, roleRef)) {
      const sourceRef = `project:${campaignLabel}#role_bindings.${roleRef}`;
      const picked = pickProjectOverride(
        (roleBindings as Record<string, unknown>)[roleRef],
        sourceRef,
        `role_bindings.${roleRef}`,
      );
      if (picked.configured) {
        if (!picked.ok) {
          return {
            ok: false,
            reason_code: "PROJECT_MODEL_OVERRIDE_INVALID",
            source_ref: picked.source_ref,
            message: picked.message,
          };
        }
        return { ok: true, binding: picked.binding, model_source: "project_role_binding", source_ref: sourceRef };
      }
    }
  }

  const purposeBinding = bot.config.purpose_overrides[purpose];
  if (purposeBinding) {
    return {
      ok: true,
      binding: purposeBinding,
      model_source: "bot_purpose_override",
      source_ref: `bot:${bot.id}#purpose_overrides.${purpose}`,
    };
  }
  if (bot.config.model_binding) {
    return {
      ok: true,
      binding: bot.config.model_binding,
      model_source: "bot_primary",
      source_ref: `bot:${bot.id}#model_binding`,
    };
  }
  return {
    ok: false,
    reason_code: "BOT_MODEL_NOT_CONFIGURED",
    message: `bot「${bot.id}」尚未設定 ${purpose} 模型（primary 與 purpose_overrides 皆未配置）。`,
  };
}

const SAFE_SCOPE_SLUG = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

function readProjectOverridesFromDisk(
  tenantDir: string | null | undefined,
  project: ProjectModelContext | undefined,
): ProjectOverridesValidation {
  if (!tenantDir || !project?.brandId || !project?.campaignId) return { ok: true, overrides: null };
  const brand = project.brandId;
  const campaign = project.campaignId;
  const safe = (value: string): boolean => SAFE_SCOPE_SLUG.test(value) && !value.includes("..");
  if (!safe(brand) || !safe(campaign)) return { ok: true, overrides: null };
  const stateFile = path.join(tenantDir, "campaigns", brand, campaign, "campaign_state.json");
  if (!fs.existsSync(stateFile)) return { ok: true, overrides: null };
  let state: unknown;
  try {
    state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  } catch (error) {
    return {
      ok: false,
      message: `campaign_state.json 無法解析，無法確認專案模型覆寫：${error instanceof Error ? error.message : String(error)}`,
      source_ref: `project:${campaign}#campaign_state.json`,
    };
  }
  if (!isPlainRecord(state)) {
    return {
      ok: false,
      message: "campaign_state.json 格式錯誤（不是物件）",
      source_ref: `project:${campaign}#campaign_state.json`,
    };
  }
  if (state.project_config === undefined || state.project_config === null) {
    return { ok: true, overrides: null };
  }
  if (!isPlainRecord(state.project_config)) {
    return {
      ok: false,
      message: "project_config 格式錯誤（不是物件）",
      source_ref: `project:${campaign}#project_config`,
    };
  }
  const rawOverrides = state.project_config.overrides;
  if (rawOverrides === undefined || rawOverrides === null) return { ok: true, overrides: null };
  return validateProjectOverridesContainer(rawOverrides, campaign);
}

export interface ResolveBotModelInput {
  tenant: string;
  botId: string;
  purpose: BotPurpose;
  project?: ProjectModelContext;
  registryDir: string;
  tenantDir?: string | null;
  /** 測試或呼叫端已知的專案覆寫；省略時由 campaign_state.json 讀取。 */
  projectOverrides?: CampaignProjectOverrides | null;
  providerOptions?: ProviderCenterOptions;
  /** 避免同一請求重複建立 snapshot（API roster 用）。 */
  providerSnapshot?: ProviderCenterSnapshot;
}

function credentialReadyFromSnapshot(snapshot: ProviderCenterSnapshot, providerId: string): boolean {
  const provider = snapshot.providers.find((item) => item.id === providerId);
  if (!provider) return false;
  return Boolean(provider.credential?.configured || provider.requires_api_key === false);
}

export function getProviderSnapshot(
  input: Pick<ResolveBotModelInput, "providerOptions" | "providerSnapshot">,
): ProviderCenterSnapshot {
  return (
    input.providerSnapshot ??
    buildProviderCenterSnapshot({ ...(input.providerOptions ?? {}) })
  );
}

export function resolveBotModel(input: ResolveBotModelInput): BotModelResolution {
  const purpose = input.purpose;
  const usesProject = purpose === "execute" || purpose === "review";
  const campaignLabel = input.project?.campaignId ?? "-";
  // chat / a2a_summary 是 bot-only purpose：不讀 project / stage / role override，
  // 也不讓專案配置錯誤阻斷本應只讀 bot 的用途，digest 固定為 no-project。
  const overridesResult: ProjectOverridesValidation = !usesProject
    ? { ok: true, overrides: null }
    : input.projectOverrides !== undefined
      ? validateProjectOverridesContainer(input.projectOverrides, campaignLabel)
      : input.projectOverrides === null
        ? { ok: true, overrides: null }
        : readProjectOverridesFromDisk(input.tenantDir, input.project);
  const projectOverrides = usesProject && overridesResult.ok ? overridesResult.overrides : null;
  const roleRefForDigest = usesProject ? (input.project?.roleRef ?? null) : null;
  const projectConfigDigest = usesProject
    ? computeProjectConfigDigest({
        tenant: input.tenant,
        brandId: input.project?.brandId ?? null,
        campaignId: input.project?.campaignId ?? null,
        stageId: input.project?.stageId ?? null,
        roleRef: roleRefForDigest,
        overrides: projectOverrides,
      })
    : EMPTY_PROJECT_CONFIG_DIGEST;

  const normalizeThinking = (raw: string | undefined): BotThinkingLevel => {
    const value = raw ?? "off";
    return (BOT_THINKING_LEVELS as readonly string[]).includes(value)
      ? (value as BotThinkingLevel)
      : "off";
  };
  const baseUnavailable = (params: {
    effective_bot_digest: string;
    reason_code: BotModelUnavailableReason;
    message: string;
    source_ref?: string;
    detail_code?: string;
    nominal_binding?: { provider: string; model: string; thinking?: string; max_tokens?: number };
    model_source?: BotModelSource;
  }): BotModelResolution => ({
    available: false,
    reason_code: params.reason_code,
    purpose,
    effective_bot_digest: params.effective_bot_digest,
    project_config_digest: projectConfigDigest,
    ...(params.source_ref ? { source_ref: params.source_ref } : {}),
    message: params.message,
    ...(params.detail_code ? { detail_code: params.detail_code } : {}),
    ...(params.nominal_binding
      ? {
          nominal_binding: {
            provider: params.nominal_binding.provider,
            model: params.nominal_binding.model,
            thinking: normalizeThinking(params.nominal_binding.thinking),
            ...(params.nominal_binding.max_tokens !== undefined
              ? { max_tokens: params.nominal_binding.max_tokens }
              : {}),
          },
        }
      : {}),
    ...(params.model_source ? { model_source: params.model_source } : {}),
  });
  const nominalOf = (binding: {
    provider: string;
    model: string;
    thinking?: string;
    max_tokens?: number;
  }) => ({
    provider: binding.provider,
    model: binding.model,
    ...(binding.thinking !== undefined ? { thinking: binding.thinking } : {}),
    ...(binding.max_tokens !== undefined ? { max_tokens: binding.max_tokens } : {}),
  });

  if (input.tenantDir) {
    const cutoverRead = readBotCutoverState(tenantsRootForTenantDir(input.tenantDir));
    if (cutoverRead.active && !cutoverRead.valid) {
      // Phase 2C P1-1：state 損壞 → 不得選舊或新權威繼續（fail closed）。
      return baseUnavailable({
        effective_bot_digest: "",
        reason_code: "BOT_UNAVAILABLE",
        message: `bot authority cutover state 損壞（fail closed）：${cutoverRead.error ?? "unknown"}`,
        detail_code: "BOT_CUTOVER_STATE_INVALID",
      });
    }
  }
  const entry = loadBotEntry({
    registryDir: input.registryDir,
    tenantDir: input.tenantDir ?? undefined,
    botId: input.botId,
  });
  if (!entry) {
    return baseUnavailable({
      effective_bot_digest: "",
      reason_code: "BOT_UNAVAILABLE",
      message: `找不到 bot：${input.botId}`,
      detail_code: "BOT_NOT_FOUND",
    });
  }
  if (!entry.available) {
    return baseUnavailable({
      effective_bot_digest: "",
      reason_code: "BOT_UNAVAILABLE",
      message: entry.message,
      detail_code: entry.reason_code,
    });
  }
  const bot = entry.bot;
  if (bot.status !== "active") {
    return baseUnavailable({
      effective_bot_digest: bot.effective_bot_digest,
      reason_code: "BOT_UNAVAILABLE",
      message:
        bot.status === "disabled"
          ? `bot「${bot.id}」已停用，無法使用。`
          : `bot「${bot.id}」已刪除（tombstone），不可執行。`,
      detail_code: bot.status === "disabled" ? "BOT_DISABLED" : "BOT_DELETED",
    });
  }

  // canonical role 由 bot 定義推導；caller/client 不得借 project.roleRef 使用其他角色 binding。
  // 僅 execute/review 有 project context；chat/a2a_summary 完全不讀 project。
  if (usesProject && bot.role_ref && input.project?.roleRef && input.project.roleRef !== bot.role_ref) {
    return baseUnavailable({
      effective_bot_digest: bot.effective_bot_digest,
      reason_code: "BOT_UNAVAILABLE",
      message: `bot「${bot.id}」的 canonical role 是 ${bot.role_ref}，與 project.roleRef=${input.project.roleRef} 不一致（BOT_ROLE_SCOPE_MISMATCH）。`,
      detail_code: "BOT_ROLE_SCOPE_MISMATCH",
      source_ref: `project:${campaignLabel}#role_bindings.${input.project.roleRef}`,
    });
  }
  if (!overridesResult.ok) {
    return baseUnavailable({
      effective_bot_digest: bot.effective_bot_digest,
      reason_code: "PROJECT_MODEL_OVERRIDE_INVALID",
      message: overridesResult.message,
      source_ref: overridesResult.source_ref,
    });
  }
  const selected = selectBotModelForPurpose({
    bot,
    purpose,
    project: input.project,
    overrides: projectOverrides,
  });
  if (!selected.ok) {
    return baseUnavailable({
      effective_bot_digest: bot.effective_bot_digest,
      reason_code: selected.reason_code,
      message: selected.message,
      ...(selected.source_ref ? { source_ref: selected.source_ref } : {}),
    });
  }

  const snapshot = getProviderSnapshot(input);
  const enabled = snapshot.enabled_llm_models.find(
    (item) => item.provider === selected.binding.provider && item.model === selected.binding.model,
  );
  if (!enabled) {
    return baseUnavailable({
      effective_bot_digest: bot.effective_bot_digest,
      reason_code: "MODEL_DISABLED",
      message: `模型 ${selected.binding.provider}/${selected.binding.model} 不在已啟用清單中（未加入供應商、已停用或已隱藏）。`,
      source_ref: selected.source_ref,
      nominal_binding: nominalOf(selected.binding),
      model_source: selected.model_source,
    });
  }
  const capabilities = sortUniqueStrings(enabled.capabilities ?? []);
  const thinking = normalizeThinking(selected.binding.thinking);
  const credentialReady = credentialReadyFromSnapshot(snapshot, selected.binding.provider);
  // chat 可在 credential_ready=false 時明確降級 offline_rules；execute/review/a2a_summary 必須 fail closed（§4.5/J4）。
  if (purpose !== "chat" && !credentialReady) {
    return baseUnavailable({
      effective_bot_digest: bot.effective_bot_digest,
      reason_code: "CREDENTIAL_NOT_READY",
      message: `模型 ${selected.binding.provider}/${selected.binding.model} 的憑證尚未就緒；purpose=${purpose} 不可降級或改用其他模型。`,
      source_ref: selected.source_ref,
      nominal_binding: nominalOf(selected.binding),
      model_source: selected.model_source,
    });
  }
  const resolvedDigest = computeResolvedModelDigest({
    effective_bot_digest: bot.effective_bot_digest,
    project_config_digest: projectConfigDigest,
    purpose,
    provider: selected.binding.provider,
    model: selected.binding.model,
    thinking,
    ...(selected.binding.max_tokens !== undefined ? { max_tokens: selected.binding.max_tokens } : {}),
    model_source: selected.model_source,
    source_ref: selected.source_ref,
    capabilities,
  });
  const model: ResolvedBotModel = {
    tenant_id: input.tenant,
    bot_id: bot.id,
    effective_bot_digest: bot.effective_bot_digest,
    resolved_model_digest: resolvedDigest,
    project_config_digest: projectConfigDigest,
    purpose,
    provider: selected.binding.provider,
    model: selected.binding.model,
    thinking,
    ...(selected.binding.max_tokens !== undefined ? { max_tokens: selected.binding.max_tokens } : {}),
    model_source: selected.model_source,
    source_ref: selected.source_ref,
    capabilities,
    credential_ready: credentialReady,
  };
  return { available: true, model };
}

/** 寫入時（strict validator 之後）的模型可用性檢查：必須在已啟用清單。 */
export function isModelEnabledInProviderCenter(
  provider: string,
  model: string,
  snapshot: ProviderCenterSnapshot,
): boolean {
  return snapshot.enabled_llm_models.some((item) => item.provider === provider && item.model === model);
}

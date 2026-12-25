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
import {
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

/** 只做 Layer 1 的 precedence 選擇（不查 provider center 可用性）；供 projection 驗證與 resolver 共用。 */
export function selectBotModelForPurpose(input: SelectBotModelInput): SelectedBotModel {
  const { bot, purpose } = input;
  const project = purpose === "execute" || purpose === "review" ? input.project : undefined;
  const overrides = project ? input.overrides : null;
  const campaignLabel = project?.campaignId ?? "-";
  const roleRef = project?.roleRef ?? bot.role_ref;

  if (purpose === "execute" || purpose === "review") {
    const stageMapKey = purpose === "execute" ? "stage_models" : "checker_stage_models";
    const stageMap = overrides?.[stageMapKey] as Record<string, unknown> | undefined;
    if (project?.stageId && hasOwn(stageMap, project.stageId)) {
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
    if (roleRef && hasOwn(overrides?.role_bindings as Record<string, unknown> | undefined, roleRef)) {
      const sourceRef = `project:${campaignLabel}#role_bindings.${roleRef}`;
      const picked = pickProjectOverride(
        (overrides!.role_bindings as Record<string, unknown>)[roleRef],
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
): CampaignProjectOverrides | null {
  if (!tenantDir || !project?.brandId || !project?.campaignId) return null;
  const brand = project.brandId;
  const campaign = project.campaignId;
  const safe = (value: string): boolean => SAFE_SCOPE_SLUG.test(value) && !value.includes("..");
  if (!safe(brand) || !safe(campaign)) return null;
  const stateFile = path.join(tenantDir, "campaigns", brand, campaign, "campaign_state.json");
  if (!fs.existsSync(stateFile)) return null;
  try {
    const state = JSON.parse(fs.readFileSync(stateFile, "utf8")) as Record<string, unknown>;
    const projectConfig = state.project_config;
    if (!projectConfig || typeof projectConfig !== "object") return null;
    const overrides = (projectConfig as Record<string, unknown>).overrides;
    if (!overrides || typeof overrides !== "object") return null;
    return overrides as CampaignProjectOverrides;
  } catch {
    return null;
  }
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
  const projectOverrides =
    input.projectOverrides !== undefined
      ? input.projectOverrides
      : readProjectOverridesFromDisk(input.tenantDir, input.project);
  const roleRefForDigest = input.project?.roleRef ?? null;
  const projectConfigDigest = computeProjectConfigDigest({
    tenant: input.tenant,
    brandId: input.project?.brandId ?? null,
    campaignId: input.project?.campaignId ?? null,
    stageId: input.project?.stageId ?? null,
    roleRef: roleRefForDigest,
    overrides: projectOverrides,
  });

  const baseUnavailable = (params: {
    effective_bot_digest: string;
    reason_code: BotModelUnavailableReason;
    message: string;
    source_ref?: string;
    detail_code?: string;
  }): BotModelResolution => ({
    available: false,
    reason_code: params.reason_code,
    purpose,
    effective_bot_digest: params.effective_bot_digest,
    project_config_digest: projectConfigDigest,
    ...(params.source_ref ? { source_ref: params.source_ref } : {}),
    message: params.message,
    ...(params.detail_code ? { detail_code: params.detail_code } : {}),
  });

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
    });
  }
  const capabilities = sortUniqueStrings(enabled.capabilities ?? []);
  const thinkingRaw = selected.binding.thinking ?? "off";
  const thinking = (BOT_THINKING_LEVELS as readonly string[]).includes(thinkingRaw)
    ? (thinkingRaw as BotThinkingLevel)
    : "off";
  const credentialReady = credentialReadyFromSnapshot(snapshot, selected.binding.provider);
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

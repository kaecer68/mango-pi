/**
 * Bot-aware Router context（Phase 2A，feature flag MANGO_BOT_ROUTER）。
 *
 * 把「已載入的 bot + 已解析 scope」轉成 Router 需要的 bot 事實：
 * - ResolvedBotModel（chat / execute / review / a2a_summary）全部來自同一個 resolveBotModel。
 * - effective_bot_digest / resolved_model_digest / project_config_digest /
 *   role_execution_context_digest / policy_digest（proposal §4.1、§9.2）。
 * - bot 無條件規則的資料輸入（capabilities ceiling、chat model vision、budget）。
 *
 * 本模組不呼叫任何 provider、不寫入任何檔案；只讀 registry / tenant projection。
 */
import fs from "node:fs";
import path from "node:path";
import type { ProviderCenterSnapshot } from "../../shared/types";
import type {
  BotEntry,
  BotModelResolution,
  BotModelResolutionView,
  BotPurposeModelsView,
  LoadedBot,
  ResolvedBotModel,
} from "../../shared/bot-types";
import type { ProviderCenterOptions } from "./model-catalog";
import type { AssistantRouterBotContext, BotRouterActorClass } from "./assistant-harness-router";
import type { HarnessV2BotView } from "../../shared/types";
import { loadBotEntry } from "./bot-registry";
import { resolveBotModel } from "./bot-model";
import { BotIdError, WORKSPACE_ASSISTANT_BOT_ID, parseBotId } from "./bot-id";
import { loadEffectiveRoleProfile } from "../engine/override-resolver";
import {
  EMPTY_PROJECT_CONFIG_DIGEST,
  computePolicyDigest,
  computeRoleExecutionContextDigest,
} from "./bot-digest";
import { CatalogDb } from "../db/catalog-db";

export const BOT_ROUTER_SCOPE_VERSION = 3 as const;

/** Bot-aware 路徑的 fail-closed 錯誤（由 API 層轉成 apiError）。 */
export class BotRouterError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly detailCode?: string;
  constructor(statusCode: number, code: string, message: string, detailCode?: string) {
    super(message);
    this.name = "BotRouterError";
    this.statusCode = statusCode;
    this.code = code;
    this.detailCode = detailCode;
  }
}

export interface BotRouterScopeSnapshot {
  tenant: string;
  brand: string | null;
  campaignId: string | null;
  stageId: string | null;
  roleId: string | null;
  mode: string;
  page: string;
  scopeKey: string;
}

export interface BotRouterTarget {
  bot: LoadedBot;
  bot_id: string;
  actor_class: BotRouterActorClass;
  legacy: boolean;
}

export interface BotRouterActor {
  target: BotRouterTarget;
  bot_id: string;
  actor_class: BotRouterActorClass;
  bot: LoadedBot;
  chat: BotModelResolution;
  execute: BotModelResolution | null;
  review: BotModelResolution | null;
  a2a_summary: BotModelResolution;
  router_bot: AssistantRouterBotContext;
  role_execution_context_digest: string;
  policy_digest: string;
  internal_scope_key: string;
}

function ensureActiveBotEntry(entry: BotEntry | undefined, botId: string): LoadedBot {
  if (!entry) {
    throw new BotRouterError(404, "BOT_NOT_FOUND", `找不到 bot：${botId}`);
  }
  if (!entry.available) {
    throw new BotRouterError(409, "BOT_UNAVAILABLE", entry.message, entry.reason_code);
  }
  const bot = entry.bot;
  if (bot.status !== "active") {
    throw new BotRouterError(
      409,
      "BOT_UNAVAILABLE",
      bot.status === "disabled"
        ? `bot「${bot.id}」已停用，無法使用。`
        : `bot「${bot.id}」已刪除（tombstone），不可執行。`,
      bot.status === "disabled" ? "BOT_DISABLED" : "BOT_DELETED",
    );
  }
  return bot;
}

/**
 * 解析要服務請求的 bot。
 * - legacy=true：固定映射 workspace-assistant（actor_class=legacy_workspace）。
 * - legacy=false：必須有合法 botId；未知／不可用／停用一律 fail closed，不 fallback。
 */
export function resolveBotRouterTarget(input: {
  registryDir: string;
  tenantDir: string | null;
  botId?: unknown;
  legacy: boolean;
}): BotRouterTarget {
  if (input.legacy) {
    const entry = loadBotEntry({
      registryDir: input.registryDir,
      tenantDir: input.tenantDir ?? undefined,
      botId: WORKSPACE_ASSISTANT_BOT_ID,
    });
    const bot = ensureActiveBotEntry(entry, WORKSPACE_ASSISTANT_BOT_ID);
    return {
      bot,
      bot_id: WORKSPACE_ASSISTANT_BOT_ID,
      actor_class: "legacy_workspace",
      legacy: true,
    };
  }
  let botId: string;
  try {
    botId = parseBotId(input.botId);
  } catch (error) {
    throw new BotRouterError(
      400,
      "INVALID_BOT_ID",
      error instanceof BotIdError ? error.message : "bot_id 不合法",
    );
  }
  const entry = loadBotEntry({
    registryDir: input.registryDir,
    tenantDir: input.tenantDir ?? undefined,
    botId,
  });
  const bot = ensureActiveBotEntry(entry, botId);
  if (bot.kind === "role") {
    if (!bot.role_ref) {
      throw new BotRouterError(409, "BOT_UNAVAILABLE", `bot「${bot.id}」缺少 canonical role_ref。`);
    }
    try {
      loadEffectiveRoleProfile(input.registryDir, bot.role_ref, input.tenantDir ?? undefined);
    } catch {
      // proposal §5.1(5)：role:<ref> 必須存在於 effective role profile；不存在 404（不洩漏其他 tenant）。
      throw new BotRouterError(404, "BOT_NOT_FOUND", `找不到角色：${bot.role_ref}`);
    }
  }
  const actor_class: BotRouterActorClass =
    bot.kind === "role" ? "role" : bot.kind === "orchestrator" ? "orchestrator" : "workspace-assistant";
  return { bot, bot_id: botId, actor_class, legacy: false };
}

/** §9.2：unavailable 以 reason_code + digests token 納入 fingerprint（不放 provider/model 假值）。 */
export function resolvedModelDigestToken(resolution: BotModelResolution): string {
  if (resolution.available) return resolution.model.resolved_model_digest;
  return [
    "unavailable",
    resolution.reason_code,
    resolution.effective_bot_digest || "-",
    resolution.project_config_digest || "-",
  ].join(":");
}

function roleExecutionContextDigestFor(input: {
  tenant: string;
  bot: LoadedBot;
  scope: BotRouterScopeSnapshot;
  tenantDir: string | null;
  registryDir: string;
}): string {
  try {
    return computeRoleExecutionContextDigest({
      tenant: input.tenant,
      bot_id: input.bot.id,
      role_ref: input.bot.role_ref,
      purpose: "chat",
      scope: {
        brand: input.scope.brand,
        campaign: input.scope.campaignId,
        stage: input.scope.stageId,
        mode: input.scope.mode,
      },
      prompt_modules: input.bot.config.prompt_modules,
      skills: input.bot.config.skills,
      tenantDir: input.tenantDir,
      registryDir: input.registryDir,
    });
  } catch (error) {
    // skill 內容缺失等 → fail closed（不得靜默以空 digest 繼續）。
    throw new BotRouterError(
      409,
      "SKILL_CONTENT_MISSING",
      `無法建立 role execution context（skill 缺內容，fail closed）：${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * D11：bot 每日成本上限（best-effort 呼叫前檢查）。
 * 只讀既有 usage_ledger；DB 不存在或無法讀取時回 false（不建立檔案、不阻擋）。
 */
export function isBotBudgetExhausted(input: { bot: LoadedBot; tenantDir: string | null; now?: Date }): boolean {
  const max = input.bot.config.budget.max_cost_usd_per_day;
  if (typeof max !== "number" || !Number.isFinite(max) || max <= 0 || !input.tenantDir) return false;
  const dbFile = path.join(input.tenantDir, "assets", "catalog.db");
  if (!fs.existsSync(dbFile)) return false;
  try {
    const now = input.now ?? new Date();
    const dayStart = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
    ).toISOString();
    const db = CatalogDb.open(input.tenantDir);
    try {
      const cost = db.sumBotEstimatedCostUsdSince({ botId: input.bot.id, sinceIso: dayStart });
      return cost >= max;
    } finally {
      db.close();
    }
  } catch {
    return false;
  }
}

export function buildBotRouterActor(input: {
  target: BotRouterTarget;
  tenant: string;
  tenantDir: string | null;
  registryDir: string;
  scope: BotRouterScopeSnapshot;
  providerOptions?: ProviderCenterOptions;
  providerSnapshot?: ProviderCenterSnapshot;
  budgetExhausted?: boolean;
}): BotRouterActor {
  const { target, tenant, tenantDir, registryDir, scope } = input;
  const bot = target.bot;
  const project = {
    brandId: scope.brand,
    campaignId: scope.campaignId,
    stageId: scope.stageId,
    ...(bot.role_ref ? { roleRef: bot.role_ref } : {}),
  };
  const resolve = (purpose: "chat" | "execute" | "review" | "a2a_summary"): BotModelResolution =>
    resolveBotModel({
      tenant,
      botId: bot.id,
      purpose,
      ...(purpose === "execute" || purpose === "review" ? { project } : {}),
      registryDir,
      tenantDir,
      ...(input.providerOptions ? { providerOptions: input.providerOptions } : {}),
      ...(input.providerSnapshot ? { providerSnapshot: input.providerSnapshot } : {}),
    });
  const chat = resolve("chat");
  const a2a_summary = resolve("a2a_summary");
  const execute = bot.kind === "role" ? resolve("execute") : null;
  const review = bot.kind === "role" ? resolve("review") : null;

  const roleExecutionContextDigest = roleExecutionContextDigestFor({
    tenant,
    bot,
    scope,
    tenantDir,
    registryDir,
  });
  const policyDigest = computePolicyDigest({
    registryDir,
    tenantDir,
    brand: scope.brand,
  });
  const internalScopeKey = [
    `v${BOT_ROUTER_SCOPE_VERSION}`,
    scope.scopeKey,
    `bot:${bot.id}`,
    `bd:${bot.effective_bot_digest}`,
  ].join("|");
  const resolvedDigests: AssistantRouterBotContext["resolved_model_digest"] = {
    chat: resolvedModelDigestToken(chat),
    execute: execute ? resolvedModelDigestToken(execute) : null,
    review: review ? resolvedModelDigestToken(review) : null,
    a2a_summary: resolvedModelDigestToken(a2a_summary),
  };
  const projectConfigDigest = chat.available
    ? chat.model.project_config_digest
    : chat.project_config_digest || EMPTY_PROJECT_CONFIG_DIGEST;
  const routerBot: AssistantRouterBotContext = {
    id: bot.id,
    kind: bot.kind,
    actor_class: target.actor_class,
    role_ref: bot.role_ref,
    effective_bot_digest: bot.effective_bot_digest,
    resolved_model_digest: resolvedDigests,
    project_config_digest: projectConfigDigest,
    role_execution_context_digest: roleExecutionContextDigest,
    policy_digest: policyDigest,
    profiles: [...bot.config.profiles],
    capabilities: {
      tools: [...bot.config.capabilities.tools],
      proposal_kinds: [...bot.config.capabilities.proposal_kinds],
    },
    chat_model_capabilities: chat.available ? [...chat.model.capabilities] : [],
    chat_model_available: chat.available,
    budget_exhausted: input.budgetExhausted === true,
    internal_scope_key: internalScopeKey,
  };
  return {
    target,
    bot_id: target.bot_id,
    actor_class: target.actor_class,
    bot,
    chat,
    execute,
    review,
    a2a_summary,
    router_bot: routerBot,
    role_execution_context_digest: roleExecutionContextDigest,
    policy_digest: policyDigest,
    internal_scope_key: internalScopeKey,
  };
}

export function resolutionView(resolution: BotModelResolution): BotModelResolutionView {
  return resolution as BotModelResolutionView;
}

export function buildBotPurposeModelsView(actor: BotRouterActor): BotPurposeModelsView {
  return {
    chat: resolutionView(actor.chat),
    execute: actor.execute ? resolutionView(actor.execute) : null,
    review: actor.review ? resolutionView(actor.review) : null,
    a2a_summary: resolutionView(actor.a2a_summary),
  };
}

/** additive DTO：HarnessV2BotView（不含任何憑證）。 */
export function buildHarnessBotView(actor: BotRouterActor): HarnessV2BotView {
  const bot = actor.bot;
  return {
    id: bot.id,
    kind: bot.kind,
    role_ref: bot.role_ref,
    actor_class: actor.actor_class,
    effective_bot_digest: bot.effective_bot_digest,
    resolved_model_digest: {
      chat: resolvedModelDigestToken(actor.chat),
      execute: actor.execute ? resolvedModelDigestToken(actor.execute) : null,
      review: actor.review ? resolvedModelDigestToken(actor.review) : null,
      a2a_summary: resolvedModelDigestToken(actor.a2a_summary),
    },
    project_config_digest: actor.router_bot.project_config_digest,
    role_execution_context_digest: actor.role_execution_context_digest,
    policy_digest: actor.policy_digest,
  };
}

/** usage / audit 的 role_id 相容 projection（與 bot-chat 相同規則）。 */
export function roleIdProjectionForBot(bot: LoadedBot): string {
  if (bot.kind === "role" && bot.role_ref) return bot.role_ref;
  if (bot.kind === "orchestrator") return "orchestrator";
  return "workspace-assistant";
}

/** 給 chat usage 用：確認解析結果就是這個 ResolvedBotModel。 */
export function resolvedChatModel(actor: BotRouterActor): ResolvedBotModel | null {
  return actor.chat.available ? actor.chat.model : null;
}

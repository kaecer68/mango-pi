/**
 * Bot-aware Router context（Phase 2A，feature flag MANGO_BOT_ROUTER）。
 *
 * 把「已載入的 bot + 已解析 scope」轉成 Router 需要的 bot 事實：
 * - ResolvedBotModel（chat / execute / review / a2a_summary）全部來自同一個 resolveBotModel。
 * - effective_bot_digest / resolved_model_digest / project_config_digest /
 *   role_execution_context_digest / policy_digest（proposal §4.1、§9.2）。
 * - bot 無條件規則的資料輸入（capabilities ceiling、chat model vision、budget）。
 * - workspace-assistant projection drift fail closed（舊權威 assistant_model vs derived projection）。
 *
 * 本模組不呼叫任何 provider；只讀 registry / tenant projection；budget 查詢使用唯讀 SQLite
 * 連線（不經 CatalogDb.open，避免 read path 觸發 schema／migration 寫入）。
 */
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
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
import type {
  AssistantRouterBotBudgetState,
  AssistantRouterBotContext,
  BotRouterActorClass,
} from "./assistant-harness-router";
import type { HarnessV2BotView } from "../../shared/types";
import { loadBotEntry } from "./bot-registry";
import { resolveBotModel } from "./bot-model";
import { BotIdError, WORKSPACE_ASSISTANT_BOT_ID, parseBotId } from "./bot-id";
import { loadEffectiveRoleProfile } from "../engine/override-resolver";
import { verifyWorkspaceAssistantProjection } from "./bot-projection";
import { assertBotAuthorityStateUsable, isBotCutoverActiveForTenantDir, tenantsRootForTenantDir } from "./bot-cutover-state";
import {
  EMPTY_PROJECT_CONFIG_DIGEST,
  computePolicyDigest,
  computeRoleExecutionContextDigest,
} from "./bot-digest";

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

/**
 * scope 對應 role bot 的 execute/review 解析（explicit role bot 與 legacy_workspace 在 role scope 皆有）。
 * role_execution_context_digest 供 legacy 指紋納入 scoped role 的 role profile/skill/overlay。
 */
export interface BotRouterScopedRole {
  bot_id: string;
  role_ref: string;
  execute: BotModelResolution;
  review: BotModelResolution;
  role_execution_context_digest: string;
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
  scoped_role: BotRouterScopedRole | null;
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
 * - workspace-assistant：每次解析前以舊權威（全域 assistant_model）驗證 derived projection；
 *   漂移／pending rebuild 一律 409 BOT_UNAVAILABLE，不得默默用 stale 模型（review P1-1）。
 */
export function resolveBotRouterTarget(input: {
  registryDir: string;
  tenantDir: string | null;
  botId?: unknown;
  legacy: boolean;
  configPath?: string;
}): BotRouterTarget {
  if (input.tenantDir) {
    // Phase 2C P1-1：state 損壞 → 409 BOT_CUTOVER_STATE_INVALID（不選舊或新權威）。
    assertBotAuthorityStateUsable(tenantsRootForTenantDir(input.tenantDir));
  }
  if (input.legacy) {
    const entry = loadBotEntry({
      registryDir: input.registryDir,
      tenantDir: input.tenantDir ?? undefined,
      botId: WORKSPACE_ASSISTANT_BOT_ID,
    });
    const bot = ensureActiveBotEntry(entry, WORKSPACE_ASSISTANT_BOT_ID);
    verifyWorkspaceProjectionAuthority(bot, input);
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
  verifyWorkspaceProjectionAuthority(bot, input);
  const actor_class: BotRouterActorClass =
    bot.kind === "role" ? "role" : bot.kind === "orchestrator" ? "orchestrator" : "workspace-assistant";
  return { bot, bot_id: botId, actor_class, legacy: false };
}

function verifyWorkspaceProjectionAuthority(
  bot: LoadedBot,
  input: { registryDir: string; tenantDir: string | null; configPath?: string },
): void {
  if (bot.kind !== "workspace-assistant" || !input.tenantDir) return;
  // Phase 2C cutover 後：workspace-assistant bot store 是權威；不再以全域 assistant_model 比對。
  if (isBotCutoverActiveForTenantDir(input.tenantDir)) return;
  try {
    verifyWorkspaceAssistantProjection({
      registryDir: input.registryDir,
      tenantDir: input.tenantDir,
      ...(input.configPath ? { configPath: input.configPath } : {}),
    });
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error);
    const detail = raw.includes("不一致") ? "WORKSPACE_PROJECTION_DRIFT" : "WORKSPACE_PROJECTION_INVALID";
    throw new BotRouterError(
      409,
      "BOT_UNAVAILABLE",
      `workspace-assistant 投影與全域 assistant_model 舊權威不一致（fail closed）：${raw}`,
      detail,
    );
  }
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

function resolutionProjectDigest(resolution: BotModelResolution): string {
  if (resolution.available) return resolution.model.project_config_digest;
  return resolution.project_config_digest || EMPTY_PROJECT_CONFIG_DIGEST;
}

function roleExecutionContextFailClosed(error: unknown): BotRouterError {
  if (error instanceof BotRouterError) return error;
  const raw = error instanceof Error ? error.message : String(error);
  const code = raw.startsWith("SKILL_CONTENT_MISSING")
    ? "SKILL_CONTENT_MISSING"
    : "ROLE_EXECUTION_CONTEXT_INVALID";
  return new BotRouterError(
    409,
    code,
    `無法建立 role execution context（fail closed）：${raw}`,
  );
}

function roleExecutionContextDigestFor(input: {
  tenant: string;
  botId: string;
  roleRef: string | null;
  purpose: "chat" | "execute" | "review";
  promptModules: readonly string[];
  skills: readonly string[];
  scope: BotRouterScopeSnapshot;
  tenantDir: string | null;
  registryDir: string;
}): string {
  try {
    return computeRoleExecutionContextDigest({
      tenant: input.tenant,
      bot_id: input.botId,
      role_ref: input.roleRef,
      purpose: input.purpose,
      scope: {
        brand: input.scope.brand,
        campaign: input.scope.campaignId,
        stage: input.scope.stageId,
        mode: input.scope.mode,
      },
      prompt_modules: input.promptModules,
      skills: input.skills,
      tenantDir: input.tenantDir,
      registryDir: input.registryDir,
    });
  } catch (error) {
    throw roleExecutionContextFailClosed(error);
  }
}

const USAGE_UNKNOWN_COST_SQL =
  "(estimated_usd IS NULL OR COALESCE(cost_unknown, 0) = 1)";

/**
 * D11：bot 每日成本上限（best-effort 呼叫前檢查，review P1-8）。
 * - 只讀既有 usage_ledger（唯讀 SQLite 連線；不建立檔案、不跑 migration）。
 * - 沒有 DB／沒有 usage：視為 0（within），與 DB 故障分開。
 * - 當日已知合計達上限 → exhausted；存在未知成本紀錄 → unknown_cost（保守封鎖）；
 *   DB 損壞／鎖定／查詢失敗 → unavailable（保守封鎖）。不可用 boolean 假裝正常。
 */
export function readBotBudgetGuardState(input: {
  bot: LoadedBot;
  tenantDir: string | null;
  now?: Date;
}): AssistantRouterBotBudgetState {
  const rawLimit = input.bot.config.budget.max_cost_usd_per_day;
  if (rawLimit === undefined) return { status: "no_budget" };
  if (typeof rawLimit !== "number" || !Number.isFinite(rawLimit) || rawLimit <= 0) {
    return { status: "unavailable", limit_usd: 0, reason: "invalid_limit" };
  }
  const limit = rawLimit;
  if (!input.tenantDir) {
    return { status: "unavailable", limit_usd: limit, reason: "tenant_dir_missing" };
  }
  const dbFile = path.join(input.tenantDir, "assets", "catalog.db");
  if (!fs.existsSync(dbFile)) {
    return { status: "within", limit_usd: limit, known_cost_usd: 0 };
  }
  const now = input.now ?? new Date();
  const dayStart = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
  ).toISOString();
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbFile, { readOnly: true });
    try {
      db.exec("PRAGMA busy_timeout = 2000;");
    } catch {
      // 唯讀連線的 busy_timeout 設定失敗不單獨判 failure；後續查詢仍會驗證可讀性。
    }
    // 與 CatalogDb.summarizeBotUsage() 相同的相容歸屬：journal-backed 以 bot_id 歸屬；
    // 舊列（bot_id IS NULL）以 role_id projection 對應（role bot → role_ref；
    // workspace-assistant → workspace-assistant；orchestrator → orchestrator）。
    // 括號必須把 OR 包起來，否則 AND timestamp 會只綁在第二個條件上（review M2）。
    const roleProjection = roleIdProjectionForBot(input.bot);
    const row = db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN estimated_usd IS NOT NULL AND COALESCE(cost_unknown, 0) = 0 THEN estimated_usd ELSE 0 END), 0) AS known_cost_usd,
           COALESCE(SUM(CASE WHEN ${USAGE_UNKNOWN_COST_SQL} THEN 1 ELSE 0 END), 0) AS unknown_entries
         FROM usage_ledger
         WHERE (bot_id = ? OR (bot_id IS NULL AND role_id = ?)) AND timestamp >= ?`,
      )
      .get(input.bot.id, roleProjection, dayStart) as
      | { known_cost_usd?: number | null; unknown_entries?: number | null }
      | undefined;
    const known =
      typeof row?.known_cost_usd === "number" && Number.isFinite(row.known_cost_usd)
        ? row.known_cost_usd
        : 0;
    const unknownEntries =
      typeof row?.unknown_entries === "number" && Number.isFinite(row.unknown_entries)
        ? row.unknown_entries
        : 0;
    if (known >= limit) {
      return { status: "exhausted", limit_usd: limit, known_cost_usd: known };
    }
    if (unknownEntries > 0) {
      return {
        status: "unknown_cost",
        limit_usd: limit,
        known_cost_usd: known,
        unknown_entries: unknownEntries,
      };
    }
    return { status: "within", limit_usd: limit, known_cost_usd: known };
  } catch {
    // 不把 raw SQLite 錯誤（可能含路徑）帶到 explain／client。
    return { status: "unavailable", limit_usd: limit, reason: "usage_db_unavailable" };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close failure
    }
  }
}

export function buildBotRouterActor(input: {
  target: BotRouterTarget;
  tenant: string;
  tenantDir: string | null;
  registryDir: string;
  scope: BotRouterScopeSnapshot;
  /** scope 的 actorType（"role" 時 legacy_workspace 需納入 scoped role digests）。 */
  scopeActorType?: "workspace" | "role" | "virtual";
  providerOptions?: ProviderCenterOptions;
  providerSnapshot?: ProviderCenterSnapshot;
  budgetState?: AssistantRouterBotBudgetState;
}): BotRouterActor {
  const { target, tenant, tenantDir, registryDir, scope } = input;
  const bot = target.bot;
  const project = {
    brandId: scope.brand,
    campaignId: scope.campaignId,
    stageId: scope.stageId,
    ...(bot.role_ref ? { roleRef: bot.role_ref } : {}),
  };
  const resolve = (
    botId: string,
    purpose: "chat" | "execute" | "review" | "a2a_summary",
    projectRoleRef?: string | null,
  ): BotModelResolution =>
    resolveBotModel({
      tenant,
      botId,
      purpose,
      ...(purpose === "execute" || purpose === "review"
        ? {
            project: {
              ...project,
              ...(projectRoleRef ? { roleRef: projectRoleRef } : {}),
            },
          }
        : {}),
      registryDir,
      tenantDir,
      ...(input.providerOptions ? { providerOptions: input.providerOptions } : {}),
      ...(input.providerSnapshot ? { providerSnapshot: input.providerSnapshot } : {}),
    });
  const chat = resolve(bot.id, "chat");
  const a2a_summary = resolve(bot.id, "a2a_summary");
  const execute = bot.kind === "role" ? resolve(bot.id, "execute") : null;
  const review = bot.kind === "role" ? resolve(bot.id, "review") : null;

  const roleExecutionContextDigest = roleExecutionContextDigestFor({
    tenant,
    botId: bot.id,
    roleRef: bot.role_ref,
    purpose: "chat",
    promptModules: bot.config.prompt_modules,
    skills: bot.config.skills,
    scope,
    tenantDir,
    registryDir,
  });
  const policyDigest = computePolicyDigest({
    registryDir,
    tenantDir,
    brand: scope.brand,
  });

  // scope-level role execution（explicit role bot 用自己的 execute/review；
  // legacy_workspace 在 role scope 另外解析 scope 對應 role bot 的 execute/review）。
  const scopedRole = resolveScopedRole({
    bot,
    execute,
    review,
    tenant,
    tenantDir,
    registryDir,
    scope,
    scopeActorType: input.scopeActorType ?? null,
    resolve,
    providerOptions: input.providerOptions,
    providerSnapshot: input.providerSnapshot,
  });
  const routerScopedRole = bot.kind === "role" ? null : scopedRole;

  const internalScopeKey = [
    `v${BOT_ROUTER_SCOPE_VERSION}`,
    scope.scopeKey,
    `bot:${bot.id}`,
    `bd:${bot.effective_bot_digest}`,
  ].join("|");
  const resolvedDigests: AssistantRouterBotContext["resolved_model_digest"] = {
    chat: resolvedModelDigestToken(chat),
    execute: scopedRole ? resolvedModelDigestToken(scopedRole.execute) : null,
    review: scopedRole ? resolvedModelDigestToken(scopedRole.review) : null,
    a2a_summary: resolvedModelDigestToken(a2a_summary),
  };
  // 專案 digest 取自實際 scoped execute resolution（chat 不帶 project，不可拿 chat 的 EMPTY）。
  const projectConfigDigest = scopedRole
    ? resolutionProjectDigest(scopedRole.execute)
    : chat.available
      ? chat.model.project_config_digest
      : chat.project_config_digest || EMPTY_PROJECT_CONFIG_DIGEST;
  const budget = input.budgetState ?? readBotBudgetGuardState({ bot, tenantDir });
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
    budget,
    ...(routerScopedRole
      ? {
          scoped_role: {
            bot_id: routerScopedRole.bot_id,
            role_ref: routerScopedRole.role_ref,
            role_execution_context_digest: routerScopedRole.role_execution_context_digest,
          },
        }
      : {}),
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
    scoped_role: scopedRole,
    router_bot: routerBot,
    role_execution_context_digest: roleExecutionContextDigest,
    policy_digest: policyDigest,
    internal_scope_key: internalScopeKey,
  };
}

function resolveScopedRole(input: {
  bot: LoadedBot;
  execute: BotModelResolution | null;
  review: BotModelResolution | null;
  tenant: string;
  tenantDir: string | null;
  registryDir: string;
  scope: BotRouterScopeSnapshot;
  scopeActorType: "workspace" | "role" | "virtual" | null;
  resolve: (
    botId: string,
    purpose: "chat" | "execute" | "review" | "a2a_summary",
    projectRoleRef?: string | null,
  ) => BotModelResolution;
  providerOptions?: ProviderCenterOptions;
  providerSnapshot?: ProviderCenterSnapshot;
}): BotRouterScopedRole | null {
  const { bot, scope } = input;
  if (bot.kind === "role") {
    if (!bot.role_ref || !input.execute || !input.review) return null;
    return {
      bot_id: bot.id,
      role_ref: bot.role_ref,
      execute: input.execute,
      review: input.review,
      // role bot 自身的 role execution context（route 以 chat 為 purpose 計算，已含 role profile/overlay）：
      // 這裡僅作為 scoped role 標記；fingerprint 用的是 actor 的 role_execution_context_digest。
      role_execution_context_digest: roleExecutionContextDigestFor({
        tenant: input.tenant,
        botId: bot.id,
        roleRef: bot.role_ref,
        purpose: scope.roleId?.startsWith("reviewers/") ? "review" : "execute",
        promptModules: bot.config.prompt_modules,
        skills: bot.config.skills,
        scope,
        tenantDir: input.tenantDir,
        registryDir: input.registryDir,
      }),
    };
  }
  if (!scope.roleId || input.scopeActorType !== "role") return null;
  const roleRef = scope.roleId;
  const roleBotId = `role:${roleRef}`;
  const execute = input.resolve(roleBotId, "execute", roleRef);
  const review = input.resolve(roleBotId, "review", roleRef);
  let executionContextDigest: string;
  try {
    const entry = loadBotEntry({
      registryDir: input.registryDir,
      tenantDir: input.tenantDir ?? undefined,
      botId: roleBotId,
    });
    if (entry && entry.available) {
      executionContextDigest = roleExecutionContextDigestFor({
        tenant: input.tenant,
        botId: roleBotId,
        roleRef,
        purpose: roleRef.startsWith("reviewers/") ? "review" : "execute",
        promptModules: entry.bot.config.prompt_modules,
        skills: entry.bot.config.skills,
        scope,
        tenantDir: input.tenantDir,
        registryDir: input.registryDir,
      });
    } else {
      executionContextDigest = `unavailable:${entry ? entry.reason_code : "BOT_NOT_FOUND"}:${roleBotId}`;
    }
  } catch (error) {
    throw roleExecutionContextFailClosed(error);
  }
  return {
    bot_id: roleBotId,
    role_ref: roleRef,
    execute,
    review,
    role_execution_context_digest: executionContextDigest,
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
      chat: actor.router_bot.resolved_model_digest.chat as string,
      execute: actor.router_bot.resolved_model_digest.execute,
      review: actor.router_bot.resolved_model_digest.review,
      a2a_summary: actor.router_bot.resolved_model_digest.a2a_summary as string,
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

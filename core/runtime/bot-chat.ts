/**
 * Phase 1 bot conversation / chat 服務（proposal §6 / §7.3）。
 *
 * - 固定 conversation scope（tenant/brand/campaign，建立後不可變；tenant 不是 wildcard）。
 * - prompt history 只由 server 從 bot_messages 讀取；client 非空 history 一律拒絕。
 * - chat request 狀態機：resolve 先於 create；pending → in_progress → completed/failed/needs_reconcile。
 * - CAS + fence_token + lease；同 key 同 idempotency_digest 回放；不同 digest → IDEMPOTENCY_CONFLICT。
 * - Phase 1 responder 可注入 mock；未注入時只回 offline_rules（零 provider 呼叫）。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ProviderCenterSnapshot } from "../../shared/types";
import type { ProviderCenterOptions } from "./model-catalog";
import type { BotPurpose, LoadedBot, ResolvedBotModel } from "../../shared/bot-types";
import { canonicalJson } from "./assistant-harness-router";
import { sha256Text } from "./yaml-guard";
import { computePolicyDigest, computeRoleExecutionContextDigest } from "./bot-digest";
import { resolveBotModel } from "./bot-model";
import { loadBotEntry } from "./bot-registry";
import type { BotEntry } from "../../shared/bot-types";
import { CatalogDb } from "../db/catalog-db";
import {
  appendBotCallJournalForChatAttempt,
  appendChatUserMessageWithFence,
  assertChatAttemptFence,
  claimBotChatRequest,
  commitBotChatCompletion,
  failBotChatRequest,
  getBotChatRequestByKey,
  getBotChatRequestById,
  getBotConversation,
  getOrInsertBotChatRequest,
  insertBotAuditLog,
  insertBotChatRequest,
  listBotMessages,
  markBotCallJournalFailedNoCost,
  markBotChatRequestNeedsReconcile,
  reconcileBotChatState,
  settleStaleChatAttemptWithCost,
  type BotChatRequestRow,
  type BotConversationRow,
  type BotMessageInsert,
  type BotMessageRow,
} from "../db/bot-db";
import { assertSafeBotToolContent, BotContentGuardError } from "./bot-content-guard";

export class BotChatHttpError extends Error {
  readonly statusCode: number;
  readonly code: string;
  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = "BotChatHttpError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface BotChatHistoryItem {
  seq: number;
  role: "user" | "assistant" | "tool" | "system";
  content: string;
  untrusted: true;
}

export interface BotChatResponderInput {
  tenant: string;
  bot_id: string;
  purpose: "chat";
  conversation_id: string;
  request_id: string;
  message: string;
  /** 只來自 server 端同一 conversation 的 bot_messages；每則標記 untrusted。 */
  history: BotChatHistoryItem[];
  model: ResolvedBotModel;
  scope: Record<string, unknown>;
}

export interface BotChatResponderUsage {
  input_tokens?: number;
  cached_tokens?: number;
  output_tokens?: number;
  media_units?: number;
  estimated_usd?: number | null;
}

export interface BotChatResponderResult {
  text: string;
  responder_mode?: "model" | "offline_rules";
  tool_messages?: Array<{
    content_text?: string | null;
    content_json?: Record<string, unknown> | null;
  }>;
  usage?: BotChatResponderUsage | null;
}

export type BotChatResponder = (
  input: BotChatResponderInput,
) => Promise<BotChatResponderResult> | BotChatResponderResult;

export interface BotChatTurnScope {
  brand?: string | null;
  campaign?: string | null;
  stageId?: string | null;
  mode?: string | null;
  page?: string | null;
  writeTarget?: unknown;
}

export interface ExecuteBotChatParams {
  tenant: string;
  botId: string;
  conversationId: string;
  message: string;
  idempotencyKey: string;
  turnScope?: BotChatTurnScope;
  registryDir: string;
  tenantsRoot: string;
  configPath?: string;
  providerOptions?: ProviderCenterOptions;
  providerSnapshot?: ProviderCenterSnapshot;
  responder?: BotChatResponder;
  now?: string;
  leaseOwner?: string;
  leaseTtlMs?: number;
}

export interface BotChatConversationView {
  conversation_id: string;
  tenant_id: string;
  bot_id: string;
  bot_revision: number;
  effective_bot_digest: string;
  scope_kind: string;
  brand_id: string | null;
  campaign_id: string | null;
  created_scope_key: string;
  title: string | null;
  status: string;
  created_at: string;
  updated_at: string;
}

export function conversationView(row: BotConversationRow): BotChatConversationView {
  return {
    conversation_id: row.conversation_id,
    tenant_id: row.tenant_id,
    bot_id: row.bot_id,
    bot_revision: row.bot_revision,
    effective_bot_digest: row.effective_bot_digest,
    scope_kind: row.scope_kind,
    brand_id: row.brand_id,
    campaign_id: row.campaign_id,
    created_scope_key: row.created_scope_key,
    title: row.title,
    status: row.status,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function normStr(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export function conversationScopeKey(params: {
  tenant: string;
  botId: string;
  scopeKind: string;
  brandId?: string | null;
  campaignId?: string | null;
}): string {
  return [
    `tenant:${params.tenant}`,
    `bot:${params.botId}`,
    `scope:${params.scopeKind}`,
    `brand:${params.brandId ?? ""}`,
    `campaign:${params.campaignId ?? ""}`,
  ].join("|");
}

/** 本次 turn scope 必須 ⊆ conversation scope；不符合 → 409 CONVERSATION_SCOPE_MISMATCH。 */
export function assertTurnScopeWithinConversation(
  conversation: BotConversationRow,
  turnScope: BotChatTurnScope | undefined,
): { brand: string | null; campaign: string | null } {
  const turnBrand = normStr(turnScope?.brand);
  const turnCampaign = normStr(turnScope?.campaign);
  if (conversation.scope_kind === "tenant") {
    if (turnBrand || turnCampaign) {
      throw new BotChatHttpError(
        409,
        "CONVERSATION_SCOPE_MISMATCH",
        "此 conversation 的 scope 為 tenant（未綁定 brand/campaign），不可帶 brand 或 campaign。",
      );
    }
    return { brand: null, campaign: null };
  }
  if (conversation.scope_kind === "brand") {
    if (turnBrand !== conversation.brand_id || turnCampaign) {
      throw new BotChatHttpError(
        409,
        "CONVERSATION_SCOPE_MISMATCH",
        "此 conversation 的 scope 為 brand；turn scope 必須是同 brand 且 campaign 為空（tenant scope 不是 wildcard）。",
      );
    }
    return { brand: turnBrand ?? conversation.brand_id, campaign: null };
  }
  if (turnBrand !== conversation.brand_id || turnCampaign !== conversation.campaign_id) {
    throw new BotChatHttpError(
      409,
      "CONVERSATION_SCOPE_MISMATCH",
      "此 conversation 的 scope 為 campaign；turn scope 的 brand/campaign 必須完全相符。",
    );
  }
  return { brand: turnBrand, campaign: turnCampaign };
}

function roleIdProjectionForBot(bot: LoadedBot): string {
  if (bot.kind === "role" && bot.role_ref) return bot.role_ref;
  if (bot.kind === "orchestrator") return "orchestrator";
  return "workspace-assistant";
}

function contentTextOfMessage(row: BotMessageRow): string {
  if (typeof row.content_text === "string" && row.content_text.length > 0) return row.content_text;
  if (typeof row.content_json === "string" && row.content_json.length > 0) return row.content_json;
  return "";
}

export interface BotChatExecutionResult {
  status: number;
  body: Record<string, unknown>;
}

export interface CanonicalWriteTarget {
  tenant: string;
  brand: string;
  campaignId: string;
}

export function actorTypeForBot(bot: LoadedBot): "bot" | "orchestrator" {
  return bot.kind === "orchestrator" ? "orchestrator" : "bot";
}

const WRITE_TARGET_SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const WRITE_TARGET_KEYS = new Set(["tenant", "brand", "campaignId"]);

/**
 * 解析並 canonicalize writeTarget（P1-6）：
 * - 只接受 { tenant, brand, campaignId }（其他 key / alias 一律 400 INVALID_WRITE_TARGET）
 * - 必須完全等於 conversation scope（campaign-scoped）且 tenant 相符；只能收窄、不可跨 scope
 * - 不合法時在 request/message/audit 寫入前拒絕
 */
export function resolveCanonicalWriteTarget(
  raw: unknown,
  ctx: { tenant: string; conversation: BotConversationRow; tenantsRoot: string },
): CanonicalWriteTarget | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new BotChatHttpError(
      400,
      "INVALID_WRITE_TARGET",
      "writeTarget 必須是物件 { tenant, brand, campaignId }",
    );
  }
  const record = raw as Record<string, unknown>;
  const keys = Object.keys(record);
  for (const key of keys) {
    if (!WRITE_TARGET_KEYS.has(key)) {
      throw new BotChatHttpError(
        400,
        "INVALID_WRITE_TARGET",
        `writeTarget 含未知或不合法欄位：${key}（只接受 tenant / brand / campaignId）`,
      );
    }
  }
  if (keys.length === 0) return null;
  for (const key of ["tenant", "brand", "campaignId"] as const) {
    const value = record[key];
    if (typeof value !== "string" || !value.trim()) {
      throw new BotChatHttpError(400, "INVALID_WRITE_TARGET", `writeTarget.${key} 必須為非空字串`);
    }
    const trimmed = value.trim();
    if (!WRITE_TARGET_SLUG_RE.test(trimmed) || trimmed.includes("..")) {
      throw new BotChatHttpError(400, "INVALID_WRITE_TARGET", `writeTarget.${key} 不合法`);
    }
  }
  const target: CanonicalWriteTarget = {
    tenant: (record.tenant as string).trim(),
    brand: (record.brand as string).trim(),
    campaignId: (record.campaignId as string).trim(),
  };
  if (ctx.conversation.scope_kind !== "campaign") {
    throw new BotChatHttpError(
      409,
      "CONVERSATION_SCOPE_MISMATCH",
      "writeTarget 只能用於 campaign-scoped conversation（tenant/brand scope 不可寫入專案）。",
    );
  }
  if (
    target.tenant !== ctx.tenant ||
    target.brand !== ctx.conversation.brand_id ||
    target.campaignId !== ctx.conversation.campaign_id
  ) {
    throw new BotChatHttpError(
      409,
      "CONVERSATION_SCOPE_MISMATCH",
      "writeTarget 必須完全等於此 conversation 的 tenant/brand/campaign scope（不得跨 scope）。",
    );
  }
  const campaignDir = path.join(ctx.tenantsRoot, ctx.tenant, "campaigns", target.brand, target.campaignId);
  if (!fs.existsSync(path.join(campaignDir, "campaign_state.json"))) {
    throw new BotChatHttpError(404, "WRITE_TARGET_NOT_FOUND", "writeTarget 指向不存在的專案");
  }
  return target;
}

function conversationClosedError(status: string | undefined | null): BotChatHttpError | null {
  if (status === "archived") {
    return new BotChatHttpError(409, "CONVERSATION_ARCHIVED", "此 conversation 已封存（唯讀），不可再送訊息。");
  }
  if (status === "deleted") {
    return new BotChatHttpError(409, "CONVERSATION_DELETED", "此 conversation 已刪除，不可再送訊息。");
  }
  return null;
}

function errorForRequestState(latest: BotChatRequestRow | null): BotChatHttpError {
  if (!latest) return new BotChatHttpError(409, "CHAT_REQUEST_IN_PROGRESS", "此 chat request 狀態不可用。");
  if (latest.status === "needs_reconcile") {
    return new BotChatHttpError(409, "CHAT_REQUEST_NEEDS_RECONCILE", "此 chat request 需要人工對帳（不自動重試）。");
  }
  if (latest.status === "cancelled" || latest.status === "failed") {
    return new BotChatHttpError(
      409,
      latest.error_code ?? (latest.status === "cancelled" ? "CHAT_REQUEST_CANCELLED" : "CHAT_REQUEST_FAILED"),
      `原請求狀態為 ${latest.status}；如需重試請使用新的 idempotency_key。`,
    );
  }
  return new BotChatHttpError(409, "CHAT_REQUEST_IN_PROGRESS", "此 chat request 正在執行中，請勿重送。");
}

export async function executeBotChat(params: ExecuteBotChatParams): Promise<BotChatExecutionResult> {
  const now = params.now ?? new Date().toISOString();
  const tenantDir = path.join(params.tenantsRoot, params.tenant);
  const entry = loadBotEntry({
    registryDir: params.registryDir,
    tenantDir,
    botId: params.botId,
  });
  if (!entry) {
    throw new BotChatHttpError(404, "BOT_NOT_FOUND", `找不到 bot：${params.botId}`);
  }
  if (!entry.available) {
    throw new BotChatHttpError(409, "BOT_UNAVAILABLE", `bot 目前不可用：${entry.message}`);
  }
  const bot = entry.bot;
  if (bot.status !== "active") {
    throw new BotChatHttpError(409, "BOT_UNAVAILABLE", `bot「${bot.id}」狀態為 ${bot.status}，不可對話。`);
  }

  const catalogDb = CatalogDb.open(tenantDir);
  try {
    // 入口 reconcile（TTL/lease/journal↔usage）；server startup 另有全域 sweep。
    reconcileBotChatState(catalogDb.db, now);

    const conversation = getBotConversation(catalogDb.db, {
      tenantId: params.tenant,
      botId: params.botId,
      conversationId: params.conversationId,
    });
    if (!conversation) {
      throw new BotChatHttpError(404, "CONVERSATION_NOT_FOUND", "找不到 conversation");
    }
    const closedError = conversationClosedError(conversation.status);
    if (closedError) throw closedError;
    const turnScope = assertTurnScopeWithinConversation(conversation, params.turnScope);
    const canonicalWriteTarget = resolveCanonicalWriteTarget(params.turnScope?.writeTarget, {
      tenant: params.tenant,
      conversation,
      tenantsRoot: params.tenantsRoot,
    });

    // 先 resolve model，unavailable 時零 request、零 provider
    const resolution = resolveBotModel({
      tenant: params.tenant,
      botId: params.botId,
      purpose: "chat",
      registryDir: params.registryDir,
      tenantDir,
      providerOptions: params.providerOptions,
      providerSnapshot: params.providerSnapshot,
    });
    if (!resolution.available) {
      insertBotAuditLog(catalogDb.db, {
        tenant_id: params.tenant,
        bot_id: params.botId,
        effective_bot_digest: resolution.effective_bot_digest || null,
        project_config_digest: resolution.project_config_digest || null,
        actor_type: "user",
        action: "model_resolved",
        decision: "deny",
        reason_code: resolution.reason_code,
        detail_json: JSON.stringify({ purpose: "chat", conversation_id: params.conversationId }),
      });
      throw new BotChatHttpError(409, resolution.reason_code, resolution.message);
    }
    const model = resolution.model;

    const scopeInputs = {
      brand: turnScope.brand,
      campaign: turnScope.campaign,
      stage_id: normStr(params.turnScope?.stageId),
      mode: normStr(params.turnScope?.mode),
      page: normStr(params.turnScope?.page),
    };
    const scopeKey = [
      `tenant:${params.tenant}`,
      `bot:${params.botId}`,
      `scope:${conversation.scope_kind}`,
      `brand:${conversation.brand_id ?? ""}`,
      `campaign:${conversation.campaign_id ?? ""}`,
      `stage:${scopeInputs.stage_id ?? ""}`,
      `mode:${scopeInputs.mode ?? ""}`,
    ].join("|");
    const sourceScope = {
      conversation_scope: {
        scope_kind: conversation.scope_kind,
        brand_id: conversation.brand_id,
        campaign_id: conversation.campaign_id,
      },
      turn_scope: scopeInputs,
      ...(canonicalWriteTarget ? { write_target: canonicalWriteTarget } : {}),
    };
    const writeTargetJson = canonicalWriteTarget ? JSON.stringify(canonicalWriteTarget) : null;

    let roleExecutionContextDigest: string;
    try {
      roleExecutionContextDigest = computeRoleExecutionContextDigest({
        tenant: params.tenant,
        bot_id: params.botId,
        role_ref: bot.role_ref,
        purpose: "chat",
        scope: {
          brand: turnScope.brand,
          campaign: turnScope.campaign,
          stage: scopeInputs.stage_id,
          mode: scopeInputs.mode,
        },
        prompt_modules: bot.config.prompt_modules,
        skills: bot.config.skills,
        tenantDir,
        registryDir: params.registryDir,
      });
    } catch (error) {
      throw new BotChatHttpError(
        409,
        "SKILL_CONTENT_MISSING",
        `無法建立 role execution context（skill 缺內容，fail closed）：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const policyDigest = computePolicyDigest({
      registryDir: params.registryDir,
      tenantDir,
      brand: turnScope.brand,
    });
    const routeFingerprint = sha256Text(
      canonicalJson({
        digest_version: "bot-chat-route-v2",
        bot_id: params.botId,
        effective_bot_digest: bot.effective_bot_digest,
        resolved_model_digest: model.resolved_model_digest,
        project_config_digest: model.project_config_digest,
        role_execution_context_digest: roleExecutionContextDigest,
        policy_digest: policyDigest,
        scope_key: scopeKey,
        write_target: canonicalWriteTarget,
      }),
    );
    const idempotencyDigest = sha256Text(
      canonicalJson({
        digest_version: "idem-v2",
        tenant: params.tenant,
        kind: "chat",
        bot_id: params.botId,
        conversation_id: params.conversationId,
        message: params.message,
        scope_inputs: scopeInputs,
        write_target: canonicalWriteTarget,
        purpose: "chat",
      }),
    );
    const executionBindingDigest = sha256Text(
      canonicalJson({
        digest_version: "chat-exec-binding-v2",
        effective_bot_digest: bot.effective_bot_digest,
        resolved_model_digest: model.resolved_model_digest,
        project_config_digest: model.project_config_digest,
        role_execution_context_digest: roleExecutionContextDigest,
        policy_digest: policyDigest,
        route_fingerprint: routeFingerprint,
        write_target: canonicalWriteTarget,
      }),
    );

    insertBotAuditLog(catalogDb.db, {
      tenant_id: params.tenant,
      bot_id: params.botId,
      effective_bot_digest: bot.effective_bot_digest,
      resolved_model_digest: model.resolved_model_digest,
      project_config_digest: model.project_config_digest,
      role_execution_context_digest: roleExecutionContextDigest,
      policy_digest: policyDigest,
      actor_type: "user",
      action: "model_resolved",
      scope_key: scopeKey,
      route_fingerprint: routeFingerprint,
      decision: "allow",
      detail_json: JSON.stringify({
        purpose: "chat",
        model_source: model.model_source,
        source_ref: model.source_ref,
        conversation_id: params.conversationId,
      }),
    });

    const baseMessageFields = {
      scope_key: scopeKey,
      source_scope_json: JSON.stringify(sourceScope),
      write_target_json: writeTargetJson,
      route_fingerprint: routeFingerprint,
      role_execution_context_digest: roleExecutionContextDigest,
      policy_digest: policyDigest,
      effective_bot_digest: bot.effective_bot_digest,
      resolved_model_digest: model.resolved_model_digest,
      project_config_digest: model.project_config_digest,
      model_provider: model.provider,
      model_id: model.model,
      model_purpose: "chat",
      model_source: model.model_source,
      idempotency_digest: idempotencyDigest,
      execution_binding_digest: executionBindingDigest,
      profile_id: null,
      profile_revision: null,
    } as const;

    let request: BotChatRequestRow | null = getBotChatRequestByKey(catalogDb.db, {
      tenantId: params.tenant,
      conversationId: params.conversationId,
      idempotencyKey: params.idempotencyKey,
    });
    let requestCreated = false;
    if (!request) {
      const expiresAt = new Date(new Date(now).getTime() + 60 * 60 * 1000).toISOString();
      const created = getOrInsertBotChatRequest(catalogDb.db, {
        tenant_id: params.tenant,
        conversation_id: params.conversationId,
        bot_id: params.botId,
        idempotency_key: params.idempotencyKey,
        idempotency_digest: idempotencyDigest,
        execution_binding_digest: executionBindingDigest,
        expires_at: expiresAt,
        created_at: now,
      });
      request = created.request;
      requestCreated = created.created;
    }
    if (!requestCreated && request) {
      if (request.idempotency_digest !== idempotencyDigest) {
        throw new BotChatHttpError(
          409,
          "IDEMPOTENCY_CONFLICT",
          "同一 idempotency_key 已用於不同內容（idempotency_digest 不符）。",
        );
      }
      if (request.status === "completed") {
        const stored = (() => {
          try {
            return request!.response_json ? (JSON.parse(request!.response_json) as Record<string, unknown>) : {};
          } catch {
            return {};
          }
        })();
        return { status: 200, body: { ...stored, replayed: true } };
      }
      if (request.status === "in_progress") {
        throw new BotChatHttpError(409, "CHAT_REQUEST_IN_PROGRESS", "此 chat request 正在執行中，請勿重送。");
      }
      if (request.status === "needs_reconcile") {
        throw new BotChatHttpError(
          409,
          "CHAT_REQUEST_NEEDS_RECONCILE",
          "此 chat request 需要人工對帳（不自動重試模型）。",
        );
      }
      if (request.status === "failed" || request.status === "cancelled") {
        throw new BotChatHttpError(
          409,
          request.error_code ?? "CHAT_REQUEST_FAILED",
          `原請求狀態為 ${request.status}；如需重試請使用新的 idempotency_key。`,
        );
      }
      // pending：目前 execution binding 必須相同才可 claim（不得偷用新模型 / 新 writeTarget）
      if (request.status === "pending") {
        if (request.execution_binding_digest !== executionBindingDigest) {
          throw new BotChatHttpError(
            409,
            "CHAT_EXECUTION_BINDING_CHANGED",
            "同 idempotency_key 的 pending request 執行綁定已改變（bot/route/model/writeTarget）；請使用新的 key。",
          );
        }
      }
    }

    if (!request) {
      throw new BotChatHttpError(409, "CHAT_REQUEST_IN_PROGRESS", "無法建立或讀取 chat request。");
    }
    const attemptId = `att_${crypto.randomUUID()}`;
    const leaseOwner = params.leaseOwner ?? `chat-api:${process.pid}`;
    const leaseExpiresAt = new Date(
      new Date(now).getTime() + (params.leaseTtlMs ?? 60_000),
    ).toISOString();
    const claimed = claimBotChatRequest(catalogDb.db, {
      requestId: request.request_id,
      attemptId,
      leaseOwner,
      leaseExpiresAt,
      now,
      tenantId: params.tenant,
      botId: params.botId,
      conversationId: params.conversationId,
    });
    if (!claimed) {
      const latest = getBotChatRequestById(catalogDb.db, request.request_id);
      const convNow = getBotConversation(catalogDb.db, {
        tenantId: params.tenant,
        botId: params.botId,
        conversationId: params.conversationId,
      });
      const convErr = conversationClosedError(convNow?.status);
      if (convErr && latest && (latest.status === "pending" || latest.status === "cancelled")) throw convErr;
      throw errorForRequestState(latest);
    }

    // 讀 server-only history（同一 conversation；在寫入本次 user message 之前）
    const historyRows = listBotMessages(catalogDb.db, {
      conversationId: params.conversationId,
      limit: 20,
    });
    const history: BotChatHistoryItem[] = historyRows
      .filter((row) => row.role !== "system")
      .map((row) => ({
        seq: row.seq,
        role: row.role,
        content: contentTextOfMessage(row),
        untrusted: true,
      }));

    // 寫 user message（同交易 fence + conversation open/scope 條件）
    const appendResult = appendChatUserMessageWithFence(catalogDb.db, {
      requestId: claimed.request_id,
      fenceToken: claimed.fence_token,
      attemptId,
      tenantId: params.tenant,
      botId: params.botId,
      conversationId: params.conversationId,
      now,
      message: {
        ...baseMessageFields,
        content_text: params.message,
        content_json: null,
        created_at: now,
      },
    });
    if (!appendResult.ok) {
      if (appendResult.reason === "conversation_not_open") {
        const convErr =
          conversationClosedError(appendResult.conversation_status) ??
          new BotChatHttpError(409, "CONVERSATION_NOT_OPEN", "conversation 已不是 open 狀態。");
        failBotChatRequest(catalogDb.db, {
          requestId: claimed.request_id,
          fenceToken: claimed.fence_token,
          errorCode: convErr.code,
          now: new Date().toISOString(),
        });
        throw convErr;
      }
      const latest = getBotChatRequestById(catalogDb.db, claimed.request_id);
      throw errorForRequestState(latest);
    }

    let responderMode: "model" | "offline_rules" = "offline_rules";
    let responseText = "";
    let toolMessages: Array<{ content_text?: string | null; content_json?: Record<string, unknown> | null }> = [];
    let usage: BotChatResponderUsage | undefined;
    let modelCalled = false;
    let journalId: string | null = null;
    let providerIdempotencyKey: string | null = null;
    const actorType = actorTypeForBot(bot);

    if (!model.credential_ready) {
      responderMode = "offline_rules";
      responseText = `模型 ${model.provider}/${model.model} 的憑證尚未就緒（credential_ready=false）；未呼叫模型，僅提供離線規則回覆。`;
    } else if (params.responder) {
      providerIdempotencyKey = sha256Text(`${params.tenant}|chat|${claimed.request_id}|chat`);
      const journalStart = appendBotCallJournalForChatAttempt(catalogDb.db, {
        fence: {
          requestId: claimed.request_id,
          fenceToken: claimed.fence_token,
          attemptId,
          tenantId: params.tenant,
          botId: params.botId,
          conversationId: params.conversationId,
          now,
        },
        journal: {
          tenant_id: params.tenant,
          owner_type: "chat",
          owner_id: claimed.request_id,
          owner_attempt_id: attemptId,
          purpose: "chat",
          call_index: 1,
          actor_type: actorType,
          actor_id: params.botId,
          bot_id: params.botId,
          effective_bot_digest: bot.effective_bot_digest,
          resolved_model_digest: model.resolved_model_digest,
          project_config_digest: model.project_config_digest,
          role_execution_context_digest: roleExecutionContextDigest,
          policy_digest: policyDigest,
          route_fingerprint: routeFingerprint,
          source_scope_json: JSON.stringify(sourceScope),
          write_target_json: writeTargetJson,
          conversation_id: params.conversationId,
          request_id: claimed.request_id,
          provider: model.provider,
          model: model.model,
          thinking: model.thinking,
          max_tokens: model.max_tokens ?? null,
          model_source: model.model_source,
          fence_token: claimed.fence_token,
          provider_idempotency_key: providerIdempotencyKey,
          started_at: now,
        },
      });
      if (!journalStart.ok) {
        // owner CAS 失敗：零 provider 呼叫
        const latest = getBotChatRequestById(catalogDb.db, claimed.request_id);
        if (journalStart.reason === "conversation_not_open") {
          const convNow = getBotConversation(catalogDb.db, {
            tenantId: params.tenant,
            botId: params.botId,
            conversationId: params.conversationId,
          });
          const convErr =
            conversationClosedError(convNow?.status) ??
            new BotChatHttpError(409, "CONVERSATION_NOT_OPEN", "conversation 已不是 open 狀態。");
          failBotChatRequest(catalogDb.db, {
            requestId: claimed.request_id,
            fenceToken: claimed.fence_token,
            errorCode: convErr.code,
            now: new Date().toISOString(),
          });
          throw convErr;
        }
        throw errorForRequestState(latest);
      }
      journalId = journalStart.journalId;
      // 真正 provider boundary 前再驗一次 owner status/fence/lease/conversation
      const preFence = assertChatAttemptFence(catalogDb.db, {
        requestId: claimed.request_id,
        fenceToken: claimed.fence_token,
        attemptId,
        tenantId: params.tenant,
        botId: params.botId,
        conversationId: params.conversationId,
        now: new Date().toISOString(),
      });
      if (!preFence.ok) {
        markBotCallJournalFailedNoCost(catalogDb.db, {
          journalId,
          errorCode: "FENCE_LOST",
          now: new Date().toISOString(),
        });
        const latest = getBotChatRequestById(catalogDb.db, claimed.request_id);
        throw errorForRequestState(latest);
      }
      try {
        const result = await params.responder({
          tenant: params.tenant,
          bot_id: params.botId,
          purpose: "chat",
          conversation_id: params.conversationId,
          request_id: claimed.request_id,
          message: params.message,
          history,
          model,
          scope: {
            scope_kind: conversation.scope_kind,
            brand_id: conversation.brand_id,
            campaign_id: conversation.campaign_id,
            ...(canonicalWriteTarget ? { write_target: canonicalWriteTarget } : {}),
            ...scopeInputs,
          },
        });
        responderMode = result.responder_mode ?? "model";
        responseText = result.text;
        toolMessages = Array.isArray(result.tool_messages) ? result.tool_messages : [];
        usage = result.usage ?? undefined;
        modelCalled = responderMode === "model";
      } catch (error) {
        // provider 可能已執行且結果未知：needs_reconcile、零自動重試；journal 保持 started 供 reconcile 掃描。
        markBotChatRequestNeedsReconcile(catalogDb.db, {
          requestId: claimed.request_id,
          errorCode: "CHAT_RESPONDER_FAILED",
          now: new Date().toISOString(),
        });
        throw new BotChatHttpError(
          409,
          "CHAT_REQUEST_NEEDS_RECONCILE",
          `模型 responder 失敗，request 已標記 needs_reconcile（不自動重試）：${error instanceof Error ? error.message : String(error)}`,
        );
      }
    } else {
      responderMode = "offline_rules";
      responseText = "Phase 1 尚未接入模型 responder；未呼叫模型，僅提供離線規則回覆。";
    }

    const costKnown =
      typeof usage?.estimated_usd === "number" && Number.isFinite(usage.estimated_usd);
    const inputTokens = usage?.input_tokens ?? null;
    const cachedTokens = usage?.cached_tokens ?? null;
    const outputTokens = usage?.output_tokens ?? null;
    const mediaUnits = usage?.media_units ?? null;

    const usageEntry = modelCalled
      ? {
          timestamp: now,
          campaign_id: conversation.campaign_id,
          task_id: null,
          role_id: roleIdProjectionForBot(bot),
          provider: model.provider,
          model: model.model,
          input_tokens: inputTokens ?? 0,
          cached_tokens: cachedTokens ?? 0,
          output_tokens: outputTokens ?? 0,
          media_units: mediaUnits ?? 0,
          estimated_usd: costKnown ? (usage!.estimated_usd as number) : null,
          actor_type: actorType,
          actor_id: params.botId,
          bot_id: params.botId,
          bot_revision: bot.bot_revision,
          effective_bot_digest: bot.effective_bot_digest,
          resolved_model_digest: model.resolved_model_digest,
          project_config_digest: model.project_config_digest,
          role_execution_context_digest: roleExecutionContextDigest,
          policy_digest: policyDigest,
          purpose: "chat",
          model_source: model.model_source,
          conversation_id: params.conversationId,
          request_id: claimed.request_id,
          attempt_id: attemptId,
          call_index: 1,
          cost_unknown: !costKnown,
        }
      : null;
    const journalFinish = journalId
      ? modelCalled
        ? {
            journalId,
            status: "finished" as const,
            inputTokens,
            cachedTokens,
            outputTokens,
            mediaUnits,
            estimatedUsd: costKnown ? (usage!.estimated_usd as number) : null,
            costKnown,
            providerIdempotencyKey,
            finishedAt: now,
          }
        : {
            journalId,
            status: "failed" as const,
            errorCode: "OFFLINE_RULES",
            costKnown: false,
            finishedAt: now,
          }
      : undefined;

    const settleAfterPostProviderFailure = (error: unknown): never => {
      const errorCode =
        error instanceof BotContentGuardError ? "UNSAFE_TOOL_CONTENT" : "CHAT_POSTPROCESS_FAILED";
      let settleResult: ReturnType<typeof settleStaleChatAttemptWithCost> | null = null;
      let settleThrow: string | null = null;
      try {
        settleResult = settleStaleChatAttemptWithCost(
          catalogDb.db,
          {
            requestId: claimed.request_id,
            fenceToken: claimed.fence_token,
            errorCode,
            now: new Date().toISOString(),
            journal: journalId
              ? (journalFinish ?? {
                  journalId,
                  status: modelCalled ? "finished" : "failed",
                  inputTokens,
                  cachedTokens,
                  outputTokens,
                  mediaUnits,
                  estimatedUsd: costKnown ? (usage?.estimated_usd as number) : null,
                  costKnown,
                  providerIdempotencyKey,
                  finishedAt: now,
                })
              : null,
            usage: usageEntry,
          },
          (entryInput) => catalogDb.recordUsage(entryInput),
        );
      } catch (settleError) {
        settleThrow = settleError instanceof Error ? settleError.message : String(settleError);
      }
      const complete = Boolean(settleResult?.complete && settleResult?.costSaved);
      if (!complete) {
        const failures = settleResult?.failures ?? [];
        const detailFailures = settleThrow ? [...failures, "settlement_throw"] : failures;
        try {
          insertBotAuditLog(catalogDb.db, {
            tenant_id: params.tenant,
            bot_id: params.botId,
            effective_bot_digest: bot.effective_bot_digest,
            resolved_model_digest: model.resolved_model_digest,
            project_config_digest: model.project_config_digest,
            role_execution_context_digest: roleExecutionContextDigest,
            policy_digest: policyDigest,
            actor_type: actorType,
            actor_id: params.botId,
            action: "settlement_incomplete",
            scope_key: scopeKey,
            route_fingerprint: routeFingerprint,
            decision: "deny",
            reason_code: "CHAT_SETTLEMENT_INCOMPLETE",
            detail_json: JSON.stringify({
              request_id: claimed.request_id,
              conversation_id: params.conversationId,
              error_code: errorCode,
              failures: detailFailures,
              owner_status: settleResult?.ownerStatus ?? null,
            }),
          });
        } catch {
          // audit best-effort；回應仍明確告知結算未完成。
        }
        throw new BotChatHttpError(
          409,
          "CHAT_REQUEST_NEEDS_RECONCILE",
          `模型已回傳但結果無法提交（${errorCode}）；結算未完成：成本保存狀態未知／失敗，需立即人工對帳（${detailFailures.join(",") || "unknown"}）；不自動重試。`,
        );
      }
      throw new BotChatHttpError(
        409,
        "CHAT_REQUEST_NEEDS_RECONCILE",
        `模型已回傳但結果無法提交（${errorCode}）；成本已保存、request 已標記 needs_reconcile（不自動重試）：${error instanceof Error ? error.message : String(error)}`,
      );
    };

    let committedResult: ReturnType<typeof commitBotChatCompletion>;
    try {
      const toolInserts: BotMessageInsert[] = toolMessages.map((tool, index) => {
        assertSafeBotToolContent(tool.content_text ?? null, tool.content_json ?? null);
        return {
          ...baseMessageFields,
          request_id: claimed!.request_id,
          message_seq: index + 1,
          role: "tool",
          content_text: tool.content_text ?? null,
          content_json: tool.content_json ? JSON.stringify(tool.content_json) : null,
          input_tokens: null,
          cached_tokens: null,
          output_tokens: null,
          estimated_usd: null,
          cost_unknown: false,
          created_at: now,
        };
      });

      const assistantMessage: BotMessageInsert = {
        ...baseMessageFields,
        request_id: claimed.request_id,
        message_seq: toolInserts.length + 1,
        role: "assistant",
        content_text: responseText,
        content_json: null,
        input_tokens: modelCalled ? inputTokens : null,
        cached_tokens: modelCalled ? cachedTokens : null,
        output_tokens: modelCalled ? outputTokens : null,
        estimated_usd: modelCalled && costKnown ? (usage!.estimated_usd as number) : null,
        cost_unknown: modelCalled ? !costKnown : false,
        created_at: now,
      };

      committedResult = commitBotChatCompletion(
        catalogDb.db,
        {
          requestId: claimed.request_id,
          fenceToken: claimed.fence_token,
          now: new Date().toISOString(),
          responseJson: ({ assistantMessage: savedAssistant, extraMessages }) =>
            JSON.stringify({
              ok: true,
              bot_id: params.botId,
              conversation_id: params.conversationId,
              request_id: claimed.request_id,
              status: "completed",
              responder_mode: responderMode,
              message: {
                message_id: savedAssistant.message_id,
                role: "assistant",
                content_text: savedAssistant.content_text,
                seq: savedAssistant.seq,
                message_seq: savedAssistant.message_seq,
                created_at: savedAssistant.created_at,
                effective_bot_digest: savedAssistant.effective_bot_digest,
                resolved_model_digest: savedAssistant.resolved_model_digest,
                project_config_digest: savedAssistant.project_config_digest,
                role_execution_context_digest: savedAssistant.role_execution_context_digest,
                policy_digest: savedAssistant.policy_digest,
                route_fingerprint: savedAssistant.route_fingerprint,
                model_source: savedAssistant.model_source,
                estimated_usd: savedAssistant.estimated_usd,
                cost_unknown: savedAssistant.cost_unknown,
              },
              tool_messages: extraMessages.map((row) => ({
                message_id: row.message_id,
                seq: row.seq,
                message_seq: row.message_seq,
                content_text: row.content_text,
                content_json: row.content_json ? JSON.parse(row.content_json) : null,
              })),
              model: {
                provider: model.provider,
                model: model.model,
                thinking: model.thinking,
                ...(model.max_tokens !== undefined ? { max_tokens: model.max_tokens } : {}),
                model_source: model.model_source,
                source_ref: model.source_ref,
                resolved_model_digest: model.resolved_model_digest,
                project_config_digest: model.project_config_digest,
                effective_bot_digest: bot.effective_bot_digest,
                credential_ready: model.credential_ready,
              },
              usage: modelCalled
                ? {
                    input_tokens: inputTokens ?? 0,
                    cached_tokens: cachedTokens ?? 0,
                    output_tokens: outputTokens ?? 0,
                    estimated_usd: costKnown ? (usage!.estimated_usd as number) : null,
                    cost_unknown: !costKnown,
                  }
                : null,
            }),
          beforeAssistantMessages: toolInserts.length > 0 ? toolInserts : undefined,
          assistantMessage,
          journal: journalFinish,
          usage: usageEntry,
        },
        (entryInput) => catalogDb.recordUsage(entryInput),
      );
    } catch (error) {
      if (error instanceof BotChatHttpError) throw error;
      return settleAfterPostProviderFailure(error);
    }

    if (!committedResult.committed) {
      const reason = committedResult.reason ?? "fence_or_owner";
      const errorCode =
        reason === "conversation_not_open" ? "CONVERSATION_NOT_OPEN" : "CHAT_COMMIT_FENCE_LOST";
      let settleResult: ReturnType<typeof settleStaleChatAttemptWithCost> | null = null;
      let settleThrow: string | null = null;
      try {
        settleResult = settleStaleChatAttemptWithCost(
          catalogDb.db,
          {
            requestId: claimed.request_id,
            fenceToken: claimed.fence_token,
            errorCode,
            now: new Date().toISOString(),
            journal: journalFinish ?? null,
            usage: usageEntry,
          },
          (entryInput) => catalogDb.recordUsage(entryInput),
        );
      } catch (settleError) {
        settleThrow = settleError instanceof Error ? settleError.message : String(settleError);
      }
      const complete = Boolean(settleResult?.complete && settleResult?.costSaved);
      if (!complete) {
        const failures = settleResult?.failures ?? [];
        const detailFailures = settleThrow ? [...failures, "settlement_throw"] : failures;
        try {
          insertBotAuditLog(catalogDb.db, {
            tenant_id: params.tenant,
            bot_id: params.botId,
            effective_bot_digest: bot.effective_bot_digest,
            resolved_model_digest: model.resolved_model_digest,
            project_config_digest: model.project_config_digest,
            role_execution_context_digest: roleExecutionContextDigest,
            policy_digest: policyDigest,
            actor_type: actorType,
            actor_id: params.botId,
            action: "settlement_incomplete",
            scope_key: scopeKey,
            route_fingerprint: routeFingerprint,
            decision: "deny",
            reason_code: "CHAT_SETTLEMENT_INCOMPLETE",
            detail_json: JSON.stringify({
              request_id: claimed.request_id,
              conversation_id: params.conversationId,
              error_code: errorCode,
              failures: detailFailures,
              owner_status: settleResult?.ownerStatus ?? null,
            }),
          });
        } catch {
          // audit best-effort。
        }
        throw new BotChatHttpError(
          409,
          "CHAT_REQUEST_NEEDS_RECONCILE",
          `provider 已回傳但 commit 失敗（${errorCode}）；結算未完成：成本保存狀態未知／失敗，需立即人工對帳（${detailFailures.join(",") || "unknown"}）；不自動重試。`,
        );
      }
      if (reason === "conversation_not_open") {
        throw new BotChatHttpError(
          409,
          "CHAT_REQUEST_NEEDS_RECONCILE",
          "provider 已回傳但 conversation 已不是 open（成本已保存、request 標記 needs_reconcile）。",
        );
      }
      const latest = getBotChatRequestById(catalogDb.db, claimed.request_id);
      throw errorForRequestState(latest);
    }

    try {
      insertBotAuditLog(catalogDb.db, {
        tenant_id: params.tenant,
        bot_id: params.botId,
        effective_bot_digest: bot.effective_bot_digest,
        resolved_model_digest: model.resolved_model_digest,
        project_config_digest: model.project_config_digest,
        role_execution_context_digest: roleExecutionContextDigest,
        policy_digest: policyDigest,
        actor_type: actorType,
        actor_id: params.botId,
        action: "chat_completed",
        scope_key: scopeKey,
        route_fingerprint: routeFingerprint,
        decision: "allow",
        detail_json: JSON.stringify({
          request_id: claimed.request_id,
          conversation_id: params.conversationId,
          responder_mode: responderMode,
          cost_unknown: modelCalled ? !costKnown : null,
        }),
      });
    } catch {
      // audit 為 best-effort；durable commit 已完成，不得因 audit 失敗回傳錯誤。
    }
    return { status: 200, body: JSON.parse(committedResult.responseJson ?? "{}") as Record<string, unknown> };
  } finally {
    catalogDb.close();
  }
}

/** server startup / 維運：掃描所有 tenant 的過期 pending/lease 與 journal↔usage 對帳。 */
export function sweepTenantBotChatState(
  tenantsRoot: string,
  now = new Date().toISOString(),
): { tenants: string[]; flagged: string[] } {
  const tenants: string[] = [];
  const flagged: string[] = [];
  let names: string[] = [];
  try {
    names = fs
      .readdirSync(tenantsRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
      .map((entry) => entry.name);
  } catch {
    return { tenants, flagged };
  }
  for (const tenant of names) {
    const tenantDir = path.join(tenantsRoot, tenant);
    const dbFile = path.join(tenantDir, "assets", "catalog.db");
    if (!fs.existsSync(dbFile)) continue;
    try {
      const db = CatalogDb.open(tenantDir);
      try {
        const summary = reconcileBotChatState(db.db, now);
        tenants.push(tenant);
        flagged.push(...summary.flagged_requests);
      } finally {
        db.close();
      }
    } catch {
      // 個別 tenant DB 失敗不阻擋 server 啟動；下次入口或維運重跑。
    }
  }
  return { tenants, flagged: [...new Set(flagged)] };
}

/** 建立 conversation 的 scope 驗證（routes 用）。 */
export function validateNewConversationScope(params: {
  scope_kind: unknown;
  brand_id?: unknown;
  campaign_id?: unknown;
  tenantsRoot: string;
  tenant: string;
}): {
  scopeKind: "tenant" | "brand" | "campaign";
  brandId: string | null;
  campaignId: string | null;
} {
  const scopeKind = params.scope_kind;
  if (scopeKind !== "tenant" && scopeKind !== "brand" && scopeKind !== "campaign") {
    throw new BotChatHttpError(400, "INVALID_BODY", "scope_kind 必須是 tenant | brand | campaign");
  }
  const brandId = normStr(params.brand_id);
  const campaignId = normStr(params.campaign_id);
  const tenantDir = path.join(params.tenantsRoot, params.tenant);
  if (scopeKind === "tenant") {
    if (brandId || campaignId) {
      throw new BotChatHttpError(
        400,
        "INVALID_BODY",
        "scope_kind=tenant 不可指定 brand_id 或 campaign_id（tenant scope 不是 wildcard）。",
      );
    }
    return { scopeKind, brandId: null, campaignId: null };
  }
  if (!brandId) {
    throw new BotChatHttpError(400, "INVALID_BODY", "scope_kind=brand/campaign 必須指定 brand_id");
  }
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(brandId) || brandId.includes("..")) {
    throw new BotChatHttpError(400, "INVALID_BODY", "brand_id 不合法");
  }
  const brandDir = path.join(tenantDir, "brands", brandId);
  if (!fs.existsSync(path.join(brandDir, "brand.yaml"))) {
    throw new BotChatHttpError(404, "NOT_FOUND", `找不到品牌：${params.tenant}/${brandId}`);
  }
  if (scopeKind === "brand") {
    if (campaignId) {
      throw new BotChatHttpError(400, "INVALID_BODY", "scope_kind=brand 不可指定 campaign_id");
    }
    return { scopeKind, brandId, campaignId: null };
  }
  if (!campaignId) {
    throw new BotChatHttpError(400, "INVALID_BODY", "scope_kind=campaign 必須指定 campaign_id");
  }
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(campaignId) || campaignId.includes("..")) {
    throw new BotChatHttpError(400, "INVALID_BODY", "campaign_id 不合法");
  }
  const campaignDir = path.join(tenantDir, "campaigns", brandId, campaignId);
  if (!fs.existsSync(path.join(campaignDir, "campaign_state.json"))) {
    throw new BotChatHttpError(
      404,
      "NOT_FOUND",
      `找不到專案（campaign）：${params.tenant}/${brandId}/${campaignId}`,
    );
  }
  return { scopeKind, brandId, campaignId };
}


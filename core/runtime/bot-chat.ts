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
  appendChatUserMessageWithFence,
  claimBotChatRequest,
  commitBotChatCompletion,
  getBotChatRequestByKey,
  getBotConversation,
  insertBotAuditLog,
  insertBotCallJournal,
  insertBotChatRequest,
  listBotMessages,
  markBotChatRequestNeedsReconcile,
  getBotChatRequestById,
  type BotChatRequestRow,
  type BotConversationRow,
  type BotMessageInsert,
  type BotMessageRow,
} from "../db/bot-db";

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
  writeTarget?: Record<string, unknown> | null;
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
    const conversation = getBotConversation(catalogDb.db, {
      tenantId: params.tenant,
      botId: params.botId,
      conversationId: params.conversationId,
    });
    if (!conversation) {
      throw new BotChatHttpError(404, "CONVERSATION_NOT_FOUND", "找不到 conversation");
    }
    if (conversation.status === "archived") {
      throw new BotChatHttpError(409, "CONVERSATION_ARCHIVED", "此 conversation 已封存（唯讀），不可再送訊息。");
    }
    if (conversation.status === "deleted") {
      throw new BotChatHttpError(409, "CONVERSATION_DELETED", "此 conversation 已刪除，不可再送訊息。");
    }
    const turnScope = assertTurnScopeWithinConversation(conversation, params.turnScope);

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
    };
    const writeTargetJson = params.turnScope?.writeTarget
      ? JSON.stringify(params.turnScope.writeTarget)
      : null;

    const roleExecutionContextDigest = computeRoleExecutionContextDigest({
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
    const policyDigest = computePolicyDigest({
      registryDir: params.registryDir,
      tenantDir,
      brand: turnScope.brand,
    });
    const routeFingerprint = sha256Text(
      canonicalJson({
        digest_version: "bot-chat-route-v1",
        bot_id: params.botId,
        effective_bot_digest: bot.effective_bot_digest,
        resolved_model_digest: model.resolved_model_digest,
        project_config_digest: model.project_config_digest,
        role_execution_context_digest: roleExecutionContextDigest,
        policy_digest: policyDigest,
        scope_key: scopeKey,
      }),
    );
    const idempotencyDigest = sha256Text(
      canonicalJson({
        digest_version: "idem-v1",
        tenant: params.tenant,
        kind: "chat",
        bot_id: params.botId,
        conversation_id: params.conversationId,
        message: params.message,
        scope_inputs: scopeInputs,
        purpose: "chat",
      }),
    );
    const executionBindingDigest = sha256Text(
      canonicalJson({
        digest_version: "chat-exec-binding-v1",
        effective_bot_digest: bot.effective_bot_digest,
        resolved_model_digest: model.resolved_model_digest,
        project_config_digest: model.project_config_digest,
        role_execution_context_digest: roleExecutionContextDigest,
        policy_digest: policyDigest,
        route_fingerprint: routeFingerprint,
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
    if (request) {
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
      // pending：目前 execution binding 必須相同才可 claim（不得偷用新模型）
      if (request.status === "pending") {
        if (request.execution_binding_digest !== executionBindingDigest) {
          throw new BotChatHttpError(
            409,
            "CHAT_EXECUTION_BINDING_CHANGED",
            "同 idempotency_key 的 pending request 執行綁定已改變（bot/route/model）；請使用新的 key。",
          );
        }
      }
    } else {
      const expiresAt = new Date(new Date(now).getTime() + 60 * 60 * 1000).toISOString();
      request = insertBotChatRequest(catalogDb.db, {
        tenant_id: params.tenant,
        conversation_id: params.conversationId,
        bot_id: params.botId,
        idempotency_key: params.idempotencyKey,
        idempotency_digest: idempotencyDigest,
        execution_binding_digest: executionBindingDigest,
        expires_at: expiresAt,
        created_at: now,
      });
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
    });
    if (!claimed) {
      const latest = getBotChatRequestById(catalogDb.db, request.request_id);
      if (latest?.status === "needs_reconcile") {
        throw new BotChatHttpError(409, "CHAT_REQUEST_NEEDS_RECONCILE", "此 chat request 需要人工對帳。");
      }
      throw new BotChatHttpError(409, "CHAT_REQUEST_IN_PROGRESS", "此 chat request 已被其他 attempt 取得。");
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

    // 寫 user message（同交易 fence 條件）
    const userMessage = appendChatUserMessageWithFence(catalogDb.db, {
      requestId: claimed.request_id,
      fenceToken: claimed.fence_token,
      conversationId: params.conversationId,
      message: {
        ...baseMessageFields,
        content_text: params.message,
        content_json: null,
        created_at: now,
      },
    });
    if (!userMessage) {
      throw new BotChatHttpError(
        409,
        "CHAT_REQUEST_IN_PROGRESS",
        "chat request 的 fence_token 已失效（舊 attempt 不可繼續）。",
      );
    }

    let responderMode: "model" | "offline_rules" = "offline_rules";
    let responseText = "";
    let toolMessages: Array<{ content_text?: string | null; content_json?: Record<string, unknown> | null }> = [];
    let usage: BotChatResponderUsage | undefined;
    let modelCalled = false;
    let journalId: string | null = null;
    let providerIdempotencyKey: string | null = null;

    if (!model.credential_ready) {
      responderMode = "offline_rules";
      responseText = `模型 ${model.provider}/${model.model} 的憑證尚未就緒（credential_ready=false）；未呼叫模型，僅提供離線規則回覆。`;
    } else if (params.responder) {
      providerIdempotencyKey = sha256Text(`${params.tenant}|chat|${claimed.request_id}|chat`);
      journalId = insertBotCallJournal(catalogDb.db, {
        tenant_id: params.tenant,
        owner_type: "chat",
        owner_id: claimed.request_id,
        owner_attempt_id: attemptId,
        purpose: "chat",
        call_index: 1,
        actor_type: "bot",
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
      });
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
            ...scopeInputs,
          },
        });
        responderMode = result.responder_mode ?? "model";
        responseText = result.text;
        toolMessages = Array.isArray(result.tool_messages) ? result.tool_messages : [];
        usage = result.usage ?? undefined;
        modelCalled = responderMode === "model";
      } catch (error) {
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

    // 若 responder 回報 offline_rules，先前寫入的 journal started 不應被視為模型呼叫：
    // 標為 failed 且 usage 不寫（零成本）。只有 model 模式才寫 journal finished + usage。
    const costKnown =
      typeof usage?.estimated_usd === "number" && Number.isFinite(usage.estimated_usd);
    const inputTokens = usage?.input_tokens ?? null;
    const cachedTokens = usage?.cached_tokens ?? null;
    const outputTokens = usage?.output_tokens ?? null;
    const mediaUnits = usage?.media_units ?? null;

    const toolInserts: BotMessageInsert[] = toolMessages.map((tool, index) => ({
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
    }));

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
          actor_type: "bot",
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

    const committed = commitBotChatCompletion(
      catalogDb.db,
      {
        requestId: claimed.request_id,
        fenceToken: claimed.fence_token,
        now,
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
        journal:
          journalId && modelCalled
            ? {
                journalId,
                status: "finished",
                inputTokens,
                cachedTokens,
                outputTokens,
                mediaUnits,
                estimatedUsd: costKnown ? (usage!.estimated_usd as number) : null,
                costKnown,
                providerIdempotencyKey,
                finishedAt: now,
              }
            : journalId
              ? {
                  journalId,
                  status: "failed",
                  errorCode: "OFFLINE_RULES",
                  costKnown: false,
                  finishedAt: now,
                }
              : undefined,
        usage: usageEntry,
      },
      (entryInput) => catalogDb.recordUsage(entryInput),
    );

    if (!committed.committed) {
      throw new BotChatHttpError(
        409,
        "CHAT_REQUEST_IN_PROGRESS",
        "完成交易時 fence/status 已改變（舊 attempt 不得提交結果）。",
      );
    }
    insertBotAuditLog(catalogDb.db, {
      tenant_id: params.tenant,
      bot_id: params.botId,
      effective_bot_digest: bot.effective_bot_digest,
      resolved_model_digest: model.resolved_model_digest,
      project_config_digest: model.project_config_digest,
      role_execution_context_digest: roleExecutionContextDigest,
      policy_digest: policyDigest,
      actor_type: "bot",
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
    return { status: 200, body: JSON.parse(committed.responseJson ?? "{}") as Record<string, unknown> };
  } finally {
    catalogDb.close();
  }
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


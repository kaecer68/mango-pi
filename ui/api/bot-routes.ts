/**
 * Phase 1 Bot API（proposal §12.5；pre-cutover）：
 * - 唯讀 bot snapshot/models/capabilities/usage/revisions（derived read-only projection）。
 * - conversations CRUD + /chat（server-only history、固定 scope、durable chat request）。
 * - PUT /api/bots/:botId：role bot 模型 → 409 BOT_CUTOVER_REQUIRED；singleton → 403 BOT_NOT_OVERRIDABLE。
 * - PUT /api/bots/:botId/model：workspace-assistant 只寫舊 assistant_model 再投影；
 *   orchestrator 例外 model-only（無舊執行）。
 * - 全部 API 必須明確 tenant + bot_id；不開任何 A2A endpoint。
 */
import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import type { Context, Hono } from "hono";
import type { ProviderCenterSnapshot } from "../../shared/types";
import type { ProviderCenterOptions } from "../../core/runtime/model-catalog";
import type { BotEntry, BotModelResolution, BotModelResolutionView, BotPurposeModelsView, BotSnapshotView } from "../../shared/bot-types";
import { BOT_API_VERSION } from "../../shared/bot-types";
import { validateBotModelBinding, validateBotPurposeOverrides } from "../../shared/bot-model-binding";
import { EMPTY_PROJECT_CONFIG_DIGEST } from "../../core/runtime/bot-digest";
import {
  isModelEnabledInProviderCenter,
  resolveBotModel,
} from "../../core/runtime/bot-model";
import { findBotEntry, loadBotEntry, loadBotRegistry, BotRegistryFatalError } from "../../core/runtime/bot-registry";
import {
  ProjectionWriteError,
  writeAssistantModelWithProjection,
  writeOrchestratorModelOverride,
} from "../../core/runtime/bot-projection";
import {
  buildProviderCenterSnapshot,
  updateModelSlots,
} from "../../core/runtime/model-catalog";
import {
  BotChatHttpError,
  conversationScopeKey,
  conversationView,
  executeBotChat,
  validateNewConversationScope,
  type BotChatResponder,
} from "../../core/runtime/bot-chat";
import { CatalogDb } from "../../core/db/catalog-db";
import {
  createBotConversation,
  getBotConversation,
  getBotProposalById,
  insertBotAuditLog,
  listBotConversations,
  listBotMessages,
  listBotProposals,
  listBotRevisions,
  markBotProposalStale,
  updateBotConversationStatus,
  type BotProposalRow,
} from "../../core/db/bot-db";
import { getA2ATaskById } from "../../core/db/a2a-db";
import {
  BotProposalError,
  BotProposalNeedsReconcileError,
  applyBotProposal,
  confirmBotProposal,
  rejectBotProposal,
} from "../../core/runtime/bot-proposals";
import type { ApiDeps } from "./deps";
import {
  apiError,
  assertSafeSlug,
  isPlainObject,
  pickString,
  readExpectedSha256,
  readJsonBody,
  requireTenantDir,
} from "./utils";
import { requireBotId } from "../../core/runtime/bot-id";
import { isBotRouterEnabled, isA2AEnabled } from "../../shared/feature-flags";
import { buildA2AExtensionFromProposalRow } from "../../core/runtime/a2a-digest";
import { transitionWaitingApprovalA2ATask } from "../../core/runtime/a2a-broker";
import { validateA2ADispatchPayload } from "../../core/runtime/a2a-contracts";
import { verifyA2AArtifactReference } from "../../core/runtime/a2a-artifact-read";
import {
  assertBotStoreWriteAllowed,
  isBotCutoverActive,
  isBotCutoverStateInvalid,
  isBotCutoverWriteFrozen,
} from "../../core/runtime/bot-cutover-state";
import { BotStoreWriteError, writeTenantBotStoreModel } from "../../core/runtime/bot-store-writes";
import { withDeploymentLockAsync, ProcessLockBusyError } from "../../core/runtime/bot-cutover-lock";
import {
  buildBotAwareCapabilities,
  buildDurableDispatchExtension,
  buildDurableProposalExecutionSnapshot,
  executeDurableBotProposal,
  resolveDurableDispatchTarget,
} from "./harness-v2-routes";
import { buildHarnessBotView } from "../../core/runtime/bot-router-context";

function providerOptions(deps: ApiDeps): ProviderCenterOptions {
  return {
    ...(deps.configPath ? { configPath: deps.configPath } : {}),
    ...(deps.credentialsPath ? { credentialsPath: deps.credentialsPath } : {}),
    ...(deps.modelCatalogCachePath ? { modelCatalogCachePath: deps.modelCatalogCachePath } : {}),
    ...(deps.providerCenterEnv ? { env: deps.providerCenterEnv } : {}),
  };
}

function linkedJobIdFromProposalResult(result: BotProposalRow): string | null {
  if (!result.result_json) return null;
  try {
    const parsed = JSON.parse(result.result_json) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      const jobId = pickString(record.job_id, record.asset_job_id, record.pending_job_id);
      return jobId || null;
    }
  } catch {
    // ignore malformed result
  }
  return null;
}

function linkedWaitingApprovalFenceToken(
  db: DatabaseSync,
  tenantId: string,
  taskId: string,
): number | undefined {
  const task = getA2ATaskById(db, { taskId, tenantId });
  return task?.status === "waiting_approval" ? task.fence_token : undefined;
}

function tenantFromRequest(c: Context, body?: Record<string, unknown>): string {
  const raw = pickString(
    body?.tenant,
    body?.tenant_id,
    body?.tenantId,
    c.req.query("tenant"),
  );
  if (!raw) throw apiError(400, "缺少 tenant 參數（bot API 必須明確指定 tenant）", "INVALID_PARAM");
  return assertSafeSlug(raw, "tenant");
}

function tenantDirOf(deps: ApiDeps, tenant: string): string {
  return requireTenantDir(deps, tenant);
}

function parseConversationId(raw: string | undefined): string {
  const value = raw ?? "";
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value) || value.includes("..") || value.length > 128) {
    throw apiError(400, "conversation_id 不合法", "INVALID_PARAM");
  }
  return value;
}

function loadEntries(deps: ApiDeps, tenantDir: string): BotEntry[] {
  try {
    return loadBotRegistry({ registryDir: deps.registryDir, tenantDir });
  } catch (error) {
    if (error instanceof BotRegistryFatalError) {
      throw apiError(500, error.message, "INVALID_BOT_REGISTRY");
    }
    throw error;
  }
}

function resolutionToView(resolution: BotModelResolution): BotModelResolutionView {
  return resolution as BotModelResolutionView;
}

function unavailableView(params: {
  purpose: "chat" | "a2a_summary";
  message: string;
  detail_code?: string;
}): BotModelResolutionView {
  return {
    available: false,
    reason_code: "BOT_UNAVAILABLE",
    purpose: params.purpose,
    effective_bot_digest: "",
    project_config_digest: EMPTY_PROJECT_CONFIG_DIGEST,
    message: params.message,
    ...(params.detail_code ? { detail_code: params.detail_code } : {}),
  };
}

function computeModelsView(
  deps: ApiDeps,
  tenant: string,
  tenantDir: string,
  entry: BotEntry,
  providerSnapshot: ProviderCenterSnapshot,
): BotPurposeModelsView {
  if (!entry.available) {
    return {
      chat: unavailableView({
        purpose: "chat",
        message: entry.message,
        detail_code: entry.reason_code,
      }),
      execute: null,
      review: null,
      a2a_summary: unavailableView({
        purpose: "a2a_summary",
        message: entry.message,
        detail_code: entry.reason_code,
      }),
    };
  }
  const bot = entry.bot;
  const resolve = (purpose: "chat" | "execute" | "review" | "a2a_summary") =>
    resolutionToView(
      resolveBotModel({
        tenant,
        botId: bot.id,
        purpose,
        registryDir: deps.registryDir,
        tenantDir,
        providerOptions: providerOptions(deps),
        providerSnapshot,
      }),
    );
  return {
    chat: resolve("chat"),
    execute: bot.kind === "role" ? resolve("execute") : null,
    review: bot.kind === "role" ? resolve("review") : null,
    a2a_summary: resolve("a2a_summary"),
  };
}

function buildSnapshotView(
  deps: ApiDeps,
  tenant: string,
  tenantDir: string,
  entry: BotEntry,
  providerSnapshot: ProviderCenterSnapshot,
): BotSnapshotView {
  const models = computeModelsView(deps, tenant, tenantDir, entry, providerSnapshot);
  // Phase 2C：cutover 後 bot store 是唯一權威（不是 derived projection）。
  const projectionKind: "derived_readonly" | "bot_store" = isBotCutoverActive(deps.tenantsRoot)
    ? "bot_store"
    : "derived_readonly";
  const chat = models.chat;
  const responderConfigured = Boolean(deps.botChatResponder);
  // responder_mode 必須反映實際 chat runtime：沒有注入 responder 時 chat 會回 offline_rules。
  const responderMode: "model" | "offline_rules" =
    chat.available && chat.model.credential_ready && responderConfigured ? "model" : "offline_rules";
  if (!entry.available) {
    const kind = entry.bot_id.startsWith("role:")
      ? "role"
      : entry.bot_id === "orchestrator"
        ? "orchestrator"
        : "workspace-assistant";
    return {
      botApiVersion: BOT_API_VERSION,
      tenant,
      id: entry.bot_id,
      kind,
      role_ref: entry.bot_id.startsWith("role:") ? entry.bot_id.slice(5) : null,
      display_name: entry.bot_id,
      description: "",
      status: "disabled",
      bot_revision: 0,
      effective_bot_digest: "",
      display_digest: "",
      section_digests: {
        model_section_digest: "",
        capability_section_digest: "",
        a2a_section_digest: "",
        prompt_section_digest: "",
      },
      projection_state: entry.projection_state,
      projection: projectionKind,
      available: false,
      quarantine_reason_code: entry.reason_code,
      quarantine_message: entry.message,
      declared_capabilities: { tools: [], proposal_kinds: [] },
      profiles: [],
      prompt_modules: [],
      skills: [],
      models,
      responder_mode: "offline_rules",
      responder_configured: responderConfigured,
    };
  }
  const bot = entry.bot;
  return {
    botApiVersion: BOT_API_VERSION,
    tenant,
    id: bot.id,
    kind: bot.kind,
    role_ref: bot.role_ref,
    display_name: bot.display_name,
    description: bot.description,
    status: bot.status,
    bot_revision: bot.bot_revision,
    effective_bot_digest: bot.effective_bot_digest,
    display_digest: bot.display_digest,
    section_digests: bot.section_digests,
    projection_state: bot.projection_state,
    projection: projectionKind,
    available: true,
    declared_capabilities: bot.config.capabilities,
    profiles: bot.config.profiles,
    prompt_modules: bot.config.prompt_modules,
    skills: bot.config.skills,
    models,
    responder_mode: responderMode,
    responder_configured: responderConfigured,
  };
}

function roleIdProjectionForEntry(entry: BotEntry): string {
  if (entry.bot_id.startsWith("role:")) return entry.bot_id.slice(5);
  if (entry.bot_id === "orchestrator") return "orchestrator";
  return "workspace-assistant";
}

function snapshotForRequest(deps: ApiDeps): ProviderCenterSnapshot {
  return buildProviderCenterSnapshot(providerOptions(deps));
}

function handleBotChatError(error: unknown): never {
  if (error instanceof BotChatHttpError) {
    throw apiError(error.statusCode, error.message, error.code);
  }
  if (error instanceof BotStoreWriteError) {
    throw apiError(error.statusCode, error.message, error.code);
  }
  if (error instanceof ProjectionWriteError) {
    throw apiError(500, error.message, "PROJECTION_WRITE_FAILED");
  }
  throw error;
}

export function registerBotRoutes(app: Hono, deps: ApiDeps): void {
  // Phase 2C P1-1：cutover state 損壞 → 全部 bot API fail closed（不得選舊或新權威）。
  app.use("/api/bots/*", async (_c, next) => {
    if (isBotCutoverStateInvalid(deps.tenantsRoot)) {
      throw apiError(
        409,
        "bot authority cutover state 損壞（fail closed）；請人工修復 cutover state，不得以舊或新權威繼續。",
        "BOT_CUTOVER_STATE_INVALID",
      );
    }
    await next();
  });
  app.get("/api/bots", (c) => {
    const tenant = tenantFromRequest(c);
    const tenantDir = tenantDirOf(deps, tenant);
    const entries = loadEntries(deps, tenantDir);
    const snapshot = snapshotForRequest(deps);
    const bots = entries.map((entry) => buildSnapshotView(deps, tenant, tenantDir, entry, snapshot));
    return c.json({ ok: true, botApiVersion: BOT_API_VERSION, tenant, bots });
  });

  app.get("/api/bots/:botId", (c) => {
    let botId: string;
    try {
      botId = requireBotId(c);
    } catch (error) {
      throw apiError(400, error instanceof Error ? error.message : "bot_id 不合法", "INVALID_BOT_ID");
    }
    const tenant = tenantFromRequest(c);
    const tenantDir = tenantDirOf(deps, tenant);
    const entries = loadEntries(deps, tenantDir);
    const entry = findBotEntry(entries, botId);
    if (!entry) throw apiError(404, `找不到 bot：${botId}`, "BOT_NOT_FOUND");
    const snapshot = snapshotForRequest(deps);
    return c.json({
      ok: true,
      botApiVersion: BOT_API_VERSION,
      tenant,
      bot: buildSnapshotView(deps, tenant, tenantDir, entry, snapshot),
    });
  });

  app.get("/api/bots/:botId/capabilities", (c) => {
    let botId: string;
    try {
      botId = requireBotId(c);
    } catch (error) {
      throw apiError(400, error instanceof Error ? error.message : "bot_id 不合法", "INVALID_BOT_ID");
    }
    const tenant = tenantFromRequest(c);
    const tenantDir = tenantDirOf(deps, tenant);
    if (isBotRouterEnabled(deps)) {
      // Phase 2A（MANGO_BOT_ROUTER=1）：回 bot-aware final route（不是只 declared）。
      const result = buildBotAwareCapabilities({
        deps,
        botId,
        tenant,
        query: c.req.query() as Record<string, string | undefined>,
      });
      const declared = result.actor.bot.config.capabilities;
      const warnings = result.route.warnings.map((item) => item.message);
      if (!result.actor.chat.available) {
        warnings.unshift(
          `bot chat 模型目前不可用（${result.actor.chat.reason_code}）；final route 已依無 vision 能力收斂，實際 chat 會 fail closed。`,
        );
      }
      return c.json({
        ok: true,
        botApiVersion: BOT_API_VERSION,
        tenant,
        bot_id: botId,
        available: true,
        effective_bot_digest: result.actor.bot.effective_bot_digest,
        declared_capabilities: { tools: declared.tools, proposal_kinds: declared.proposal_kinds },
        declared_tools: declared.tools,
        declared_proposal_kinds: declared.proposal_kinds,
        source: "final_route",
        final_route: result.route,
        allowed_tools: result.route.tools,
        allowed_proposal_kinds: result.route.proposal_kinds,
        advisory_only: result.route.advisory_only,
        a2a_enabled: isA2AEnabled(deps),
        scope: {
          brand: result.scope.brand,
          campaign: result.scope.campaignId,
          stage: result.scope.stageId,
          mode: result.scope.mode,
          page: result.scope.page,
          role_id: result.scope.roleId,
          actor_type: result.scope.actorType,
        },
        bot: buildHarnessBotView(result.actor),
        internal_scope_key: result.actor.internal_scope_key,
        models: result.models,
        warnings,
      });
    }
    const entry = loadBotEntry({ registryDir: deps.registryDir, tenantDir, botId });
    if (!entry) throw apiError(404, `找不到 bot：${botId}`, "BOT_NOT_FOUND");
    const declared = entry.available
      ? entry.bot.config.capabilities
      : { tools: [], proposal_kinds: [] };
    return c.json({
      ok: true,
      botApiVersion: BOT_API_VERSION,
      tenant,
      bot_id: botId,
      available: entry.available,
      ...(entry.available ? {} : { quarantine_reason_code: entry.reason_code }),
      effective_bot_digest: entry.available ? entry.bot.effective_bot_digest : "",
      declared_capabilities: { tools: declared.tools, proposal_kinds: declared.proposal_kinds },
      declared_tools: declared.tools,
      declared_proposal_kinds: declared.proposal_kinds,
      // Phase 1 未切換 Router；final route 能力卡屬 Phase 2（不得顯示宣告能力為「現在能做」）。
      source: "declared",
      final_route: null,
      allowed_tools: null,
      allowed_proposal_kinds: null,
      advisory_only: null,
      a2a_enabled: isA2AEnabled(deps),
      scope: {
        brand: pickString(c.req.query("brand"), c.req.query("brandId")) ?? null,
        campaign: pickString(c.req.query("campaignId"), c.req.query("campaign")) ?? null,
        stage: pickString(c.req.query("stageId")) ?? null,
        mode: pickString(c.req.query("mode")) ?? null,
        page: pickString(c.req.query("page")) ?? null,
      },
      warnings: ["Phase 1 僅回傳 bot 宣告能力；final route（scope ∩ bot ∩ profile ∩ Layer2 ∩ Pi base）於 Phase 2 接入 Harness Router。"],
    });
  });

  app.get("/api/bots/:botId/usage", (c) => {
    let botId: string;
    try {
      botId = requireBotId(c);
    } catch (error) {
      throw apiError(400, error instanceof Error ? error.message : "bot_id 不合法", "INVALID_BOT_ID");
    }
    const tenant = tenantFromRequest(c);
    const tenantDir = tenantDirOf(deps, tenant);
    const entry = loadBotEntry({ registryDir: deps.registryDir, tenantDir, botId });
    if (!entry) throw apiError(404, `找不到 bot：${botId}`, "BOT_NOT_FOUND");
    const dbFile = path.join(tenantDir, "assets", "catalog.db");
    if (!fs.existsSync(dbFile)) {
      return c.json({
        ok: true,
        botApiVersion: BOT_API_VERSION,
        tenant,
        bot_id: botId,
        entries: [],
        input_tokens: 0,
        cached_tokens: 0,
        output_tokens: 0,
        media_units: 0,
        estimated_usd: 0,
        byRole: {},
        byActor: {},
        byBot: {},
        byPurpose: {},
        cost_unknown_entries: 0,
        cost_unknown: false,
      });
    }
    const db = CatalogDb.open(tenantDir);
    try {
      const summary = db.summarizeBotUsage({
        botId,
        roleIdProjection: roleIdProjectionForEntry(entry),
      });
      return c.json({
        ok: true,
        botApiVersion: BOT_API_VERSION,
        tenant,
        bot_id: botId,
        ...summary,
        estimated_usd_total: summary.estimated_usd,
        cost_unknown: summary.cost_unknown_entries > 0,
      });
    } finally {
      db.close();
    }
  });

  app.get("/api/bots/:botId/revisions", (c) => {
    let botId: string;
    try {
      botId = requireBotId(c);
    } catch (error) {
      throw apiError(400, error instanceof Error ? error.message : "bot_id 不合法", "INVALID_BOT_ID");
    }
    const tenant = tenantFromRequest(c);
    const tenantDir = tenantDirOf(deps, tenant);
    const entry = loadBotEntry({ registryDir: deps.registryDir, tenantDir, botId });
    if (!entry) throw apiError(404, `找不到 bot：${botId}`, "BOT_NOT_FOUND");
    const dbFile = path.join(tenantDir, "assets", "catalog.db");
    let revisions: Array<Record<string, unknown>> = [];
    if (fs.existsSync(dbFile)) {
      const db = CatalogDb.open(tenantDir);
      try {
        revisions = listBotRevisions(db.db, botId).map((row) => ({
          bot_id: row.bot_id,
          effective_bot_digest: row.effective_bot_digest,
          base_digest: row.base_digest,
          override_digest: row.override_digest,
          bot_revision: row.bot_revision,
          sanitized_snapshot: (() => {
            try {
              return JSON.parse(row.sanitized_snapshot_json) as Record<string, unknown>;
            } catch {
              return null;
            }
          })(),
          model_section_digest: row.model_section_digest,
          capability_section_digest: row.capability_section_digest,
          a2a_section_digest: row.a2a_section_digest,
          prompt_section_digest: row.prompt_section_digest,
          first_seen_at: row.first_seen_at,
        }));
      } finally {
        db.close();
      }
    }
    return c.json({
      ok: true,
      botApiVersion: BOT_API_VERSION,
      tenant,
      bot_id: botId,
      revisions,
      current: entry.available
        ? {
            bot_revision: entry.bot.bot_revision,
            effective_bot_digest: entry.bot.effective_bot_digest,
            display_digest: entry.bot.display_digest,
            base_digest: entry.bot.base_digest,
            override_digest: entry.bot.override_digest,
            section_digests: entry.bot.section_digests,
            projection_state: entry.bot.projection_state,
          }
        : {
            available: false,
            quarantine_reason_code: entry.reason_code,
            projection_state: entry.projection_state,
          },
    });
  });

  // ── conversations ──────────────────────────────────────────────────────

  app.get("/api/bots/:botId/conversations", (c) => {
    let botId: string;
    try {
      botId = requireBotId(c);
    } catch (error) {
      throw apiError(400, error instanceof Error ? error.message : "bot_id 不合法", "INVALID_BOT_ID");
    }
    const tenant = tenantFromRequest(c);
    const tenantDir = tenantDirOf(deps, tenant);
    const entry = loadBotEntry({ registryDir: deps.registryDir, tenantDir, botId });
    if (!entry) throw apiError(404, `找不到 bot：${botId}`, "BOT_NOT_FOUND");
    const statusRaw = pickString(c.req.query("status"));
    if (statusRaw && !["open", "archived", "deleted"].includes(statusRaw)) {
      throw apiError(400, "status 不合法", "INVALID_PARAM");
    }
    const includeDeleted = c.req.query("includeDeleted") === "1" || c.req.query("include_deleted") === "1";
    const dbFile = path.join(tenantDir, "assets", "catalog.db");
    if (!fs.existsSync(dbFile)) {
      return c.json({ ok: true, botApiVersion: BOT_API_VERSION, tenant, bot_id: botId, conversations: [] });
    }
    const db = CatalogDb.open(tenantDir);
    try {
      const rows = listBotConversations(db.db, {
        tenantId: tenant,
        botId,
        includeDeleted,
        ...(statusRaw ? { status: statusRaw as "open" | "archived" | "deleted" } : {}),
      });
      return c.json({
        ok: true,
        botApiVersion: BOT_API_VERSION,
        tenant,
        bot_id: botId,
        conversations: rows.map(conversationView),
      });
    } finally {
      db.close();
    }
  });

  app.post("/api/bots/:botId/conversations", async (c) => {
    let botId: string;
    try {
      botId = requireBotId(c);
    } catch (error) {
      throw apiError(400, error instanceof Error ? error.message : "bot_id 不合法", "INVALID_BOT_ID");
    }
    const body = await readJsonBody(c);
    const tenant = tenantFromRequest(c, body);
    const tenantDir = tenantDirOf(deps, tenant);
    const entry = loadBotEntry({ registryDir: deps.registryDir, tenantDir, botId });
    if (!entry) throw apiError(404, `找不到 bot：${botId}`, "BOT_NOT_FOUND");
    if (!entry.available) {
      throw apiError(409, `bot 目前不可用：${entry.message}`, "BOT_UNAVAILABLE");
    }
    if (entry.bot.status !== "active") {
      throw apiError(409, `bot 狀態為 ${entry.bot.status}，不可建立對話`, "BOT_UNAVAILABLE");
    }
    let scope: ReturnType<typeof validateNewConversationScope>;
    try {
      scope = validateNewConversationScope({
        scope_kind: body.scope_kind ?? body.scopeKind,
        brand_id: body.brand_id ?? body.brand ?? body.brandId,
        campaign_id: body.campaign_id ?? body.campaign ?? body.campaignId,
        tenantsRoot: deps.tenantsRoot,
        tenant,
      });
    } catch (error) {
      if (error instanceof BotChatHttpError) {
        throw apiError(error.statusCode, error.message, error.code);
      }
      throw error;
    }
    const title = pickString(body.title);
    if (title && title.length > 200) throw apiError(400, "title 過長", "INVALID_BODY");
    const db = CatalogDb.open(tenantDir);
    try {
      const row = createBotConversation(db.db, {
        tenant_id: tenant,
        bot_id: botId,
        bot_revision: entry.bot.bot_revision,
        effective_bot_digest: entry.bot.effective_bot_digest,
        scope_kind: scope.scopeKind,
        brand_id: scope.brandId,
        campaign_id: scope.campaignId,
        created_scope_key: conversationScopeKey({
          tenant,
          botId,
          scopeKind: scope.scopeKind,
          brandId: scope.brandId,
          campaignId: scope.campaignId,
        }),
        title: title ?? null,
      });
      insertBotAuditLog(db.db, {
        tenant_id: tenant,
        bot_id: botId,
        effective_bot_digest: entry.bot.effective_bot_digest,
        actor_type: "user",
        action: "conversation_created",
        scope_key: row.created_scope_key,
        decision: "allow",
        detail_json: JSON.stringify({ conversation_id: row.conversation_id, scope_kind: row.scope_kind }),
      });
      return c.json({ ok: true, botApiVersion: BOT_API_VERSION, conversation: conversationView(row) });
    } finally {
      db.close();
    }
  });

  app.get("/api/bots/:botId/conversations/:conversationId/messages", (c) => {
    let botId: string;
    try {
      botId = requireBotId(c);
    } catch (error) {
      throw apiError(400, error instanceof Error ? error.message : "bot_id 不合法", "INVALID_BOT_ID");
    }
    const tenant = tenantFromRequest(c);
    const tenantDir = tenantDirOf(deps, tenant);
    const conversationId = parseConversationId(c.req.param("conversationId"));
    const dbFile = path.join(tenantDir, "assets", "catalog.db");
    if (!fs.existsSync(dbFile)) throw apiError(404, "找不到 conversation", "CONVERSATION_NOT_FOUND");
    const limitRaw = Number(c.req.query("limit") ?? 50);
    const limit = Number.isFinite(limitRaw) ? Math.trunc(limitRaw) : 50;
    const beforeRaw = c.req.query("beforeSeq");
    const beforeSeq = beforeRaw !== undefined && beforeRaw !== "" ? Number(beforeRaw) : undefined;
    if (beforeSeq !== undefined && !Number.isFinite(beforeSeq)) {
      throw apiError(400, "beforeSeq 不合法", "INVALID_PARAM");
    }
    const db = CatalogDb.open(tenantDir);
    try {
      const conversation = getBotConversation(db.db, { tenantId: tenant, botId, conversationId });
      if (!conversation) throw apiError(404, "找不到 conversation", "CONVERSATION_NOT_FOUND");
      const messages = listBotMessages(db.db, {
        conversationId,
        limit,
        ...(beforeSeq !== undefined ? { beforeSeq } : {}),
      }).map((row) => ({
        message_id: row.message_id,
        conversation_id: row.conversation_id,
        request_id: row.request_id,
        seq: row.seq,
        message_seq: row.message_seq,
        role: row.role,
        content_text: row.content_text,
        content_json: row.content_json ? (() => {
          try {
            return JSON.parse(row.content_json);
          } catch {
            return null;
          }
        })() : null,
        scope_key: row.scope_key,
        source_scope_json: row.source_scope_json,
        write_target_json: row.write_target_json,
        route_fingerprint: row.route_fingerprint,
        role_execution_context_digest: row.role_execution_context_digest,
        policy_digest: row.policy_digest,
        effective_bot_digest: row.effective_bot_digest,
        resolved_model_digest: row.resolved_model_digest,
        project_config_digest: row.project_config_digest,
        model_provider: row.model_provider,
        model_id: row.model_id,
        model_purpose: row.model_purpose,
        model_source: row.model_source,
        idempotency_digest: row.idempotency_digest,
        execution_binding_digest: row.execution_binding_digest,
        input_tokens: row.input_tokens,
        cached_tokens: row.cached_tokens,
        output_tokens: row.output_tokens,
        estimated_usd: row.estimated_usd,
        cost_unknown: row.cost_unknown,
        created_at: row.created_at,
      }));
      return c.json({
        ok: true,
        botApiVersion: BOT_API_VERSION,
        conversation_id: conversationId,
        status: conversation.status,
        messages,
      });
    } finally {
      db.close();
    }
  });

  app.patch("/api/bots/:botId/conversations/:conversationId", async (c) => {
    let botId: string;
    try {
      botId = requireBotId(c);
    } catch (error) {
      throw apiError(400, error instanceof Error ? error.message : "bot_id 不合法", "INVALID_BOT_ID");
    }
    const body = await readJsonBody(c);
    const tenant = tenantFromRequest(c, body);
    const tenantDir = tenantDirOf(deps, tenant);
    const conversationId = parseConversationId(c.req.param("conversationId"));
    const immutableFields = [
      "scope_kind",
      "scopeKind",
      "brand_id",
      "brandId",
      "brand",
      "campaign_id",
      "campaignId",
      "campaign",
      "bot_id",
      "botId",
      "created_scope_key",
    ];
    if (immutableFields.some((key) => body[key] !== undefined)) {
      throw apiError(409, "conversation scope 欄位建立後不可修改", "CONVERSATION_SCOPE_IMMUTABLE");
    }
    const requested = pickString(body.status);
    if (!requested || !["open", "archived", "deleted"].includes(requested)) {
      throw apiError(400, "status 只能是 open | archived | deleted", "INVALID_BODY");
    }
    const db = CatalogDb.open(tenantDir);
    try {
      const conversation = getBotConversation(db.db, { tenantId: tenant, botId, conversationId });
      if (!conversation) throw apiError(404, "找不到 conversation", "CONVERSATION_NOT_FOUND");
      if (conversation.status === requested) {
        return c.json({ ok: true, botApiVersion: BOT_API_VERSION, conversation: conversationView(conversation) });
      }
      const allowed =
        (conversation.status === "open" && requested === "archived") ||
        (conversation.status === "archived" && requested === "open") ||
        ((conversation.status === "open" || conversation.status === "archived") && requested === "deleted");
      if (!allowed) {
        throw apiError(
          409,
          `conversation 狀態轉移不合法：${conversation.status} → ${requested}`,
          "CONVERSATION_STATE_INVALID",
        );
      }
      const updated = updateBotConversationStatus(db.db, {
        tenantId: tenant,
        botId,
        conversationId,
        status: requested as "open" | "archived" | "deleted",
      })!;
      insertBotAuditLog(db.db, {
        tenant_id: tenant,
        bot_id: botId,
        actor_type: "user",
        action: "conversation_status_changed",
        scope_key: updated.created_scope_key,
        decision: "allow",
        detail_json: JSON.stringify({ conversation_id: conversationId, from: conversation.status, to: requested }),
      });
      return c.json({ ok: true, botApiVersion: BOT_API_VERSION, conversation: conversationView(updated) });
    } finally {
      db.close();
    }
  });

  app.delete("/api/bots/:botId/conversations/:conversationId", async (c) => {
    let botId: string;
    try {
      botId = requireBotId(c);
    } catch (error) {
      throw apiError(400, error instanceof Error ? error.message : "bot_id 不合法", "INVALID_BOT_ID");
    }
    const tenant = tenantFromRequest(c);
    const tenantDir = tenantDirOf(deps, tenant);
    const conversationId = parseConversationId(c.req.param("conversationId"));
    const db = CatalogDb.open(tenantDir);
    try {
      const conversation = getBotConversation(db.db, { tenantId: tenant, botId, conversationId });
      if (!conversation) throw apiError(404, "找不到 conversation", "CONVERSATION_NOT_FOUND");
      if (conversation.status === "deleted") {
        return c.json({
          ok: true,
          botApiVersion: BOT_API_VERSION,
          deleted: true,
          conversation: conversationView(conversation),
        });
      }
      const updated = updateBotConversationStatus(db.db, {
        tenantId: tenant,
        botId,
        conversationId,
        status: "deleted",
      })!;
      insertBotAuditLog(db.db, {
        tenant_id: tenant,
        bot_id: botId,
        actor_type: "user",
        action: "conversation_deleted",
        scope_key: updated.created_scope_key,
        decision: "allow",
        detail_json: JSON.stringify({ conversation_id: conversationId }),
      });
      return c.json({
        ok: true,
        botApiVersion: BOT_API_VERSION,
        deleted: true,
        conversation: conversationView(updated),
      });
    } finally {
      db.close();
    }
  });

  // ── durable proposals（list / read / confirm / reject；apply 待 handler 接線） ──

  const proposalStatuses = new Set([
    "pending",
    "confirmed",
    "applying",
    "applied",
    "rejected",
    "expired",
    "stale",
    "needs_reconcile",
    "failed",
  ]);

  const parseProposalId = (raw: string | undefined): string => {
    const value = raw ?? "";
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value) || value.includes("..") || value.length > 160) {
      throw apiError(400, "proposal_id 不合法", "INVALID_PARAM");
    }
    return value;
  };

  const parseJsonMaybe = (raw: string | null): unknown => {
    if (raw === null || raw === "") return null;
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return null;
    }
  };

  const proposalView = (row: BotProposalRow) => ({
    proposal_id: row.proposal_id,
    tenant_id: row.tenant_id,
    bot_id: row.bot_id,
    kind: row.kind,
    status: row.status,
    scope_key: row.scope_key,
    profile_id: row.profile_id,
    profile_revision: row.profile_revision,
    target: parseJsonMaybe(row.target_json),
    payload: parseJsonMaybe(row.payload_json),
    confirmation: parseJsonMaybe(row.confirmation_json),
    confirmed_by: row.confirmed_by,
    confirmed_at: row.confirmed_at,
    confirmation_digest: row.confirmation_digest,
    execution_digest: row.execution_digest,
    attempt_no: row.attempt_no,
    fence_token: row.fence_token,
    result: parseJsonMaybe(row.result_json),
    error_code: row.error_code,
    created_at: row.created_at,
    updated_at: row.updated_at,
    expires_at: row.expires_at,
  });

  app.get("/api/bot-proposals", (c) => {
    const tenant = tenantFromRequest(c);
    const tenantDir = tenantDirOf(deps, tenant);
    const statusRaw = pickString(c.req.query("status"));
    if (statusRaw && !proposalStatuses.has(statusRaw)) {
      throw apiError(400, "status 不合法", "INVALID_PARAM");
    }
    const dbFile = path.join(tenantDir, "assets", "catalog.db");
    if (!fs.existsSync(dbFile)) {
      return c.json({ ok: true, botApiVersion: BOT_API_VERSION, tenant, proposals: [] });
    }
    const db = CatalogDb.open(tenantDir);
    try {
      const rows = listBotProposals(db.db, {
        tenantId: tenant,
        ...(statusRaw ? { status: statusRaw as BotProposalRow["status"] } : {}),
        limit: 100,
      });
      return c.json({
        ok: true,
        botApiVersion: BOT_API_VERSION,
        tenant,
        proposals: rows.map(proposalView),
      });
    } finally {
      db.close();
    }
  });

  app.get("/api/bots/:botId/proposals", (c) => {
    let botId: string;
    try {
      botId = requireBotId(c);
    } catch (error) {
      throw apiError(400, error instanceof Error ? error.message : "bot_id 不合法", "INVALID_BOT_ID");
    }
    const tenant = tenantFromRequest(c);
    const tenantDir = tenantDirOf(deps, tenant);
    const entry = loadBotEntry({ registryDir: deps.registryDir, tenantDir, botId });
    if (!entry) throw apiError(404, `找不到 bot：${botId}`, "BOT_NOT_FOUND");
    const statusRaw = pickString(c.req.query("status"));
    if (statusRaw && !proposalStatuses.has(statusRaw)) {
      throw apiError(400, "status 不合法", "INVALID_PARAM");
    }
    const dbFile = path.join(tenantDir, "assets", "catalog.db");
    if (!fs.existsSync(dbFile)) {
      return c.json({ ok: true, botApiVersion: BOT_API_VERSION, tenant, bot_id: botId, proposals: [] });
    }
    const db = CatalogDb.open(tenantDir);
    try {
      const rows = listBotProposals(db.db, {
        tenantId: tenant,
        botId,
        ...(statusRaw ? { status: statusRaw as BotProposalRow["status"] } : {}),
      });
      return c.json({
        ok: true,
        botApiVersion: BOT_API_VERSION,
        tenant,
        bot_id: botId,
        proposals: rows.map(proposalView),
      });
    } finally {
      db.close();
    }
  });

  app.get("/api/bots/:botId/proposals/:proposalId", (c) => {
    let botId: string;
    try {
      botId = requireBotId(c);
    } catch (error) {
      throw apiError(400, error instanceof Error ? error.message : "bot_id 不合法", "INVALID_BOT_ID");
    }
    const tenant = tenantFromRequest(c);
    const tenantDir = tenantDirOf(deps, tenant);
    const proposalId = parseProposalId(c.req.param("proposalId"));
    const dbFile = path.join(tenantDir, "assets", "catalog.db");
    if (!fs.existsSync(dbFile)) throw apiError(404, "找不到 proposal", "PROPOSAL_NOT_FOUND");
    const db = CatalogDb.open(tenantDir);
    try {
      const row = getBotProposalById(db.db, proposalId);
      if (!row || row.tenant_id !== tenant || row.bot_id !== botId) {
        throw apiError(404, "找不到 proposal", "PROPOSAL_NOT_FOUND");
      }
      return c.json({ ok: true, botApiVersion: BOT_API_VERSION, proposal: proposalView(row) });
    } finally {
      db.close();
    }
  });

  app.post("/api/bots/:botId/proposals/:proposalId/confirm", async (c) => {
    let botId: string;
    try {
      botId = requireBotId(c);
    } catch (error) {
      throw apiError(400, error instanceof Error ? error.message : "bot_id 不合法", "INVALID_BOT_ID");
    }
    const body = await readJsonBody(c);
    const tenant = tenantFromRequest(c, body);
    const tenantDir = tenantDirOf(deps, tenant);
    const proposalId = parseProposalId(c.req.param("proposalId"));
    const confirmedBy = pickString(body.confirmed_by, body.confirmedBy, body.actor);
    if (!confirmedBy) throw apiError(400, "缺少 confirmed_by", "INVALID_BODY");
    const dbFile = path.join(tenantDir, "assets", "catalog.db");
    if (!fs.existsSync(dbFile)) throw apiError(404, "找不到 proposal", "PROPOSAL_NOT_FOUND");
    const db = CatalogDb.open(tenantDir);
    try {
      try {
        const existing = getBotProposalById(db.db, proposalId);
        if (!existing || existing.tenant_id !== tenant || existing.bot_id !== botId) {
          throw apiError(404, "找不到 proposal", "PROPOSAL_NOT_FOUND");
        }
        let a2aExtension: unknown = undefined;
        let grantor:
          | { scopeJson: string; routeFingerprint?: string | null; grantCount: number }
          | undefined;
        if (existing.kind === "dispatch_a2a_task") {
          if (!isA2AEnabled(deps)) {
            throw apiError(409, "A2A 尚未啟用", "A2A_DISABLED");
          }
          let payloadRaw: unknown;
          try {
            payloadRaw = JSON.parse(existing.payload_json) as unknown;
          } catch {
            throw apiError(409, "dispatch payload 不是合法 JSON", "A2A_INVALID_BODY");
          }
          const payloadParsed = validateA2ADispatchPayload(payloadRaw);
          if (!payloadParsed.ok) {
            throw apiError(409, payloadParsed.issue.message, payloadParsed.issue.code);
          }
          const dispatchPayload = payloadParsed.value;
          const targetCheck = resolveDurableDispatchTarget(deps, existing, db.db);
          let sourceScope: Record<string, unknown> = {};
          try {
            const parsedSource = JSON.parse(existing.source_scope_json) as unknown;
            if (isPlainObject(parsedSource)) sourceScope = parsedSource;
          } catch {
            sourceScope = {};
          }
          const sourceTenant = pickString(
            sourceScope.tenantId,
            sourceScope.tenant_id,
            sourceScope.tenant,
          );
          if (sourceTenant && sourceTenant !== tenant) {
            throw apiError(409, "grantor_scope tenant 與提案 tenant 不一致", "A2A_CROSS_TENANT");
          }
          const sourceBrand = pickString(
            sourceScope.brandId,
            sourceScope.brand_id,
            sourceScope.brand,
          );
          const sourceCampaign = pickString(
            sourceScope.campaignId,
            sourceScope.campaign_id,
            sourceScope.campaign,
          );
          for (const grant of dispatchPayload.artifact_grants) {
            if (grant.tenant_id !== tenant) {
              throw apiError(409, "artifact grant tenant 與目前 tenant 不一致", "A2A_CROSS_TENANT");
            }
            if ((grant.brand_id ?? null) !== (sourceBrand ?? null)) {
              throw apiError(
                409,
                "artifact grant brand 與 grantor scope 不一致",
                "A2A_GRANTOR_NOT_AUTHORIZED",
              );
            }
            if ((grant.campaign_id ?? null) !== (sourceCampaign ?? null)) {
              throw apiError(
                409,
                "artifact grant campaign 與 grantor scope 不一致",
                "A2A_GRANTOR_NOT_AUTHORIZED",
              );
            }
            const verified = verifyA2AArtifactReference({
              tenantDir,
              tenantId: tenant,
              db: db.db,
              ref: grant,
            });
            if (!verified.ok) {
              throw apiError(409, verified.message, "A2A_ARTIFACT_NOT_GRANTED");
            }
          }
          const extension = buildA2AExtensionFromProposalRow(existing, {
            hop: targetCheck.target.hop,
            visited_bots: targetCheck.visitedBots,
          });
          if (!extension.ok) {
            throw apiError(409, extension.issue.message, extension.issue.code);
          }
          a2aExtension = extension.value;
          grantor = {
            scopeJson: JSON.stringify({
              tenantId: tenant,
              brandId: sourceBrand ?? null,
              campaignId: sourceCampaign ?? null,
            }),
            routeFingerprint: existing.route_fingerprint,
            grantCount: dispatchPayload.artifact_grants.length,
          };
        }
        const row = confirmBotProposal(db.db, {
          proposalId,
          tenantId: tenant,
          botId,
          confirmedBy,
          ...(a2aExtension !== undefined ? { a2aExtension } : {}),
          ...(grantor ? { grantor } : {}),
          onExpired: (txDb, expiredRow) => {
            if (!expiredRow.a2a_task_id) return;
            const moved = transitionWaitingApprovalA2ATask(txDb, {
              tenantId: tenant,
              taskId: expiredRow.a2a_task_id,
              proposalId: expiredRow.proposal_id,
              outcome: "failed",
              errorCode: "RECIPIENT_PROPOSAL_EXPIRED",
              fenceToken: linkedWaitingApprovalFenceToken(txDb, tenant, expiredRow.a2a_task_id),
            });
            if (!moved && expiredRow.a2a_task_id) {
              transitionWaitingApprovalA2ATask(txDb, {
                tenantId: tenant,
                taskId: expiredRow.a2a_task_id,
                proposalId: expiredRow.proposal_id,
                outcome: "failed",
                errorCode: "RECIPIENT_PROPOSAL_EXPIRED",
              });
            }
          },
        });
        insertBotAuditLog(db.db, {
          tenant_id: tenant,
          bot_id: botId,
          effective_bot_digest: row.effective_bot_digest,
          resolved_model_digest: row.resolved_model_digest,
          project_config_digest: row.project_config_digest,
          role_execution_context_digest: row.role_execution_context_digest,
          policy_digest: row.policy_digest,
          actor_type: "user",
          actor_id: confirmedBy,
          action: "proposal_confirmed",
          scope_key: row.scope_key,
          route_fingerprint: row.route_fingerprint,
          decision: "allow",
          detail_json: JSON.stringify({ proposal_id: row.proposal_id, kind: row.kind }),
        });
        return c.json({ ok: true, botApiVersion: BOT_API_VERSION, proposal: proposalView(row) });
      } catch (error) {
        if (error instanceof BotProposalError) {
          throw apiError(error.status, error.message, error.code);
        }
        throw error;
      }
    } finally {
      db.close();
    }
  });

  app.post("/api/bots/:botId/proposals/:proposalId/reject", async (c) => {
    let botId: string;
    try {
      botId = requireBotId(c);
    } catch (error) {
      throw apiError(400, error instanceof Error ? error.message : "bot_id 不合法", "INVALID_BOT_ID");
    }
    const body = await readJsonBody(c);
    const tenant = tenantFromRequest(c, body);
    const tenantDir = tenantDirOf(deps, tenant);
    const proposalId = parseProposalId(c.req.param("proposalId"));
    const rejectedBy = pickString(body.rejected_by, body.rejectedBy, body.actor) ?? "owner";
    const reason = pickString(body.reason);
    const dbFile = path.join(tenantDir, "assets", "catalog.db");
    if (!fs.existsSync(dbFile)) throw apiError(404, "找不到 proposal", "PROPOSAL_NOT_FOUND");
    const db = CatalogDb.open(tenantDir);
    try {
      try {
        const row = rejectBotProposal(db.db, {
          proposalId,
          tenantId: tenant,
          botId,
          rejectedBy,
          ...(reason ? { reason } : {}),
          onRejected: (txDb, rejectedRow) => {
            if (!rejectedRow.a2a_task_id) return;
            const moved = transitionWaitingApprovalA2ATask(txDb, {
              tenantId: tenant,
              taskId: rejectedRow.a2a_task_id,
              proposalId: rejectedRow.proposal_id,
              outcome: "failed",
              errorCode: "RECIPIENT_PROPOSAL_REJECTED",
              fenceToken: linkedWaitingApprovalFenceToken(txDb, tenant, rejectedRow.a2a_task_id),
            });
            if (!moved) {
              throw new BotProposalError(
                409,
                "A2A_TASK_SYNC_FAILED",
                "A2A task 狀態或 fence 已改變，無法同步提案拒絕結果。",
              );
            }
          },
        });
        insertBotAuditLog(db.db, {
          tenant_id: tenant,
          bot_id: botId,
          effective_bot_digest: row.effective_bot_digest,
          resolved_model_digest: row.resolved_model_digest,
          project_config_digest: row.project_config_digest,
          role_execution_context_digest: row.role_execution_context_digest,
          policy_digest: row.policy_digest,
          actor_type: "user",
          actor_id: rejectedBy,
          action: "proposal_rejected",
          scope_key: row.scope_key,
          route_fingerprint: row.route_fingerprint,
          decision: "allow",
          detail_json: JSON.stringify({ proposal_id: row.proposal_id, kind: row.kind }),
        });
        return c.json({ ok: true, botApiVersion: BOT_API_VERSION, proposal: proposalView(row) });
      } catch (error) {
        if (error instanceof BotProposalError) throw apiError(error.status, error.message, error.code);
        throw error;
      }
    } finally {
      db.close();
    }
  });

  app.post("/api/bots/:botId/proposals/:proposalId/apply", async (c) => {
    let botId: string;
    try {
      botId = requireBotId(c);
    } catch (error) {
      throw apiError(400, error instanceof Error ? error.message : "bot_id 不合法", "INVALID_BOT_ID");
    }
    const body = await readJsonBody(c);
    const tenant = tenantFromRequest(c, body);
    const tenantDir = tenantDirOf(deps, tenant);
    const proposalId = parseProposalId(c.req.param("proposalId"));
    const operator = pickString(body.operator, body.confirmed_by, body.confirmedBy);
    if (!operator) throw apiError(400, "缺少 operator", "INVALID_BODY");
    if (isBotCutoverWriteFrozen(deps.tenantsRoot)) {
      throw apiError(
        409,
        "bot authority cutover 進行中（preparing／reversing）：全域停寫，暫停套用 proposal。",
        "CUTOVER_FROZEN",
      );
    }
    const dbFile = path.join(tenantDir, "assets", "catalog.db");
    if (!fs.existsSync(dbFile)) throw apiError(404, "找不到 proposal", "PROPOSAL_NOT_FOUND");
    // High-3：claim（frozen 重驗＋row 狀態）→ applyBotProposal（CAS／lease）→ handler mutation
    // 整段持同一 deployment lock（async 變體）：freeze marker 寫入全部需要同一把鎖，
    // 因此 preparing／reversing 不可能穿插在 claim 與 mutation 之間（關閉跨 process TOCTOU）。
    try {
      return await withDeploymentLockAsync(deps.tenantsRoot, async () => {
        if (isBotCutoverWriteFrozen(deps.tenantsRoot)) {
          throw apiError(
            409,
            "bot authority cutover 進行中（preparing／reversing）：全域停寫，暫停套用 proposal。",
            "CUTOVER_FROZEN",
          );
        }
        const db = CatalogDb.open(tenantDir);
        try {
          const row = getBotProposalById(db.db, proposalId);
          if (!row || row.tenant_id !== tenant || row.bot_id !== botId) {
            throw apiError(404, "找不到 proposal", "PROPOSAL_NOT_FOUND");
          }
          if (row.kind === "dispatch_a2a_task" && !isA2AEnabled(deps)) {
            throw apiError(409, "A2A 尚未啟用", "A2A_DISABLED");
          }
          const linkedWaitingTaskId = row.a2a_task_id ?? null;
          const linkedTaskFence = linkedWaitingTaskId
            ? linkedWaitingApprovalFenceToken(db.db, tenant, linkedWaitingTaskId)
            : undefined;
          const snapshot = buildDurableProposalExecutionSnapshot(deps, row);
          if (!snapshot) {
            db.db.exec("BEGIN IMMEDIATE");
            try {
              markBotProposalStale(db.db, {
                proposalId: row.proposal_id,
                tenantId: tenant,
                botId,
                errorCode: "PROPOSAL_STALE",
              });
              if (row.a2a_task_id) {
                transitionWaitingApprovalA2ATask(db.db, {
                  tenantId: tenant,
                  taskId: row.a2a_task_id,
                  proposalId: row.proposal_id,
                  outcome: "stale",
                  errorCode: "RECIPIENT_PROPOSAL_STALE",
                  ...(linkedTaskFence !== undefined ? { fenceToken: linkedTaskFence } : {}),
                });
              }
              db.db.exec("COMMIT");
            } catch (error) {
              try {
                db.db.exec("ROLLBACK");
              } catch {
                // 交易已回滾
              }
              throw error;
            }
            throw apiError(409, "目前 bot 或模型設定已改變，請重新產生提案。", "PROPOSAL_STALE");
          }
          const a2aExtension =
            row.kind === "dispatch_a2a_task"
              ? buildDurableDispatchExtension(deps, row, db.db)
              : undefined;
          try {
            const syncLinkedTask = (
              txDb: DatabaseSync,
              proposalRow: BotProposalRow,
              outcome: "completed" | "waiting_job" | "needs_reconcile" | "failed" | "stale",
              errorCode?: string,
            ): boolean => {
              if (!linkedWaitingTaskId) return true;
              const jobId = outcome === "waiting_job" ? linkedJobIdFromProposalResult(proposalRow) : null;
              return transitionWaitingApprovalA2ATask(txDb, {
                tenantId: tenant,
                taskId: linkedWaitingTaskId,
                proposalId: proposalRow.proposal_id,
                outcome: outcome === "waiting_job" && !jobId ? "completed" : outcome,
                ...(jobId ? { jobId } : {}),
                ...(errorCode ? { errorCode } : {}),
                ...(linkedTaskFence !== undefined ? { fenceToken: linkedTaskFence } : {}),
              });
            };
            const result = await applyBotProposal(db.db, {
              proposalId,
              tenantId: tenant,
              botId,
              operator,
              execution: snapshot,
              attemptId: `att_${crypto.randomUUID()}`,
              leaseOwner: `proposal-api:${process.pid}`,
              leaseExpiresAt: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
              ...(a2aExtension !== undefined ? { a2aExtension } : {}),
              handler: async (proposal) => executeDurableBotProposal(deps, proposal),
              onApplied: (txDb, appliedRow) => {
                if (!linkedWaitingTaskId) return;
                const jobId = linkedJobIdFromProposalResult(appliedRow);
                const moved = syncLinkedTask(txDb, appliedRow, jobId ? "waiting_job" : "completed");
                if (!moved) {
                  throw new BotProposalNeedsReconcileError(
                    "A2A task 狀態或 fence 已改變，無法同步提案結果。",
                    "A2A_TASK_SYNC_FAILED",
                  );
                }
              },
              onStale: (txDb, staleRow) => {
                const moved = syncLinkedTask(txDb, staleRow, "stale", "RECIPIENT_PROPOSAL_STALE");
                if (!moved && linkedWaitingTaskId) {
                  transitionWaitingApprovalA2ATask(txDb, {
                    tenantId: tenant,
                    taskId: linkedWaitingTaskId,
                    proposalId: staleRow.proposal_id,
                    outcome: "stale",
                    errorCode: "RECIPIENT_PROPOSAL_STALE",
                  });
                }
              },
              onExpired: (txDb, expiredRow) => {
                const moved = syncLinkedTask(txDb, expiredRow, "failed", "RECIPIENT_PROPOSAL_EXPIRED");
                if (!moved && linkedWaitingTaskId) {
                  transitionWaitingApprovalA2ATask(txDb, {
                    tenantId: tenant,
                    taskId: linkedWaitingTaskId,
                    proposalId: expiredRow.proposal_id,
                    outcome: "failed",
                    errorCode: "RECIPIENT_PROPOSAL_EXPIRED",
                  });
                }
              },
              onFailed: (txDb, failedRow) => {
                const moved = syncLinkedTask(txDb, failedRow, "failed", "RECIPIENT_PROPOSAL_FAILED");
                if (!moved && linkedWaitingTaskId) {
                  transitionWaitingApprovalA2ATask(txDb, {
                    tenantId: tenant,
                    taskId: linkedWaitingTaskId,
                    proposalId: failedRow.proposal_id,
                    outcome: "failed",
                    errorCode: "RECIPIENT_PROPOSAL_FAILED",
                  });
                }
              },
              onNeedsReconcile: (txDb, reconcileRow) => {
                const errorCode = reconcileRow.error_code ?? "RECIPIENT_PROPOSAL_NEEDS_RECONCILE";
                const moved = syncLinkedTask(
                  txDb,
                  reconcileRow,
                  "needs_reconcile",
                  errorCode,
                );
                if (!moved && linkedWaitingTaskId) {
                  transitionWaitingApprovalA2ATask(txDb, {
                    tenantId: tenant,
                    taskId: linkedWaitingTaskId,
                    proposalId: reconcileRow.proposal_id,
                    outcome: "needs_reconcile",
                    errorCode,
                  });
                }
              },
            });
            if (result.applied) {
              insertBotAuditLog(db.db, {
                tenant_id: tenant,
                bot_id: botId,
                effective_bot_digest: result.proposal.effective_bot_digest,
                resolved_model_digest: result.proposal.resolved_model_digest,
                project_config_digest: result.proposal.project_config_digest,
                role_execution_context_digest: result.proposal.role_execution_context_digest,
                policy_digest: result.proposal.policy_digest,
                actor_type: "user",
                actor_id: operator,
                action: "proposal_applied",
                scope_key: result.proposal.scope_key,
                route_fingerprint: result.proposal.route_fingerprint,
                decision: "allow",
                detail_json: JSON.stringify({ proposal_id: result.proposal.proposal_id, kind: result.proposal.kind }),
              });
            }
            return c.json({
              ok: true,
              botApiVersion: BOT_API_VERSION,
              applied: result.applied,
              already_applied: result.already_applied === true,
              proposal: proposalView(result.proposal),
            });
          } catch (error) {
            if (error instanceof BotProposalError) {
              throw apiError(error.status, error.message, error.code);
            }
            if (error instanceof BotProposalNeedsReconcileError) {
              throw apiError(409, error.message, error.code);
            }
            throw error;
          }
        } finally {
          db.close();
        }
      }, { waitMs: 5_000 });
    } catch (error) {
      if (error instanceof ProcessLockBusyError) {
        throw apiError(409, "bot authority cutover 進行中：無法取得 deployment lock，暫停套用 proposal", "CUTOVER_LOCK_BUSY");
      }
      throw error;
    }
  });

  // ── chat ────────────────────────────────────────────────────────────────

  app.post("/api/bots/:botId/chat", async (c) => {
    let botId: string;
    try {
      botId = requireBotId(c);
    } catch (error) {
      throw apiError(400, error instanceof Error ? error.message : "bot_id 不合法", "INVALID_BOT_ID");
    }
    const body = await readJsonBody(c);
    const tenant = tenantFromRequest(c, body);
    tenantDirOf(deps, tenant);
    // client history 例外：缺省或空陣列；其餘一律 400（不得與 DB history 合流）
    if (body.history !== undefined) {
      const history = body.history;
      if (!Array.isArray(history) || history.length > 0) {
        throw apiError(
          400,
          "新 bot API 不接受 client 傳入歷史（history 必須缺省或空陣列）；prompt history 只由 server 讀取。",
          "CLIENT_HISTORY_NOT_ALLOWED",
        );
      }
    }
    const conversationIdRaw = pickString(body.conversation_id, body.conversationId);
    if (!conversationIdRaw) throw apiError(400, "缺少 conversation_id", "INVALID_BODY");
    const conversationId = parseConversationId(conversationIdRaw);
    const message = typeof body.message === "string" ? body.message : "";
    if (!message.trim()) throw apiError(400, "message 必須為非空字串", "INVALID_BODY");
    if (message.length > 100_000) throw apiError(400, "message 過長", "INVALID_BODY");
    const idempotencyKey = pickString(body.idempotency_key, body.idempotencyKey);
    if (!idempotencyKey) throw apiError(400, "缺少 idempotency_key", "INVALID_BODY");
    if (idempotencyKey.length > 200) throw apiError(400, "idempotency_key 過長", "INVALID_BODY");
    const rawWriteTarget =
      body.writeTarget !== undefined ? body.writeTarget : body.write_target;
    const turnScope = {
      brand: (pickString(body.brand, body.brand_id, body.brandId) ?? null) as string | null,
      campaign: (pickString(body.campaignId, body.campaign_id, body.campaign) ?? null) as string | null,
      stageId: (pickString(body.stageId, body.stage_id) ?? null) as string | null,
      mode: (pickString(body.mode) ?? null) as string | null,
      page: (pickString(body.page) ?? null) as string | null,
      writeTarget: rawWriteTarget === undefined || rawWriteTarget === null ? null : rawWriteTarget,
    };
    try {
      const result = await executeBotChat({
        tenant,
        botId,
        conversationId,
        message,
        idempotencyKey,
        turnScope,
        registryDir: deps.registryDir,
        tenantsRoot: deps.tenantsRoot,
        configPath: deps.configPath,
        providerOptions: providerOptions(deps),
        responder: deps.botChatResponder as BotChatResponder | undefined,
      });
      return c.json(result.body, result.status as any);
    } catch (error) {
      handleBotChatError(error);
    }
  });

  // ── bot writes (Phase 1 restrictions) ──────────────────────────────────

  app.put("/api/bots/:botId", async (c) => {
    assertBotStoreWriteAllowed(deps.tenantsRoot);
    let botId: string;
    try {
      botId = requireBotId(c);
    } catch (error) {
      throw apiError(400, error instanceof Error ? error.message : "bot_id 不合法", "INVALID_BOT_ID");
    }
    const body = await readJsonBody(c);
    const tenant = tenantFromRequest(c, body);
    const tenantDir = tenantDirOf(deps, tenant);
    const entry = loadBotEntry({ registryDir: deps.registryDir, tenantDir, botId });
    if (!entry) throw apiError(404, `找不到 bot：${botId}`, "BOT_NOT_FOUND");
    if (entry.available && entry.bot.status === "deleted") {
      throw apiError(409, `bot「${botId}」已刪除（tombstone），不可修改。`, "BOT_UNAVAILABLE");
    }
    if (botId === "orchestrator" || botId === "workspace-assistant") {
      throw apiError(
        403,
        `${botId} 是內建 singleton；Phase 1 只能經 PUT /api/bots/${botId}/model 設定模型。`,
        "BOT_NOT_OVERRIDABLE",
      );
    }
    const touchesModel =
      body.model_binding !== undefined ||
      body.purpose_overrides !== undefined ||
      body.modelBinding !== undefined ||
      body.purposeOverrides !== undefined;
    const writableKeys = Object.keys(body).filter(
      (key) => !["tenant", "tenant_id", "tenantId", "expected_sha256", "expectedSha256"].includes(key),
    );
    if (writableKeys.length === 0) throw apiError(400, "沒有可更新的欄位", "INVALID_BODY");
    if (!isBotCutoverActive(deps.tenantsRoot)) {
      if (touchesModel) {
        throw apiError(
          409,
          "Phase 1 pre-cutover：角色 bot 模型仍以舊 Team role profile（role YAML／tenant override）為唯一寫入權威；請走舊 Team API（PATCH /api/roles/:roleId）。bot store 只是 derived read-only projection。",
          "BOT_CUTOVER_REQUIRED",
        );
      }
      throw apiError(
        403,
        "Phase 1 bot store 是 derived read-only projection，不可直接修改 bot 欄位（僅唯讀 API、對話與用量）。",
        "BOT_NOT_OVERRIDABLE",
      );
    }
    // Phase 2C cutover 後：bot store 是唯一可寫權威。PUT /api/bots/:botId 接受 tenant override 的
    // model_binding／purpose_overrides（樂觀鎖）；其他欄位仍不開放（不得改權限／能力繞過 Router）。
    if (body.modelBinding !== undefined || body.purposeOverrides !== undefined) {
      throw apiError(
        400,
        "PUT /api/bots/:botId 只接受 model_binding／purpose_overrides（snake_case）；不接受別名欄位。",
        "UNKNOWN_FIELD",
      );
    }
    const allowedPutKeys = new Set([
      "tenant",
      "tenant_id",
      "tenantId",
      "expected_sha256",
      "expectedSha256",
      "model_binding",
      "purpose_overrides",
    ]);
    const unknownKeys = Object.keys(body).filter((key) => !allowedPutKeys.has(key));
    if (unknownKeys.length > 0) {
      // P1-3：混合未知欄位（例如 model_binding + capabilities/status）必須整體拒絕，不得只寫合法的部分。
      throw apiError(
        403,
        `PUT /api/bots/:botId 不接受欄位：${unknownKeys.join(", ")}（cutover 後只允許 tenant override 的 model_binding／purpose_overrides；全部拒絕，零寫入）。`,
        "BOT_NOT_OVERRIDABLE",
      );
    }
    if (!touchesModel) {
      throw apiError(
        403,
        "cutover 後 PUT /api/bots/:botId 只允許 tenant override 的 model_binding／purpose_overrides；其他欄位不可由 tenant 修改。",
        "BOT_NOT_OVERRIDABLE",
      );
    }
    const snapshot = snapshotForRequest(deps);
    const patch: { model_binding?: Record<string, unknown>; purpose_overrides?: Record<string, unknown> } = {};
    if (body.model_binding !== undefined) {
      const validated = validateBotModelBinding(body.model_binding, { label: "model_binding" });
      if (!validated.ok) throw apiError(400, validated.message, "INVALID_MODEL_BINDING");
      if (!isModelEnabledInProviderCenter(validated.binding.provider, validated.binding.model, snapshot)) {
        throw apiError(
          409,
          `模型 ${validated.binding.provider}/${validated.binding.model} 不在已啟用清單中（請先於供應商中心加入並勾選模型）。`,
          "MODEL_DISABLED",
        );
      }
      patch.model_binding = validated.binding as unknown as Record<string, unknown>;
    }
    if (body.purpose_overrides !== undefined) {
      const validated = validateBotPurposeOverrides(body.purpose_overrides, {
        label: "purpose_overrides",
        allowNull: true,
      });
      if (!validated.ok) throw apiError(400, validated.message, "INVALID_MODEL_BINDING");
      for (const [purpose, binding] of Object.entries(validated.overrides)) {
        if (!binding) continue;
        if (!isModelEnabledInProviderCenter(binding.provider, binding.model, snapshot)) {
          throw apiError(
            409,
            `purpose_overrides.${purpose} 的模型 ${binding.provider}/${binding.model} 不在已啟用清單中。`,
            "MODEL_DISABLED",
          );
        }
      }
      patch.purpose_overrides = validated.overrides as unknown as Record<string, unknown>;
    }
    const expected = readExpectedSha256(c, body);
    try {
      const written = writeTenantBotStoreModel({
        registryDir: deps.registryDir,
        tenantDir,
        botId,
        patch: patch as any,
        ...(expected ? { expectedSha256: expected } : {}),
        providerSnapshot: snapshot,
      });
      const freshEntry = loadBotEntry({ registryDir: deps.registryDir, tenantDir, botId })!;
      const models = computeModelsView(deps, tenant, tenantDir, freshEntry, snapshot);
      return c.json({
        ok: true,
        botApiVersion: BOT_API_VERSION,
        tenant,
        bot_id: botId,
        source: "bot_store",
        model_binding: written.bot.config.model_binding,
        purpose_overrides: written.bot.config.purpose_overrides,
        override_sha256: written.override_sha256,
        effective_bot_digest: written.bot.effective_bot_digest,
        models,
      });
    } catch (error) {
      handleBotChatError(error);
    }
  });

  app.put("/api/bots/:botId/model", async (c) => {
    assertBotStoreWriteAllowed(deps.tenantsRoot);
    let botId: string;
    try {
      botId = requireBotId(c);
    } catch (error) {
      throw apiError(400, error instanceof Error ? error.message : "bot_id 不合法", "INVALID_BOT_ID");
    }
    const body = await readJsonBody(c);
    const allowedKeys = new Set([
      "tenant",
      "tenant_id",
      "tenantId",
      "expected_sha256",
      "expectedSha256",
      "model_binding",
      "purpose_overrides",
    ]);
    for (const key of Object.keys(body)) {
      if (!allowedKeys.has(key)) {
        throw apiError(400, `model-only 端點不接受欄位：${key}`, "UNKNOWN_FIELD");
      }
    }
    const tenant = tenantFromRequest(c, body);
    const tenantDir = tenantDirOf(deps, tenant);
    const entry = loadBotEntry({ registryDir: deps.registryDir, tenantDir, botId });
    if (!entry) throw apiError(404, `找不到 bot：${botId}`, "BOT_NOT_FOUND");
    if (entry.available && entry.bot.status === "deleted") {
      throw apiError(409, `bot「${botId}」已刪除（tombstone），不可修改。`, "BOT_UNAVAILABLE");
    }
    if (body.model_binding === undefined && body.purpose_overrides === undefined) {
      throw apiError(400, "需要 model_binding 或 purpose_overrides", "INVALID_BODY");
    }
    const cutoverActive = isBotCutoverActive(deps.tenantsRoot);
    const snapshot = snapshotForRequest(deps);
    if (botId.startsWith("role:") && !cutoverActive) {
      throw apiError(
        409,
        "Phase 1 pre-cutover：角色 bot 模型只能經舊 Team role profile（role YAML／tenant override）寫入；bot store 只是 derived read-only projection。",
        "BOT_CUTOVER_REQUIRED",
      );
    }

    if (botId === "workspace-assistant" && cutoverActive) {
      // Phase 2C cutover 後：composer／assistant model 寫入委託 tenant 的 workspace-assistant bot store（不寫 config）。
      const patch: { model_binding?: any; purpose_overrides?: any } = {};
      if (body.model_binding !== undefined) {
        const validated = validateBotModelBinding(body.model_binding, { label: "model_binding" });
        if (!validated.ok) throw apiError(400, validated.message, "INVALID_MODEL_BINDING");
        if (!isModelEnabledInProviderCenter(validated.binding.provider, validated.binding.model, snapshot)) {
          throw apiError(
            409,
            `模型 ${validated.binding.provider}/${validated.binding.model} 不在已啟用清單中（請先於供應商中心加入並勾選模型）。`,
            "MODEL_DISABLED",
          );
        }
        patch.model_binding = validated.binding;
      }
      if (body.purpose_overrides !== undefined) {
        const validated = validateBotPurposeOverrides(body.purpose_overrides, {
          label: "purpose_overrides",
          allowNull: true,
        });
        if (!validated.ok) throw apiError(400, validated.message, "INVALID_MODEL_BINDING");
        for (const [purpose, binding] of Object.entries(validated.overrides)) {
          if (!binding) continue;
          if (!isModelEnabledInProviderCenter(binding.provider, binding.model, snapshot)) {
            throw apiError(
              409,
              `purpose_overrides.${purpose} 的模型 ${binding.provider}/${binding.model} 不在已啟用清單中。`,
              "MODEL_DISABLED",
            );
          }
        }
        patch.purpose_overrides = validated.overrides;
      }
      const expected = readExpectedSha256(c, body);
      try {
        const written = writeTenantBotStoreModel({
          registryDir: deps.registryDir,
          tenantDir,
          botId,
          patch,
          ...(expected ? { expectedSha256: expected } : {}),
          providerSnapshot: snapshot,
        });
        const freshEntry = loadBotEntry({ registryDir: deps.registryDir, tenantDir, botId })!;
        const models = computeModelsView(deps, tenant, tenantDir, freshEntry, snapshot);
        return c.json({
          ok: true,
          botApiVersion: BOT_API_VERSION,
          tenant,
          bot_id: botId,
          source: "bot_store",
          model_binding: written.bot.config.model_binding,
          purpose_overrides: written.bot.config.purpose_overrides,
          override_sha256: written.override_sha256,
          effective_bot_digest: written.bot.effective_bot_digest,
          models,
        });
      } catch (error) {
        handleBotChatError(error);
      }
    }

    if (botId.startsWith("role:") && cutoverActive) {
      // cutover 後 role bot 同樣只經 bot store（model-only；PUT /api/bots/:botId 之外的單一別名入口）。
      const patch: { model_binding?: any; purpose_overrides?: any } = {};
      if (body.model_binding !== undefined) {
        const validated = validateBotModelBinding(body.model_binding, { label: "model_binding" });
        if (!validated.ok) throw apiError(400, validated.message, "INVALID_MODEL_BINDING");
        if (!isModelEnabledInProviderCenter(validated.binding.provider, validated.binding.model, snapshot)) {
          throw apiError(
            409,
            `模型 ${validated.binding.provider}/${validated.binding.model} 不在已啟用清單中。`,
            "MODEL_DISABLED",
          );
        }
        patch.model_binding = validated.binding;
      }
      if (body.purpose_overrides !== undefined) {
        const validated = validateBotPurposeOverrides(body.purpose_overrides, {
          label: "purpose_overrides",
          allowNull: true,
        });
        if (!validated.ok) throw apiError(400, validated.message, "INVALID_MODEL_BINDING");
        for (const [purpose, binding] of Object.entries(validated.overrides)) {
          if (!binding) continue;
          if (!isModelEnabledInProviderCenter(binding.provider, binding.model, snapshot)) {
            throw apiError(
              409,
              `purpose_overrides.${purpose} 的模型 ${binding.provider}/${binding.model} 不在已啟用清單中。`,
              "MODEL_DISABLED",
            );
          }
        }
        patch.purpose_overrides = validated.overrides;
      }
      const expected = readExpectedSha256(c, body);
      try {
        const written = writeTenantBotStoreModel({
          registryDir: deps.registryDir,
          tenantDir,
          botId,
          patch,
          ...(expected ? { expectedSha256: expected } : {}),
          providerSnapshot: snapshot,
        });
        const freshEntry = loadBotEntry({ registryDir: deps.registryDir, tenantDir, botId })!;
        const models = computeModelsView(deps, tenant, tenantDir, freshEntry, snapshot);
        return c.json({
          ok: true,
          botApiVersion: BOT_API_VERSION,
          tenant,
          bot_id: botId,
          source: "bot_store",
          model_binding: written.bot.config.model_binding,
          purpose_overrides: written.bot.config.purpose_overrides,
          override_sha256: written.override_sha256,
          effective_bot_digest: written.bot.effective_bot_digest,
          models,
        });
      } catch (error) {
        handleBotChatError(error);
      }
    }

    if (botId === "workspace-assistant") {
      if (body.purpose_overrides !== undefined) {
        throw apiError(
          409,
          "Phase 1：workspace-assistant 僅支援 model_binding（舊權威 assistant_model 只有 primary）；purpose_overrides 需等 Phase 2 cutover。",
          "BOT_CUTOVER_REQUIRED",
        );
      }
      const validated = validateBotModelBinding(body.model_binding, { label: "model_binding" });
      if (!validated.ok) throw apiError(400, validated.message, "INVALID_MODEL_BINDING");
      const binding = validated.binding;
      if (!isModelEnabledInProviderCenter(binding.provider, binding.model, snapshot)) {
        throw apiError(
          409,
          `模型 ${binding.provider}/${binding.model} 不在已啟用清單中（請先於供應商中心加入並勾選模型）。`,
          "MODEL_DISABLED",
        );
      }
      const expected = readExpectedSha256(c, body);
      const updatePayload = {
        ...(expected ? { expected_sha256: expected } : {}),
        assistant_model: {
          provider: binding.provider,
          model: binding.model,
          ...(binding.thinking ? { thinking: binding.thinking } : {}),
          ...(binding.max_tokens !== undefined ? { max_tokens: binding.max_tokens } : {}),
        },
      };
      try {
        const result = writeAssistantModelWithProjection({
          registryDir: deps.registryDir,
          tenantsRoot: deps.tenantsRoot,
          configPath: deps.configPath,
          fault: deps.botProjectionFault,
          writeAuthority: () => updateModelSlots(updatePayload, providerOptions(deps)),
        });
        const freshEntry = loadBotEntry({ registryDir: deps.registryDir, tenantDir, botId })!;
        const models = computeModelsView(deps, tenant, tenantDir, freshEntry, snapshot);
        return c.json({
          ok: true,
          botApiVersion: BOT_API_VERSION,
          tenant,
          bot_id: botId,
          model_binding: binding,
          config_sha256: result.config_sha256,
          assistant_model: result.snapshot.assistant_model,
          effective_bot_digest: freshEntry.available ? freshEntry.bot.effective_bot_digest : "",
          models,
        });
      } catch (error) {
        handleBotChatError(error);
      }
    }

    if (botId === "orchestrator") {
      let modelBinding: ReturnType<typeof validateBotModelBinding> | null = null;
      if (body.model_binding !== undefined) {
        modelBinding = validateBotModelBinding(body.model_binding, { label: "model_binding" });
        if (!modelBinding.ok) throw apiError(400, modelBinding.message, "INVALID_MODEL_BINDING");
        if (!isModelEnabledInProviderCenter(modelBinding.binding.provider, modelBinding.binding.model, snapshot)) {
          throw apiError(
            409,
            `模型 ${modelBinding.binding.provider}/${modelBinding.binding.model} 不在已啟用清單中。`,
            "MODEL_DISABLED",
          );
        }
      }
      let purposeOverrides: ReturnType<typeof validateBotPurposeOverrides> | null = null;
      if (body.purpose_overrides !== undefined) {
        purposeOverrides = validateBotPurposeOverrides(body.purpose_overrides, {
          label: "purpose_overrides",
          allowNull: true,
        });
        if (!purposeOverrides.ok) throw apiError(400, purposeOverrides.message, "INVALID_MODEL_BINDING");
        for (const [purpose, binding] of Object.entries(purposeOverrides.overrides)) {
          if (!binding) continue;
          if (!isModelEnabledInProviderCenter(binding.provider, binding.model, snapshot)) {
            throw apiError(
              409,
              `purpose_overrides.${purpose} 的模型 ${binding.provider}/${binding.model} 不在已啟用清單中。`,
              "MODEL_DISABLED",
            );
          }
        }
      }
      try {
        const bot = writeOrchestratorModelOverride({
          registryDir: deps.registryDir,
          tenantDir,
          patch: {
            ...(body.model_binding !== undefined ? { model_binding: body.model_binding } : {}),
            ...(body.purpose_overrides !== undefined ? { purpose_overrides: body.purpose_overrides } : {}),
          },
          validateBinding: (value, label) => {
            const checked = validateBotModelBinding(value, { label });
            if (!checked.ok) throw new ProjectionWriteError(checked.message);
            return checked.binding;
          },
          validatePurposeOverrides: (value) => {
            const checked = validateBotPurposeOverrides(value, { label: "purpose_overrides", allowNull: true });
            if (!checked.ok) throw new ProjectionWriteError(checked.message);
            return { ...checked.overrides } as Partial<Record<string, { provider: string; model: string } | null>>;
          },
          fault: deps.botProjectionFault,
        });
        const models = computeModelsView(deps, tenant, tenantDir, { bot_id: botId, available: true, bot }, snapshot);
        return c.json({
          ok: true,
          botApiVersion: BOT_API_VERSION,
          tenant,
          bot_id: botId,
          model_binding: bot.config.model_binding,
          purpose_overrides: bot.config.purpose_overrides,
          effective_bot_digest: bot.effective_bot_digest,
          models,
        });
      } catch (error) {
        handleBotChatError(error);
      }
    }

    throw apiError(404, `找不到 bot：${botId}`, "BOT_NOT_FOUND");
  });
}

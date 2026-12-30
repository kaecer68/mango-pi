/**
 * Phase 3 A2A 唯讀 API（flag MANGO_A2A；預設不註冊）。
 *
 * v1 不提供公開 task 建立／claim／settle；只提供人類 console 的 tenant-scoped 唯讀視圖。
 * 信任邊界＝單機 loopback 單一 owner（不做多使用者認證）；不接受 client 宣告 bot_id 當 bot caller 身分。
 * - GET /api/a2a/tasks?tenant=&bot_id=&status=&limit=
 * - GET /api/a2a/tasks/:taskId?tenant=
 */
import fs from "node:fs";
import path from "node:path";
import type { Hono } from "hono";
import type { ApiDeps } from "./deps";
import { apiError, pickString, readJsonBody, requireTenantDir } from "./utils";
import { isA2AEnabled } from "../../shared/feature-flags";
import { A2A_API_VERSION } from "../../shared/a2a-types";
import { CatalogDb } from "../../core/db/catalog-db";
import { checkA2AArtifactRead } from "../../core/runtime/a2a-artifact-read";
import { cancelA2ATask } from "../../core/runtime/a2a-broker";
import { isBotCutoverWriteFrozen } from "../../core/runtime/bot-cutover-state";
import { ProcessLockBusyError, withDeploymentLockAsync } from "../../core/runtime/bot-cutover-lock";
import {
  getA2ATaskById,
  listA2AArtifacts,
  listA2AMessages,
  listA2ATasks,
  type A2AArtifactRow,
  type A2AMessageRow,
  type A2ATaskRow,
} from "../../core/db/a2a-db";

function parseJsonOrNull(value: string | null): unknown {
  if (value === null || value === "") return null;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

function taskView(row: A2ATaskRow) {
  return {
    task_id: row.task_id,
    tenant_id: row.tenant_id,
    from_bot_id: row.from_bot_id,
    to_bot_id: row.to_bot_id,
    status: row.status,
    purpose: row.purpose,
    handoff_brief: row.handoff_brief,
    source_scope: parseJsonOrNull(row.source_scope_json),
    write_target: parseJsonOrNull(row.write_target_json),
    requested_tools: parseJsonOrNull(row.requested_tools_json) ?? [],
    requested_proposal_kinds: parseJsonOrNull(row.requested_proposal_kinds_json) ?? [],
    output_contract: parseJsonOrNull(row.output_contract_json),
    artifact_grants: parseJsonOrNull(row.artifact_grants_json) ?? [],
    budget: parseJsonOrNull(row.budget_json),
    max_calls: row.max_calls,
    calls_started: row.calls_started,
    parent_task_id: row.parent_task_id,
    hop: row.hop,
    pending_proposal_id: row.pending_proposal_id,
    pending_job_id: row.pending_job_id,
    confirmed_by: row.confirmed_by,
    confirmed_at: row.confirmed_at,
    error_code: row.error_code,
    created_at: row.created_at,
    updated_at: row.updated_at,
    expires_at: row.expires_at,
  };
}

function messageView(row: A2AMessageRow) {
  return {
    message_id: row.message_id,
    task_id: row.task_id,
    seq: row.seq,
    sender_bot_id: row.sender_bot_id,
    kind: row.kind,
    content_text: row.content_text,
    content_json: parseJsonOrNull(row.content_json),
    reply_to: row.reply_to,
    created_at: row.created_at,
  };
}

function artifactView(row: A2AArtifactRow) {
  return {
    artifact_id: row.artifact_id,
    task_id: row.task_id,
    direction: row.direction,
    kind: row.kind,
    tenant_id: row.tenant_id,
    brand_id: row.brand_id,
    campaign_id: row.campaign_id,
    ref_id: row.ref_id,
    version_id: row.version_id,
    sha256: row.sha256,
    grant_source: row.grant_source,
    created_at: row.created_at,
  };
}

export function registerA2ARoutes(
  app: Hono,
  deps: ApiDeps,
  options: { allowRemote?: boolean } = {},
): void {
  if (!isA2AEnabled(deps)) return;
  if (options.allowRemote === false) return;

  app.get("/api/a2a/tasks", (c) => {
    const tenant = pickString(c.req.query("tenant"));
    if (!tenant) throw apiError(400, "缺少 tenant 參數", "INVALID_PARAM");
    const tenantDir = requireTenantDir(deps, tenant);
    const dbFile = path.join(tenantDir, "assets", "catalog.db");
    if (!fs.existsSync(dbFile)) {
      return c.json({ ok: true, a2aApiVersion: A2A_API_VERSION, tasks: [] });
    }
    const db = CatalogDb.open(tenantDir);
    try {
      const botId = pickString(c.req.query("bot_id"), c.req.query("botId"));
      const status = pickString(c.req.query("status"));
      const limitRaw = Number(c.req.query("limit") ?? 50);
      const limit = Number.isFinite(limitRaw) ? limitRaw : 50;
      const rows = listA2ATasks(db.db, {
        tenantId: tenant,
        ...(botId ? { botId } : {}),
        ...(status ? { status } : {}),
        limit,
      });
      return c.json({
        ok: true,
        a2aApiVersion: A2A_API_VERSION,
        tasks: rows.map(taskView),
      });
    } finally {
      db.close();
    }
  });

  app.get("/api/a2a/tasks/:taskId", (c) => {
    const tenant = pickString(c.req.query("tenant"));
    if (!tenant) throw apiError(400, "缺少 tenant 參數", "INVALID_PARAM");
    const taskId = pickString(c.req.param("taskId"));
    if (!taskId) throw apiError(400, "taskId 不合法", "INVALID_PARAM");
    const tenantDir = requireTenantDir(deps, tenant);
    const dbFile = path.join(tenantDir, "assets", "catalog.db");
    if (!fs.existsSync(dbFile)) {
      throw apiError(404, "找不到 A2A task", "A2A_TASK_NOT_FOUND");
    }
    if (pickString(c.req.query("bot_id"), c.req.query("botId"))) {
      throw apiError(
        400,
        "A2A 唯讀 API 僅供人類 console，不接受 bot_id caller 身分",
        "BOT_CALLER_NOT_SUPPORTED",
      );
    }
    const db = CatalogDb.open(tenantDir);
    try {
      const task = getA2ATaskById(db.db, { taskId, tenantId: tenant });
      if (!task) throw apiError(404, "找不到 A2A task", "A2A_TASK_NOT_FOUND");
      const artifacts = listA2AArtifacts(db.db, { taskId, tenantId: tenant });
      const readableArtifacts = [];
      const artifactErrors: Array<{ artifact_id: string; code: string; message: string }> = [];
      for (const artifact of artifacts) {
        const checked = checkA2AArtifactRead({
          tenantDir,
          tenantId: tenant,
          task,
          artifact,
          db: db.db,
        });
        if (!checked.ok) {
          artifactErrors.push({
            artifact_id: artifact.artifact_id,
            code: checked.code,
            message: checked.message,
          });
          continue;
        }
        readableArtifacts.push(artifactView(artifact));
      }
      return c.json({
        ok: true,
        a2aApiVersion: A2A_API_VERSION,
        task: taskView(task),
        messages: listA2AMessages(db.db, { taskId, tenantId: tenant }).map(messageView),
        artifacts: readableArtifacts,
        artifact_errors: artifactErrors,
      });
    } finally {
      db.close();
    }
  });

  app.post("/api/a2a/tasks/:taskId/cancel", async (c) => {
    if (pickString(c.req.query("bot_id"), c.req.query("botId"))) {
      throw apiError(
        400,
        "A2A 唯讀／取消 API 僅供人類 console，不接受 bot_id caller 身分",
        "BOT_CALLER_NOT_SUPPORTED",
      );
    }
    const body = await readJsonBody(c);
    const tenant = pickString(body.tenant, body.tenant_id, body.tenantId, c.req.query("tenant"));
    if (!tenant) throw apiError(400, "缺少 tenant 參數", "INVALID_PARAM");
    const taskId = pickString(c.req.param("taskId"));
    if (!taskId) throw apiError(400, "taskId 不合法", "INVALID_PARAM");
    const tenantDir = requireTenantDir(deps, tenant);
    const dbFile = path.join(tenantDir, "assets", "catalog.db");
    if (!fs.existsSync(dbFile)) throw apiError(404, "找不到 A2A task", "A2A_TASK_NOT_FOUND");
    const fenceTokenRaw = body.fence_token ?? body.fenceToken;
    let fenceToken: number | undefined;
    if (fenceTokenRaw !== undefined && fenceTokenRaw !== null) {
      if (typeof fenceTokenRaw !== "number" || !Number.isInteger(fenceTokenRaw) || fenceTokenRaw < 0) {
        throw apiError(400, "fence_token 不合法", "INVALID_PARAM");
      }
      fenceToken = fenceTokenRaw;
    }
    try {
      return await withDeploymentLockAsync(
        deps.tenantsRoot,
        async () => {
          if (isBotCutoverWriteFrozen(deps.tenantsRoot)) {
            throw apiError(
              409,
              "bot authority cutover 進行中（preparing／reversing）：全域停寫，暫停取消 A2A task。",
              "CUTOVER_FROZEN",
            );
          }
          const db = CatalogDb.open(tenantDir);
          try {
            const result = cancelA2ATask(db.db, {
              tenantId: tenant,
              taskId,
              actor: pickString(body.actor, body.cancelled_by, body.cancelledBy),
              reason: pickString(body.reason),
              ...(fenceToken !== undefined ? { fenceToken } : {}),
            });
            if (!result.ok) throw apiError(result.status, result.message, result.code);
            return c.json({
              ok: true,
              a2aApiVersion: A2A_API_VERSION,
              task: taskView(result.task),
            });
          } finally {
            db.close();
          }
        },
        { waitMs: 5_000 },
      );
    } catch (error) {
      if (error instanceof ProcessLockBusyError) {
        throw apiError(
          409,
          "bot authority cutover 進行中：無法取得 deployment lock，暫停取消 A2A task",
          "CUTOVER_LOCK_BUSY",
        );
      }
      throw error;
    }
  });
}

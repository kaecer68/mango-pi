/**
 * Phase 3 A2A 唯讀 API（flag MANGO_A2A；預設不註冊）。
 *
 * v1 不提供公開 task 建立／claim／settle；只提供人類 console 的 tenant-scoped 唯讀視圖。
 * - GET /api/a2a/tasks?tenant=&bot_id=&status=&limit=
 * - GET /api/a2a/tasks/:taskId?tenant=
 */
import fs from "node:fs";
import path from "node:path";
import type { Hono } from "hono";
import type { ApiDeps } from "./deps";
import { apiError, pickString, requireTenantDir } from "./utils";
import { isA2AEnabled } from "../../shared/feature-flags";
import { A2A_API_VERSION } from "../../shared/a2a-types";
import { CatalogDb } from "../../core/db/catalog-db";
import { checkA2AArtifactRead } from "../../core/runtime/a2a-artifact-read";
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

export function registerA2ARoutes(app: Hono, deps: ApiDeps): void {
  if (!isA2AEnabled(deps)) return;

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
    const callerBotId = pickString(c.req.query("bot_id"), c.req.query("botId")) ?? null;
    const db = CatalogDb.open(tenantDir);
    try {
      const task = getA2ATaskById(db.db, { taskId, tenantId: tenant });
      if (!task) throw apiError(404, "找不到 A2A task", "A2A_TASK_NOT_FOUND");
      if (
        callerBotId &&
        callerBotId !== task.from_bot_id &&
        callerBotId !== task.to_bot_id
      ) {
        throw apiError(404, "找不到 A2A task", "A2A_TASK_NOT_FOUND");
      }
      const artifacts = listA2AArtifacts(db.db, { taskId, tenantId: tenant });
      const readableArtifacts = [];
      for (const artifact of artifacts) {
        const checked = checkA2AArtifactRead({
          tenantDir,
          tenantId: tenant,
          task,
          artifact,
          db: db.db,
          callerBotId,
        });
        if (!checked.ok) {
          if (callerBotId && checked.policy_denied) continue;
          throw apiError(409, checked.message, checked.code);
        }
        readableArtifacts.push(artifactView(artifact));
      }
      return c.json({
        ok: true,
        a2aApiVersion: A2A_API_VERSION,
        task: taskView(task),
        messages: listA2AMessages(db.db, { taskId, tenantId: tenant }).map(messageView),
        artifacts: readableArtifacts,
      });
    } finally {
      db.close();
    }
  });
}

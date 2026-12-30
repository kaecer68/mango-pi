/**
 * Phase 3 A2A worker runtime glue（server 內部；無 HTTP endpoint）。
 * 由 ApiDeps 建立 snapshot guard、recipient model 解析與 responder，執行單次 A2A task worker。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ApiDeps } from "./deps";
import { apiError, pickString, requireTenantDir } from "./utils";
import { isA2AEnabled } from "../../shared/feature-flags";
import type { BotPurpose } from "../../shared/bot-types";
import { loadBotEntry } from "../../core/runtime/bot-registry";
import { resolveBotModel } from "../../core/runtime/bot-model";
import { CatalogDb } from "../../core/db/catalog-db";
import { listA2ATasks } from "../../core/db/a2a-db";
import {
  createA2AWorkerLoop,
  type A2AWorkerLoopHandle,
  type A2AWorkerLoopTarget,
} from "../../core/runtime/a2a-worker-loop";
import { reconcileA2ATaskWorkerState } from "../../core/runtime/a2a-broker";
import { verifyA2AOutputArtifact } from "../../core/runtime/a2a-artifact-read";
import { reconcileBotProposals } from "../../core/runtime/bot-proposals";
import {
  runA2ATaskWorkerOnce,
  type A2ATaskPrepareCall,
  type A2AWorkerRunOutcome,
  type A2ATaskResponder,
} from "../../core/runtime/a2a-worker";
import {
  createA2ARecipientProposalSubmitter,
  createA2ATaskSnapshotGuard,
  resolveA2ARecipientRouteForWorker,
  runA2AAssetJobById,
} from "./harness-v2-routes";

function providerCenterOptionsFor(deps: ApiDeps) {
  return {
    ...(deps.configPath ? { configPath: deps.configPath } : {}),
    ...(deps.credentialsPath ? { credentialsPath: deps.credentialsPath } : {}),
    ...(deps.modelCatalogCachePath ? { modelCatalogCachePath: deps.modelCatalogCachePath } : {}),
    ...(deps.providerCenterEnv ? { env: deps.providerCenterEnv } : {}),
  };
}

const activeA2AAssetJobs = new Set<string>();

function kickA2AAssetJob(deps: ApiDeps, tenantId: string, jobId: string): void {
  const key = `${tenantId}:${jobId}`;
  if (activeA2AAssetJobs.has(key)) return;
  activeA2AAssetJobs.add(key);
  void runA2AAssetJobById(deps, tenantId, jobId)
    .catch(() => {
      // runner 會保存 job／task 狀態；背景執行錯誤不阻斷 queued A2A tasks。
    })
    .finally(() => {
      activeA2AAssetJobs.delete(key);
    });
}

export function createA2ATaskPrepareCall(deps: ApiDeps): A2ATaskPrepareCall {
  return (task, payload) => {
    try {
      const tenantDir = path.join(deps.tenantsRoot, task.tenant_id);
      const entry = loadBotEntry({
        registryDir: deps.registryDir,
        tenantDir,
        botId: task.to_bot_id,
      });
      if (!entry || !entry.available || entry.bot.status !== "active") {
        return { ok: false, code: "A2A_RECIPIENT_NOT_ALLOWED", message: "recipient 不存在或目前不可用" };
      }
      const resolvedRoute = resolveA2ARecipientRouteForWorker(deps, task);
      if (
        resolvedRoute.route.fingerprint !== task.recipient_route_fingerprint ||
        resolvedRoute.route.profile_id !== task.recipient_profile_id ||
        resolvedRoute.route.profile_revision !== task.recipient_profile_revision
      ) {
        return {
          ok: false,
          code: "A2A_TASK_STALE",
          message: "recipient route／profile 與 task 凍結欄位不一致",
        };
      }
      const parseList = (raw: string): string[] => {
        try {
          const parsed = JSON.parse(raw) as unknown;
          return Array.isArray(parsed)
            ? parsed.filter((item): item is string => typeof item === "string")
            : [];
        } catch {
          return [];
        }
      };
      const requestedTools = parseList(task.requested_tools_json);
      const routeTools = new Set<string>(resolvedRoute.route.tools);
      const missingTools = requestedTools.filter((tool) => !routeTools.has(tool));
      if (missingTools.length > 0) {
        return {
          ok: false,
          code: "A2A_CAPABILITY_NOT_AVAILABLE",
          message: `recipient route 不含 requested_tools：${missingTools.join(", ")}`,
        };
      }
      const requestedKinds = parseList(task.requested_proposal_kinds_json);
      const routeKinds = new Set<string>(resolvedRoute.route.proposal_kinds);
      const missingKinds = requestedKinds.filter((kind) => !routeKinds.has(kind));
      if (missingKinds.length > 0) {
        return {
          ok: false,
          code: "A2A_CAPABILITY_NOT_AVAILABLE",
          message: `recipient route 不含 requested_proposal_kinds：${missingKinds.join(", ")}`,
        };
      }
      const source = payload.source_scope;
      const brandId = pickString(source.brandId, source.brand_id, source.brand);
      const campaignId = pickString(source.campaignId, source.campaign_id, source.campaign);
      const stageId = pickString(source.stageId, source.stage_id);
      const purpose = payload.purpose as BotPurpose;
      const project =
        purpose === "execute" || purpose === "review"
          ? { brandId, campaignId, stageId, roleRef: entry.bot.role_ref }
          : undefined;
      const resolution = resolveBotModel({
        tenant: task.tenant_id,
        botId: task.to_bot_id,
        purpose,
        ...(project ? { project } : {}),
        registryDir: deps.registryDir,
        tenantDir,
        providerOptions: providerCenterOptionsFor(deps),
      });
      if (!resolution.available) {
        return {
          ok: false,
          code: resolution.reason_code ?? "A2A_MODEL_UNAVAILABLE",
          message: resolution.message,
        };
      }
      if (
        resolution.model.effective_bot_digest !== task.to_bot_digest ||
        resolution.model.resolved_model_digest !== task.to_resolved_model_digest
      ) {
        return {
          ok: false,
          code: "A2A_TASK_STALE",
          message: "recipient model snapshot 與 task 凍結欄位不一致",
        };
      }
      return {
        ok: true,
        model: {
          provider: resolution.model.provider,
          model: resolution.model.model,
          thinking: resolution.model.thinking,
          max_tokens: resolution.model.max_tokens ?? null,
          model_source: resolution.model.model_source,
          project_config_digest: resolution.model.project_config_digest,
        },
      };
    } catch (error) {
      return {
        ok: false,
        code: "A2A_TASK_STALE",
        message: error instanceof Error ? error.message : "無法解析 recipient model",
      };
    }
  };
}

export async function runA2ATaskOnce(
  deps: ApiDeps,
  params: {
    tenantId: string;
    taskId: string;
    attemptId?: string;
    leaseOwner?: string;
    leaseExpiresAt?: string;
    responder?: A2ATaskResponder;
    now?: string;
  },
): Promise<A2AWorkerRunOutcome> {
  if (!isA2AEnabled(deps)) {
    throw apiError(409, "A2A 尚未啟用", "A2A_DISABLED");
  }
  const responder = params.responder ?? deps.a2aTaskResponder;
  if (!responder) {
    throw apiError(409, "A2A worker responder 未設定", "A2A_RESPONDER_NOT_CONFIGURED");
  }
  const tenantDir = requireTenantDir(deps, params.tenantId);
  const db = CatalogDb.open(tenantDir);
  try {
    const guard = createA2ATaskSnapshotGuard(deps, db.db);
    const prepareCall = createA2ATaskPrepareCall(deps);
    const submitProposal = createA2ARecipientProposalSubmitter(deps);
    return await runA2ATaskWorkerOnce(db.db, {
      tenantId: params.tenantId,
      taskId: params.taskId,
      attemptId: params.attemptId ?? `att_${crypto.randomUUID()}`,
      leaseOwner: params.leaseOwner ?? `a2a-worker:${process.pid}`,
      leaseExpiresAt:
        params.leaseExpiresAt ?? new Date(Date.now() + 5 * 60 * 1000).toISOString(),
      guard,
      prepareCall,
      responder,
      verifyOutputArtifact: (task, ref) =>
        verifyA2AOutputArtifact({
          tenantDir,
          tenantId: task.tenant_id,
          db: db.db,
          task,
          ref,
        }),
      submitProposal,
      ...(params.now ? { now: params.now } : {}),
    });
  } finally {
    db.close();
  }
}


export function listQueuedA2ATasksForWorker(deps: ApiDeps): A2AWorkerLoopTarget[] {
  const targets: A2AWorkerLoopTarget[] = [];
  if (!fs.existsSync(deps.tenantsRoot)) return targets;
  for (const entry of fs.readdirSync(deps.tenantsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const tenantDir = path.join(deps.tenantsRoot, entry.name);
    if (!fs.existsSync(path.join(tenantDir, "tenant.yaml"))) continue;
    if (!fs.existsSync(path.join(tenantDir, "assets", "catalog.db"))) continue;
    try {
      const db = CatalogDb.open(tenantDir);
      try {
        const rows = listA2ATasks(db.db, {
          tenantId: entry.name,
          status: "queued",
          limit: 100,
        });
        for (const row of rows) {
          targets.push({ tenantId: row.tenant_id, taskId: row.task_id });
        }
      } finally {
        db.close();
      }
    } catch {
      // 壞 tenant 不阻擋其他 tenant；該 tenant 由 read API fail closed。
    }
  }
  return targets;
}

export function reconcileA2ATasksForWorker(deps: ApiDeps): void {
  if (!fs.existsSync(deps.tenantsRoot)) return;
  for (const entry of fs.readdirSync(deps.tenantsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const tenantDir = path.join(deps.tenantsRoot, entry.name);
    if (!fs.existsSync(path.join(tenantDir, "tenant.yaml"))) continue;
    if (!fs.existsSync(path.join(tenantDir, "assets", "catalog.db"))) continue;
    try {
      const db = CatalogDb.open(tenantDir);
      try {
        reconcileBotProposals(db.db);
        reconcileA2ATaskWorkerState(db.db, { tenantId: entry.name });
      } finally {
        db.close();
      }
    } catch {
      // 壞 tenant 不阻擋其他 tenant
    }
  }
}

/** 一次掃描同時 reconcile 並列出 queued task，避免每個 tick 對每 tenant 開兩次 DB。 */
export function reconcileAndListQueuedA2ATasksForWorker(deps: ApiDeps): A2AWorkerLoopTarget[] {
  const targets: A2AWorkerLoopTarget[] = [];
  if (!fs.existsSync(deps.tenantsRoot)) return targets;
  for (const entry of fs.readdirSync(deps.tenantsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const tenantDir = path.join(deps.tenantsRoot, entry.name);
    if (!fs.existsSync(path.join(tenantDir, "tenant.yaml"))) continue;
    if (!fs.existsSync(path.join(tenantDir, "assets", "catalog.db"))) continue;
    const plannedAssetJobIds: string[] = [];
    try {
      const db = CatalogDb.open(tenantDir);
      try {
        reconcileBotProposals(db.db);
        reconcileA2ATaskWorkerState(db.db, { tenantId: entry.name });
        const rows = listA2ATasks(db.db, {
          tenantId: entry.name,
          status: "queued",
          limit: 100,
        });
        for (const row of rows) {
          targets.push({ tenantId: row.tenant_id, taskId: row.task_id });
        }
        const planned = db.db
          .prepare(
            "SELECT id FROM asset_jobs WHERE tenant_id = ? AND a2a_task_id IS NOT NULL AND status = 'planned' ORDER BY created_at ASC LIMIT 10",
          )
          .all(entry.name) as Array<{ id?: unknown }>;
        for (const item of planned) {
          if (typeof item.id === "string" && item.id) plannedAssetJobIds.push(item.id);
        }
      } finally {
        db.close();
      }
      for (const jobId of plannedAssetJobIds) {
        kickA2AAssetJob(deps, entry.name, jobId);
      }
    } catch {
      // 壞 tenant 不阻擋其他 tenant；該 tenant 由 read API fail closed。
    }
  }
  return targets;
}

export function createA2AWorkerRuntimeLoop(
  deps: ApiDeps,
  options: { intervalMs?: number; maxPerTick?: number; signal?: AbortSignal; autoStart?: boolean } = {},
): A2AWorkerLoopHandle {
  if (!isA2AEnabled(deps)) {
    throw apiError(409, "A2A 尚未啟用", "A2A_DISABLED");
  }
  if (!deps.a2aTaskResponder) {
    throw apiError(409, "A2A worker responder 未設定", "A2A_RESPONDER_NOT_CONFIGURED");
  }
  return createA2AWorkerLoop({
    // 每 tick 一次 tenant scan：reconcile 與 listQueued 合併，避免重複開 DB。
    listQueued: () => reconcileAndListQueuedA2ATasksForWorker(deps),
    runTask: (target) =>
      runA2ATaskOnce(deps, { tenantId: target.tenantId, taskId: target.taskId }),
    ...(options.intervalMs !== undefined ? { intervalMs: options.intervalMs } : {}),
    ...(options.maxPerTick !== undefined ? { maxPerTick: options.maxPerTick } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.autoStart !== undefined ? { autoStart: options.autoStart } : {}),
  });
}

/**
 * Phase 3 A2A server 內部 worker（flag MANGO_A2A；無公開 HTTP endpoint）。
 *
 * 單次流程：claim（guard 重算）→ recipient model 準備 → beginA2ATaskCall（calls_started＋journal）
 * → responder → settle journal → append reply／output artifacts → completed。
 * 任何 model／snapshot 漂移或預算／fence 失敗一律 fail closed；provider 後失敗轉 needs_reconcile。
 */
import type { DatabaseSync } from "node:sqlite";
import type { A2ATaskRow } from "../db/a2a-db";
import type { A2ADispatchPayload } from "../../shared/a2a-types";
import { validateA2ADispatchPayload } from "./a2a-contracts";
import {
  A2ABrokerError,
  beginA2ATaskCall,
  claimA2ATaskWithGuards,
  completeA2ATask,
  failA2ATask,
  finishA2ATaskCall,
  markRunningA2ATaskNeedsReconcile,
  type A2ATaskSnapshotGuard,
  type A2ATaskCallUsage,
} from "./a2a-broker";
import {
  A2ADbError,
  appendA2AMessage,
  getA2ATaskById,
  insertA2AArtifact,
  listA2AMessages,
} from "../db/a2a-db";
import { insertBotAuditLog } from "../db/bot-db";
import type { A2AArtifactReadResult, A2AArtifactRefForVerify } from "./a2a-artifact-read";

export class A2AWorkerReconcileError extends Error {
  code: string;
  usage: A2ATaskCallUsage | null;
  constructor(code: string, message: string, usage: A2ATaskCallUsage | null = null) {
    super(message);
    this.name = "A2AWorkerReconcileError";
    this.code = code;
    this.usage = usage;
  }
}

export interface A2AWorkerModel {
  provider: string;
  model: string;
  thinking?: string | null;
  max_tokens?: number | null;
  model_source: string;
  project_config_digest?: string | null;
}

export type A2ATaskPrepareCallResult =
  | { ok: true; model: A2AWorkerModel }
  | { ok: false; code: string; message: string };

export type A2ATaskPrepareCall = (
  task: A2ATaskRow,
  payload: A2ADispatchPayload,
) => A2ATaskPrepareCallResult;

export interface A2ATaskResponderInput {
  tenantId: string;
  task: A2ATaskRow;
  payload: A2ADispatchPayload;
  model: A2AWorkerModel;
  call: {
    journalId: string;
    callIndex: number;
    fenceToken: number;
    attemptId: string;
  };
  message: string;
}

export interface A2ATaskResponderArtifact {
  kind: "asset_version" | "campaign_artifact" | "brief" | "verdict";
  brand_id?: string | null;
  campaign_id?: string | null;
  ref_id: string;
  version_id: string;
  sha256: string;
}

export interface A2ARecipientProposalInput {
  kind: string;
  payload: Record<string, unknown>;
  title?: string;
}

export interface A2ARecipientProposalSubmitInput {
  task: A2ATaskRow;
  payload: A2ADispatchPayload;
  proposal: A2ARecipientProposalInput;
  attemptId: string;
  fenceToken: number;
  journalId: string;
  now: string;
}

export type A2ARecipientProposalSubmitResult =
  | { ok: true; proposalId: string }
  | { ok: false; code: string; message: string };

export type A2ARecipientProposalSubmitter = (
  db: DatabaseSync,
  input: A2ARecipientProposalSubmitInput,
) => A2ARecipientProposalSubmitResult;

export interface A2ATaskResponderResult {
  text: string;
  artifacts?: A2ATaskResponderArtifact[];
  proposal?: A2ARecipientProposalInput;
  usage?: A2ATaskCallUsage | null;
}

export type A2ATaskResponder = (
  input: A2ATaskResponderInput,
) => Promise<A2ATaskResponderResult> | A2ATaskResponderResult;

export type A2AWorkerRunOutcome =
  | {
      outcome: "completed";
      task: A2ATaskRow;
      journalId: string;
      messageId: string;
      artifactIds: string[];
    }
  | {
      outcome: "waiting_approval";
      task: A2ATaskRow;
      journalId: string;
      messageId: string;
      proposalId: string;
    }
  | { outcome: "failed"; task: A2ATaskRow; code: string; message: string }
  | { outcome: "needs_reconcile"; task: A2ATaskRow; code: string; message: string }
  | { outcome: "stale"; task: A2ATaskRow; code: string; message: string }
  | { outcome: "expired"; task: A2ATaskRow; code: string; message: string }
  | { outcome: "not_claimable"; task: A2ATaskRow }
  | { outcome: "not_found" };

function requireTask(
  db: DatabaseSync,
  task: A2ATaskRow,
): A2ATaskRow {
  return getA2ATaskById(db, { taskId: task.task_id, tenantId: task.tenant_id }) ?? task;
}

function audit(
  db: DatabaseSync,
  task: A2ATaskRow,
  action: string,
  detail: Record<string, unknown>,
) {
  try {
    insertBotAuditLog(db, {
      tenant_id: task.tenant_id,
      bot_id: task.to_bot_id,
      effective_bot_digest: task.to_bot_digest,
      resolved_model_digest: task.to_resolved_model_digest,
      role_execution_context_digest: task.recipient_role_execution_context_digest,
      policy_digest: task.recipient_policy_digest,
      actor_type: "bot",
      actor_id: task.to_bot_id,
      action,
      route_fingerprint: task.recipient_route_fingerprint,
      decision: "allow",
      detail_json: JSON.stringify({ task_id: task.task_id, ...detail }),
    });
  } catch {
    // audit 為觀測記錄，不可覆蓋主要狀態轉移結果。
  }
}

function errorCodeOf(error: unknown, fallback: string): string {
  if (error instanceof A2ADbError || error instanceof A2ABrokerError) return error.code;
  if (error instanceof A2AWorkerReconcileError) return error.code;
  return fallback;
}

export async function runA2ATaskWorkerOnce(
  db: DatabaseSync,
  params: {
    tenantId: string;
    taskId: string;
    attemptId: string;
    leaseOwner: string;
    leaseExpiresAt: string;
    guard: A2ATaskSnapshotGuard;
    prepareCall: A2ATaskPrepareCall;
    responder: A2ATaskResponder;
    verifyOutputArtifact?: (task: A2ATaskRow, ref: A2AArtifactRefForVerify) => A2AArtifactReadResult;
    submitProposal?: A2ARecipientProposalSubmitter;
    now?: string;
  },
): Promise<A2AWorkerRunOutcome> {
  const now = params.now ?? new Date().toISOString();
  const claim = claimA2ATaskWithGuards(db, {
    tenantId: params.tenantId,
    taskId: params.taskId,
    attemptId: params.attemptId,
    leaseOwner: params.leaseOwner,
    leaseExpiresAt: params.leaseExpiresAt,
    guard: params.guard,
    now,
  });
  if (claim.outcome === "not_found") return { outcome: "not_found" };
  if (claim.outcome === "not_claimable") {
    return { outcome: "not_claimable", task: claim.task };
  }
  if (claim.outcome === "stale") {
    return { outcome: "stale", task: claim.task, code: claim.code, message: claim.message };
  }
  if (claim.outcome === "expired") {
    return { outcome: "expired", task: claim.task, code: claim.code, message: claim.message };
  }
  const task = claim.task;
  audit(db, task, "a2a_claimed", { attempt_id: params.attemptId, fence_token: task.fence_token });

  const fail = (code: string, message: string): A2AWorkerRunOutcome => {
    failA2ATask(db, {
      taskId: task.task_id,
      tenantId: task.tenant_id,
      attemptId: params.attemptId,
      fenceToken: task.fence_token,
      errorCode: code,
      now,
    });
    const updated = requireTask(db, task);
    audit(db, updated, "a2a_task_failed", { error_code: code });
    return { outcome: "failed", task: updated, code, message };
  };

  let parsedPayload: unknown;
  try {
    const createdMs = Date.parse(task.created_at);
    const expiresMs = Date.parse(task.expires_at);
    const ttlSec =
      Number.isFinite(createdMs) && Number.isFinite(expiresMs)
        ? Math.max(60, Math.min(86400, Math.round((expiresMs - createdMs) / 1000)))
        : 3600;
    parsedPayload = {
      to_bot_id: task.to_bot_id,
      source_scope: JSON.parse(task.source_scope_json) as unknown,
      write_target: task.write_target_json ? (JSON.parse(task.write_target_json) as unknown) : null,
      handoff_brief: task.handoff_brief,
      requested_tools: JSON.parse(task.requested_tools_json) as unknown,
      requested_proposal_kinds: JSON.parse(task.requested_proposal_kinds_json) as unknown,
      output_contract: JSON.parse(task.output_contract_json) as unknown,
      artifact_grants: JSON.parse(task.artifact_grants_json) as unknown,
      purpose: task.purpose,
      budget: JSON.parse(task.budget_json) as unknown,
      ttl_sec: ttlSec,
      parent_task_id: task.parent_task_id,
      expected_sha256: null,
    };
  } catch {
    return fail("A2A_INVALID_BODY", "task dispatch payload 無法重建");
  }
  const parsed = validateA2ADispatchPayload(parsedPayload);
  if (!parsed.ok) return fail(parsed.issue.code, parsed.issue.message);
  const payload = parsed.value;

  if (payload.output_contract.kind === "proposal" && !params.submitProposal) {
    return fail(
      "A2A_WAITING_APPROVAL_NOT_IMPLEMENTED",
      "output_contract=proposal 的 waiting_approval submitters 尚未接線",
    );
  }

  let briefMessageId: string | null = null;
  try {
    const existing = listA2AMessages(db, { taskId: task.task_id, tenantId: task.tenant_id });
    const brief = existing.find((message) => message.kind === "brief");
    if (brief) {
      briefMessageId = brief.message_id;
    } else {
      const created = appendA2AMessage(db, {
        taskId: task.task_id,
        tenantId: task.tenant_id,
        senderBotId: task.from_bot_id,
        kind: "brief",
        contentText: task.handoff_brief,
        now,
      });
      briefMessageId = created.message_id;
    }
  } catch (error) {
    return fail(errorCodeOf(error, "A2A_BRIEF_MESSAGE_FAILED"), error instanceof Error ? error.message : "無法寫入 brief message");
  }

  const prepared = params.prepareCall(task, payload);
  if (!prepared.ok) {
    return fail(prepared.code, prepared.message);
  }

  const preCallCheck = params.guard(task);
  if (!preCallCheck.ok) {
    return fail(preCallCheck.code, preCallCheck.message);
  }
  if (
    preCallCheck.executionDigest !== task.confirmation_digest ||
    preCallCheck.executionDigest !== task.execution_digest
  ) {
    return fail("A2A_TASK_STALE", "paid step 前 execution digest 與確認 digest 不一致");
  }

  let call: { task: A2ATaskRow; journalId: string; callIndex: number };
  try {
    call = beginA2ATaskCall(db, {
      taskId: task.task_id,
      tenantId: task.tenant_id,
      attemptId: params.attemptId,
      fenceToken: task.fence_token,
      provider: prepared.model.provider,
      model: prepared.model.model,
      thinking: prepared.model.thinking ?? null,
      maxTokens: prepared.model.max_tokens ?? null,
      modelSource: prepared.model.model_source,
      projectConfigDigest: prepared.model.project_config_digest ?? null,
      providerIdempotencyKey: `${task.task_id}:${params.attemptId}:call-${task.calls_started + 1}`,
      now,
    });
  } catch (error) {
    if (error instanceof A2ABrokerError) {
      if (error.code === "BUDGET_EXCEEDED") return fail(error.code, error.message);
      if (error.code === "A2A_TASK_EXPIRED") {
        markRunningA2ATaskNeedsReconcile(db, {
          taskId: task.task_id,
          tenantId: task.tenant_id,
          attemptId: params.attemptId,
          fenceToken: task.fence_token,
          errorCode: error.code,
          now,
        });
        const updated = requireTask(db, task);
        audit(db, updated, "reconcile_marked", { error_code: error.code });
        return { outcome: "needs_reconcile", task: updated, code: error.code, message: error.message };
      }
      if (error.code === "A2A_FENCE_MISMATCH" || error.code === "A2A_TASK_NOT_RUNNING") {
        return { outcome: "not_claimable", task: requireTask(db, task) };
      }
    }
    return fail(errorCodeOf(error, "A2A_CALL_START_FAILED"), error instanceof Error ? error.message : "無法開始 A2A 呼叫");
  }

  let responderResult: A2ATaskResponderResult;
  try {
    responderResult = await params.responder({
      tenantId: task.tenant_id,
      task: call.task,
      payload,
      model: prepared.model,
      call: {
        journalId: call.journalId,
        callIndex: call.callIndex,
        fenceToken: call.task.fence_token,
        attemptId: params.attemptId,
      },
      message: task.handoff_brief,
    });
  } catch (error) {
    const code = errorCodeOf(error, "A2A_RESPONDER_FAILED");
    finishA2ATaskCall(db, {
      journalId: call.journalId,
      tenantId: task.tenant_id,
      taskId: task.task_id,
      attemptId: params.attemptId,
      fenceToken: call.task.fence_token,
      status: error instanceof A2AWorkerReconcileError ? "unknown" : "failed",
      usage: error instanceof A2AWorkerReconcileError ? (error.usage ?? null) : null,
      errorCode: code,
      now,
    });
    if (error instanceof A2AWorkerReconcileError) {
      markRunningA2ATaskNeedsReconcile(db, {
        taskId: task.task_id,
        tenantId: task.tenant_id,
        attemptId: params.attemptId,
        fenceToken: call.task.fence_token,
        errorCode: code,
        now,
      });
      const updated = requireTask(db, task);
      audit(db, updated, "reconcile_marked", { error_code: code });
      return { outcome: "needs_reconcile", task: updated, code, message: error.message };
    }
    return fail(code, error instanceof Error ? error.message : "A2A responder 失敗");
  }

  try {
    const settled = finishA2ATaskCall(db, {
      journalId: call.journalId,
      tenantId: task.tenant_id,
      taskId: task.task_id,
      attemptId: params.attemptId,
      fenceToken: call.task.fence_token,
      status: "finished",
      usage: responderResult.usage ?? null,
      now,
    });
    if (!settled) {
      throw new A2AWorkerReconcileError("A2A_JOURNAL_SETTLE_FAILED", "call journal 無法結案");
    }
    const ensureSnapshotBeforeSideEffect = (): void => {
      const recheck = params.guard(call.task);
      if (!recheck.ok) {
        throw new A2AWorkerReconcileError(recheck.code, recheck.message);
      }
      if (
        recheck.executionDigest !== call.task.confirmation_digest ||
        recheck.executionDigest !== call.task.execution_digest
      ) {
        throw new A2AWorkerReconcileError(
          "A2A_TASK_STALE",
          "side effect 前 execution digest 與確認 digest 不一致",
        );
      }
    };
    ensureSnapshotBeforeSideEffect();
    const replyText =
      responderResult.text.length > 8000
        ? `${responderResult.text.slice(0, 7999)}…`
        : responderResult.text;
    const reply = appendA2AMessage(db, {
      taskId: task.task_id,
      tenantId: task.tenant_id,
      senderBotId: task.to_bot_id,
      kind: "reply",
      contentText: replyText,
      replyTo: briefMessageId,
      now,
    });
    const artifacts = responderResult.artifacts ?? [];
    const contract = payload.output_contract;
    if (contract.kind === "proposal") {
      if (artifacts.length > 0) {
        throw new A2AWorkerReconcileError(
          "A2A_OUTPUT_CONTRACT_VIOLATION",
          "output_contract=proposal 不可回傳 artifacts",
        );
      }
      if (!responderResult.proposal) {
        throw new A2AWorkerReconcileError(
          "A2A_OUTPUT_CONTRACT_VIOLATION",
          "output_contract=proposal 必須回傳 proposal",
        );
      }
      ensureSnapshotBeforeSideEffect();
      const submitted = params.submitProposal!(db, {
        task: call.task,
        payload,
        proposal: responderResult.proposal,
        attemptId: params.attemptId,
        fenceToken: call.task.fence_token,
        journalId: call.journalId,
        now,
      });
      if (!submitted.ok) {
        return fail(submitted.code, submitted.message);
      }
      const waitingTask = requireTask(db, task);
      if (
        waitingTask.status !== "waiting_approval" ||
        waitingTask.pending_proposal_id !== submitted.proposalId
      ) {
        throw new A2AWorkerReconcileError(
          "A2A_WAITING_APPROVAL_LINK_FAILED",
          "task 未進入 waiting_approval 或 pending_proposal_id 不一致",
        );
      }
      audit(db, waitingTask, "a2a_waiting_approval", {
        proposal_id: submitted.proposalId,
        journal_id: call.journalId,
      });
      return {
        outcome: "waiting_approval",
        task: waitingTask,
        journalId: call.journalId,
        messageId: reply.message_id,
        proposalId: submitted.proposalId,
      };
    }
    if (contract.kind === "verdict" && artifacts.length > 0) {
      throw new A2AWorkerReconcileError(
        "A2A_OUTPUT_CONTRACT_VIOLATION",
        "output_contract=verdict 不可回傳 artifacts",
      );
    }
    if (contract.kind === "artifact_refs") {
      if (artifacts.length === 0) {
        throw new A2AWorkerReconcileError(
          "A2A_OUTPUT_CONTRACT_VIOLATION",
          "output_contract=artifact_refs 必須回傳至少一筆 artifact",
        );
      }
      if (artifacts.length > contract.max_items) {
        throw new A2AWorkerReconcileError(
          "A2A_OUTPUT_CONTRACT_VIOLATION",
          `artifact 數量超過 output_contract.max_items=${contract.max_items}`,
        );
      }
    }
    const artifactIds: string[] = [];
    for (const artifact of artifacts) {
      ensureSnapshotBeforeSideEffect();
      if (!params.verifyOutputArtifact) {
        throw new A2AWorkerReconcileError(
          "A2A_ARTIFACT_VERIFY_UNAVAILABLE",
          "output artifact 缺少可用的完整性／scope 驗證器",
        );
      }
      const verified = params.verifyOutputArtifact(call.task, {
        kind: artifact.kind,
        tenant_id: task.tenant_id,
        brand_id: artifact.brand_id ?? null,
        campaign_id: artifact.campaign_id ?? null,
        ref_id: artifact.ref_id,
        version_id: artifact.version_id,
        sha256: artifact.sha256,
      });
      if (!verified.ok) {
        throw new A2AWorkerReconcileError(verified.code, verified.message);
      }
      const inserted = insertA2AArtifact(db, {
        taskId: task.task_id,
        tenantId: task.tenant_id,
        direction: "output",
        kind: artifact.kind,
        brandId: artifact.brand_id ?? null,
        campaignId: artifact.campaign_id ?? null,
        refId: artifact.ref_id,
        versionId: artifact.version_id,
        sha256: artifact.sha256,
        grantSource: "recipient_scope",
        now,
      });
      artifactIds.push(inserted.artifact_id);
    }
    if (
      !completeA2ATask(db, {
        taskId: task.task_id,
        tenantId: task.tenant_id,
        attemptId: params.attemptId,
        fenceToken: call.task.fence_token,
        now,
      })
    ) {
      throw new A2AWorkerReconcileError("A2A_TASK_FENCE_MISMATCH", "A2A task 無法完成（fence 已失效）");
    }
    const updated = requireTask(db, task);
    audit(db, updated, "a2a_task_completed", { journal_id: call.journalId });
    return {
      outcome: "completed",
      task: updated,
      journalId: call.journalId,
      messageId: reply.message_id,
      artifactIds,
    };
  } catch (error) {
    const code = errorCodeOf(error, "A2A_PERSIST_FAILED");
    markRunningA2ATaskNeedsReconcile(db, {
      taskId: task.task_id,
      tenantId: task.tenant_id,
      attemptId: params.attemptId,
      fenceToken: call.task.fence_token,
      errorCode: code,
      now,
    });
    const updated = requireTask(db, task);
    audit(db, updated, "reconcile_marked", { error_code: code });
    return {
      outcome: "needs_reconcile",
      task: updated,
      code,
      message: error instanceof Error ? error.message : "A2A result 無法保存",
    };
  }
}

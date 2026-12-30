/**
 * Durable bot_proposals runtime（proposal §7.1 / §7.2）。
 *
 * - pending → confirmed → applying → applied / failed / needs_reconcile
 * - pending → rejected / expired / stale
 * - confirmation_digest 人確認時凍結；apply 前以當下 state 重算 execution_digest。
 * - CAS + fence_token + lease；DB transaction 不跨 handler 執行。
 */
import type { DatabaseSync } from "node:sqlite";
import { canonicalJson } from "./assistant-harness-router";
import { sha256Text } from "./yaml-guard";
import {
  claimBotProposalForApply,
  completeBotProposalApply,
  failBotProposalApply,
  getBotProposalById,
  markBotProposalConfirmed,
  markBotProposalExpiredByTimeout,
  markBotProposalNeedsReconcile,
  markBotProposalRejected,
  markBotProposalStale,
  reconcileBotProposalState,
  resolveBotProposalReconcile,
  type BotProposalRow,
} from "../db/bot-db";

export const PROPOSAL_CONFIRMATION_PREVIEW_VERSION = "preview-v1";
export const PROPOSAL_CONFIRMATION_DIGEST_VERSION = "conf-v2";

export class BotProposalError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "BotProposalError";
    this.status = status;
    this.code = code;
  }
}

export class BotProposalNeedsReconcileError extends Error {
  code: string;
  constructor(message: string, code = "PROPOSAL_NEEDS_RECONCILE") {
    super(message);
    this.name = "BotProposalNeedsReconcileError";
    this.code = code;
  }
}

export interface BotProposalExecutionSnapshot {
  effective_bot_digest: string;
  resolved_model_digest: string | null;
  project_config_digest: string | null;
  role_execution_context_digest: string;
  policy_digest: string;
  route_fingerprint: string;
  scope_key: string;
  source_scope: unknown;
  write_target: unknown;
}

function parseJsonOrNull(value: string | null): unknown {
  if (value === null || value === "") return null;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

/**
 * §7.1 唯一 confirmation_digest 公式（generic；A2A extension 待 Phase 3 接入）。
 * executionDigest 使用同一公式，但 execution 欄位由 caller 的當下 state 提供。
 */
export function computeBotProposalConfirmationDigest(
  row: BotProposalRow,
  confirmedBy: string,
  execution?: BotProposalExecutionSnapshot,
  a2aExtension: unknown = null,
): string {
  const snapshot = execution ?? {
    effective_bot_digest: row.effective_bot_digest,
    resolved_model_digest: row.resolved_model_digest,
    project_config_digest: row.project_config_digest,
    role_execution_context_digest: row.role_execution_context_digest,
    policy_digest: row.policy_digest,
    route_fingerprint: row.route_fingerprint,
    scope_key: row.scope_key,
    source_scope: parseJsonOrNull(row.source_scope_json),
    write_target: parseJsonOrNull(row.write_target_json),
  };
  return sha256Text(
    canonicalJson({
      confirmation_digest_version: PROPOSAL_CONFIRMATION_DIGEST_VERSION,
      base: {
        proposal_id: row.proposal_id,
        tenant: row.tenant_id,
        bot_id: row.bot_id,
        kind: row.kind,
        idempotency_digest: row.idempotency_digest,
        effective_bot_digest: snapshot.effective_bot_digest,
        resolved_model_digest: snapshot.resolved_model_digest,
        project_config_digest: snapshot.project_config_digest,
        role_execution_context_digest: snapshot.role_execution_context_digest,
        policy_digest: snapshot.policy_digest,
        route_fingerprint: snapshot.route_fingerprint,
        scope_key: snapshot.scope_key,
        source_scope: snapshot.source_scope,
        write_target: snapshot.write_target,
        target: parseJsonOrNull(row.target_json),
        payload: parseJsonOrNull(row.payload_json),
        confirmation_preview_version: PROPOSAL_CONFIRMATION_PREVIEW_VERSION,
        confirmed_by: confirmedBy,
        grantor_principal: row.grantor_principal,
        grantor_scope_json: parseJsonOrNull(row.grantor_scope_json),
        grantor_route_fingerprint: row.grantor_route_fingerprint,
        grantor_grant_count: row.grantor_grant_count,
      },
      a2a: a2aExtension ?? null,
    }),
  );
}

function assertTenantBot(row: BotProposalRow | null, tenantId: string, botId: string): BotProposalRow {
  if (!row || row.tenant_id !== tenantId || row.bot_id !== botId) {
    throw new BotProposalError(404, "PROPOSAL_NOT_FOUND", "找不到 proposal。");
  }
  return row;
}

export function confirmBotProposal(
  db: DatabaseSync,
  params: {
    proposalId: string;
    tenantId: string;
    botId: string;
    confirmedBy: string;
    grantor?: {
      scopeJson: string;
      routeFingerprint?: string | null;
      grantCount: number;
    };
    a2aExtension?: unknown;
    now?: string;
    onExpired?: (db: DatabaseSync, row: BotProposalRow) => void;
  },
): BotProposalRow {
  const now = params.now ?? new Date().toISOString();
  const row = assertTenantBot(
    getBotProposalById(db, params.proposalId),
    params.tenantId,
    params.botId,
  );
  if (row.kind === "dispatch_a2a_task" && params.a2aExtension === undefined) {
    throw new BotProposalError(409, "A2A_CONFIRM_REQUIRED", "A2A 提案需要完整的 extension digest 才能確認。");
  }
  if (row.status === "pending") {
    if (row.expires_at < now) {
      db.exec("BEGIN IMMEDIATE");
      try {
        markBotProposalExpiredByTimeout(db, { proposalId: row.proposal_id, now });
        params.onExpired?.(db, row);
        db.exec("COMMIT");
      } catch (error) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // 交易已回滾
        }
        throw error;
      }
      throw new BotProposalError(409, "PROPOSAL_EXPIRED", "proposal 已過期，請重新產生。");
    }
    const rowForDigest = params.grantor
      ? {
          ...row,
          grantor_principal: params.confirmedBy,
          grantor_scope_json: params.grantor.scopeJson,
          grantor_route_fingerprint: params.grantor.routeFingerprint ?? null,
          grantor_grant_count: params.grantor.grantCount,
        }
      : row;
    const digest = computeBotProposalConfirmationDigest(
      rowForDigest,
      params.confirmedBy,
      undefined,
      params.a2aExtension,
    );
    const changed = markBotProposalConfirmed(db, {
      proposalId: row.proposal_id,
      tenantId: row.tenant_id,
      botId: row.bot_id,
      confirmedBy: params.confirmedBy,
      confirmationDigest: digest,
      ...(params.grantor
        ? {
            grantor: {
              principal: params.confirmedBy,
              scopeJson: params.grantor.scopeJson,
              routeFingerprint: params.grantor.routeFingerprint ?? null,
              grantCount: params.grantor.grantCount,
            },
          }
        : {}),
      now,
    });
    const after = getBotProposalById(db, row.proposal_id);
    if (!changed) {
      const current = assertTenantBot(after, params.tenantId, params.botId);
      if (
        current.status === "confirmed" &&
        current.confirmed_by === params.confirmedBy &&
        current.confirmation_digest ===
          computeBotProposalConfirmationDigest(
            current,
            params.confirmedBy,
            undefined,
            params.a2aExtension,
          )
      ) {
        return current;
      }
      throw new BotProposalError(409, "PROPOSAL_CONFLICT", "proposal 狀態已改變，請重新整理。");
    }
    return after!;
  }
  if (
    row.status === "confirmed" &&
    row.confirmed_by === params.confirmedBy &&
    row.confirmation_digest ===
      computeBotProposalConfirmationDigest(row, params.confirmedBy, undefined, params.a2aExtension)
  ) {
    return row;
  }
  throw new BotProposalError(409, "PROPOSAL_NOT_PENDING", `proposal 狀態為 ${row.status}，不可確認。`);
}

export function rejectBotProposal(
  db: DatabaseSync,
  params: {
    proposalId: string;
    tenantId: string;
    botId: string;
    rejectedBy: string;
    reason?: string;
    now?: string;
    onRejected?: (db: DatabaseSync, row: BotProposalRow) => void;
  },
): BotProposalRow {
  const row = assertTenantBot(
    getBotProposalById(db, params.proposalId),
    params.tenantId,
    params.botId,
  );
  if (row.status === "rejected") return row;
  if (row.status !== "pending") {
    throw new BotProposalError(409, "PROPOSAL_NOT_PENDING", `proposal 狀態為 ${row.status}，不可拒絕。`);
  }
  db.exec("BEGIN IMMEDIATE");
  try {
    const changed = markBotProposalRejected(db, {
      proposalId: row.proposal_id,
      tenantId: row.tenant_id,
      botId: row.bot_id,
      rejectedBy: params.rejectedBy,
      ...(params.reason ? { reason: params.reason } : {}),
      ...(params.now ? { now: params.now } : {}),
    });
    if (!changed) {
      db.exec("ROLLBACK");
      throw new BotProposalError(409, "PROPOSAL_CONFLICT", "proposal 狀態已改變，請重新整理。");
    }
    const updated = getBotProposalById(db, row.proposal_id)!;
    params.onRejected?.(db, updated);
    db.exec("COMMIT");
    return updated;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // 交易可能已回滾
    }
    throw error;
  }
}

export interface ApplyBotProposalResult {
  applied: boolean;
  already_applied?: boolean;
  proposal: BotProposalRow;
}

/**
 * confirmed → applying（CAS + lease）→ handler → applied/failed。
 * handler 失敗若屬「結果未知」請丟 BotProposalNeedsReconcileError（進 needs_reconcile，不自動重跑）。
 */
export async function applyBotProposal(
  db: DatabaseSync,
  params: {
    proposalId: string;
    tenantId: string;
    botId: string;
    operator: string;
    execution: BotProposalExecutionSnapshot;
    attemptId: string;
    leaseOwner: string;
    leaseExpiresAt: string;
    a2aExtension?: unknown;
    now?: string;
    handler: (proposal: BotProposalRow) => Promise<unknown>;
    onApplied?: (db: DatabaseSync, proposal: BotProposalRow, resultJson: string | null) => void;
    onStale?: (db: DatabaseSync, row: BotProposalRow) => void;
    onExpired?: (db: DatabaseSync, row: BotProposalRow) => void;
    onFailed?: (db: DatabaseSync, row: BotProposalRow) => void;
    onNeedsReconcile?: (db: DatabaseSync, row: BotProposalRow) => void;
  },
): Promise<ApplyBotProposalResult> {
  const now = params.now ?? new Date().toISOString();
  const row = assertTenantBot(
    getBotProposalById(db, params.proposalId),
    params.tenantId,
    params.botId,
  );
  if (row.status === "applied") {
    return { applied: false, already_applied: true, proposal: row };
  }
  if (row.status !== "confirmed") {
    if (row.status === "applying") {
      throw new BotProposalError(409, "PROPOSAL_IN_PROGRESS", "proposal 正在套用中。");
    }
    if (row.status === "needs_reconcile") {
      throw new BotProposalError(409, "PROPOSAL_NEEDS_RECONCILE", "proposal 需要人工對帳。");
    }
    throw new BotProposalError(409, "PROPOSAL_NOT_CONFIRMED", `proposal 狀態為 ${row.status}，不可套用。`);
  }
  if (row.confirmed_by !== params.operator) {
    throw new BotProposalError(403, "CONFIRMATION_ACTOR_MISMATCH", "只有確認這個提案的人可以套用。");
  }
  if (row.kind === "dispatch_a2a_task" && params.a2aExtension === undefined) {
    throw new BotProposalError(409, "A2A_APPLY_REQUIRES_EXTENSION", "A2A 提案套用需要完整的 extension snapshot。");
  }
  const confirmationDigest = row.confirmation_digest ?? computeBotProposalConfirmationDigest(row, row.confirmed_by ?? "");
  const executionDigest = computeBotProposalConfirmationDigest(
    row,
    row.confirmed_by ?? "",
    params.execution,
    params.a2aExtension,
  );
  if (executionDigest !== confirmationDigest) {
    db.exec("BEGIN IMMEDIATE");
    try {
      markBotProposalStale(db, {
        proposalId: row.proposal_id,
        tenantId: row.tenant_id,
        botId: row.bot_id,
        errorCode: "PROPOSAL_STALE",
        now,
      });
      params.onStale?.(db, row);
      db.exec("COMMIT");
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // 交易已回滾
      }
      throw error;
    }
    throw new BotProposalError(409, "PROPOSAL_STALE", "提案確認後設定已改變，請重新產生提案。");
  }
  if (row.expires_at < now) {
    db.exec("BEGIN IMMEDIATE");
    try {
      markBotProposalExpiredByTimeout(db, { proposalId: row.proposal_id, now });
      params.onExpired?.(db, row);
      db.exec("COMMIT");
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // 交易已回滾
      }
      throw error;
    }
    throw new BotProposalError(409, "PROPOSAL_EXPIRED", "proposal 已過期，請重新產生。");
  }
  const claimed = claimBotProposalForApply(db, {
    proposalId: row.proposal_id,
    tenantId: row.tenant_id,
    botId: row.bot_id,
    operator: params.operator,
    attemptId: params.attemptId,
    leaseOwner: params.leaseOwner,
    leaseExpiresAt: params.leaseExpiresAt,
    confirmationDigest,
    executionDigest,
    now,
  });
  const claimedRow = getBotProposalById(db, row.proposal_id);
  if (!claimed) {
    if (claimedRow?.status === "applied") {
      return { applied: false, already_applied: true, proposal: claimedRow };
    }
    throw new BotProposalError(409, "PROPOSAL_CONFLICT", "proposal 狀態已改變，請重新整理。");
  }
  const fenceToken = claimedRow!.fence_token;
  try {
    const result = await params.handler(claimedRow!);
    const resultJson = result === undefined ? null : JSON.stringify(result);
    db.exec("BEGIN IMMEDIATE");
    try {
      const done = completeBotProposalApply(db, {
        proposalId: row.proposal_id,
        fenceToken,
        resultJson,
        now: params.now ?? new Date().toISOString(),
      });
      if (!done) {
        db.exec("ROLLBACK");
        throw new BotProposalError(409, "PROPOSAL_FENCE_MISMATCH", "proposal 已被其他操作接手。");
      }
      const appliedRow = getBotProposalById(db, row.proposal_id)!;
      params.onApplied?.(db, appliedRow, resultJson);
      db.exec("COMMIT");
      return { applied: true, proposal: getBotProposalById(db, row.proposal_id)! };
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // 交易可能已回滾
      }
      throw error;
    }
  } catch (error) {
    if (error instanceof BotProposalError && error.code === "PROPOSAL_FENCE_MISMATCH") throw error;
    if (error instanceof BotProposalNeedsReconcileError) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const changed = markBotProposalNeedsReconcile(db, {
          proposalId: row.proposal_id,
          fenceToken,
          errorCode: error.code,
          now: params.now ?? new Date().toISOString(),
        });
        if (changed) {
          const updated = getBotProposalById(db, row.proposal_id);
          if (updated) params.onNeedsReconcile?.(db, updated);
        }
        db.exec("COMMIT");
      } catch (syncError) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // 交易已回滾
        }
        throw syncError;
      }
      throw error;
    }
    db.exec("BEGIN IMMEDIATE");
    try {
      const changed = failBotProposalApply(db, {
        proposalId: row.proposal_id,
        fenceToken,
        errorCode: "PROPOSAL_APPLY_FAILED",
        now: params.now ?? new Date().toISOString(),
      });
      if (changed) {
        const updated = getBotProposalById(db, row.proposal_id);
        if (updated) params.onFailed?.(db, updated);
      }
      db.exec("COMMIT");
    } catch (syncError) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // 交易已回滾
      }
      throw syncError;
    }
    throw error;
  }
}

export function reconcileBotProposals(db: DatabaseSync, now = new Date().toISOString()) {
  return reconcileBotProposalState(db, now);
}

export function resolveReconcileBotProposal(
  db: DatabaseSync,
  params: {
    proposalId: string;
    outcome: "applied" | "failed";
    resultJson?: string | null;
    errorCode?: string | null;
    now?: string;
  },
): boolean {
  return resolveBotProposalReconcile(db, params);
}

/**
 * Phase 3 A2A digest helpers（純函式；flag MANGO_A2A；不讀 DB／不呼叫 provider）。
 *
 * - idempotency_digest 只含穩定 client command/payload，不含 model／route／grantor。
 * - A2A extension material 供 confirmation_digest / execution_digest 共用（排序去重 canonical）。
 */
import { canonicalJson } from "./assistant-harness-router";
import { sha256Text } from "./yaml-guard";
import { validateA2ADispatchPayload } from "./a2a-contracts";
import type { BotProposalRow } from "../db/bot-db";
import type {
  A2AArtifactGrant,
  A2AContractResult,
  A2ADispatchPayload,
  A2ARecipientSnapshot,
} from "../../shared/a2a-types";

function canonicalGrants(grants: A2AArtifactGrant[]): A2AArtifactGrant[] {
  const normalized = grants
    .map((grant) => ({
      kind: grant.kind,
      tenant_id: grant.tenant_id,
      brand_id: grant.brand_id ?? null,
      campaign_id: grant.campaign_id ?? null,
      ref_id: grant.ref_id,
      version_id: grant.version_id,
      sha256: grant.sha256.toLowerCase(),
    }))
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  const out: A2AArtifactGrant[] = [];
  const seen = new Set<string>();
  for (const grant of normalized) {
    const key = JSON.stringify(grant);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(grant);
    }
  }
  return out;
}

function sortedUnique(values: string[]): string[] {
  return [...new Set(values.map((item) => item.trim()).filter(Boolean))].sort();
}

/** §8.3 idempotency_digest：只含 tenant + 穩定 payload，不含 model/route/grantor。 */
export function computeA2ADispatchIdempotencyDigest(input: {
  tenant: string;
  payload: A2ADispatchPayload;
  expected_sha256?: string | null;
}): string {
  const p = input.payload;
  return sha256Text(
    canonicalJson({
      digest_version: "idem-v1",
      tenant: input.tenant,
      kind: "dispatch_a2a_task",
      to_bot_id: p.to_bot_id,
      source_scope: p.source_scope,
      write_target: p.write_target ?? null,
      handoff_brief: p.handoff_brief,
      requested_tools: sortedUnique(p.requested_tools),
      requested_proposal_kinds: sortedUnique(p.requested_proposal_kinds),
      output_contract: p.output_contract,
      artifact_grants: canonicalGrants(p.artifact_grants),
      purpose: p.purpose,
      budget: p.budget,
      ttl_sec: p.ttl_sec,
      parent_task_id: p.parent_task_id ?? null,
      expected_sha256: input.expected_sha256 ?? p.expected_sha256 ?? null,
    }),
  );
}

export interface A2AExtensionMaterial {
  from_bot_id: string;
  from_bot_digest: string;
  from_resolved_model_digest: string;
  sender_route_fingerprint: string;
  sender_policy_digest: string;
  sender_role_execution_context_digest: string;
  to_bot_id: string;
  to_bot_digest: string;
  to_resolved_model_digest: string;
  recipient_route_fingerprint: string;
  recipient_policy_digest: string;
  recipient_role_execution_context_digest: string;
  recipient_profile_id: string;
  recipient_profile_revision: number;
  source_scope: Record<string, unknown>;
  write_target: Record<string, unknown> | null;
  handoff_brief: string;
  requested_tools: string[];
  requested_proposal_kinds: string[];
  output_contract: A2ADispatchPayload["output_contract"];
  artifact_grants: A2AArtifactGrant[];
  purpose: A2ADispatchPayload["purpose"];
  budget: A2ADispatchPayload["budget"];
  ttl_sec: number;
  parent_task_id: string | null;
  hop: number;
  visited_bots: string[];
}

export interface A2AExtensionMaterialInput extends Omit<
  A2AExtensionMaterial,
  "requested_tools" | "requested_proposal_kinds" | "artifact_grants" | "write_target" | "parent_task_id" | "visited_bots"
> {
  requested_tools: readonly string[];
  requested_proposal_kinds: readonly string[];
  artifact_grants: readonly A2AArtifactGrant[];
  write_target?: Record<string, unknown> | null;
  parent_task_id?: string | null;
  visited_bots?: readonly string[];
}

export function buildA2AExtensionMaterial(input: A2AExtensionMaterialInput): A2AExtensionMaterial {
  return {
    ...input,
    requested_tools: sortedUnique([...input.requested_tools]),
    requested_proposal_kinds: sortedUnique([...input.requested_proposal_kinds]),
    artifact_grants: canonicalGrants([...input.artifact_grants]),
    write_target: input.write_target ?? null,
    parent_task_id: input.parent_task_id ?? null,
    visited_bots: sortedUnique([...(input.visited_bots ?? [])]),
  };
}


export interface A2AExtensionRowOverrides {
  /** Apply 時以當下 recipient 狀態重建，用於偵測 recipient snapshot 漂移。 */
  recipient?: A2ARecipientSnapshot;
  hop?: number;
  visited_bots?: readonly string[];
}

/** 由 durable dispatch proposal row 重建 A2A extension material；缺任何 snapshot 欄位一律 fail closed。 */
export function buildA2AExtensionFromProposalRow(
  row: BotProposalRow,
  overrides: A2AExtensionRowOverrides = {},
): A2AContractResult<A2AExtensionMaterial> {
  if (row.kind !== "dispatch_a2a_task") {
    return { ok: false, issue: { code: "A2A_INVALID_PROPOSAL", message: "proposal 不是 dispatch_a2a_task" } };
  }
  let payloadRaw: unknown;
  try {
    payloadRaw = JSON.parse(row.payload_json) as unknown;
  } catch {
    return { ok: false, issue: { code: "A2A_INVALID_BODY", message: "dispatch payload 不是合法 JSON" } };
  }
  const parsed = validateA2ADispatchPayload(payloadRaw);
  if (!parsed.ok) return parsed;
  const payload = parsed.value;
  const recipient = overrides.recipient ?? {
    to_bot_id: row.to_bot_id ?? "",
    to_bot_digest: row.to_bot_digest ?? "",
    to_resolved_model_digest: row.to_resolved_model_digest ?? "",
    recipient_route_fingerprint: row.recipient_route_fingerprint ?? "",
    recipient_policy_digest: row.recipient_policy_digest ?? "",
    recipient_role_execution_context_digest: row.recipient_role_execution_context_digest ?? "",
    recipient_profile_id: row.recipient_profile_id ?? "",
    recipient_profile_revision: row.recipient_profile_revision ?? 0,
  };
  if (
    !row.bot_id ||
    !row.effective_bot_digest ||
    !row.resolved_model_digest ||
    !row.route_fingerprint ||
    !row.policy_digest ||
    !row.role_execution_context_digest
  ) {
    return { ok: false, issue: { code: "A2A_SNAPSHOT_MISSING", message: "proposal 缺少 sender snapshot" } };
  }
  if (
    !recipient.to_bot_id ||
    !recipient.to_bot_digest ||
    !recipient.to_resolved_model_digest ||
    !recipient.recipient_route_fingerprint ||
    !recipient.recipient_policy_digest ||
    !recipient.recipient_role_execution_context_digest ||
    !recipient.recipient_profile_id ||
    !Number.isInteger(recipient.recipient_profile_revision) ||
    recipient.recipient_profile_revision < 1
  ) {
    return { ok: false, issue: { code: "A2A_RECIPIENT_SNAPSHOT_MISSING", message: "proposal 缺少 recipient snapshot" } };
  }
  if (recipient.to_bot_id !== payload.to_bot_id) {
    return { ok: false, issue: { code: "A2A_RECIPIENT_MISMATCH", message: "recipient snapshot 與 payload 不一致" } };
  }
  return {
    ok: true,
    value: buildA2AExtensionMaterial({
      from_bot_id: row.bot_id,
      from_bot_digest: row.effective_bot_digest,
      from_resolved_model_digest: row.resolved_model_digest,
      sender_route_fingerprint: row.route_fingerprint,
      sender_policy_digest: row.policy_digest,
      sender_role_execution_context_digest: row.role_execution_context_digest,
      to_bot_id: recipient.to_bot_id,
      to_bot_digest: recipient.to_bot_digest,
      to_resolved_model_digest: recipient.to_resolved_model_digest,
      recipient_route_fingerprint: recipient.recipient_route_fingerprint,
      recipient_policy_digest: recipient.recipient_policy_digest,
      recipient_role_execution_context_digest: recipient.recipient_role_execution_context_digest,
      recipient_profile_id: recipient.recipient_profile_id,
      recipient_profile_revision: recipient.recipient_profile_revision,
      source_scope: payload.source_scope,
      write_target: payload.write_target ?? null,
      handoff_brief: payload.handoff_brief,
      requested_tools: payload.requested_tools,
      requested_proposal_kinds: payload.requested_proposal_kinds,
      output_contract: payload.output_contract,
      artifact_grants: payload.artifact_grants,
      purpose: payload.purpose,
      budget: payload.budget,
      ttl_sec: payload.ttl_sec,
      parent_task_id: payload.parent_task_id ?? null,
      hop: overrides.hop ?? 1,
      visited_bots: overrides.visited_bots ?? [row.bot_id, recipient.to_bot_id],
    }),
  };
}

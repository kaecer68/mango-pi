/**
 * Phase 3 A2A digest helpers（純函式；flag MANGO_A2A；不讀 DB／不呼叫 provider）。
 *
 * - idempotency_digest 只含穩定 client command/payload，不含 model／route／grantor。
 * - A2A extension material 供 confirmation_digest / execution_digest 共用（排序去重 canonical）。
 */
import { canonicalJson } from "./assistant-harness-router";
import { sha256Text } from "./yaml-guard";
import type { A2AArtifactGrant, A2ADispatchPayload } from "../../shared/a2a-types";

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
}

export interface A2AExtensionMaterialInput extends Omit<
  A2AExtensionMaterial,
  "requested_tools" | "requested_proposal_kinds" | "artifact_grants" | "write_target" | "parent_task_id"
> {
  requested_tools: readonly string[];
  requested_proposal_kinds: readonly string[];
  artifact_grants: readonly A2AArtifactGrant[];
  write_target?: Record<string, unknown> | null;
  parent_task_id?: string | null;
}

export function buildA2AExtensionMaterial(input: A2AExtensionMaterialInput): A2AExtensionMaterial {
  return {
    ...input,
    requested_tools: sortedUnique([...input.requested_tools]),
    requested_proposal_kinds: sortedUnique([...input.requested_proposal_kinds]),
    artifact_grants: canonicalGrants([...input.artifact_grants]),
    write_target: input.write_target ?? null,
    parent_task_id: input.parent_task_id ?? null,
  };
}

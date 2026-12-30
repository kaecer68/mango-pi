/**
 * Phase 3 A2A／Orchestrator 共用契約（flag MANGO_A2A 預設關閉）。
 *
 * 這一層只定義純型別、封閉集合與 canonical 契約常數；不包含任何路由、DB 寫入或 provider 呼叫。
 */
export const A2A_API_VERSION = 1 as const;

export const A2A_TASK_STATUSES = [
  "awaiting_confirmation",
  "queued",
  "running",
  "waiting_approval",
  "waiting_job",
  "needs_reconcile",
  "completed",
  "failed",
  "cancelled",
  "rejected",
  "expired",
  "stale",
] as const;
export type A2ATaskStatus = (typeof A2A_TASK_STATUSES)[number];

export const A2A_PURPOSES = ["a2a_summary", "execute", "review"] as const;
export type A2APurpose = (typeof A2A_PURPOSES)[number];

export const A2A_MESSAGE_KINDS = [
  "brief",
  "reply",
  "evidence",
  "rejection",
  "reconcile_note",
] as const;
export type A2AMessageKind = (typeof A2A_MESSAGE_KINDS)[number];

export const A2A_ARTIFACT_KINDS = [
  "asset_version",
  "campaign_artifact",
  "brief",
  "verdict",
] as const;
export type A2AArtifactKind = (typeof A2A_ARTIFACT_KINDS)[number];

export const A2A_OUTPUT_CONTRACT_KINDS = [
  "artifact_refs",
  "proposal",
  "verdict",
] as const;
export type A2AOutputContractKind = (typeof A2A_OUTPUT_CONTRACT_KINDS)[number];

export interface A2AOutputContract {
  kind: A2AOutputContractKind;
  max_items: number;
}

export interface A2ABudget {
  max_cost_usd: number;
  max_calls: number;
}

export interface A2AArtifactGrant {
  kind: A2AArtifactKind;
  tenant_id: string;
  brand_id?: string | null;
  campaign_id?: string | null;
  ref_id: string;
  version_id: string;
  sha256: string;
}

export interface A2ARecipientSnapshot {
  to_bot_id: string;
  to_bot_digest: string;
  to_resolved_model_digest: string;
  recipient_route_fingerprint: string;
  recipient_policy_digest: string;
  recipient_role_execution_context_digest: string;
  recipient_profile_id: string;
  recipient_profile_revision: number;
}

export interface A2ADispatchPayload {
  to_bot_id: string;
  source_scope: Record<string, unknown>;
  write_target?: Record<string, unknown> | null;
  handoff_brief: string;
  requested_tools: string[];
  requested_proposal_kinds: string[];
  output_contract: A2AOutputContract;
  artifact_grants: A2AArtifactGrant[];
  purpose: A2APurpose;
  budget: A2ABudget;
  ttl_sec: number;
  parent_task_id?: string | null;
  expected_sha256?: string | null;
}

export interface A2AContractIssue {
  code: string;
  message: string;
}

export type A2AContractResult<T> =
  | { ok: true; value: T }
  | { ok: false; issue: A2AContractIssue };


export interface A2ATaskView {
  task_id: string;
  tenant_id: string;
  from_bot_id: string;
  to_bot_id: string;
  status: A2ATaskStatus;
  purpose: A2APurpose;
  handoff_brief: string;
  source_scope: Record<string, unknown> | null;
  write_target: Record<string, unknown> | null;
  requested_tools: string[];
  requested_proposal_kinds: string[];
  output_contract: A2AOutputContract | null;
  artifact_grants: A2AArtifactGrant[];
  budget: A2ABudget | null;
  max_calls: number;
  calls_started: number;
  parent_task_id: string | null;
  hop: number;
  pending_proposal_id: string | null;
  pending_job_id: string | null;
  confirmed_by: string | null;
  confirmed_at: string | null;
  error_code: string | null;
  created_at: string;
  updated_at: string;
  expires_at: string;
}

export interface A2AMessageView {
  message_id: string;
  task_id: string;
  seq: number;
  sender_bot_id: string;
  kind: string;
  content_text: string | null;
  content_json: unknown;
  reply_to: string | null;
  created_at: string;
}

export interface A2AArtifactView {
  artifact_id: string;
  task_id: string;
  direction: "input" | "output";
  kind: string;
  tenant_id: string;
  brand_id: string | null;
  campaign_id: string | null;
  ref_id: string;
  version_id: string;
  sha256: string;
  grant_source: "human_confirmed" | "recipient_scope";
  created_at: string;
}

export interface A2ATaskListResponse {
  ok: true;
  a2aApiVersion: number;
  tasks: A2ATaskView[];
}

export interface A2AArtifactViewError {
  artifact_id: string;
  code: string;
  message: string;
}

export interface A2ATaskDetailResponse {
  ok: true;
  a2aApiVersion: number;
  task: A2ATaskView;
  messages: A2AMessageView[];
  artifacts: A2AArtifactView[];
  artifact_errors?: A2AArtifactViewError[];
}

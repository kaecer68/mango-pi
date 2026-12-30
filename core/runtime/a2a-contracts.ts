/**
 * Phase 3 A2A dispatch proposal 純契約驗證（flag MANGO_A2A；不讀 DB／不呼叫 provider）。
 *
 * 嚴格白名單：未知欄位一律拒絕；requested_tools／requested_proposal_kinds 視為無序 set，
 * 驗證後 canonical 排序去重；artifact_grants canonical 排序去重。
 */
import { isValidBotId } from "./bot-id";
import { loadBotEntry } from "./bot-registry";
import type { LoadedBot } from "../../shared/bot-types";
import { HARNESS_PROPOSAL_KINDS, HARNESS_TOOL_IDS } from "../../shared/harness-scope";
import {
  A2A_ARTIFACT_KINDS,
  A2A_OUTPUT_CONTRACT_KINDS,
  A2A_PURPOSES,
  type A2AArtifactGrant,
  type A2AContractIssue,
  type A2AContractResult,
  type A2ADispatchPayload,
  type A2AOutputContractKind,
  type A2APurpose,
} from "../../shared/a2a-types";

const ALLOWED_FIELDS = new Set([
  "to_bot_id",
  "source_scope",
  "write_target",
  "handoff_brief",
  "requested_tools",
  "requested_proposal_kinds",
  "output_contract",
  "artifact_grants",
  "purpose",
  "budget",
  "ttl_sec",
  "parent_task_id",
  "expected_sha256",
  "requires_human_confirm",
]);

const TOOL_SET = new Set<string>(HARNESS_TOOL_IDS);
const PROPOSAL_SET = new Set<string>(HARNESS_PROPOSAL_KINDS);
const GRANT_KIND_SET = new Set<string>(A2A_ARTIFACT_KINDS);
const OUT_KIND_SET = new Set<string>(A2A_OUTPUT_CONTRACT_KINDS);
const PURPOSE_SET = new Set<string>(A2A_PURPOSES);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(code: string, message: string): { ok: false; issue: A2AContractIssue } {
  return { ok: false, issue: { code, message } };
}

function canonicalStringSet(
  raw: unknown,
  label: string,
  allowed: Set<string>,
): A2AContractResult<string[]> {
  if (raw === undefined) return { ok: false, issue: { code: "A2A_INVALID_BODY", message: `${label} 必填` } };
  if (!Array.isArray(raw)) {
    return fail("A2A_INVALID_BODY", `${label} 必須是陣列`);
  }
  const cleaned: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || item.trim() === "") {
      return fail("A2A_INVALID_BODY", `${label} 只能是字串`);
    }
    const value = item.trim();
    if (!allowed.has(value)) {
      return fail("A2A_UNKNOWN_CAPABILITY", `${label} 含未知能力：${value}`);
    }
    cleaned.push(value);
  }
  return { ok: true, value: [...new Set(cleaned)].sort() };
}

function isSafeScopeSegment(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value) && !value.includes("..");
}

function canonicalGrants(raw: unknown): A2AContractResult<A2AArtifactGrant[]> {
  if (raw === undefined || raw === null) {
    return fail("A2A_INVALID_BODY", "artifact_grants 必填（可空陣列）");
  }
  if (!Array.isArray(raw)) return fail("A2A_INVALID_BODY", "artifact_grants 必須是陣列");
  if (raw.length > 20) return fail("A2A_INVALID_BODY", "artifact_grants 最多 20 筆");
  const grants: A2AArtifactGrant[] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) return fail("A2A_INVALID_BODY", "artifact_grants 每筆必須是物件");
    const kind = typeof item.kind === "string" ? item.kind.trim() : "";
    if (!GRANT_KIND_SET.has(kind)) return fail("A2A_INVALID_BODY", `未知 artifact kind：${kind}`);
    const tenantId = typeof item.tenant_id === "string" ? item.tenant_id.trim() : "";
    const refId = typeof item.ref_id === "string" ? item.ref_id.trim() : "";
    const versionId = typeof item.version_id === "string" ? item.version_id.trim() : "";
    const sha256 = typeof item.sha256 === "string" ? item.sha256.trim() : "";
    if (!tenantId || !refId || !versionId) {
      return fail("A2A_INVALID_BODY", "artifact_grants 缺少 tenant_id／ref_id／version_id");
    }
    if (refId.length > 512 || versionId.length > 512) {
      return fail("A2A_INVALID_BODY", "artifact_grants ref_id／version_id 長度上限 512");
    }
    if (!/^[a-f0-9]{64}$/i.test(sha256)) {
      return fail("A2A_INVALID_BODY", "artifact_grants.sha256 必須是 64 位 hex");
    }
    const brandId = item.brand_id === undefined || item.brand_id === null ? null : item.brand_id;
    const campaignId = item.campaign_id === undefined || item.campaign_id === null ? null : item.campaign_id;
    if (brandId !== null && typeof brandId !== "string") return fail("A2A_INVALID_BODY", "brand_id 必須是字串");
    if (campaignId !== null && typeof campaignId !== "string") return fail("A2A_INVALID_BODY", "campaign_id 必須是字串");
    const normalizedBrand = brandId === null ? null : brandId.trim() || null;
    const normalizedCampaign = campaignId === null ? null : campaignId.trim() || null;
    if (normalizedBrand !== null && !isSafeScopeSegment(normalizedBrand)) {
      return fail("A2A_INVALID_BODY", "brand_id 不合法");
    }
    if (normalizedCampaign !== null && !isSafeScopeSegment(normalizedCampaign)) {
      return fail("A2A_INVALID_BODY", "campaign_id 不合法");
    }
    grants.push({
      kind: kind as A2AArtifactGrant["kind"],
      tenant_id: tenantId,
      brand_id: normalizedBrand,
      campaign_id: normalizedCampaign,
      ref_id: refId,
      version_id: versionId,
      sha256: sha256.toLowerCase(),
    });
  }
  grants.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  const unique: A2AArtifactGrant[] = [];
  const seen = new Set<string>();
  for (const grant of grants) {
    const key = JSON.stringify(grant);
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(grant);
    }
  }
  return { ok: true, value: unique };
}

export function validateA2ADispatchPayload(
  raw: unknown,
): A2AContractResult<A2ADispatchPayload> {
  if (!isPlainObject(raw)) return fail("A2A_INVALID_BODY", "dispatch_a2a_task payload 必須是物件");
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_FIELDS.has(key)) return fail("A2A_UNKNOWN_FIELD", `未知欄位：${key}`);
  }
  if (raw.requires_human_confirm !== undefined && raw.requires_human_confirm !== true) {
    return fail("A2A_CONFIRM_REQUIRED", "A2A dispatch 必須 requires_human_confirm=true");
  }
  const toBotId = typeof raw.to_bot_id === "string" ? raw.to_bot_id.trim() : "";
  if (!isValidBotId(toBotId)) return fail("A2A_INVALID_BODY", "to_bot_id 不合法");
  if (!isPlainObject(raw.source_scope)) return fail("A2A_INVALID_BODY", "source_scope 必須是物件");
  if (
    raw.write_target !== undefined &&
    raw.write_target !== null &&
    !isPlainObject(raw.write_target)
  ) {
    return fail("A2A_INVALID_BODY", "write_target 必須是物件或 null");
  }
  const brief = typeof raw.handoff_brief === "string" ? raw.handoff_brief : null;
  if (brief === null || brief.trim() === "") return fail("A2A_INVALID_BODY", "handoff_brief 必填");
  if (brief.length > 2000) return fail("A2A_INVALID_BODY", "handoff_brief 超過 2000 字");

  const tools = canonicalStringSet(raw.requested_tools, "requested_tools", TOOL_SET);
  if (!tools.ok) return tools;
  const proposalKinds = canonicalStringSet(
    raw.requested_proposal_kinds,
    "requested_proposal_kinds",
    PROPOSAL_SET,
  );
  if (!proposalKinds.ok) return proposalKinds;

  if (!isPlainObject(raw.output_contract)) {
    return fail("A2A_INVALID_BODY", "output_contract 必須是物件");
  }
  const contractKind = typeof raw.output_contract.kind === "string" ? raw.output_contract.kind.trim() : "";
  if (!OUT_KIND_SET.has(contractKind)) {
    return fail("A2A_OUTPUT_CONTRACT_UNSUPPORTED", `未知 output_contract.kind：${contractKind}`);
  }
  const maxItems = raw.output_contract.max_items;
  if (typeof maxItems !== "number" || !Number.isInteger(maxItems) || maxItems < 1 || maxItems > 20) {
    return fail("A2A_OUTPUT_CONTRACT_UNSUPPORTED", "output_contract.max_items 必須是 1..20");
  }
  if (contractKind === "proposal" && maxItems !== 1) {
    return fail("A2A_OUTPUT_CONTRACT_UNSUPPORTED", "v1 output_contract.kind=proposal 必須 max_items=1");
  }

  const grants = canonicalGrants(raw.artifact_grants);
  if (!grants.ok) return grants;

  const purpose = typeof raw.purpose === "string" ? raw.purpose.trim() : "";
  if (!PURPOSE_SET.has(purpose)) return fail("A2A_INVALID_BODY", `未知 purpose：${purpose}`);

  if (!isPlainObject(raw.budget)) return fail("A2A_INVALID_BODY", "budget 必須是物件");
  const maxCalls = raw.budget.max_calls;
  const maxCost = raw.budget.max_cost_usd;
  if (typeof maxCalls !== "number" || !Number.isInteger(maxCalls) || maxCalls < 1) {
    return fail("A2A_INVALID_BODY", "budget.max_calls 必須是 >=1 整數");
  }
  if (typeof maxCost !== "number" || !Number.isFinite(maxCost) || maxCost < 0) {
    return fail("A2A_INVALID_BODY", "budget.max_cost_usd 必須是 >=0 數字");
  }

  const ttl = raw.ttl_sec;
  if (typeof ttl !== "number" || !Number.isInteger(ttl) || ttl < 60 || ttl > 86400) {
    return fail("A2A_INVALID_TTL", "ttl_sec 必須是 60..86400 整數");
  }

  const parentTaskId = raw.parent_task_id === undefined || raw.parent_task_id === null
    ? null
    : typeof raw.parent_task_id === "string" && raw.parent_task_id.trim()
      ? raw.parent_task_id.trim()
      : null;
  if (raw.parent_task_id !== undefined && raw.parent_task_id !== null && parentTaskId === null) {
    return fail("A2A_INVALID_BODY", "parent_task_id 必須是非空字串或 null");
  }
  const expectedSha =
    raw.expected_sha256 === undefined || raw.expected_sha256 === null
      ? null
      : typeof raw.expected_sha256 === "string" && raw.expected_sha256.trim()
        ? raw.expected_sha256.trim().toLowerCase()
        : null;
  if (raw.expected_sha256 !== undefined && raw.expected_sha256 !== null) {
    if (expectedSha === null || !/^[a-f0-9]{64}$/.test(expectedSha)) {
      return fail("A2A_INVALID_BODY", "expected_sha256 必須是 64 位 hex 或 null");
    }
  }

  return {
    ok: true,
    value: {
      to_bot_id: toBotId,
      source_scope: raw.source_scope,
      write_target: raw.write_target === undefined ? null : (raw.write_target as Record<string, unknown> | null),
      handoff_brief: brief,
      requested_tools: tools.value,
      requested_proposal_kinds: proposalKinds.value,
      output_contract: { kind: contractKind as A2AOutputContractKind, max_items: maxItems },
      artifact_grants: grants.value,
      purpose: purpose as A2APurpose,
      budget: { max_cost_usd: maxCost, max_calls: maxCalls },
      ttl_sec: ttl,
      parent_task_id: parentTaskId,
      expected_sha256: expectedSha,
    },
  };
}


export interface A2ATargetValidationInput {
  payload: A2ADispatchPayload;
  senderBotId: string;
  tenant: string;
  registryDir: string;
  tenantDir?: string;
  parentHop?: number;
  visitedBots?: readonly string[];
}

export type A2ATargetValidationResult =
  | { ok: true; sender: LoadedBot; recipient: LoadedBot; hop: number; visitedBots: string[] }
  | { ok: false; issue: A2AContractIssue };

export function validateA2ADispatchTarget(
  input: A2ATargetValidationInput,
): A2ATargetValidationResult {
  const { payload } = input;
  const sourceTenant = payload.source_scope?.tenant;
  if (typeof sourceTenant === "string" && sourceTenant !== input.tenant) {
    return fail("A2A_CROSS_TENANT", "source_scope.tenant 必須與目前 tenant 相同");
  }
  if (payload.to_bot_id === input.senderBotId) {
    return fail("A2A_LOOP_DETECTED", "sender 不可分派給自己");
  }
  const opts = {
    registryDir: input.registryDir,
    ...(input.tenantDir ? { tenantDir: input.tenantDir } : {}),
  };
  const senderEntry = loadBotEntry({ ...opts, botId: input.senderBotId });
  if (!senderEntry || !senderEntry.available || senderEntry.bot.status !== "active") {
    return fail("A2A_SENDER_NOT_AVAILABLE", "sender 不存在或目前不可用");
  }
  const recipientEntry = loadBotEntry({ ...opts, botId: payload.to_bot_id });
  if (!recipientEntry || !recipientEntry.available || recipientEntry.bot.status !== "active") {
    return fail("A2A_RECIPIENT_NOT_ALLOWED", "recipient 不存在、不可用或已停用");
  }
  const sender = senderEntry.bot;
  const recipient = recipientEntry.bot;
  const visited = [...new Set(input.visitedBots ?? [])];
  if (visited.includes(recipient.id)) {
    return fail("A2A_LOOP_DETECTED", "recipient 已在 visited_bots 中，拒絕迴圈");
  }
  const finalVisited = [...new Set([sender.id, ...visited, recipient.id])];
  if (finalVisited.length > 8) {
    return fail("A2A_HOP_LIMIT_EXCEEDED", "visited_bots 超過 8 個上限");
  }
  const hop = (input.parentHop ?? 0) + 1;
  const maxHops = Math.min(sender.config.a2a.inbox.max_hops, 2);
  if (hop > maxHops) {
    return fail("A2A_HOP_LIMIT_EXCEEDED", `hop ${hop} 超過 max_hops ${maxHops}`);
  }
  if (!sender.config.a2a.outbox.allow.includes(recipient.id)) {
    return fail("A2A_RECIPIENT_NOT_ALLOWED", "sender outbox.allow 不含此 recipient");
  }
  if (!recipient.config.a2a.inbox.allow.includes(sender.id)) {
    return fail("A2A_RECIPIENT_NOT_ALLOWED", "recipient inbox.allow 不含此 sender");
  }
  return {
    ok: true,
    sender,
    recipient,
    hop,
    visitedBots: [...visited, recipient.id],
  };
}

/**
 * Phase 3 A2A artifact 讀取授權／完整性檢查（flag MANGO_A2A；server/唯讀 API 共用）。
 *
 * - 授權：human console（tenant-scoped）可讀；bot caller 僅 recipient（to_bot_id）可讀，sender 無讀權。
 * - input artifact 必須命中 task artifact_grants 的 human_confirmed grant（同 kind／scope／ref／version／sha）。
 * - output artifact 必須 recipient_scope。
 * - 完整性：檔案 realpath 必須在 tenant／指定 artifacts root 內，內容 sha256 必須等於 row。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { A2AArtifactRow, A2ATaskRow } from "../db/a2a-db";

export type A2AArtifactReadResult =
  | { ok: true }
  | { ok: false; code: string; message: string; policy_denied?: boolean };

function fail(code: string, message: string, policyDenied = false): A2AArtifactReadResult {
  return { ok: false, code, message, ...(policyDenied ? { policy_denied: true } : {}) };
}

function isSafePathSegment(value: string | null | undefined): boolean {
  if (value === null || value === undefined || value === "") return true;
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value) && !value.includes("..");
}

function resolveInsideRoot(
  rootDir: string,
  relPath: string,
  boundaryDir?: string,
): string | null {
  if (!relPath || path.isAbsolute(relPath)) return null;
  if (!fs.existsSync(rootDir)) return null;
  const realRoot = fs.realpathSync(rootDir);
  if (boundaryDir) {
    if (!fs.existsSync(boundaryDir)) return null;
    const realBoundary = fs.realpathSync(boundaryDir);
    if (realRoot !== realBoundary && !realRoot.startsWith(realBoundary + path.sep)) return null;
  }
  const lexical = path.resolve(realRoot, relPath);
  if (lexical !== realRoot && !lexical.startsWith(realRoot + path.sep)) return null;
  if (!fs.existsSync(lexical)) return null;
  const real = fs.realpathSync(lexical);
  if (real !== realRoot && !real.startsWith(realRoot + path.sep)) return null;
  try {
    if (!fs.statSync(real).isFile()) return null;
  } catch {
    return null;
  }
  return real;
}

function normalizedGrantKey(value: unknown): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const kind = typeof row.kind === "string" ? row.kind : "";
  const tenantId = typeof row.tenant_id === "string" ? row.tenant_id : "";
  const brandId = row.brand_id === null || row.brand_id === undefined ? null : String(row.brand_id);
  const campaignId =
    row.campaign_id === null || row.campaign_id === undefined ? null : String(row.campaign_id);
  const refId = typeof row.ref_id === "string" ? row.ref_id : "";
  const versionId = typeof row.version_id === "string" ? row.version_id : "";
  const sha256 = typeof row.sha256 === "string" ? row.sha256.toLowerCase() : "";
  return JSON.stringify({ kind, tenantId, brandId, campaignId, refId, versionId, sha256 });
}

interface ArtifactHashCacheEntry {
  signature: string;
  sha256: string;
  cachedAtMs: number;
}

const artifactHashCache = new Map<string, ArtifactHashCacheEntry>();
const ARTIFACT_HASH_CACHE_MAX = 128;
const ARTIFACT_HASH_CACHE_TTL_MS = 60_000;

export interface A2AArtifactRefForVerify {
  kind: string;
  tenant_id: string;
  brand_id?: string | null;
  campaign_id?: string | null;
  ref_id: string;
  version_id: string;
  sha256: string;
}

export function verifyA2AArtifactReference(input: {
  tenantDir: string;
  tenantId: string;
  db: DatabaseSync;
  ref: A2AArtifactRefForVerify;
}): A2AArtifactReadResult {
  const { tenantDir, tenantId, ref } = input;
  if (ref.tenant_id !== tenantId) {
    return fail("A2A_CROSS_TENANT", "artifact tenant 與目前 tenant 不一致");
  }
  if (typeof ref.ref_id !== "string" || typeof ref.version_id !== "string" || typeof ref.sha256 !== "string") {
    return fail("A2A_INVALID_ARTIFACT_REF", "artifact ref 欄位型別不合法");
  }
  if (ref.ref_id.trim() === "" || ref.version_id.trim() === "") {
    return fail("A2A_INVALID_ARTIFACT_REF", "artifact ref_id／version_id 必填");
  }
  if (ref.ref_id.length > 512 || ref.version_id.length > 512) {
    return fail("A2A_INVALID_ARTIFACT_REF", "artifact ref 長度超過 512");
  }
  if (!/^[a-f0-9]{64}$/i.test(ref.sha256)) {
    return fail("A2A_INVALID_ARTIFACT_REF", "artifact sha256 必須是 64 位 hex");
  }
  if (!isSafePathSegment(ref.brand_id) || !isSafePathSegment(ref.campaign_id)) {
    return fail("A2A_ARTIFACT_NOT_GRANTED", "artifact scope 路徑不合法");
  }
  let filePath: string | null = null;
  if (ref.kind === "asset_version") {
    const row = input.db
      .prepare(
        `SELECT v.file_path, v.sha256, v.asset_id AS asset_id, a.brand_id AS asset_brand_id,
                a.campaign_id AS asset_campaign_id
         FROM asset_versions v LEFT JOIN assets a ON a.id = v.asset_id
         WHERE v.version_id = ?`,
      )
      .get(ref.version_id) as
      | {
          file_path?: unknown;
          sha256?: unknown;
          asset_id?: unknown;
          asset_brand_id?: unknown;
          asset_campaign_id?: unknown;
        }
      | undefined;
    if (!row || typeof row.file_path !== "string" || typeof row.sha256 !== "string") {
      return fail("A2A_ARTIFACT_INTEGRITY_FAILED", "找不到 asset version 檔案");
    }
    const resolvedAssetId =
      typeof row.asset_id === "number" || typeof row.asset_id === "string"
        ? String(row.asset_id)
        : "";
    if (
      !resolvedAssetId ||
      (ref.ref_id !== `asset:${resolvedAssetId}` && ref.ref_id !== resolvedAssetId)
    ) {
      return fail("A2A_ARTIFACT_NOT_GRANTED", "asset_version ref_id 與 version 所屬 asset 不一致");
    }
    const assetBrand = typeof row.asset_brand_id === "string" ? row.asset_brand_id : null;
    const assetCampaign = typeof row.asset_campaign_id === "string" ? row.asset_campaign_id : null;
    if ((ref.brand_id ?? null) !== assetBrand || (ref.campaign_id ?? null) !== assetCampaign) {
      return fail("A2A_ARTIFACT_NOT_GRANTED", "asset version 的 brand／campaign 與 grant 不一致");
    }
    if (row.sha256.toLowerCase() !== ref.sha256.toLowerCase()) {
      return fail("A2A_ARTIFACT_INTEGRITY_FAILED", "asset version sha256 與 artifact 不一致");
    }
    filePath = resolveInsideRoot(tenantDir, row.file_path, tenantDir);
  } else {
    const root =
      ref.brand_id && ref.campaign_id
        ? path.join(tenantDir, "campaigns", ref.brand_id, ref.campaign_id, "artifacts")
        : path.join(tenantDir, "a2a", "artifacts");
    filePath = resolveInsideRoot(root, ref.ref_id, tenantDir);
  }
  if (!filePath) {
    return fail("A2A_ARTIFACT_INTEGRITY_FAILED", "artifact 檔案不存在或路徑不合法");
  }
  const stat = fs.statSync(filePath);
  if (stat.size > 64 * 1024 * 1024) {
    return fail("A2A_ARTIFACT_TOO_LARGE", "artifact 檔案超過 64MB 驗證上限");
  }
  const signature = `${filePath}|${stat.dev}|${stat.ino}|${stat.size}|${stat.mtimeMs}|${stat.ctimeMs}`;
  const nowMs = Date.now();
  const cached = artifactHashCache.get(filePath);
  let actual: string;
  if (
    cached &&
    cached.signature === signature &&
    nowMs - cached.cachedAtMs <= ARTIFACT_HASH_CACHE_TTL_MS
  ) {
    actual = cached.sha256;
  } else {
    const hash = crypto.createHash("sha256");
    let fd: number | null = null;
    try {
      fd = fs.openSync(filePath, "r");
      const chunk = Buffer.allocUnsafe(1024 * 1024);
      let total = 0;
      let read = 0;
      while ((read = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0) {
        total += read;
        if (total > 64 * 1024 * 1024) {
          return fail("A2A_ARTIFACT_TOO_LARGE", "artifact 檔案超過 64MB 驗證上限");
        }
        hash.update(chunk.subarray(0, read));
      }
    } catch {
      return fail("A2A_ARTIFACT_INTEGRITY_FAILED", "artifact 檔案無法讀取");
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore close error
        }
      }
    }
    actual = hash.digest("hex");
    artifactHashCache.set(filePath, {
      signature,
      sha256: actual,
      cachedAtMs: nowMs,
    });
    if (artifactHashCache.size > ARTIFACT_HASH_CACHE_MAX) {
      const oldest = artifactHashCache.keys().next().value;
      if (oldest !== undefined) artifactHashCache.delete(oldest);
    }
  }
  if (actual !== ref.sha256.toLowerCase()) {
    return fail("A2A_ARTIFACT_INTEGRITY_FAILED", "artifact 內容 sha256 與紀錄不符");
  }
  return { ok: true };
}

function parseScopeRecord(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function scopeValue(record: Record<string, unknown> | null, keys: string[]): string | null {
  if (!record) return null;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

function recipientScopeForTask(task: A2ATaskRow): { brandId: string | null; campaignId: string | null } {
  const writeTarget = parseScopeRecord(task.write_target_json);
  const source = parseScopeRecord(task.source_scope_json);
  const brandId =
    scopeValue(writeTarget, ["brandId", "brand_id", "brand"]) ??
    scopeValue(source, ["brandId", "brand_id", "brand"]);
  const campaignId =
    scopeValue(writeTarget, ["campaignId", "campaign_id", "campaign"]) ??
    scopeValue(source, ["campaignId", "campaign_id", "campaign"]);
  return { brandId, campaignId };
}

/**
 * output artifact 驗證：完整性（存在／realpath／sha／大小）＋ recipient scope＋不得重用 input grant。
 * output 仍必須由 recipient 在自己 scope 產生；沒有 human grant 或跨 scope 一律拒絕。
 */
export function verifyA2AOutputArtifact(input: {
  tenantDir: string;
  tenantId: string;
  db: DatabaseSync;
  task: A2ATaskRow;
  ref: A2AArtifactRefForVerify;
}): A2AArtifactReadResult {
  const { tenantDir, tenantId, task, db, ref } = input;
  if (task.tenant_id !== tenantId || ref.tenant_id !== tenantId) {
    return fail("A2A_CROSS_TENANT", "output artifact tenant 與目前 tenant 不一致");
  }
  const outputKey = normalizedGrantKey({
    kind: ref.kind,
    tenant_id: ref.tenant_id,
    brand_id: ref.brand_id ?? null,
    campaign_id: ref.campaign_id ?? null,
    ref_id: ref.ref_id,
    version_id: ref.version_id,
    sha256: ref.sha256,
  });
  let grants: unknown[] = [];
  try {
    const parsed = JSON.parse(task.artifact_grants_json) as unknown;
    if (Array.isArray(parsed)) grants = parsed;
  } catch {
    grants = [];
  }
  if (grants.some((grant) => normalizedGrantKey(grant) === outputKey)) {
    return fail("A2A_ARTIFACT_NOT_GRANTED", "output artifact 不得重用 input artifact grant");
  }
  const inputRows = db
    .prepare("SELECT kind, tenant_id, brand_id, campaign_id, ref_id, version_id, sha256 FROM a2a_artifacts WHERE task_id = ? AND direction = 'input'")
    .all(task.task_id) as Array<Record<string, unknown>>;
  const reusedInput = inputRows.some((row) => normalizedGrantKey(row) === outputKey);
  if (reusedInput) {
    return fail("A2A_ARTIFACT_NOT_GRANTED", "output artifact 不得重用既有 input artifact");
  }
  const recipientScope = recipientScopeForTask(task);
  const hasExplicitScope = (ref.brand_id ?? null) !== null || (ref.campaign_id ?? null) !== null;
  const hasRecipientScope =
    recipientScope.brandId !== null || recipientScope.campaignId !== null;
  if (hasExplicitScope || hasRecipientScope) {
    if (
      (ref.brand_id ?? null) !== recipientScope.brandId ||
      (ref.campaign_id ?? null) !== recipientScope.campaignId
    ) {
      return fail("A2A_ARTIFACT_NOT_GRANTED", "output artifact 超出 recipient scope");
    }
  }
  return verifyA2AArtifactReference({ tenantDir, tenantId, db, ref });
}

export function checkA2AArtifactRead(input: {
  tenantDir: string;
  tenantId: string;
  task: A2ATaskRow;
  artifact: A2AArtifactRow;
  db: DatabaseSync;
  callerBotId?: string | null;
}): A2AArtifactReadResult {
  const { tenantDir, tenantId, task, artifact, callerBotId } = input;
  if (
    artifact.task_id !== task.task_id ||
    artifact.tenant_id !== task.tenant_id ||
    task.tenant_id !== tenantId
  ) {
    return fail("A2A_CROSS_TENANT", "artifact tenant／task 不一致");
  }
  if (callerBotId) {
    if (callerBotId !== task.from_bot_id && callerBotId !== task.to_bot_id) {
      return fail("A2A_ARTIFACT_NOT_GRANTED", "caller 不是此 task 的參與 bot", true);
    }
    if (callerBotId !== task.to_bot_id) {
      return fail("A2A_ARTIFACT_NOT_GRANTED", "sender／非 recipient 無 artifact 讀權", true);
    }
  }
  if (artifact.direction === "input") {
    if (artifact.grant_source !== "human_confirmed") {
      return fail("A2A_ARTIFACT_NOT_GRANTED", "input artifact 必須是 human_confirmed grant");
    }
    let grants: unknown[] = [];
    try {
      const parsed = JSON.parse(task.artifact_grants_json) as unknown;
      if (Array.isArray(parsed)) grants = parsed;
    } catch {
      grants = [];
    }
    const artifactKey = normalizedGrantKey({
      kind: artifact.kind,
      tenant_id: artifact.tenant_id,
      brand_id: artifact.brand_id,
      campaign_id: artifact.campaign_id,
      ref_id: artifact.ref_id,
      version_id: artifact.version_id,
      sha256: artifact.sha256,
    });
    const matched = grants.some((grant) => normalizedGrantKey(grant) === artifactKey);
    if (!matched) {
      return fail("A2A_ARTIFACT_NOT_GRANTED", "input artifact 不在 task 的明確 grant 中");
    }
  } else if (artifact.grant_source !== "recipient_scope") {
    return fail("A2A_ARTIFACT_NOT_GRANTED", "output artifact 必須是 recipient_scope");
  }

  const ref = {
    kind: artifact.kind,
    tenant_id: artifact.tenant_id,
    brand_id: artifact.brand_id,
    campaign_id: artifact.campaign_id,
    ref_id: artifact.ref_id,
    version_id: artifact.version_id,
    sha256: artifact.sha256,
  };
  if (artifact.direction === "output") {
    return verifyA2AOutputArtifact({ tenantDir, tenantId, db: input.db, task, ref });
  }
  // input artifact 必須是同 tenant 且明確被 grant 的 immutable ref；再做完整性檢查。
  return verifyA2AArtifactReference({ tenantDir, tenantId, db: input.db, ref });
}

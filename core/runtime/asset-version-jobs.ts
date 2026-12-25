/**
 * Stage 4A：Asset Version / Durable Job / RenderAdapter 基礎。
 *
 * 安全與交易邊界：
 * - job 綁定 Router route binding 與 source version hash；每一步重驗，route 變更 ROUTE_STALE。
 * - 付費呼叫前先落盤 job；每次 paid call 立即持久化 staging 與 usage（PK：job_id + variant_index）。
 * - 只有 job 仍為 qa 時，全部 version 與 job committed 才在同一個 DB transaction 提交。
 * - 新版本一律 draft、commercial_cleared=false；原版檔案與 row 永不覆寫。
 * - 同 bytes 可共用 content-addressed blob，但版本紀錄與 lineage 各自建立。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { RenderAdapter, RenderOperation, RenderOutputFile, RenderRequest } from "../../adapters/base";
import type {
  AssetJobRecord,
  AssetJobStatus,
  AssetVersionRecord,
  CatalogDb,
  CreateAssetVersionInput,
} from "../db/catalog-db";

export class AssetJobError extends Error {
  readonly code: string;
  readonly statusCode: number;
  constructor(code: string, message: string, statusCode = 409) {
    super(message);
    this.name = "AssetJobError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface AssetJobRouteBinding {
  profileId: string;
  profileRevision: number;
  routeFingerprint: string;
  sourceScope?: Record<string, unknown> | null;
  writeTarget?: Record<string, unknown> | null;
}

export type AssetJobQaVerdict = "pass" | "warn" | "block" | "error";

export interface AssetJobQaResult {
  verdict: AssetJobQaVerdict;
  summary?: string;
  details?: Record<string, unknown>;
}

export type AssetJobQaEvaluator = (input: {
  job: AssetJobRecord;
  stagingFiles: string[];
  outputFiles: RenderOutputFile[];
}) => Promise<AssetJobQaResult> | AssetJobQaResult;

export interface CreateAssetGenerationJobInput {
  db: CatalogDb;
  tenantDir: string;
  assetId: number;
  operation: string;
  idempotencyKey: string;
  routeBinding: AssetJobRouteBinding;
  adapter: RenderAdapter;
  prompt: string;
  width: number;
  height: number;
  aspectRatio?: string;
  variantCount?: number;
  maxGenerations?: number;
  maxQaChecks?: number;
  costLimitUsd?: number | null;
  currency?: string;
  proposalId?: string;
  sourceVersionId?: string;
  campaignId?: string | null;
  brandId?: string;
}

export interface CreateAssetGenerationJobResult {
  job: AssetJobRecord;
  reused: boolean;
  sourceVersion: AssetVersionRecord;
}

export interface RunAssetGenerationJobInput {
  db: CatalogDb;
  tenantDir: string;
  jobId: string;
  routeBinding: AssetJobRouteBinding;
  /** 必要：server 重新解析 current route 的 callback；入口／每個 paid step／QA／commit 前都重驗。 */
  refreshRouteBinding: () => Promise<AssetJobRouteBinding> | AssetJobRouteBinding;
  adapter: RenderAdapter;
  confirmed?: boolean;
  reconfirmedCostLimitUsd?: number | null;
  qa?: AssetJobQaEvaluator;
  signal?: AbortSignal;
}

export interface AssetJobRunResult {
  job: AssetJobRecord;
  outcome:
    | "confirmation_required"
    | "reconfirmation_required"
    | "needs_reconcile"
    | "committed"
    | "quarantined"
    | "failed"
    | "cancelled";
  versions?: AssetVersionRecord[];
  estimatedCostUsd?: number | null;
  message?: string;
}

const activeJobControllers = new Map<string, AbortController>();

function nowIso(): string {
  return new Date().toISOString();
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(",")}]`;
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj)
      .sort()
      .filter((key) => obj[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${stableJson(obj[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

export function adapterOperations(adapter: RenderAdapter): RenderOperation[] {
  const declared = adapter.capabilities.operations;
  // 只有完全未宣告 operations 的舊 adapter 才相容為 text_to_image；
  // 明確空陣列代表沒有生成能力，必須 fail closed。
  if (declared === undefined) return ["text_to_image"];
  return Array.isArray(declared) ? [...declared] : [];
}

function requiredRenderOperation(operation: string, adapter: RenderAdapter): RenderOperation {
  const normalized = operation.trim().toLowerCase();
  if (normalized === "revise" || normalized === "revise_asset" || normalized === "image_edit") {
    return "image_edit";
  }
  if (normalized === "regenerate" || normalized === "regenerate_asset" || normalized === "text_to_image") {
    return "text_to_image";
  }
  if (normalized === "variant" || normalized === "create_asset_variant") {
    const ops = adapterOperations(adapter);
    return ops.includes("variant") ? "variant" : "text_to_image";
  }
  if (normalized === "reference_image" || normalized === "mask") {
    return normalized as RenderOperation;
  }
  throw new AssetJobError(
    "ADAPTER_OPERATION_UNSUPPORTED",
    `未知的生成操作：${operation}；不得預設成 text_to_image`,
    400,
  );
}

export function assertAdapterSupportsOperation(adapter: RenderAdapter, operation: string): RenderOperation {
  const required = requiredRenderOperation(operation, adapter);
  if (!adapterOperations(adapter).includes(required)) {
    throw new AssetJobError(
      "ADAPTER_OPERATION_UNSUPPORTED",
      `RenderAdapter ${adapter.name} 不支援 ${required}，拒絕以其他操作替代`,
      400,
    );
  }
  return required;
}

function relativeToTenant(tenantDir: string, absPath: string): string {
  const realRoot = fs.existsSync(tenantDir) ? fs.realpathSync(tenantDir) : path.resolve(tenantDir);
  const realAbs = fs.existsSync(absPath) ? fs.realpathSync(absPath) : path.resolve(absPath);
  return path.relative(realRoot, realAbs).split(path.sep).join("/");
}

function resolveTenantPath(tenantDir: string, relPath: string): string {
  const root = path.resolve(tenantDir);
  const resolved = path.resolve(root, relPath);
  if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
    throw new AssetJobError("INVALID_ASSET_PATH", "asset file_path 超出 tenant 目錄", 400);
  }
  return resolved;
}

function resolveExistingTenantPath(tenantDir: string, relPath: string): string {
  const lexical = resolveTenantPath(tenantDir, relPath);
  let realRoot: string;
  let realPath: string;
  try {
    realRoot = fs.realpathSync(path.resolve(tenantDir));
    realPath = fs.realpathSync(lexical);
  } catch {
    throw new AssetJobError("ASSET_FILE_MISSING", `asset 檔案不存在：${relPath}`, 404);
  }
  if (realPath !== realRoot && !realPath.startsWith(`${realRoot}${path.sep}`)) {
    throw new AssetJobError("INVALID_ASSET_PATH", "asset 檔案透過 symlink 超出 tenant 目錄", 400);
  }
  return realPath;
}

function assertInsideDir(dir: string, target: string, code = "INVALID_STAGING_PATH"): string {
  const realDir = fs.realpathSync(dir);
  const realTarget = fs.realpathSync(target);
  if (realTarget !== realDir && !realTarget.startsWith(`${realDir}${path.sep}`)) {
    throw new AssetJobError(code, "adapter 輸出路徑不在本 job staging 目錄內", 403);
  }
  return realTarget;
}

function sha256Buffer(buffer: Buffer): string {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function extensionForMime(mimeType: string): string {
  if (mimeType === "image/jpeg") return ".jpg";
  if (mimeType === "image/webp") return ".webp";
  if (mimeType === "image/gif") return ".gif";
  return ".png";
}

function validateEstimatedCost(adapter: RenderAdapter, request: RenderRequest): number {
  let estimate: unknown;
  try {
    estimate = adapter.estimateCost(request);
  } catch (error) {
    throw new AssetJobError(
      "COST_UNKNOWN",
      `無法估算 ${adapter.name} 成本：${error instanceof Error ? error.message : String(error)}`,
      400,
    );
  }
  if (typeof estimate !== "number" || !Number.isFinite(estimate) || estimate < 0) {
    throw new AssetJobError("COST_UNKNOWN", `${adapter.name} 未提供可用的成本估算`, 400);
  }
  return estimate;
}

function buildAdapterRequest(args: {
  job: AssetJobRecord;
  adapter: RenderAdapter;
  outputDir: string;
  outputFileName: string;
  operation: RenderOperation;
  sourceAbsPath?: string;
  signal?: AbortSignal;
  variantIndex?: number;
}): RenderRequest {
  return {
    prompt: args.job.prompt,
    width: args.job.width ?? 1024,
    height: args.job.height ?? 1024,
    ...(args.job.aspect_ratio ? { aspectRatio: args.job.aspect_ratio } : {}),
    outputDir: args.outputDir,
    outputFileName: args.outputFileName,
    assetType: "poster",
    renderStrategy: args.job.operation,
    operation: args.operation,
    ...(args.sourceAbsPath ? { sourceImagePath: args.sourceAbsPath } : {}),
    ...(args.signal ? { signal: args.signal } : {}),
    idempotencyKey:
      args.variantIndex === undefined
        ? args.job.idempotency_key
        : `${args.job.idempotency_key}:v${args.variantIndex + 1}`,
    metadata: {
      job_id: args.job.id,
      asset_id: args.job.asset_id,
      source_version_id: args.job.source_version_id,
    },
  };
}

function estimateJobCost(args: {
  job: AssetJobRecord;
  tenantDir: string;
  adapter: RenderAdapter;
  operation: RenderOperation;
  sourceAbsPath?: string;
}): number {
  const variantCount = Math.max(1, args.job.variant_count);
  let total = 0;
  for (let i = 0; i < variantCount; i += 1) {
    const req = buildAdapterRequest({
      job: args.job,
      adapter: args.adapter,
      outputDir: path.join(args.tenantDir, "assets", "staging", args.job.id),
      outputFileName: `estimate_${i + 1}.png`,
      operation: args.operation,
      ...(args.sourceAbsPath ? { sourceAbsPath: args.sourceAbsPath } : {}),
      variantIndex: i,
    });
    total += validateEstimatedCost(args.adapter, req);
  }
  return total;
}

function routeBindingOf(job: AssetJobRecord): AssetJobRouteBinding {
  return {
    profileId: job.profile_id ?? "",
    profileRevision: job.profile_revision ?? -1,
    routeFingerprint: job.route_fingerprint ?? "",
    sourceScope: job.source_scope,
    writeTarget: job.write_target,
  };
}

function assertRouteBindingFresh(job: AssetJobRecord, current: AssetJobRouteBinding): void {
  const stored = routeBindingOf(job);
  if (
    !current.profileId ||
    !current.routeFingerprint ||
    stored.profileId !== current.profileId ||
    stored.profileRevision !== current.profileRevision ||
    stored.routeFingerprint !== current.routeFingerprint ||
    stableJson(stored.sourceScope ?? null) !== stableJson(current.sourceScope ?? null) ||
    stableJson(stored.writeTarget ?? null) !== stableJson(current.writeTarget ?? null)
  ) {
    throw new AssetJobError(
      "ROUTE_STALE",
      "asset job 綁定的 Harness route／source scope／write target 已變更，請重新解析與確認",
      409,
    );
  }
}

function jobMatchesRequest(args: {
  job: AssetJobRecord;
  input: CreateAssetGenerationJobInput;
  sourceVersion: AssetVersionRecord;
  variantCount: number;
  maxGenerations: number;
  maxQaChecks: number;
}): boolean {
  const job = args.job;
  const input = args.input;
  return (
    job.asset_id === input.assetId &&
    (input.sourceVersionId === undefined || job.source_version_id === args.sourceVersion.version_id) &&
    job.operation === input.operation &&
    job.prompt === input.prompt &&
    job.width === input.width &&
    job.height === input.height &&
    job.aspect_ratio === (input.aspectRatio ?? null) &&
    job.variant_count === args.variantCount &&
    job.max_generations === args.maxGenerations &&
    job.max_qa_checks === args.maxQaChecks &&
    job.currency === (input.currency ?? "USD") &&
    job.adapter_name === input.adapter.name &&
    job.profile_id === input.routeBinding.profileId &&
    job.profile_revision === input.routeBinding.profileRevision &&
    job.route_fingerprint === input.routeBinding.routeFingerprint &&
    stableJson(job.source_scope ?? null) === stableJson(input.routeBinding.sourceScope ?? null) &&
    stableJson(job.write_target ?? null) === stableJson(input.routeBinding.writeTarget ?? null) &&
    job.proposal_id === (input.proposalId ?? null)
  );
}

function assertJobWriteTarget(
  asset: NonNullable<ReturnType<CatalogDb["getAssetById"]>>,
  routeBinding: AssetJobRouteBinding,
): void {
  const wt = routeBinding.writeTarget as
    | { tenantId?: unknown; brandId?: unknown; campaignId?: unknown }
    | null
    | undefined;
  if (
    !wt ||
    wt.tenantId !== asset.tenant_id ||
    wt.brandId !== asset.brand_id ||
    String(wt.campaignId ?? "") !== String(asset.campaign_id ?? "")
  ) {
    throw new AssetJobError(
      "CROSS_TARGET_UNSUPPORTED",
      "Stage 4A/4B 只支援寫回同一個 source logical asset；跨 tenant／brand／campaign write_target 尚未支援，必須拒絕",
      400,
    );
  }
}

export interface AssetGenerationPlan {
  assetId: number;
  sourceVersionId: string;
  sourceVersionNumber: number;
  sourceSha256: string;
  operation: string;
  renderOperation: RenderOperation;
  adapterName: string;
  adapterOperations: RenderOperation[];
  adapterSupportsAbortSignal: boolean;
  adapterSupportsIdempotency: boolean;
  prompt: string;
  width: number;
  height: number;
  aspectRatio: string | null;
  variantCount: number;
  maxGenerations: number;
  maxQaChecks: number;
  costLimitUsd: number | null;
  currency: string;
  estimatedCostUsd: number;
  requiresReconfirmation: boolean;
  routeBinding: AssetJobRouteBinding;
}

export function previewAssetGenerationPlan(
  input: Omit<CreateAssetGenerationJobInput, "idempotencyKey">,
): AssetGenerationPlan {
  if (!input.routeBinding.profileId || !input.routeBinding.routeFingerprint) {
    throw new AssetJobError("ROUTE_BINDING_REQUIRED", "plan 必須綁定 Harness route", 400);
  }
  const asset = input.db.getAssetById(input.assetId);
  if (!asset) throw new AssetJobError("ASSET_NOT_FOUND", `找不到 asset id=${input.assetId}`, 404);
  assertJobWriteTarget(asset, input.routeBinding);
  const sourceVersion = input.sourceVersionId
    ? input.db.getAssetVersion(input.sourceVersionId)
    : input.db.getCurrentAssetVersion(input.assetId);
  if (!sourceVersion || sourceVersion.asset_id !== input.assetId) {
    throw new AssetJobError("SOURCE_VERSION_NOT_FOUND", "找不到來源 asset version", 404);
  }
  const op = assertAdapterSupportsOperation(input.adapter, input.operation);
  let sourceAbs: string | undefined;
  if (op === "image_edit") {
    sourceAbs = resolveExistingTenantPath(input.tenantDir, sourceVersion.file_path);
    if (sha256Buffer(fs.readFileSync(sourceAbs)) !== sourceVersion.sha256) {
      throw new AssetJobError("SOURCE_HASH_MISMATCH", "來源版本 hash 與紀錄不符", 409);
    }
  }
  const variantCount = Math.max(1, Math.floor(input.variantCount ?? 1));
  const maxGenerations = Math.max(variantCount, Math.floor(input.maxGenerations ?? variantCount));
  const maxQaChecks = Math.max(1, Math.floor(input.maxQaChecks ?? 1));
  const jobDraft = {
    id: "estimate",
    tenant_id: asset.tenant_id,
    brand_id: input.brandId ?? asset.brand_id,
    campaign_id: input.campaignId ?? asset.campaign_id,
    asset_id: input.assetId,
    source_version_id: sourceVersion.version_id,
    source_sha256: sourceVersion.sha256,
    operation: input.operation,
    status: "planned",
    idempotency_key: "estimate",
    proposal_id: input.proposalId ?? null,
    profile_id: input.routeBinding.profileId,
    profile_revision: input.routeBinding.profileRevision,
    route_fingerprint: input.routeBinding.routeFingerprint,
    source_scope: input.routeBinding.sourceScope ?? null,
    write_target: input.routeBinding.writeTarget ?? null,
    adapter_name: input.adapter.name,
    adapter_operations: adapterOperations(input.adapter),
    adapter_supports_abort_signal: Boolean(input.adapter.capabilities.supportsAbortSignal),
    adapter_supports_idempotency: Boolean(input.adapter.capabilities.supportsIdempotency),
    prompt: input.prompt,
    width: input.width,
    height: input.height,
    aspect_ratio: input.aspectRatio ?? null,
    variant_count: variantCount,
    max_generations: maxGenerations,
    max_qa_checks: maxQaChecks,
    cost_limit_usd: input.costLimitUsd ?? null,
    currency: input.currency ?? "USD",
    estimated_cost_usd: null,
    actual_cost_usd: 0,
    actual_cost_unknown: false,
    media_units: 0,
    staging_dir: null,
    staging_files: [],
    staging_manifest: [],
    committed_version_ids: [],
    qa_report: null,
    error_code: null,
    error_message: null,
    usage_recorded: false,
    created_at: nowIso(),
    updated_at: nowIso(),
    started_at: null,
    finished_at: null,
  } satisfies AssetJobRecord;
  const estimated = estimateJobCost({
    job: jobDraft,
    tenantDir: input.tenantDir,
    adapter: input.adapter,
    operation: op,
    ...(sourceAbs ? { sourceAbsPath: sourceAbs } : {}),
  });
  return {
    assetId: input.assetId,
    sourceVersionId: sourceVersion.version_id,
    sourceVersionNumber: sourceVersion.version_number,
    sourceSha256: sourceVersion.sha256,
    operation: input.operation,
    renderOperation: op,
    adapterName: input.adapter.name,
    adapterOperations: adapterOperations(input.adapter),
    adapterSupportsAbortSignal: Boolean(input.adapter.capabilities.supportsAbortSignal),
    adapterSupportsIdempotency: Boolean(input.adapter.capabilities.supportsIdempotency),
    prompt: input.prompt,
    width: input.width,
    height: input.height,
    aspectRatio: input.aspectRatio ?? null,
    variantCount,
    maxGenerations,
    maxQaChecks,
    costLimitUsd: input.costLimitUsd ?? null,
    currency: input.currency ?? "USD",
    estimatedCostUsd: estimated,
    requiresReconfirmation:
      input.costLimitUsd !== null &&
      input.costLimitUsd !== undefined &&
      estimated > input.costLimitUsd,
    routeBinding: input.routeBinding,
  };
}

export function createAssetGenerationJob(
  input: CreateAssetGenerationJobInput,
): CreateAssetGenerationJobResult {
  if (!input.routeBinding.profileId || !input.routeBinding.routeFingerprint) {
    throw new AssetJobError("ROUTE_BINDING_REQUIRED", "建立 asset job 必須綁定 Harness route", 400);
  }
  const asset = input.db.getAssetById(input.assetId);
  if (!asset) throw new AssetJobError("ASSET_NOT_FOUND", `找不到 asset id=${input.assetId}`, 404);
  assertJobWriteTarget(asset, input.routeBinding);
  const sourceVersion = input.sourceVersionId
    ? input.db.getAssetVersion(input.sourceVersionId)
    : input.db.getCurrentAssetVersion(input.assetId);
  if (!sourceVersion || sourceVersion.asset_id !== input.assetId) {
    throw new AssetJobError("SOURCE_VERSION_NOT_FOUND", "找不到來源 asset version", 404);
  }
  const op = assertAdapterSupportsOperation(input.adapter, input.operation);
  const variantCount = Math.max(1, Math.floor(input.variantCount ?? 1));
  const maxGenerations = Math.max(variantCount, Math.floor(input.maxGenerations ?? variantCount));
  const maxQaChecks = Math.max(1, Math.floor(input.maxQaChecks ?? 1));

  const existing = input.db.getAssetJobByIdempotencyKey(input.idempotencyKey);
  if (existing) {
    if (
      !jobMatchesRequest({
        job: existing,
        input,
        sourceVersion,
        variantCount,
        maxGenerations,
        maxQaChecks,
      })
    ) {
      throw new AssetJobError(
        "IDEMPOTENCY_CONFLICT",
        "同一 idempotency key 已用於不同的 asset／operation／prompt／尺寸／route 綁定",
        409,
      );
    }
    let reusable = existing;
    if (
      input.costLimitUsd !== undefined &&
      input.costLimitUsd !== existing.cost_limit_usd
    ) {
      if (existing.status !== "planned" || existing.usage_recorded) {
        throw new AssetJobError(
          "IDEMPOTENCY_CONFLICT",
          "同一 idempotency key 已執行過，不能再更改成本上限",
          409,
        );
      }
      reusable = input.db.updateAssetJob(existing.id, { cost_limit_usd: input.costLimitUsd });
    }
    return { job: reusable, reused: true, sourceVersion };
  }

  let sourceAbs: string | undefined;
  if (op === "image_edit") {
    sourceAbs = resolveExistingTenantPath(input.tenantDir, sourceVersion.file_path);
    if (sha256Buffer(fs.readFileSync(sourceAbs)) !== sourceVersion.sha256) {
      throw new AssetJobError("SOURCE_HASH_MISMATCH", "來源版本 hash 與紀錄不符", 409);
    }
  }
  const jobDraft: AssetJobRecord = {
    id: "estimate",
    tenant_id: asset.tenant_id,
    brand_id: input.brandId ?? asset.brand_id,
    campaign_id: input.campaignId ?? asset.campaign_id,
    asset_id: input.assetId,
    source_version_id: sourceVersion.version_id,
    source_sha256: sourceVersion.sha256,
    operation: input.operation,
    status: "planned",
    idempotency_key: input.idempotencyKey,
    proposal_id: input.proposalId ?? null,
    profile_id: input.routeBinding.profileId,
    profile_revision: input.routeBinding.profileRevision,
    route_fingerprint: input.routeBinding.routeFingerprint,
    source_scope: input.routeBinding.sourceScope ?? null,
    write_target: input.routeBinding.writeTarget ?? null,
    adapter_name: input.adapter.name,
    adapter_operations: adapterOperations(input.adapter),
    adapter_supports_abort_signal: Boolean(input.adapter.capabilities.supportsAbortSignal),
    adapter_supports_idempotency: Boolean(input.adapter.capabilities.supportsIdempotency),
    prompt: input.prompt,
    width: input.width,
    height: input.height,
    aspect_ratio: input.aspectRatio ?? null,
    variant_count: variantCount,
    max_generations: maxGenerations,
    max_qa_checks: maxQaChecks,
    cost_limit_usd: input.costLimitUsd ?? null,
    currency: input.currency ?? "USD",
    estimated_cost_usd: null,
    actual_cost_usd: 0,
    actual_cost_unknown: false,
    media_units: 0,
    staging_dir: null,
    staging_files: [],
    staging_manifest: [],
    committed_version_ids: [],
    qa_report: null,
    error_code: null,
    error_message: null,
    usage_recorded: false,
    created_at: nowIso(),
    updated_at: nowIso(),
    started_at: null,
    finished_at: null,
  };
  const estimated = estimateJobCost({
    job: jobDraft,
    tenantDir: input.tenantDir,
    adapter: input.adapter,
    operation: op,
    ...(sourceAbs ? { sourceAbsPath: sourceAbs } : {}),
  });
  const created = input.db.createAssetJob({
    tenantId: asset.tenant_id,
    brandId: jobDraft.brand_id,
    campaignId: jobDraft.campaign_id,
    assetId: input.assetId,
    sourceVersionId: sourceVersion.version_id,
    sourceSha256: sourceVersion.sha256,
    operation: input.operation,
    idempotencyKey: input.idempotencyKey,
    proposalId: input.proposalId ?? null,
    profileId: input.routeBinding.profileId,
    profileRevision: input.routeBinding.profileRevision,
    routeFingerprint: input.routeBinding.routeFingerprint,
    sourceScope: input.routeBinding.sourceScope ?? null,
    writeTarget: input.routeBinding.writeTarget ?? null,
    adapterName: input.adapter.name,
    adapterOperations: jobDraft.adapter_operations,
    adapterSupportsAbortSignal: jobDraft.adapter_supports_abort_signal,
    adapterSupportsIdempotency: jobDraft.adapter_supports_idempotency,
    prompt: input.prompt,
    width: input.width,
    height: input.height,
    aspectRatio: input.aspectRatio ?? null,
    variantCount,
    maxGenerations,
    maxQaChecks,
    costLimitUsd: jobDraft.cost_limit_usd,
    currency: jobDraft.currency,
    estimatedCostUsd: estimated,
  });
  return { job: created, reused: false, sourceVersion };
}

export function cancelAssetJob(db: CatalogDb, jobId: string): AssetJobRecord {
  const job = db.getAssetJob(jobId);
  if (!job) throw new AssetJobError("JOB_NOT_FOUND", `找不到 asset job id=${jobId}`, 404);
  const terminal: AssetJobStatus[] = ["committed", "quarantined", "failed", "cancelled"];
  if (terminal.includes(job.status)) return job;
  activeJobControllers.get(jobId)?.abort();
  const updated = db.transitionAssetJob(
    jobId,
    ["planned", "staged", "generating", "generated", "qa"],
    "cancelled",
    { finished_at: nowIso() },
  );
  return updated ?? db.getAssetJob(jobId)!;
}

function prepareBlobAndVersionInput(args: {
  db: CatalogDb;
  tenantDir: string;
  job: AssetJobRecord;
  manifest: Array<{ path: string; mimeType?: string; width?: number | null; height?: number | null }>;
  qaReport: Record<string, unknown>;
  sourceVersion: AssetVersionRecord | null;
}): Array<Omit<CreateAssetVersionInput, "assetId" | "taskId">> {
  const stagingRoot = args.job.staging_dir
    ? resolveTenantPath(args.tenantDir, args.job.staging_dir)
    : null;
  if (!stagingRoot || !fs.existsSync(stagingRoot)) {
    throw new AssetJobError("STAGING_DIR_MISSING", "staging 目錄不存在");
  }
  const inputs: Array<Omit<CreateAssetVersionInput, "assetId" | "taskId">> = [];
  for (let index = 0; index < args.manifest.length; index += 1) {
    const entry = args.manifest[index]!;
    const absLexical = resolveTenantPath(args.tenantDir, entry.path);
    const abs = assertInsideDir(stagingRoot, absLexical);
    const bytes = fs.readFileSync(abs);
    const sha256 = sha256Buffer(bytes);
    const mediaType = entry.mimeType ?? "image/png";
    const ext = extensionForMime(mediaType);
    let blobRelPath: string;
    const existingBlob = args.db.getAssetBlob(sha256);
    if (existingBlob) {
      const existingAbs = resolveExistingTenantPath(args.tenantDir, existingBlob.file_path);
      if (sha256Buffer(fs.readFileSync(existingAbs)) !== sha256) {
        throw new AssetJobError("BLOB_INTEGRITY_ERROR", "既有 blob 內容與 hash 不符", 409);
      }
      blobRelPath = existingBlob.file_path;
    } else {
      const blobDir = path.join(args.tenantDir, "assets", "blobs");
      fs.mkdirSync(blobDir, { recursive: true });
      blobRelPath = `assets/blobs/${sha256}${ext}`;
      const blobAbs = resolveTenantPath(args.tenantDir, blobRelPath);
      if (!fs.existsSync(blobAbs)) {
        const tmp = `${blobAbs}.tmp-${process.pid}-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
        fs.writeFileSync(tmp, bytes);
        fs.renameSync(tmp, blobAbs);
      }
      args.db.upsertAssetBlob({
        sha256,
        file_path: blobRelPath,
        media_type: mediaType,
        bytes: bytes.length,
        created_at: nowIso(),
      });
    }
    inputs.push({
      parentVersionId: args.job.source_version_id,
      sha256,
      filePath: blobRelPath,
      mediaType,
      width: entry.width ?? args.job.width,
      height: entry.height ?? args.job.height,
      operation: args.job.operation,
      generatorSpec: {
        adapter: args.job.adapter_name,
        prompt: args.job.prompt,
        width: args.job.width,
        height: args.job.height,
        aspectRatio: args.job.aspect_ratio,
        variantIndex: index,
      },
      qaReport: args.qaReport,
      proposalId: args.job.proposal_id,
      variantIndex: index,
      status: "draft",
      commercialCleared: false,
      licenseType: args.sourceVersion?.license_type ?? "owned",
      metadata: {
        job_id: args.job.id,
        source_version_id: args.job.source_version_id,
        source_sha256: args.job.source_sha256,
      },
      makeCurrent: true,
    });
  }
  return inputs;
}

function listFilesRecursive(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFilesRecursive(abs));
    else if (entry.isFile()) out.push(abs);
  }
  return out.sort();
}

export async function runAssetGenerationJob(
  input: RunAssetGenerationJobInput,
): Promise<AssetJobRunResult> {
  const { db, tenantDir, jobId, adapter } = input;
  let job = db.getAssetJob(jobId);
  if (!job) throw new AssetJobError("JOB_NOT_FOUND", `找不到 asset job id=${jobId}`, 404);
  if (typeof input.refreshRouteBinding !== "function") {
    throw new AssetJobError(
      "ROUTE_RESOLVER_REQUIRED",
      "runAssetGenerationJob 必須提供 refreshRouteBinding；不得只驗入口 snapshot",
      400,
    );
  }
  // 保留 terminal committed 的純冪等回放豁免（不重新解析），其餘一律 server 重解析。
  if (job.status === "committed") {
    const currentBinding = await input.refreshRouteBinding();
    if (currentBinding.routeFingerprint !== job.route_fingerprint) {
      const existing = db
        .listAssetVersions(job.asset_id)
        .filter((v) => v.task_id === jobId);
      return { job: job!, outcome: "committed", versions: existing };
    }
  }
  const resolveCurrentBinding = async (): Promise<AssetJobRouteBinding> =>
    await input.refreshRouteBinding();
  assertRouteBindingFresh(job, await resolveCurrentBinding());
  const revalidateRoute = async (): Promise<void> => {
    const latest = db.getAssetJob(jobId);
    if (!latest) throw new AssetJobError("JOB_NOT_FOUND", `找不到 asset job id=${jobId}`, 404);
    assertRouteBindingFresh(latest, await resolveCurrentBinding());
  };

  if (job.status === "committed") {
    const committedJob = job;
    const existing = db
      .listAssetVersions(committedJob.asset_id)
      .filter((v) => v.task_id === committedJob.id);
    return { job: committedJob, outcome: "committed", versions: existing };
  }
  if (job.status === "quarantined" || job.status === "failed" || job.status === "cancelled") {
    return { job, outcome: job.status, message: job.error_message ?? undefined };
  }
  if (job.status === "generating") {
    return {
      job,
      outcome: "needs_reconcile",
      message: "job 曾在 generating 中斷；不得重複呼叫付費 adapter，請先對帳 staging。",
    };
  }
  if (job.adapter_name && job.adapter_name !== adapter.name) {
    throw new AssetJobError(
      "ADAPTER_MISMATCH",
      `job 綁定 adapter ${job.adapter_name}，不可改用 ${adapter.name}`,
      409,
    );
  }
  const op = assertAdapterSupportsOperation(adapter, job.operation);
  const sourceVersion = job.source_version_id ? db.getAssetVersion(job.source_version_id) : null;
  if (!sourceVersion || sourceVersion.asset_id !== job.asset_id) {
    throw new AssetJobError("SOURCE_VERSION_NOT_FOUND", "找不到 job 的來源版本", 404);
  }
  if (job.source_sha256 && sourceVersion.sha256 !== job.source_sha256) {
    throw new AssetJobError("SOURCE_HASH_MISMATCH", "來源版本 hash 已改變", 409);
  }
  let sourceAbsPath: string | undefined;
  if (op === "image_edit") {
    sourceAbsPath = resolveExistingTenantPath(tenantDir, sourceVersion.file_path);
    if (sha256Buffer(fs.readFileSync(sourceAbsPath)) !== sourceVersion.sha256) {
      throw new AssetJobError("SOURCE_HASH_MISMATCH", "來源版本檔案 hash 不符", 409);
    }
  }

  if (input.confirmed !== true) {
    return { job, outcome: "confirmation_required", message: "尚未確認執行付費生成" };
  }

  const reestimated = estimateJobCost({
    job,
    tenantDir,
    adapter,
    operation: op,
    ...(sourceAbsPath ? { sourceAbsPath } : {}),
  });
  job = db.updateAssetJob(job.id, { estimated_cost_usd: reestimated });
  const effectiveLimit =
    input.reconfirmedCostLimitUsd !== undefined && input.reconfirmedCostLimitUsd !== null
      ? input.reconfirmedCostLimitUsd
      : job.cost_limit_usd;
  if (job.cost_limit_usd !== null && reestimated > job.cost_limit_usd) {
    if (
      input.reconfirmedCostLimitUsd === undefined ||
      input.reconfirmedCostLimitUsd === null ||
      input.reconfirmedCostLimitUsd < reestimated
    ) {
      return {
        job,
        outcome: "reconfirmation_required",
        estimatedCostUsd: reestimated,
        message: "成本超過已確認上限，需重新確認",
      };
    }
    job = db.updateAssetJob(job.id, { cost_limit_usd: input.reconfirmedCostLimitUsd });
  } else if (effectiveLimit !== null && reestimated > effectiveLimit) {
    return {
      job,
      outcome: "reconfirmation_required",
      estimatedCostUsd: reestimated,
      message: "成本超過上限，需重新確認",
    };
  }

  if (job.status !== "generated" && job.status !== "qa") {
    const attemptDir = path.join(
      tenantDir,
      "assets",
      "staging",
      job.id,
      `attempt-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`,
    );
    fs.mkdirSync(attemptDir, { recursive: true });
    const generating = db.transitionAssetJob(
      job.id,
      ["planned", "staged"],
      "generating",
      { staging_dir: relativeToTenant(tenantDir, attemptDir), started_at: nowIso() },
    );
    if (!generating) {
      const latest = db.getAssetJob(job.id)!;
      if (latest.status === "cancelled") return { job: latest, outcome: "cancelled" };
      if (latest.status === "generating") {
        return {
          job: latest,
          outcome: "needs_reconcile",
          message: "job 已被其他執行者開始；不得重複呼叫付費 adapter。",
        };
      }
      return { job: latest, outcome: "needs_reconcile" };
    }
    job = generating;

    const controller = new AbortController();
    activeJobControllers.set(job.id, controller);
    const onAbort = () => controller.abort();
    if (input.signal) {
      if (input.signal.aborted) controller.abort();
      else input.signal.addEventListener("abort", onAbort, { once: true });
    }
    try {
      const variants = Math.max(1, job.variant_count);
      for (let i = 0; i < variants; i += 1) {
        if (controller.signal.aborted) {
          throw new AssetJobError("JOB_CANCELLED", "生成已取消（best effort）", 409);
        }
        const liveJob = db.getAssetJob(job.id)!;
        if (liveJob.status === "cancelled") {
          return { job: liveJob, outcome: "cancelled" };
        }
        if (i >= job.max_generations) {
          throw new AssetJobError("MAX_GENERATIONS_EXCEEDED", "超過最大生成次數", 400);
        }
        await revalidateRoute();
        const stagingDirAbs = resolveTenantPath(tenantDir, job.staging_dir!);
        const fileName = `variant_${i + 1}.png`;
        const req = buildAdapterRequest({
          job,
          adapter,
          outputDir: stagingDirAbs,
          outputFileName: fileName,
          operation: op,
          ...(sourceAbsPath ? { sourceAbsPath } : {}),
          signal: controller.signal,
          variantIndex: i,
        });
        const result = await adapter.execute(req);
        const costKnown =
          typeof result.estimatedCostUsd === "number" && Number.isFinite(result.estimatedCostUsd);
        const mediaUnits =
          typeof result.mediaUnits === "number" && Number.isFinite(result.mediaUnits)
            ? result.mediaUnits
            : 0;
        let outputError: AssetJobError | null = null;
        const newManifestEntries: AssetJobRecord["staging_manifest"] = [];
        try {
          if (!Array.isArray(result.outputFiles) || result.outputFiles.length === 0) {
            throw new AssetJobError("ADAPTER_NO_OUTPUT", "RenderAdapter 未回傳輸出檔", 502);
          }
          for (const file of result.outputFiles) {
            if (!fs.existsSync(file.path)) {
              throw new AssetJobError("STAGING_FILE_MISSING", `adapter 輸出不存在：${file.path}`, 502);
            }
            const safeAbs = assertInsideDir(stagingDirAbs, file.path);
            newManifestEntries.push({
              path: relativeToTenant(tenantDir, safeAbs),
              mimeType: file.mimeType ?? "image/png",
              width: file.width ?? job.width,
              height: file.height ?? job.height,
            });
          }
        } catch (error) {
          outputError =
            error instanceof AssetJobError
              ? error
              : new AssetJobError("INVALID_STAGING_OUTPUT", error instanceof Error ? error.message : String(error));
        }
        // adapter 已 resolve：無論後處理是否成功，立即在同一交易記錄 staging＋cost＋usage。
        const beforeCall = db.getAssetJob(job.id)!;
        const stagingPatch =
          newManifestEntries.length > 0
            ? {
                staging_files: [
                  ...beforeCall.staging_files,
                  ...newManifestEntries.map((item) => item.path),
                ],
                staging_manifest: [...beforeCall.staging_manifest, ...newManifestEntries],
              }
            : {};
        db.recordAssetJobCall(
          job.id,
          i,
          {
            provider: adapter.name,
            model: String((adapter as unknown as { model?: unknown }).model ?? adapter.name),
            mediaUnits,
            estimatedUsd: costKnown ? result.estimatedCostUsd : null,
            costKnown,
          },
          stagingPatch,
        );
        job = db.getAssetJob(job.id)!;
        if (outputError) throw outputError;
      }
      const generated = db.transitionAssetJob(job.id, ["generating"], "generated", {});
      if (!generated) {
        const latest = db.getAssetJob(job.id)!;
        if (latest.status === "cancelled") return { job: latest, outcome: "cancelled" };
        throw new AssetJobError("JOB_STATE_CONFLICT", "job 狀態已改變", 409);
      }
      job = generated;
    } catch (error) {
      const latest = db.getAssetJob(job.id)!;
      if (controller.signal.aborted || latest.status === "cancelled") {
        const cancelled =
          latest.status === "cancelled"
            ? latest
            : db.transitionAssetJob(job.id, ["generating"], "cancelled", {
                error_code: "JOB_CANCELLED",
                error_message: error instanceof Error ? error.message : String(error),
                finished_at: nowIso(),
              }) ?? db.getAssetJob(job.id)!;
        return { job: cancelled, outcome: "cancelled", message: "生成已取消（best effort）" };
      }
      const code = error instanceof AssetJobError ? error.code : "ADAPTER_ERROR";
      const message = error instanceof Error ? error.message : String(error);
      const current = db.getAssetJob(job.id)!;
      const unknownCost = current.actual_cost_unknown || code === "ADAPTER_ERROR" || code === "JOB_CANCELLED";
      const failed = db.transitionAssetJob(job.id, ["generating"], "failed", {
        error_code: code,
        error_message: message,
        actual_cost_unknown: unknownCost ? 1 : 0,
        finished_at: nowIso(),
      }) ?? db.getAssetJob(job.id)!;
      return { job: failed, outcome: "failed", message };
    } finally {
      activeJobControllers.delete(job.id);
      input.signal?.removeEventListener("abort", onAbort);
    }
  }

  // QA：先確保 job 在 qa；取消時不得再 commit。
  await revalidateRoute();
  if (job.status === "generated") {
    const qaTransition = db.transitionAssetJob(job.id, ["generated"], "qa", {});
    if (!qaTransition) {
      const latest = db.getAssetJob(job.id)!;
      if (latest.status === "cancelled") return { job: latest, outcome: "cancelled" };
      return { job: latest, outcome: "needs_reconcile" };
    }
    job = qaTransition;
  }
  if (job.status !== "qa") {
    const latest = db.getAssetJob(job.id)!;
    if (latest.status === "cancelled") return { job: latest, outcome: "cancelled" };
    return { job: latest, outcome: "needs_reconcile" };
  }
  if (job.staging_files.length === 0) {
    const failed = db.transitionAssetJob(job.id, ["qa"], "failed", {
      error_code: "NO_STAGING_OUTPUT",
      error_message: "job 沒有可 commit 的 staging 輸出",
      finished_at: nowIso(),
    }) ?? db.getAssetJob(job.id)!;
    return { job: failed, outcome: "failed", message: failed.error_message ?? undefined };
  }

  let qaResult: AssetJobQaResult;
  if (!input.qa) {
    qaResult = { verdict: "block", summary: "QA_NOT_CONFIGURED", details: {} };
  } else {
    const stagingAbs = job.staging_files.map((file) => resolveExistingTenantPath(tenantDir, file));
    try {
      qaResult = await input.qa({
        job,
        stagingFiles: stagingAbs,
        outputFiles: job.staging_manifest.map((entry, index) => ({
          path: stagingAbs[index] ?? resolveExistingTenantPath(tenantDir, entry.path),
          width: entry.width ?? job.width ?? undefined,
          height: entry.height ?? job.height ?? undefined,
          mimeType: entry.mimeType,
        })),
      });
    } catch (error) {
      qaResult = {
        verdict: "error",
        summary: error instanceof Error ? error.message : String(error),
        details: {},
      };
    }
  }
  const qaReport: Record<string, unknown> = {
    verdict: qaResult.verdict,
    summary: qaResult.summary ?? "",
    details: qaResult.details ?? {},
    evaluated_at: nowIso(),
  };
  const afterQa = db.getAssetJob(job.id)!;
  if (afterQa.status === "cancelled") {
    return { job: afterQa, outcome: "cancelled", message: "QA 期間 job 已取消" };
  }
  if (qaResult.verdict === "block" || qaResult.verdict === "error") {
    const nextStatus: AssetJobStatus = qaResult.verdict === "block" ? "quarantined" : "failed";
    const stopped = db.transitionAssetJob(job.id, ["qa"], nextStatus, {
      qa_report: qaReport,
      error_code: qaResult.verdict === "block" ? "QA_BLOCKED" : "QA_ERROR",
      error_message: qaResult.summary ?? qaResult.verdict,
      finished_at: nowIso(),
    });
    const latest = stopped ?? db.getAssetJob(job.id)!;
    if (latest.status === "cancelled") return { job: latest, outcome: "cancelled" };
    return {
      job: latest,
      outcome: latest.status === "quarantined" ? "quarantined" : latest.status === "failed" ? "failed" : "needs_reconcile",
      message: qaResult.summary,
    };
  }

  await revalidateRoute();
  let versionInputs: Array<Omit<CreateAssetVersionInput, "assetId" | "taskId">>;
  try {
    versionInputs = prepareBlobAndVersionInput({
      db,
      tenantDir,
      job,
      manifest: job.staging_manifest,
      qaReport,
      sourceVersion,
    });
  } catch (error) {
    const failed = db.transitionAssetJob(job.id, ["qa"], "failed", {
      qa_report: qaReport,
      error_code: error instanceof AssetJobError ? error.code : "COMMIT_PREPARE_FAILED",
      error_message: error instanceof Error ? error.message : String(error),
      finished_at: nowIso(),
    }) ?? db.getAssetJob(job.id)!;
    if (failed.status === "cancelled") return { job: failed, outcome: "cancelled" };
    return { job: failed, outcome: "failed", message: failed.error_message ?? undefined };
  }
  const committed = db.commitAssetJobWithVersions(
    job.id,
    qaReport,
    versionInputs,
    job.asset_id,
    nowIso(),
  );
  if (!committed) {
    const latest = db.getAssetJob(job.id);
    if (!latest) throw new AssetJobError("JOB_NOT_FOUND", "commit 後找不到 job", 404);
    if (latest.status === "committed") {
      const versions = db.listAssetVersions(latest.asset_id).filter((v) => v.task_id === latest.id);
      return { job: latest, outcome: "committed", versions };
    }
    if (latest.status === "cancelled") return { job: latest, outcome: "cancelled" };
    return { job: latest, outcome: "needs_reconcile" };
  }
  return { job: committed.job, outcome: "committed", versions: committed.versions };
}

export function reconcileAssetJob(db: CatalogDb, jobId: string, tenantDir?: string): AssetJobRecord {
  const job = db.getAssetJob(jobId);
  if (!job) throw new AssetJobError("JOB_NOT_FOUND", `找不到 asset job id=${jobId}`, 404);
  if (job.status !== "generating") return job;
  let files = job.staging_files;
  let manifest = job.staging_manifest;
  if (files.length === 0 && tenantDir && job.staging_dir) {
    try {
      const dirAbs = resolveTenantPath(tenantDir, job.staging_dir);
      const found = listFilesRecursive(dirAbs);
      if (found.length > 0) {
        files = found.map((file) => relativeToTenant(tenantDir, file));
        manifest = found.map((file) => {
          const lower = file.toLowerCase();
          const mimeType = lower.endsWith(".jpg") || lower.endsWith(".jpeg")
            ? "image/jpeg"
            : lower.endsWith(".webp")
              ? "image/webp"
              : "image/png";
          return { path: relativeToTenant(tenantDir, file), mimeType };
        });
      }
    } catch {
      // fallthrough -> orphan
    }
  }
  if (files.length > 0) {
    return (
      db.transitionAssetJob(jobId, ["generating"], "generated", {
        staging_files: files,
        staging_manifest: manifest,
      }) ?? db.getAssetJob(jobId)!
    );
  }
  return (
    db.transitionAssetJob(jobId, ["generating"], "failed", {
      error_code: "ORPHAN_RECONCILED",
      error_message: "generating 中斷且無 staging 輸出；未重複呼叫付費 adapter",
      actual_cost_unknown: 1,
      finished_at: nowIso(),
    }) ?? db.getAssetJob(jobId)!
  );
}

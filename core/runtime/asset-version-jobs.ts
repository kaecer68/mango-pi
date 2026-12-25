/**
 * Stage 4A：Asset Version / Durable Job / RenderAdapter 基礎。
 *
 * 規則：
 * - 付費生成前先落盤 asset_jobs（idempotency_key unique），狀態流不可跳過。
 * - job 一旦進入 generating／generated／qa，重試不得再呼叫 adapter；只能 reconcile／resume。
 * - staging 與正式 blob 分離；只有 QA 非 block/error 才 commit 成新 immutable version（draft）。
 * - 新版本不繼承原版核准狀態與 commercial_cleared；原版 row／檔案永不覆寫。
 * - 同內容 blob 可 dedupe，但每個版本仍建立自己的 version row 與 lineage。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { RenderAdapter, RenderOperation, RenderOutputFile, RenderRequest } from "../../adapters/base";
import type { AssetJobRecord, AssetJobStatus, AssetVersionRecord, CatalogDb } from "../db/catalog-db";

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
  adapter: RenderAdapter;
  /** 未確認不呼叫付費生成；預設 false。 */
  confirmed?: boolean;
  /** 重新確認後的新成本上限（需 >= 重估成本）。 */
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

export function adapterOperations(adapter: RenderAdapter): RenderOperation[] {
  const declared = adapter.capabilities.operations;
  if (Array.isArray(declared) && declared.length > 0) return [...declared];
  return ["text_to_image"];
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
  return "text_to_image";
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
  return path.relative(tenantDir, absPath).split(path.sep).join("/");
}

function resolveTenantPath(tenantDir: string, relPath: string): string {
  const root = path.resolve(tenantDir);
  const resolved = path.resolve(root, relPath);
  if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
    throw new AssetJobError("INVALID_ASSET_PATH", "asset file_path 超出 tenant 目錄", 400);
  }
  return resolved;
}

function sha256File(absPath: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(absPath)).digest("hex");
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
  tenantDir: string;
  adapter: RenderAdapter;
  outputDir: string;
  outputFileName: string;
  operation: RenderOperation;
  sourceAbsPath?: string;
  signal?: AbortSignal;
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
    idempotencyKey: args.job.idempotency_key,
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
      tenantDir: args.tenantDir,
      adapter: args.adapter,
      outputDir: path.join(args.tenantDir, "assets", "staging", args.job.id),
      outputFileName: `estimate_${i + 1}.png`,
      operation: args.operation,
      ...(args.sourceAbsPath ? { sourceAbsPath: args.sourceAbsPath } : {}),
    });
    total += validateEstimatedCost(args.adapter, req);
  }
  return total;
}

export function createAssetGenerationJob(
  input: CreateAssetGenerationJobInput,
): CreateAssetGenerationJobResult {
  const existing = input.db.getAssetJobByIdempotencyKey(input.idempotencyKey);
  if (existing) {
    const sourceVersion =
      (existing.source_version_id ? input.db.getAssetVersion(existing.source_version_id) : null) ??
      input.db.getCurrentAssetVersion(existing.asset_id);
    if (!sourceVersion) {
      throw new AssetJobError("SOURCE_VERSION_REQUIRED", "找不到 job 對應的來源版本", 404);
    }
    return { job: existing, reused: true, sourceVersion };
  }

  const asset = input.db.getAssetById(input.assetId);
  if (!asset) throw new AssetJobError("ASSET_NOT_FOUND", `找不到 asset id=${input.assetId}`, 404);
  assertAdapterSupportsOperation(input.adapter, input.operation);

  const sourceVersion = input.sourceVersionId
    ? input.db.getAssetVersion(input.sourceVersionId)
    : input.db.getCurrentAssetVersion(input.assetId);
  if (!sourceVersion || sourceVersion.asset_id !== input.assetId) {
    throw new AssetJobError("SOURCE_VERSION_NOT_FOUND", "找不到來源 asset version", 404);
  }
  if (requiredRenderOperation(input.operation, input.adapter) === "image_edit") {
    const sourceAbs = resolveTenantPath(input.tenantDir, sourceVersion.file_path);
    if (!fs.existsSync(sourceAbs)) {
      throw new AssetJobError("SOURCE_FILE_MISSING", "來源版本檔案不存在", 404);
    }
    if (sha256File(sourceAbs) !== sourceVersion.sha256) {
      throw new AssetJobError("SOURCE_HASH_MISMATCH", "來源版本 hash 與紀錄不符", 409);
    }
  }
  const variantCount = Math.max(1, Math.floor(input.variantCount ?? 1));
  const maxGenerations = Math.max(variantCount, Math.floor(input.maxGenerations ?? variantCount));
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
    max_qa_checks: Math.max(1, Math.floor(input.maxQaChecks ?? 1)),
    cost_limit_usd: input.costLimitUsd ?? null,
    currency: input.currency ?? "USD",
    estimated_cost_usd: null,
    actual_cost_usd: 0,
    media_units: 0,
    staging_dir: null,
    staging_files: [],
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
  const op = assertAdapterSupportsOperation(input.adapter, input.operation);
  const sourceAbs =
    op === "image_edit" ? resolveTenantPath(input.tenantDir, sourceVersion.file_path) : undefined;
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
    adapterName: input.adapter.name,
    adapterOperations: jobDraft.adapter_operations,
    adapterSupportsAbortSignal: jobDraft.adapter_supports_abort_signal,
    adapterSupportsIdempotency: jobDraft.adapter_supports_idempotency,
    prompt: input.prompt,
    width: input.width,
    height: input.height,
    aspectRatio: input.aspectRatio ?? null,
    variantCount,
    maxGenerations: jobDraft.max_generations,
    maxQaChecks: jobDraft.max_qa_checks,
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
  const controller = activeJobControllers.get(jobId);
  controller?.abort();
  const updated = db.transitionAssetJob(
    jobId,
    ["planned", "staged", "generating", "generated", "qa"],
    "cancelled",
    { finished_at: nowIso(), message: "cancel requested (best effort)" },
  );
  return updated ?? db.getAssetJob(jobId)!;
}

function commitGeneratedOutput(args: {
  db: CatalogDb;
  tenantDir: string;
  job: AssetJobRecord;
  outputFiles: RenderOutputFile[];
  qaReport: Record<string, unknown>;
  sourceVersion: AssetVersionRecord | null;
}): AssetVersionRecord[] {
  const versions: AssetVersionRecord[] = [];
  args.outputFiles.forEach((output, index) => {
    const abs = path.resolve(output.path);
    if (!fs.existsSync(abs)) {
      throw new AssetJobError("STAGING_FILE_MISSING", `staging 輸出不存在：${output.path}`);
    }
    const sha256 = sha256File(abs);
    const mediaType = output.mimeType ?? "image/png";
    const ext = extensionForMime(mediaType);
    const existingBlob = args.db.getAssetBlob(sha256);
    let blobRelPath: string;
    if (existingBlob && fs.existsSync(resolveTenantPath(args.tenantDir, existingBlob.file_path))) {
      blobRelPath = existingBlob.file_path;
    } else {
      const blobDir = path.join(args.tenantDir, "assets", "blobs");
      fs.mkdirSync(blobDir, { recursive: true });
      blobRelPath = `assets/blobs/${sha256}${ext}`;
      const blobAbs = resolveTenantPath(args.tenantDir, blobRelPath);
      if (!fs.existsSync(blobAbs)) {
        const tmp = `${blobAbs}.tmp-${process.pid}-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
        fs.copyFileSync(abs, tmp);
        fs.renameSync(tmp, blobAbs);
      }
      args.db.upsertAssetBlob({
        sha256,
        file_path: blobRelPath,
        media_type: mediaType,
        bytes: fs.statSync(blobAbs).size,
        created_at: nowIso(),
      });
    }
    const version = args.db.createAssetVersion({
      assetId: args.job.asset_id,
      parentVersionId: args.job.source_version_id,
      sha256,
      filePath: blobRelPath,
      mediaType,
      width: output.width ?? args.job.width,
      height: output.height ?? args.job.height,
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
      taskId: args.job.id,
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
    versions.push(version);
  });
  return versions;
}

export async function runAssetGenerationJob(
  input: RunAssetGenerationJobInput,
): Promise<AssetJobRunResult> {
  const { db, tenantDir, jobId, adapter } = input;
  let job = db.getAssetJob(jobId);
  if (!job) throw new AssetJobError("JOB_NOT_FOUND", `找不到 asset job id=${jobId}`, 404);

  if (job.status === "committed") {
    const committedJob = job;
    const existing = db.listAssetVersions(committedJob.asset_id).filter((v) => v.task_id === committedJob.id);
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
    sourceAbsPath = resolveTenantPath(tenantDir, sourceVersion.file_path);
    if (!fs.existsSync(sourceAbsPath)) {
      throw new AssetJobError("SOURCE_FILE_MISSING", "來源版本檔案不存在", 404);
    }
    if (sha256File(sourceAbsPath) !== sourceVersion.sha256) {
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

  // 已在 generated / qa 的 crash resume：不再呼叫 adapter、不再記一次 usage。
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
      const outputs: RenderOutputFile[] = [];
      const variants = Math.max(1, job.variant_count);
      let mediaUnits = 0;
      let actualCost = 0;
      for (let i = 0; i < variants; i += 1) {
        if (controller.signal.aborted) {
          throw new AssetJobError("JOB_CANCELLED", "生成已取消（best effort）", 409);
        }
        if (i >= job.max_generations) {
          throw new AssetJobError("MAX_GENERATIONS_EXCEEDED", "超過最大生成次數", 400);
        }
        const fileName = `variant_${i + 1}${extensionForMime("image/png")}`;
        const req = buildAdapterRequest({
          job,
          tenantDir,
          adapter,
          outputDir: path.resolve(tenantDir, job.staging_dir ?? relativeToTenant(tenantDir, attemptDir)),
          outputFileName: fileName,
          operation: op,
          ...(sourceAbsPath ? { sourceAbsPath } : {}),
          signal: controller.signal,
        });
        const result = await adapter.execute(req);
        if (!Array.isArray(result.outputFiles) || result.outputFiles.length === 0) {
          throw new AssetJobError("ADAPTER_NO_OUTPUT", "RenderAdapter 未回傳輸出檔", 502);
        }
        for (const file of result.outputFiles) {
          if (!fs.existsSync(file.path)) {
            throw new AssetJobError("STAGING_FILE_MISSING", `adapter 輸出不存在：${file.path}`, 502);
          }
          const mimeType = file.mimeType ?? "image/png";
          outputs.push({
            ...file,
            mimeType,
            width: file.width ?? job.width ?? undefined,
            height: file.height ?? job.height ?? undefined,
          });
        }
        mediaUnits += Number.isFinite(result.mediaUnits) ? result.mediaUnits : 0;
        actualCost += Number.isFinite(result.estimatedCostUsd) ? result.estimatedCostUsd : 0;
      }
      const stagingFiles = outputs.map((file) => relativeToTenant(tenantDir, path.resolve(file.path)));
      job = db.updateAssetJob(job.id, {
        staging_files: stagingFiles,
        estimated_cost_usd: actualCost,
      });
      db.recordAssetJobUsage(job.id, {
        provider: adapter.name,
        model: String((adapter as unknown as { model?: unknown }).model ?? adapter.name),
        mediaUnits,
        estimatedUsd: actualCost,
      });
      const generated = db.transitionAssetJob(job.id, ["generating"], "generated", {
        staging_files: stagingFiles,
        actual_cost_usd: actualCost,
        media_units: mediaUnits,
      });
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
      const failed = db.transitionAssetJob(job.id, ["generating"], "failed", {
        error_code: code,
        error_message: message,
        finished_at: nowIso(),
      }) ?? db.getAssetJob(job.id)!;
      return { job: failed, outcome: "failed", message };
    } finally {
      activeJobControllers.delete(job.id);
      input.signal?.removeEventListener("abort", onAbort);
    }
  }

  // QA：先進 qa；沒有正式 QA evaluator 時不得假綠。
  const qaJob = db.transitionAssetJob(job.id, ["generated"], "qa", {}) ?? db.getAssetJob(job.id)!;
  job = qaJob;
  if (job.status !== "qa") {
    return { job, outcome: "needs_reconcile" };
  }
  let qaResult: AssetJobQaResult;
  if (!input.qa) {
    qaResult = { verdict: "block", summary: "QA_NOT_CONFIGURED", details: {} };
  } else {
    const stagingAbs = job.staging_files.map((file) => resolveTenantPath(tenantDir, file));
    try {
      qaResult = await input.qa({
        job,
        stagingFiles: stagingAbs,
        outputFiles: stagingAbs.map((file) => ({
          path: file,
          width: job.width ?? undefined,
          height: job.height ?? undefined,
          mimeType: "image/png",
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
  db.updateAssetJob(job.id, { qa_report: qaReport });
  if (qaResult.verdict === "block" || qaResult.verdict === "error") {
    const nextStatus: AssetJobStatus = qaResult.verdict === "block" ? "quarantined" : "failed";
    const stopped =
      db.transitionAssetJob(job.id, ["qa"], nextStatus, {
        qa_report: qaReport,
        error_code: qaResult.verdict === "block" ? "QA_BLOCKED" : "QA_ERROR",
        error_message: qaResult.summary ?? qaResult.verdict,
        finished_at: nowIso(),
      }) ?? db.getAssetJob(job.id)!;
    return {
      job: stopped,
      outcome: nextStatus === "quarantined" ? "quarantined" : "failed",
      message: qaResult.summary,
    };
  }

  const outputs: RenderOutputFile[] = job.staging_files.map((file) => {
    const abs = resolveTenantPath(tenantDir, file);
    return { path: abs, mimeType: "image/png", width: job.width ?? undefined, height: job.height ?? undefined };
  });
  let versions: AssetVersionRecord[];
  try {
    versions = commitGeneratedOutput({
      db,
      tenantDir,
      job,
      outputFiles: outputs,
      qaReport,
      sourceVersion,
    });
  } catch (error) {
    const failed = db.transitionAssetJob(job.id, ["qa"], "failed", {
      qa_report: qaReport,
      error_code: error instanceof AssetJobError ? error.code : "COMMIT_FAILED",
      error_message: error instanceof Error ? error.message : String(error),
      finished_at: nowIso(),
    }) ?? db.getAssetJob(job.id)!;
    return { job: failed, outcome: "failed", message: failed.error_message ?? undefined };
  }
  const committed =
    db.transitionAssetJob(job.id, ["qa"], "committed", {
      qa_report: qaReport,
      committed_version_ids: versions.map((v) => v.version_id),
      finished_at: nowIso(),
    }) ?? db.getAssetJob(job.id)!;
  return { job: committed, outcome: "committed", versions };
}

export function reconcileAssetJob(db: CatalogDb, jobId: string): AssetJobRecord {
  const job = db.getAssetJob(jobId);
  if (!job) throw new AssetJobError("JOB_NOT_FOUND", `找不到 asset job id=${jobId}`, 404);
  if (job.status !== "generating") return job;
  const hasFiles = job.staging_files.length > 0;
  if (hasFiles) {
    return (
      db.transitionAssetJob(jobId, ["generating"], "generated", {
        message: "reconciled from staging output",
      }) ?? db.getAssetJob(jobId)!
    );
  }
  return (
    db.transitionAssetJob(jobId, ["generating"], "failed", {
      error_code: "ORPHAN_RECONCILED",
      error_message: "generating 中斷且無 staging 輸出；未重複呼叫付費 adapter",
      finished_at: nowIso(),
    }) ?? db.getAssetJob(jobId)!
  );
}

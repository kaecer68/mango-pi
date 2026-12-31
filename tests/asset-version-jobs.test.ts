import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { RenderAdapter, RenderCapabilities, RenderRequest, RenderResult } from "../adapters/base";
import { AssetMetadataError, CatalogDb } from "../core/db/catalog-db";
import {
  AssetJobError,
  cancelAssetJob,
  createAssetGenerationJob,
  reconcileAssetJob,
  runAssetGenerationJob,
} from "../core/runtime/asset-version-jobs";
import { makeTempTenantsCopy } from "./helpers/test-utils";
import { getA2ATaskById, insertA2ATask } from "../core/db/a2a-db";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

function sha(buffer: Buffer): string {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function makeFixture(options: { status?: string; commercialCleared?: boolean } = {}) {
  const temp = makeTempTenantsCopy();
  cleanups.push(temp.cleanup);
  const tenantDir = path.join(temp.tenantsRoot, "demo-tenant");
  const db = CatalogDb.open(tenantDir);
  cleanups.push(() => db.close());
  fs.mkdirSync(path.join(tenantDir, "assets"), { recursive: true });
  const originalBytes = Buffer.from("ORIGINAL-ASSET-BYTES");
  const originalPath = path.join(tenantDir, "assets", "original.png");
  fs.writeFileSync(originalPath, originalBytes);
  const asset = db.insertAsset({
    sha256: sha(originalBytes),
    tenant_id: "demo-tenant",
    brand_id: "nordic-roast",
    campaign_id: "camp-test",
    brief_id: "brief-1",
    file_path: "assets/original.png",
    media_type: "image/png",
    asset_type: "poster",
    aspect_ratio: "1:1",
    width: 512,
    height: 512,
    generator_adapter: "image-original",
    render_strategy: "direct_image",
    status: options.status ?? "approved",
    license_type: "owned",
    commercial_cleared: options.commercialCleared ?? true,
    vlm_tags_json: JSON.stringify(["original"]),
    lineage_json: JSON.stringify({ role_id: "art-director" }),
    created_at: "2026-12-25T00:00:00.000Z",
  });
  return { temp, tenantDir, db, asset, originalBytes, originalPath };
}

class TestAdapter implements RenderAdapter {
  readonly name: string;
  readonly capabilities: RenderCapabilities;
  calls = 0;
  estimateCostUsd: number;
  bytes: Buffer;
  failOnExecute = false;
  failOnCall: number | null = null;
  resultCostUsd: number | null = null;
  resultMediaUnits = 1;
  outputOutsideStaging = false;
  constructor(options: {
    name?: string;
    operations?: RenderCapabilities["operations"];
    estimateCostUsd?: number;
    bytes?: Buffer;
  } = {}) {
    this.name = options.name ?? "image-test";
    this.capabilities = {
      mediaTypes: ["image/png"],
      strategies: ["direct_image"],
      operations: options.operations ?? ["text_to_image"],
      supportsAbortSignal: true,
      supportsIdempotency: false,
    };
    this.estimateCostUsd = options.estimateCostUsd ?? 0.02;
    this.bytes = options.bytes ?? Buffer.from("GENERATED-PNG-BYTES");
  }
  healthCheck() {
    return { ok: true };
  }
  estimateCost(_req: RenderRequest): number {
    return this.estimateCostUsd;
  }
  async execute(req: RenderRequest): Promise<RenderResult> {
    this.calls += 1;
    if (this.failOnCall !== null && this.calls === this.failOnCall) throw new Error("adapter boom");
    if (this.failOnExecute) throw new Error("adapter boom");
    const outDir = this.outputOutsideStaging ? path.dirname(req.outputDir) : req.outputDir;
    fs.mkdirSync(outDir, { recursive: true });
    const out = path.join(outDir, req.outputFileName);
    fs.writeFileSync(out, this.bytes);
    return {
      adapter: this.name,
      mediaUnits: this.resultMediaUnits,
      estimatedCostUsd: this.resultCostUsd ?? this.estimateCostUsd,
      outputFiles: [{ path: out, width: req.width, height: req.height, mimeType: "image/png" }],
    };
  }
}

const ROUTE = {
  profileId: "visual-asset-workspace",
  profileRevision: 1,
  routeFingerprint: "f".repeat(64),
  sourceScope: { scopeKey: "scope-test", tenantId: "demo-tenant" },
  writeTarget: { tenantId: "demo-tenant", brandId: "nordic-roast", campaignId: "camp-test" },
};

const passQa = () => ({ verdict: "pass" as const, summary: "ok" });

describe("Stage 4A：Asset Version model / migration / metadata", () => {
  it("insertAsset 建 logical asset + version 1；舊 DB 重開會 backfill version 1；version 不可變且編號單調", () => {
    const f = makeFixture();
    const versions = f.db.listAssetVersions(f.asset.id);
    expect(versions).toHaveLength(1);
    expect(versions[0]!.version_number).toBe(1);
    expect(versions[0]!.sha256).toBe(f.asset.sha256);
    expect(versions[0]!.is_current).toBe(true);

    const v2 = f.db.createAssetVersion({
      assetId: f.asset.id,
      parentVersionId: versions[0]!.version_id,
      sha256: f.asset.sha256, // 同內容可建立不同版本紀錄（不共用 lineage）
      filePath: "assets/original.png",
      mediaType: "image/png",
      operation: "image_edit",
      generatorSpec: { test: true },
    });
    expect(v2.version_number).toBe(2);
    expect(v2.parent_version_id).toBe(versions[0]!.version_id);
    expect(v2.version_id).not.toBe(versions[0]!.version_id);
    expect(f.db.listAssetVersions(f.asset.id)).toHaveLength(2);
    expect(f.db.getCurrentAssetVersion(f.asset.id)?.version_id).toBe(v2.version_id);

    // 舊 DB 只有 assets row、沒有 asset_versions：重開 CatalogDb 會補回 version 1。
    f.db.close();
    const raw = new DatabaseSync(path.join(f.tenantDir, "assets", "catalog.db"));
    raw.exec("DROP TABLE asset_versions;");
    raw.close();
    const reopened = CatalogDb.open(f.tenantDir);
    cleanups.push(() => reopened.close());
    const backfilled = reopened.listAssetVersions(f.asset.id);
    expect(backfilled).toHaveLength(1);
    expect(backfilled[0]!.version_number).toBe(1);
    expect(backfilled[0]!.sha256).toBe(f.asset.sha256);
  });

  it("updateAssetMetadata 只允許白名單；status/license/commercial/file/hash/lineage 一律拒絕", () => {
    const f = makeFixture();
    const updated = f.db.updateAssetMetadata(f.asset.id, {
      human_notes: "備註",
      vlm_tags: ["tag-a", "tag-b"],
    });
    expect(updated.human_notes).toBe("備註");
    expect(updated.vlm_tags).toEqual(["tag-a", "tag-b"]);

    for (const [field, value] of [
      ["status", "rejected"],
      ["license_type", "third-party"],
      ["commercial_cleared", true],
      ["file_path", "assets/other.png"],
      ["sha256", "f".repeat(64)],
      ["lineage_json", "{}"],
    ] as const) {
      expect(() => f.db.updateAssetMetadata(f.asset.id, { [field]: value })).toThrow(AssetMetadataError);
    }
    const after = f.db.getAssetById(f.asset.id)!;
    expect(after.status).toBe("approved");
    expect(after.license_type).toBe("owned");
    expect(after.file_path).toBe("assets/original.png");
    expect(after.sha256).toBe(f.asset.sha256);
  });
});

describe("Stage 4A：RenderAdapter capability / durable job", () => {
  it("adapter 沒有 image_edit 時拒絕 revise，不呼叫付費生成", () => {
    const f = makeFixture();
    const adapter = new TestAdapter({ operations: ["text_to_image"] });
    expect(() =>
      createAssetGenerationJob({
        db: f.db,
        tenantDir: f.tenantDir,
        assetId: f.asset.id,
        operation: "revise",
        idempotencyKey: "idem-revise",
        routeBinding: ROUTE,
        adapter,
        prompt: "修圖",
        width: 512,
        height: 512,
      }),
    ).toThrowError(AssetJobError);
    expect(adapter.calls).toBe(0);
    expect(f.db.listAssetJobs()).toHaveLength(0);
  });

  it("未確認不呼叫生成；成本超上限要重新確認；成功 commit 新 draft version，原圖與原版不變", async () => {
    const f = makeFixture();
    const adapter = new TestAdapter({ estimateCostUsd: 0.02 });
    const { job, sourceVersion, reused } = createAssetGenerationJob({
      db: f.db,
      tenantDir: f.tenantDir,
      assetId: f.asset.id,
      operation: "regenerate",
      idempotencyKey: "idem-1",
      routeBinding: ROUTE,
      proposalId: "prop-1",
      adapter,
      prompt: "重新生成",
      width: 512,
      height: 512,
      costLimitUsd: 0.01,
    });
    expect(reused).toBe(false);
    expect(job.estimated_cost_usd).toBe(0.02);
    expect(adapter.calls).toBe(0);

    const unconfirmed = await runAssetGenerationJob({
      db: f.db,
      tenantDir: f.tenantDir,
      jobId: job.id,
      routeBinding: ROUTE,
      refreshRouteBinding: () => ROUTE,
      adapter,
      confirmed: false,
    });
    expect(unconfirmed.outcome).toBe("confirmation_required");
    expect(adapter.calls).toBe(0);
    expect(f.db.getAssetJob(job.id)!.status).toBe("planned");

    const needConfirm = await runAssetGenerationJob({
      db: f.db,
      tenantDir: f.tenantDir,
      jobId: job.id,
      routeBinding: ROUTE,
      refreshRouteBinding: () => ROUTE,
      adapter,
      confirmed: true,
    });
    expect(needConfirm.outcome).toBe("reconfirmation_required");
    expect(needConfirm.estimatedCostUsd).toBe(0.02);
    expect(adapter.calls).toBe(0);

    const committed = await runAssetGenerationJob({
      db: f.db,
      tenantDir: f.tenantDir,
      jobId: job.id,
      routeBinding: ROUTE,
      refreshRouteBinding: () => ROUTE,
      adapter,
      confirmed: true,
      reconfirmedCostLimitUsd: 0.05,
      qa: passQa,
    });
    expect(committed.outcome).toBe("committed");
    expect(committed.job.status).toBe("committed");
    expect(adapter.calls).toBe(1);
    expect(committed.versions).toHaveLength(1);
    const version = committed.versions![0]!;
    expect(version.version_number).toBe(2);
    expect(version.parent_version_id).toBe(sourceVersion.version_id);
    expect(version.status).toBe("draft");
    expect(version.commercial_cleared).toBe(false);
    expect(version.task_id).toBe(job.id);
    expect(version.proposal_id).toBe("prop-1");
    expect(version.sha256).toBe(sha(adapter.bytes));
    expect(fs.readFileSync(f.originalPath)).toEqual(f.originalBytes);
    expect(f.db.getAssetVersion(sourceVersion.version_id)!.sha256).toBe(sourceVersion.sha256);
    expect(f.db.getAssetById(f.asset.id)!.status).toBe("approved");

    // 同 idempotency key 重用，不建立第二個 job。
    const again = createAssetGenerationJob({
      db: f.db,
      tenantDir: f.tenantDir,
      assetId: f.asset.id,
      operation: "regenerate",
      idempotencyKey: "idem-1",
      proposalId: "prop-1",
      routeBinding: ROUTE,
      adapter,
      prompt: "重新生成",
      width: 512,
      height: 512,
    });
    expect(again.reused).toBe(true);
    expect(again.job.id).toBe(job.id);

    // N25：reconfirmed cap 曾被提高（0.05）；同 idempotency key 帶原本 cap（0.01）重試不得 409。
    const retryWithOldCap = createAssetGenerationJob({
      db: f.db,
      tenantDir: f.tenantDir,
      assetId: f.asset.id,
      operation: "regenerate",
      idempotencyKey: "idem-1",
      proposalId: "prop-1",
      routeBinding: ROUTE,
      adapter,
      prompt: "重新生成",
      width: 512,
      height: 512,
      costLimitUsd: 0.01,
    });
    expect(retryWithOldCap.reused).toBe(true);
    expect(retryWithOldCap.job.id).toBe(job.id);
    expect(retryWithOldCap.job.cost_limit_usd).toBe(0.05);
  });

  it("未知成本不得假裝 0，且不呼叫生成", () => {
    const f = makeFixture();
    const adapter = new TestAdapter();
    adapter.estimateCostUsd = Number.NaN;
    expect(() =>
      createAssetGenerationJob({
        db: f.db,
        tenantDir: f.tenantDir,
        assetId: f.asset.id,
        operation: "regenerate",
        idempotencyKey: "idem-cost-unknown",
        routeBinding: ROUTE,
        adapter,
        prompt: "x",
        width: 512,
        height: 512,
      }),
    ).toThrow(/成本估算|COST_UNKNOWN/);
    expect(adapter.calls).toBe(0);
  });

  it("N26：TRANSIENT_RETRY_EXHAUSTED 在成功重跑後清除，不留下 stale error_code", async () => {
    const f = makeFixture();
    const adapter = new TestAdapter({ estimateCostUsd: 0.02 });
    const { job } = createAssetGenerationJob({
      db: f.db,
      tenantDir: f.tenantDir,
      assetId: f.asset.id,
      operation: "regenerate",
      idempotencyKey: "idem-n26",
      routeBinding: ROUTE,
      adapter,
      prompt: "重試成功清除錯誤",
      width: 512,
      height: 512,
      costLimitUsd: 0.05,
    });
    f.db.updateAssetJob(job.id, {
      error_code: "TRANSIENT_RETRY_EXHAUSTED",
      error_message: "重試次數已用盡",
    });
    const result = await runAssetGenerationJob({
      db: f.db,
      tenantDir: f.tenantDir,
      jobId: job.id,
      routeBinding: ROUTE,
      refreshRouteBinding: () => ROUTE,
      adapter,
      confirmed: true,
      qa: passQa,
    });
    expect(result.outcome).toBe("committed");
    expect(result.job.error_code).toBeNull();
    expect(f.db.getAssetJob(job.id)!.error_code).toBeNull();
  });
});

describe("Stage 4A：QA / blob dedupe / crash retry / cancel", () => {
  it("QA block/error 不 commit；warn 可 commit；同 bytes 兩版本仍各自保留 lineage", async () => {
    const f = makeFixture();
    const adapter = new TestAdapter({ bytes: Buffer.from("SAME-GENERATED-BYTES") });

    const blockJob = createAssetGenerationJob({
      db: f.db,
      tenantDir: f.tenantDir,
      assetId: f.asset.id,
      operation: "regenerate",
      idempotencyKey: "qa-block",
      routeBinding: ROUTE,
      adapter,
      prompt: "b",
      width: 256,
      height: 256,
    }).job;
    const blocked = await runAssetGenerationJob({
      db: f.db,
      tenantDir: f.tenantDir,
      jobId: blockJob.id,
      routeBinding: ROUTE,
      refreshRouteBinding: () => ROUTE,
      adapter,
      confirmed: true,
      qa: () => ({ verdict: "block", summary: "紅線" }),
    });
    expect(blocked.outcome).toBe("quarantined");
    expect(blocked.job.status).toBe("quarantined");
    expect(f.db.listAssetVersions(f.asset.id)).toHaveLength(1);

    const errorJob = createAssetGenerationJob({
      db: f.db,
      tenantDir: f.tenantDir,
      assetId: f.asset.id,
      operation: "regenerate",
      idempotencyKey: "qa-error",
      routeBinding: ROUTE,
      adapter,
      prompt: "e",
      width: 256,
      height: 256,
    }).job;
    const errored = await runAssetGenerationJob({
      db: f.db,
      tenantDir: f.tenantDir,
      jobId: errorJob.id,
      routeBinding: ROUTE,
      refreshRouteBinding: () => ROUTE,
      adapter,
      confirmed: true,
      qa: () => ({ verdict: "error", summary: "checker 異常" }),
    });
    expect(errored.outcome).toBe("failed");
    expect(f.db.listAssetVersions(f.asset.id)).toHaveLength(1);

    const warnJob = createAssetGenerationJob({
      db: f.db,
      tenantDir: f.tenantDir,
      assetId: f.asset.id,
      operation: "regenerate",
      idempotencyKey: "qa-warn",
      routeBinding: ROUTE,
      adapter,
      prompt: "w",
      width: 256,
      height: 256,
    }).job;
    const sameJob = createAssetGenerationJob({
      db: f.db,
      tenantDir: f.tenantDir,
      assetId: f.asset.id,
      operation: "regenerate",
      idempotencyKey: "qa-pass-dedupe",
      routeBinding: ROUTE,
      adapter,
      prompt: "p",
      width: 256,
      height: 256,
    }).job;
    const warned = await runAssetGenerationJob({
      db: f.db,
      tenantDir: f.tenantDir,
      jobId: warnJob.id,
      routeBinding: ROUTE,
      refreshRouteBinding: () => ROUTE,
      adapter,
      confirmed: true,
      qa: () => ({ verdict: "warn", summary: "可接受但提醒" }),
    });
    expect(warned.outcome).toBe("committed");
    expect(warned.versions![0]!.qa_report.verdict).toBe("warn");

    const deduped = await runAssetGenerationJob({
      db: f.db,
      tenantDir: f.tenantDir,
      jobId: sameJob.id,
      routeBinding: ROUTE,
      refreshRouteBinding: () => ROUTE,
      adapter,
      confirmed: true,
      qa: passQa,
    });
    expect(deduped.outcome).toBe("committed");
    const v2 = warned.versions![0]!;
    const v3 = deduped.versions![0]!;
    expect(v3.version_id).not.toBe(v2.version_id);
    expect(v3.version_number).toBe(v2.version_number + 1);
    expect(v3.sha256).toBe(v2.sha256);
    expect(v3.file_path).toBe(v2.file_path); // 共用 blob，不共用版本紀錄
    expect(v3.parent_version_id).toBe(v2.parent_version_id);
  });

  it("crash retry 不重複呼叫 adapter、不重複扣費；cancel 為 best effort 不 commit", async () => {
    const f = makeFixture();
    const adapter = new TestAdapter();
    const job = createAssetGenerationJob({
      db: f.db,
      tenantDir: f.tenantDir,
      assetId: f.asset.id,
      operation: "regenerate",
      idempotencyKey: "crash-1",
      routeBinding: ROUTE,
      adapter,
      prompt: "crash",
      width: 256,
      height: 256,
    }).job;

    // 模擬崩潰在 generating：DB 已留狀態但呼叫者未完成。
    const generating = f.db.transitionAssetJob(job.id, ["planned"], "generating", {
      staging_dir: "assets/staging/crash-1",
    })!;
    expect(generating.status).toBe("generating");
    const retry = await runAssetGenerationJob({
      db: f.db,
      tenantDir: f.tenantDir,
      jobId: job.id,
      routeBinding: ROUTE,
      refreshRouteBinding: () => ROUTE,
      adapter,
      confirmed: true,
      qa: passQa,
    });
    expect(retry.outcome).toBe("needs_reconcile");
    expect(adapter.calls).toBe(0);
    const usageAfterCrash = f.db.summarizeUsage().entries.filter((e) => e.task_id === job.id);
    expect(usageAfterCrash).toHaveLength(0);
    const reconciled = reconcileAssetJob(f.db, job.id);
    expect(reconciled.status).toBe("failed");
    expect(reconciled.error_code).toBe("ORPHAN_RECONCILED");
    expect(adapter.calls).toBe(0);

    // 正常 job 完成後重跑（同 job）不再呼叫生成，usage 只記一次。
    const job2 = createAssetGenerationJob({
      db: f.db,
      tenantDir: f.tenantDir,
      assetId: f.asset.id,
      operation: "regenerate",
      idempotencyKey: "crash-2",
      routeBinding: ROUTE,
      adapter,
      prompt: "ok",
      width: 256,
      height: 256,
    }).job;
    const first = await runAssetGenerationJob({
      db: f.db,
      tenantDir: f.tenantDir,
      jobId: job2.id,
      routeBinding: ROUTE,
      refreshRouteBinding: () => ROUTE,
      adapter,
      confirmed: true,
      qa: passQa,
    });
    expect(first.outcome).toBe("committed");
    expect(adapter.calls).toBe(1);
    const replay = await runAssetGenerationJob({
      db: f.db,
      tenantDir: f.tenantDir,
      jobId: job2.id,
      routeBinding: ROUTE,
      refreshRouteBinding: () => ROUTE,
      adapter,
      confirmed: true,
      qa: passQa,
    });
    expect(replay.outcome).toBe("committed");
    expect(adapter.calls).toBe(1);
    const usage = f.db.summarizeUsage().entries.filter((e) => e.task_id === job2.id);
    expect(usage).toHaveLength(1);

    const cancelJob = createAssetGenerationJob({
      db: f.db,
      tenantDir: f.tenantDir,
      assetId: f.asset.id,
      operation: "regenerate",
      idempotencyKey: "cancel-1",
      routeBinding: ROUTE,
      adapter,
      prompt: "cancel",
      width: 256,
      height: 256,
    }).job;
    const cancelled = cancelAssetJob(f.db, cancelJob.id);
    expect(cancelled.status).toBe("cancelled");
    const afterCancel = await runAssetGenerationJob({
      db: f.db,
      tenantDir: f.tenantDir,
      jobId: cancelJob.id,
      routeBinding: ROUTE,
      refreshRouteBinding: () => ROUTE,
      adapter,
      confirmed: true,
      qa: passQa,
    });
    expect(afterCancel.outcome).toBe("cancelled");
    expect(adapter.calls).toBe(1);
  });
});


describe("Stage 4A：驗收修正（route binding / 原子 commit / 部分失敗 / fail-closed）", () => {
  it("empty operations 與未知 operation 都 fail closed；route binding 變更 ROUTE_STALE；同一 idempotency key 不同 prompt 拒絕", async () => {
    const f = makeFixture();
    const emptyOps = new TestAdapter({ operations: [] });
    expect(() =>
      createAssetGenerationJob({
        db: f.db,
        tenantDir: f.tenantDir,
        assetId: f.asset.id,
        operation: "regenerate",
        idempotencyKey: "empty-ops",
        routeBinding: ROUTE,
        adapter: emptyOps,
        prompt: "x",
        width: 256,
        height: 256,
      }),
    ).toThrow(/不支援/);
    expect(emptyOps.calls).toBe(0);

    const adapter = new TestAdapter();
    expect(() =>
      createAssetGenerationJob({
        db: f.db,
        tenantDir: f.tenantDir,
        assetId: f.asset.id,
        operation: "definitely-unknown-op",
        idempotencyKey: "unknown-op",
        routeBinding: ROUTE,
        adapter,
        prompt: "x",
        width: 256,
        height: 256,
      }),
    ).toThrow(/未知的生成操作/);

    const job = createAssetGenerationJob({
      db: f.db,
      tenantDir: f.tenantDir,
      assetId: f.asset.id,
      operation: "regenerate",
      idempotencyKey: "route-bind",
      routeBinding: ROUTE,
      adapter,
      prompt: "route",
      width: 256,
      height: 256,
    }).job;
    expect(() =>
      createAssetGenerationJob({
        db: f.db,
        tenantDir: f.tenantDir,
        assetId: f.asset.id,
        operation: "regenerate",
        idempotencyKey: "route-bind",
        routeBinding: ROUTE,
        adapter,
        prompt: "different prompt",
        width: 256,
        height: 256,
      }),
    ).toThrow(/idempotency key/);

    await expect(
      runAssetGenerationJob({
        db: f.db,
        tenantDir: f.tenantDir,
        jobId: job.id,
        routeBinding: { ...ROUTE, routeFingerprint: "e".repeat(64) },
        refreshRouteBinding: () => ({ ...ROUTE, routeFingerprint: "e".repeat(64) }),
        adapter,
        confirmed: true,
        qa: passQa,
      }),
    ).rejects.toMatchObject({ code: "ROUTE_STALE" });
    expect(adapter.calls).toBe(0);
  });

  it("QA 中取消不得 commit；cancelled job 不能 commit；crash 前已落 version 重試不重複建 version", async () => {
    const f = makeFixture();
    const adapter = new TestAdapter();
    const cancelledJob = createAssetGenerationJob({
      db: f.db,
      tenantDir: f.tenantDir,
      assetId: f.asset.id,
      operation: "regenerate",
      idempotencyKey: "qa-cancel",
      routeBinding: ROUTE,
      adapter,
      prompt: "cq",
      width: 256,
      height: 256,
    }).job;
    const cancelledRun = await runAssetGenerationJob({
      db: f.db,
      tenantDir: f.tenantDir,
      jobId: cancelledJob.id,
      routeBinding: ROUTE,
      refreshRouteBinding: () => ROUTE,
      adapter,
      confirmed: true,
      qa: () => {
        cancelAssetJob(f.db, cancelledJob.id);
        return { verdict: "pass", summary: "late" };
      },
    });
    expect(cancelledRun.outcome).toBe("cancelled");
    expect(cancelledRun.job.status).toBe("cancelled");
    expect(f.db.listAssetVersions(f.asset.id)).toHaveLength(1);

    // cancelled job 直接呼叫 atomic commit 也必須回 null。
    const qaJob = createAssetGenerationJob({
      db: f.db,
      tenantDir: f.tenantDir,
      assetId: f.asset.id,
      operation: "regenerate",
      idempotencyKey: "qa-commit-idem",
      routeBinding: ROUTE,
      adapter,
      prompt: "ci",
      width: 256,
      height: 256,
    }).job;
    f.db.transitionAssetJob(qaJob.id, ["planned"], "qa", {});
    const existing = f.db.createAssetVersion({
      assetId: f.asset.id,
      parentVersionId: f.db.listAssetVersions(f.asset.id)[0]!.version_id,
      sha256: sha(adapter.bytes),
      filePath: "assets/original.png",
      mediaType: "image/png",
      operation: "regenerate",
      taskId: qaJob.id,
      variantIndex: 0,
      status: "draft",
    });
    const committed = f.db.commitAssetJobWithVersions(
      qaJob.id,
      { verdict: "pass" },
      [
        {
          sha256: sha(adapter.bytes),
          filePath: "assets/original.png",
          mediaType: "image/png",
          operation: "regenerate",
          variantIndex: 0,
        },
      ],
      f.asset.id,
    );
    expect(committed?.job.status).toBe("committed");
    expect(committed?.versions).toHaveLength(1);
    expect(committed?.versions[0]!.version_id).toBe(existing.version_id);
    expect(f.db.listAssetVersions(f.asset.id)).toHaveLength(2); // 原版 + 重用既有 version，不重複

    const cancelBeforeCommit = createAssetGenerationJob({
      db: f.db,
      tenantDir: f.tenantDir,
      assetId: f.asset.id,
      operation: "regenerate",
      idempotencyKey: "qa-cancelled-commit",
      routeBinding: ROUTE,
      adapter,
      prompt: "cc",
      width: 256,
      height: 256,
    }).job;
    f.db.transitionAssetJob(cancelBeforeCommit.id, ["planned"], "qa", {});
    cancelAssetJob(f.db, cancelBeforeCommit.id);
    const rejectedCommit = f.db.commitAssetJobWithVersions(
      cancelBeforeCommit.id,
      { verdict: "pass" },
      [
        {
          sha256: sha(adapter.bytes),
          filePath: "assets/original.png",
          mediaType: "image/png",
          operation: "regenerate",
          variantIndex: 0,
        },
      ],
      f.asset.id,
    );
    expect(rejectedCommit).toBeNull();
    expect(f.db.listAssetVersions(f.asset.id)).toHaveLength(2);
  });

  it("多 variant 部分失敗仍保存已完成付費 call 的 staging 與 usage；未知 actual cost 標記 unknown 不假裝 0", async () => {
    const f = makeFixture();
    const partialAdapter = new TestAdapter();
    partialAdapter.failOnCall = 2;
    const partialJob = createAssetGenerationJob({
      db: f.db,
      tenantDir: f.tenantDir,
      assetId: f.asset.id,
      operation: "regenerate",
      idempotencyKey: "partial-fail",
      routeBinding: ROUTE,
      adapter: partialAdapter,
      prompt: "partial",
      width: 256,
      height: 256,
      variantCount: 2,
      maxGenerations: 2,
    }).job;
    const partial = await runAssetGenerationJob({
      db: f.db,
      tenantDir: f.tenantDir,
      jobId: partialJob.id,
      routeBinding: ROUTE,
      refreshRouteBinding: () => ROUTE,
      adapter: partialAdapter,
      confirmed: true,
      qa: passQa,
    });
    expect(partial.outcome).toBe("failed");
    expect(partialAdapter.calls).toBe(2);
    const saved = f.db.getAssetJob(partialJob.id)!;
    expect(saved.staging_files).toHaveLength(1);
    expect(saved.usage_recorded).toBe(true);
    expect(saved.actual_cost_unknown).toBe(true); // ADAPTER_ERROR 可能已扣費
    const usage = f.db.summarizeUsage().entries.filter((e) => e.task_id === partialJob.id);
    expect(usage).toHaveLength(2);
    const known = usage.find((e) => e.estimated_usd !== null)!;
    const unknown = usage.find((e) => e.estimated_usd === null)!;
    expect(known.estimated_usd).toBeCloseTo(0.02);
    expect(usage.find((e) => e.cost_unknown === true)).toBeTruthy();
    expect(unknown.cost_unknown).toBe(true);
    const callJournals = f.db.db
      .prepare("SELECT status, call_index, cost_unknown FROM bot_call_journal WHERE owner_type = 'asset_job' AND owner_id = ? ORDER BY call_index")
      .all(partialJob.id) as Array<Record<string, unknown>>;
    expect(callJournals.map((row) => row.status)).toEqual(["finished", "unknown"]);
    expect(Number(callJournals[0]!.cost_unknown)).toBe(0);
    expect(Number(callJournals[1]!.cost_unknown)).toBe(1);
    expect(f.db.listAssetVersions(f.asset.id)).toHaveLength(1);

    const unknownAdapter = new TestAdapter();
    unknownAdapter.resultCostUsd = Number.NaN;
    const unknownJob = createAssetGenerationJob({
      db: f.db,
      tenantDir: f.tenantDir,
      assetId: f.asset.id,
      operation: "regenerate",
      idempotencyKey: "unknown-result-cost",
      routeBinding: ROUTE,
      adapter: unknownAdapter,
      prompt: "unknown",
      width: 256,
      height: 256,
    }).job;
    const unknownRun = await runAssetGenerationJob({
      db: f.db,
      tenantDir: f.tenantDir,
      jobId: unknownJob.id,
      routeBinding: ROUTE,
      refreshRouteBinding: () => ROUTE,
      adapter: unknownAdapter,
      confirmed: true,
      qa: passQa,
    });
    expect(unknownRun.outcome).toBe("committed");
    expect(unknownRun.job.actual_cost_unknown).toBe(true);
    expect(unknownRun.job.actual_cost_usd).toBe(0);
  });
});


describe("Stage 4A：第二輪驗收修正（migration / step route 重驗 / 付費後例外 / write target）", () => {
  it("由 c73aae0 舊 schema 建立的 DB 可升級（variant_index 缺失時不會先建 index 失敗）", () => {
    const temp = makeTempTenantsCopy();
    cleanups.push(temp.cleanup);
    const tenantDir = path.join(temp.tenantsRoot, "demo-tenant");
    const dbPath = path.join(tenantDir, "assets", "catalog.db");
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const currentSchema = fs.readFileSync(path.join(process.cwd(), "core", "db", "schema.sql"), "utf8");
    const oldSchema = currentSchema
      .replace("  variant_index INTEGER NOT NULL DEFAULT 0,\n", "")
      .replace("CREATE UNIQUE INDEX IF NOT EXISTS idx_asset_versions_task_variant ON asset_versions(task_id, variant_index) WHERE task_id IS NOT NULL;", "");
    const raw = new DatabaseSync(dbPath);
    raw.exec(oldSchema);
    raw.close();
    const reopened = CatalogDb.open(tenantDir);
    cleanups.push(() => reopened.close());
    expect(reopened.queryAssets()).toEqual([]);
  });

  it("每個 paid step 都重驗 current route；adapter 後 route 改變回 ROUTE_STALE 且不再付費/commit", async () => {
    const f = makeFixture();
    let current = { ...ROUTE };
    const adapter = new TestAdapter();
    const originalExecute = adapter.execute.bind(adapter);
    adapter.execute = async (req) => {
      const result = await originalExecute(req);
      current = { ...current, routeFingerprint: "b".repeat(64) };
      return result;
    };
    const job = createAssetGenerationJob({
      db: f.db,
      tenantDir: f.tenantDir,
      assetId: f.asset.id,
      operation: "regenerate",
      idempotencyKey: "step-revalidate",
      routeBinding: ROUTE,
      adapter,
      prompt: "step",
      width: 256,
      height: 256,
      variantCount: 2,
      maxGenerations: 2,
    }).job;
    const result = await runAssetGenerationJob({
      db: f.db,
      tenantDir: f.tenantDir,
      jobId: job.id,
      routeBinding: ROUTE,
      refreshRouteBinding: () => current,
      adapter,
      confirmed: true,
      qa: passQa,
    });
    expect(result.outcome).toBe("failed");
    expect(result.job.error_code).toBe("ROUTE_STALE");
    expect(adapter.calls).toBe(1); // 第二次付費呼叫前已擋下
    expect(f.db.listAssetVersions(f.asset.id)).toHaveLength(1);
  });

  it("adapter resolve 後輸出驗證失敗仍保存 paid usage/cost；未知成本在 public usage DTO 為 null+flag", async () => {
    const f = makeFixture();
    const badOutput = new TestAdapter();
    badOutput.outputOutsideStaging = true;
    const badJob = createAssetGenerationJob({
      db: f.db,
      tenantDir: f.tenantDir,
      assetId: f.asset.id,
      operation: "regenerate",
      idempotencyKey: "bad-output",
      routeBinding: ROUTE,
      adapter: badOutput,
      prompt: "bad",
      width: 256,
      height: 256,
    }).job;
    const bad = await runAssetGenerationJob({
      db: f.db,
      tenantDir: f.tenantDir,
      jobId: badJob.id,
      routeBinding: ROUTE,
      refreshRouteBinding: () => ROUTE,
      adapter: badOutput,
      confirmed: true,
      qa: passQa,
    });
    expect(bad.outcome).toBe("failed");
    expect(bad.job.error_code).toBe("INVALID_STAGING_PATH");
    expect(bad.job.usage_recorded).toBe(true);
    expect(bad.job.actual_cost_usd).toBeCloseTo(0.02);
    expect(bad.job.actual_cost_unknown).toBe(false);
    const badUsage = f.db.summarizeUsage().entries.filter((e) => e.task_id === badJob.id);
    expect(badUsage).toHaveLength(1);
    expect(badUsage[0]!.estimated_usd).toBeCloseTo(0.02);
    expect(badUsage[0]!.cost_unknown).toBe(false);

    const unknownAdapter = new TestAdapter();
    unknownAdapter.resultCostUsd = Number.NaN;
    const unknownJob = createAssetGenerationJob({
      db: f.db,
      tenantDir: f.tenantDir,
      assetId: f.asset.id,
      operation: "regenerate",
      idempotencyKey: "unknown-usage-dto",
      routeBinding: ROUTE,
      adapter: unknownAdapter,
      prompt: "unknown",
      width: 256,
      height: 256,
    }).job;
    await runAssetGenerationJob({
      db: f.db,
      tenantDir: f.tenantDir,
      jobId: unknownJob.id,
      routeBinding: ROUTE,
      refreshRouteBinding: () => ROUTE,
      adapter: unknownAdapter,
      confirmed: true,
      qa: passQa,
    });
    const summary = f.db.summarizeUsage();
    const unknownUsage = summary.entries.find((e) => e.task_id === unknownJob.id)!;
    expect(unknownUsage.estimated_usd).toBeNull();
    expect(unknownUsage.cost_unknown).toBe(true);
    expect(summary.cost_unknown_entries).toBeGreaterThanOrEqual(1);
  });

  it("跨 write target 尚未支援時建立 job 直接拒絕，不呼叫 adapter", () => {
    const f = makeFixture();
    const adapter = new TestAdapter();
    expect(() =>
      createAssetGenerationJob({
        db: f.db,
        tenantDir: f.tenantDir,
        assetId: f.asset.id,
        operation: "regenerate",
        idempotencyKey: "cross-target",
        routeBinding: {
          ...ROUTE,
          writeTarget: { tenantId: "demo-tenant", brandId: "other-brand", campaignId: "camp-test" },
        },
        adapter,
        prompt: "x",
        width: 256,
        height: 256,
      }),
    ).toThrow(/CROSS_TARGET_UNSUPPORTED|跨 tenant/);
    expect(adapter.calls).toBe(0);
  });
});


// NOTE: 這裡是 broker／asset job 單元層關聯測試；asset proposal executor 尚未實作（501），
// 所以 waiting_job 目前不能從 /api/bots proposal apply 的 production 路徑觸發。
describe("Stage 4A：asset job 與 A2A waiting_job 關聯（內部單元層；production 尚未接線）", () => {
  it("createAssetGenerationJob 寫入 a2a_task_id；cancelAssetJob 回寫 linked task failed JOB_CANCELLED", () => {
    const f = makeFixture();
    const adapter = new TestAdapter();
    const { job } = createAssetGenerationJob({
      db: f.db,
      tenantDir: f.tenantDir,
      assetId: f.asset.id,
      operation: "regenerate",
      idempotencyKey: "idem-a2a-asset-link",
      routeBinding: ROUTE,
      adapter,
      prompt: "A2A job",
      width: 512,
      height: 512,
      a2aTaskId: "task-a2a-asset-link",
    });
    expect(job.a2a_task_id).toBe("task-a2a-asset-link");
    insertA2ATask(f.db.db, {
      task_id: "task-a2a-asset-link",
      tenant_id: "demo-tenant",
      from_bot_id: "orchestrator",
      from_bot_digest: "a".repeat(64),
      from_resolved_model_digest: "b".repeat(64),
      to_bot_id: "role:art-director",
      to_bot_digest: "c".repeat(64),
      to_resolved_model_digest: "d".repeat(64),
      grantor_principal: "owner-1",
      grantor_scope_json: JSON.stringify({ tenantId: "demo-tenant" }),
      grantor_route_fingerprint: "1".repeat(64),
      grantor_grant_count: 1,
      sender_policy_digest: "e".repeat(64),
      recipient_policy_digest: "f".repeat(64),
      sender_role_execution_context_digest: "2".repeat(64),
      recipient_role_execution_context_digest: "3".repeat(64),
      visited_bots_json: JSON.stringify(["orchestrator", "role:art-director"]),
      source_scope_json: JSON.stringify({ tenant: "demo-tenant", page: "/assets" }),
      handoff_brief: "A2A job",
      requested_tools_json: JSON.stringify([]),
      requested_proposal_kinds_json: JSON.stringify([]),
      output_contract_json: JSON.stringify({ kind: "artifact_refs", max_items: 1 }),
      artifact_grants_json: JSON.stringify([]),
      purpose: "execute",
      budget_json: JSON.stringify({ max_cost_usd: 1, max_calls: 1 }),
      max_calls: 1,
      idempotency_digest: "9".repeat(64),
      confirmation_digest: "8".repeat(64),
      execution_digest: "8".repeat(64),
      confirmed_by: "owner-1",
      confirmed_at: "2026-12-28T00:00:00.000Z",
      status: "waiting_job",
      pending_job_id: job.id,
      idempotency_key: "idem-a2a-asset-task",
      sender_route_fingerprint: "7".repeat(64),
      recipient_route_fingerprint: "6".repeat(64),
      recipient_profile_id: "visual-asset-workspace",
      recipient_profile_revision: 1,
      expires_at: "2099-01-01T00:00:00.000Z",
    });

    const cancelled = cancelAssetJob(f.db, job.id);
    expect(cancelled.status).toBe("cancelled");
    const task = getA2ATaskById(f.db.db, {
      taskId: "task-a2a-asset-link",
      tenantId: "demo-tenant",
    });
    expect(task?.status).toBe("failed");
    expect(task?.error_code).toBe("JOB_CANCELLED");
    expect(task?.pending_job_id).toBeNull();
  });
});


describe("Stage 4A：W5 付費呼叫崩潰對帳", () => {
  it("generating 只有 started journal 無 staging → reconcile failed 並把 journal 標 unknown 成本，不重複呼叫 adapter", () => {
    const f = makeFixture();
    const adapter = new TestAdapter();
    const job = createAssetGenerationJob({
      db: f.db,
      tenantDir: f.tenantDir,
      assetId: f.asset.id,
      operation: "regenerate",
      idempotencyKey: "w5-crash-reconcile",
      routeBinding: ROUTE,
      adapter,
      prompt: "crash reconcile",
      width: 512,
      height: 512,
      costLimitUsd: 0.05,
    }).job;
    f.db.transitionAssetJob(job.id, ["planned"], "generating", { attempt_id: "att_crash" });
    const journalId = f.db.beginAssetJobCall(job.id, 0, {
      provider: "image-test",
      model: "image-model",
    });
    expect(journalId).toBeTruthy();
    expect(
      f.db.db
        .prepare("SELECT status FROM bot_call_journal WHERE journal_id = ?")
        .get(journalId!) as { status?: string },
    ).toMatchObject({ status: "started" });

    const rec = reconcileAssetJob(f.db, job.id, f.tenantDir);
    expect(rec.status).toBe("failed");
    expect(rec.error_code).toBe("ORPHAN_RECONCILED");
    expect(rec.actual_cost_unknown).toBe(true);
    const journal = f.db.db
      .prepare("SELECT status, cost_unknown, error_code, estimated_usd FROM bot_call_journal WHERE journal_id = ?")
      .get(journalId!) as Record<string, unknown>;
    expect(journal.status).toBe("unknown");
    expect(Number(journal.cost_unknown)).toBe(1);
    expect(journal.error_code).toBe("ASSET_JOB_CALL_INTERRUPTED");
    expect(journal.estimated_usd).toBeNull();
    const usage = f.db.db
      .prepare("SELECT estimated_usd, cost_unknown, journal_id FROM usage_ledger WHERE task_id = ?")
      .all(job.id) as Array<Record<string, unknown>>;
    expect(usage).toHaveLength(1);
    expect(usage[0]!.estimated_usd).toBeNull();
    expect(Number(usage[0]!.cost_unknown)).toBe(1);
    expect(usage[0]!.journal_id).toBe(journalId);
    expect(adapter.calls).toBe(0);
  });
});

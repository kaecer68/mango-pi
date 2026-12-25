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
    if (this.failOnExecute) throw new Error("adapter boom");
    fs.mkdirSync(req.outputDir, { recursive: true });
    const out = path.join(req.outputDir, req.outputFileName);
    fs.writeFileSync(out, this.bytes);
    return {
      adapter: this.name,
      mediaUnits: 1,
      estimatedCostUsd: this.estimateCostUsd,
      outputFiles: [{ path: out, width: req.width, height: req.height, mimeType: "image/png" }],
    };
  }
}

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
      adapter,
      prompt: "重新生成",
      width: 512,
      height: 512,
    });
    expect(again.reused).toBe(true);
    expect(again.job.id).toBe(job.id);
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
        adapter,
        prompt: "x",
        width: 512,
        height: 512,
      }),
    ).toThrow(/成本估算|COST_UNKNOWN/);
    expect(adapter.calls).toBe(0);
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
      adapter,
      prompt: "b",
      width: 256,
      height: 256,
    }).job;
    const blocked = await runAssetGenerationJob({
      db: f.db,
      tenantDir: f.tenantDir,
      jobId: blockJob.id,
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
      adapter,
      prompt: "e",
      width: 256,
      height: 256,
    }).job;
    const errored = await runAssetGenerationJob({
      db: f.db,
      tenantDir: f.tenantDir,
      jobId: errorJob.id,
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
      adapter,
      prompt: "p",
      width: 256,
      height: 256,
    }).job;
    const warned = await runAssetGenerationJob({
      db: f.db,
      tenantDir: f.tenantDir,
      jobId: warnJob.id,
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
      adapter,
      prompt: "ok",
      width: 256,
      height: 256,
    }).job;
    const first = await runAssetGenerationJob({
      db: f.db,
      tenantDir: f.tenantDir,
      jobId: job2.id,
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
      adapter,
      confirmed: true,
      qa: passQa,
    });
    expect(afterCancel.outcome).toBe("cancelled");
    expect(adapter.calls).toBe(1);
  });
});

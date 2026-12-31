import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CampaignEngine } from "../core/engine/state-machine";
import { createMockLLM } from "./helpers/mock-llm";
import { makeTempTenantsCopy, mockModel, repoRoot } from "./helpers/test-utils";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

function setup() {
  const temp = makeTempTenantsCopy();
  cleanups.push(temp.cleanup);
  const registryDir = path.join(repoRoot(), "registry");
  const mock = createMockLLM({ s3CopyRevisions: 1 });
  const engine = new CampaignEngine({
    tenantsRoot: temp.tenantsRoot,
    registryDir,
    model: mockModel(),
    streamFn: mock.streamFn,
  });
  return { temp, registryDir, mock, engine };
}

describe("Artifact-Driven DAG E2E（離線 Mock streamFn 驅動真實 pi-agent-core Agent）", () => {
  it("Pro 模式跑通 S0→S1A→S1B→S2→S3，含認可、REVISE 重寫、真隔離與 trace", async () => {
    const { temp, mock, engine } = setup();
    await engine.createCampaign({
      tenantId: "demo-tenant",
      brandId: "nordic-roast",
      mode: "pro",
      url: "https://nordic-roast.example/",
      campaignId: "camp-pro",
    });

    // S0
    let state = await engine.resumeCampaign("demo-tenant", "nordic-roast", "camp-pro");
    expect(state.stages.S0_CATALOG?.status).toBe("waiting_gate");
    const campDir = path.join(temp.tenantsRoot, "demo-tenant", "campaigns", "nordic-roast", "camp-pro");
    expect(fs.existsSync(path.join(campDir, "artifacts", "01_product_catalog.json"))).toBe(true);
    expect(fs.existsSync(path.join(campDir, "artifacts", "00_site_audit.json"))).toBe(true);
    expect(fs.existsSync(path.join(campDir, "drafts", "00_site_audit.md"))).toBe(true);
    expect(fs.existsSync(path.join(campDir, "trace.jsonl"))).toBe(true);

    await engine.approveStage("demo-tenant", "nordic-roast", "camp-pro", "S0_CATALOG");

    // S1A 自動核准 → S1B Checker PASS 但等待人類關卡
    state = await engine.resumeCampaign("demo-tenant", "nordic-roast", "camp-pro");
    expect(state.stages.S1A_PM_MACRO?.status).toBe("approved");
    expect(state.stages.S1B_PM_PRODUCT?.status).toBe("waiting_gate");
    await engine.approveStage("demo-tenant", "nordic-roast", "camp-pro", "S1B_PM_PRODUCT");

    // S2
    state = await engine.resumeCampaign("demo-tenant", "nordic-roast", "camp-pro");
    expect(state.stages.S2_STRATEGY?.status).toBe("waiting_gate");
    await engine.approveStage("demo-tenant", "nordic-roast", "camp-pro", "S2_STRATEGY");

    // S3：第一次 Checker REVISE → 自動重寫 → 第二次 PASS
    state = await engine.resumeCampaign("demo-tenant", "nordic-roast", "camp-pro");
    expect(state.stages.S3_COPY?.status).toBe("waiting_gate");
    expect(state.stages.S3_COPY?.attempts).toBeGreaterThanOrEqual(2);
    expect(state.stages.S3_COPY?.revision_count).toBeGreaterThanOrEqual(1);
    expect(mock.checkerCounts["S3_COPY:reviewers/copy-auditor"]).toBe(2);
    const copyText = fs.readFileSync(path.join(campDir, "drafts", "copy_threads_01.md"), "utf8");
    expect(copyText).toContain("修訂");
    expect(fs.existsSync(path.join(campDir, "artifacts", "reviews", "S3_COPY_attempt1.json"))).toBe(true);
    expect(fs.existsSync(path.join(campDir, "artifacts", "reviews", "S3_COPY_attempt2.json"))).toBe(true);

    // 真隔離：Checker 每次都在全新 Agent 中執行（context 只有 1 則 user message），且看不到 Maker 的工具對話
    const checkerCalls = mock.calls.filter((call) => call.kind === "checker");
    expect(checkerCalls.length).toBeGreaterThanOrEqual(4);
    for (const call of checkerCalls) {
      expect(call.messageCount).toBe(1);
      expect(call.userPrompt).not.toContain("DRAFT_WRITTEN");
      expect(call.userPrompt).not.toContain("CONTRACT_ACCEPTED");
      // 最小權限隔離：Checker 只掛載 submit_contract + read_input，不含 write_draft
      expect(call.toolNames).not.toContain("write_draft");
      expect(call.toolNames).toContain("submit_contract");
      expect(call.toolNames).toContain("read_input");
      expect(call.toolNames.sort()).toEqual(["read_input", "submit_contract"]);
      expect(call.systemPrompt).toContain("只能使用 read_input 與 submit_contract");
      expect(call.systemPrompt).not.toContain("write_draft");
    }
    const s3Checker = checkerCalls.find((c) => c.stage === "S3_COPY");
    expect(s3Checker?.systemPrompt).toContain("文案審查官");
    expect(s3Checker?.systemPrompt).not.toContain("多渠道分流文案師");

    // trace.jsonl 為可解析 NDJSON 且含 maker / checker / gate1a
    const traceLines = fs
      .readFileSync(path.join(campDir, "trace.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(traceLines.some((entry) => entry.role_id === "copywriter")).toBe(true);
    expect(traceLines.some((entry) => entry.role_id === "reviewers/copy-auditor")).toBe(true);
    expect(traceLines.some((entry) => entry.role_id === "deterministic-gate")).toBe(true);
    expect(traceLines.every((entry) => typeof entry.run_id === "string" && typeof entry.timestamp === "string")).toBe(
      true,
    );

    // Maker 成功紀錄的 output_hashes 必須非空，且含實際 artifact 與草稿 SHA-256
    const sha256File = (rel: string): string =>
      crypto.createHash("sha256").update(fs.readFileSync(path.join(campDir, rel))).digest("hex");
    const s0Maker = traceLines.find(
      (entry) => entry.role_id === "site-crawler" && entry.status === "completed",
    );
    expect(s0Maker).toBeDefined();
    expect(Object.keys(s0Maker.output_hashes).length).toBeGreaterThan(0);
    expect(s0Maker.output_hashes["artifacts/01_product_catalog.json"]).toBe(
      sha256File("artifacts/01_product_catalog.json"),
    );
    expect(s0Maker.output_hashes["artifacts/00_site_audit.json"]).toBe(
      sha256File("artifacts/00_site_audit.json"),
    );
    expect(s0Maker.output_hashes["drafts/00_site_audit.md"]).toBe(
      sha256File("drafts/00_site_audit.md"),
    );
    const s3Makers = traceLines.filter(
      (entry) => entry.role_id === "copywriter" && entry.status === "completed",
    );
    expect(s3Makers.length).toBeGreaterThanOrEqual(2);
    for (const maker of s3Makers) {
      expect(Object.keys(maker.output_hashes).length).toBeGreaterThan(0);
      expect(maker.output_hashes["artifacts/04_copy_bundle.json"]).toBeDefined();
      expect(maker.output_hashes["drafts/copy_threads_01.md"]).toBeDefined();
    }
  });

  it("--from S2_STRATEGY --product 建立 Immutable Snapshot，修改原品牌檔不影響快照與後續執行", async () => {
    const { temp, mock, engine } = setup();
    const { state: created } = await engine.createCampaign({
      tenantId: "demo-tenant",
      brandId: "nordic-roast",
      mode: "pro",
      from: "S2_STRATEGY",
      productId: "prod_starter_box",
      campaignId: "camp-from",
    });
    expect(created.stages.S0_CATALOG?.status).toBe("skipped");
    expect(created.stages.S1A_PM_MACRO?.status).toBe("skipped");
    expect(created.stages.S1B_PM_PRODUCT?.status).toBe("skipped");
    const snapshot = created.inputs_snapshot.find((s) => s.snapshot_path === "inputs/products/prod_starter_box.json");
    expect(snapshot).toBeDefined();
    expect(created.seed_contracts.some((s) => s.name === "positioning@v1")).toBe(true);

    const campDir = path.join(temp.tenantsRoot, "demo-tenant", "campaigns", "nordic-roast", "camp-from");
    const snapshotFile = path.join(campDir, "inputs", "products", "prod_starter_box.json");
    const beforeSnapshotContent = fs.readFileSync(snapshotFile, "utf8");
    const beforeSnapshotHash = beforeSnapshotContent;
    expect(snapshot?.sha256).toMatch(/^[0-9a-f]{64}$/);

    // 修改原品牌檔
    const originalFile = path.join(
      temp.tenantsRoot,
      "demo-tenant",
      "brands",
      "nordic-roast",
      "products",
      "prod_starter_box.json",
    );
    const edited = beforeSnapshotContent.replace("把不同產區的精品咖啡整理成可在家慢慢比較的體驗盒", "已修改的定位文字");
    fs.writeFileSync(originalFile, edited, "utf8");
    expect(fs.readFileSync(originalFile, "utf8")).not.toBe(beforeSnapshotContent);
    expect(fs.readFileSync(snapshotFile, "utf8")).toBe(beforeSnapshotHash);
    expect(edited).toContain("已修改的定位文字");

    const state = await engine.resumeCampaign("demo-tenant", "nordic-roast", "camp-from");
    expect(state.stages.S2_STRATEGY?.status).toBe("waiting_gate");
    const s2Call = mock.calls.find((call) => call.stage === "S2_STRATEGY");
    expect(s2Call).toBeDefined();
    expect(s2Call?.userPrompt).toContain("把不同產區的精品咖啡整理成可在家慢慢比較的體驗盒");
    expect(s2Call?.userPrompt).not.toContain("已修改的定位文字");
  });

  it("退回 S1B 重跑後 S2／S3 自動 stale，approve 被拒絕，force-keep 可人工保留", async () => {
    const { engine } = setup();
    await engine.createCampaign({
      tenantId: "demo-tenant",
      brandId: "nordic-roast",
      mode: "pro",
      campaignId: "camp-stale",
    });
    await engine.resumeCampaign("demo-tenant", "nordic-roast", "camp-stale");
    await engine.approveStage("demo-tenant", "nordic-roast", "camp-stale", "S0_CATALOG");
    await engine.resumeCampaign("demo-tenant", "nordic-roast", "camp-stale");
    await engine.approveStage("demo-tenant", "nordic-roast", "camp-stale", "S1B_PM_PRODUCT");
    await engine.resumeCampaign("demo-tenant", "nordic-roast", "camp-stale");
    await engine.approveStage("demo-tenant", "nordic-roast", "camp-stale", "S2_STRATEGY");
    let state = await engine.resumeCampaign("demo-tenant", "nordic-roast", "camp-stale");
    expect(state.stages.S3_COPY?.status).toBe("waiting_gate");
    await engine.approveStage("demo-tenant", "nordic-roast", "camp-stale", "S3_COPY");
    state = await engine.getCampaignStatus("demo-tenant", "nordic-roast", "camp-stale");
    expect(state.stages.S3_COPY?.status).toBe("approved");

    // 退回修改 S1B
    state = await engine.reviseStage(
      "demo-tenant",
      "nordic-roast",
      "camp-stale",
      "S1B_PM_PRODUCT",
      "修正定位陳述，使其更聚焦痛點。",
    );
    expect(state.stages.S1B_PM_PRODUCT?.status).toBe("revised");
    expect(state.stages.S2_STRATEGY?.status).toBe("stale");
    expect(state.stages.S3_COPY?.status).toBe("stale");

    // stale 階段禁止直接核准
    await expect(
      engine.approveStage("demo-tenant", "nordic-roast", "camp-stale", "S2_STRATEGY"),
    ).rejects.toThrow(/stale/i);

    // 重跑 S1B，下游仍 stale
    state = await engine.resumeCampaign("demo-tenant", "nordic-roast", "camp-stale");
    expect(state.stages.S1B_PM_PRODUCT?.status).toBe("waiting_gate");
    expect(state.stages.S2_STRATEGY?.status).toBe("stale");
    expect(state.stages.S3_COPY?.status).toBe("stale");
    await engine.approveStage("demo-tenant", "nordic-roast", "camp-stale", "S1B_PM_PRODUCT");

    // 人類明確 force-keep S2
    state = await engine.forceKeepStage(
      "demo-tenant",
      "nordic-roast",
      "camp-stale",
      "S2_STRATEGY",
      "定位文字修正不影響企劃路徑，人工確認保留。",
    );
    expect(state.stages.S2_STRATEGY?.status).toBe("approved");
    expect(state.stages.S2_STRATEGY?.forced_keep).toBe(true);
  });

  it("Lite 模式：S0→S1A→S1B→S2 連續後停在單一策略確認單，核准後直推 S3", async () => {
    const { engine } = setup();
    await engine.createCampaign({
      tenantId: "demo-tenant",
      brandId: "nordic-roast",
      mode: "lite",
      campaignId: "camp-lite",
    });
    let state = await engine.resumeCampaign("demo-tenant", "nordic-roast", "camp-lite");
    expect(state.stages.S0_CATALOG?.status).toBe("approved");
    expect(state.stages.S1A_PM_MACRO?.status).toBe("approved");
    expect(state.stages.S1B_PM_PRODUCT?.status).toBe("approved");
    expect(state.stages.S2_STRATEGY?.status).toBe("waiting_gate");
    expect(state.stages.S3_COPY?.status).toBe("pending");
    await engine.approveStage("demo-tenant", "nordic-roast", "camp-lite", "S2_STRATEGY");
    state = await engine.resumeCampaign("demo-tenant", "nordic-roast", "camp-lite");
    expect(state.stages.S3_COPY?.status).toBe("waiting_gate");
  });

  it("W2 runStage 只執行指定關卡：上游未完成／角色不符／waiting_gate／已完成皆拒絕，且不推進下游", async () => {
    const { mock, engine } = setup();
    await engine.createCampaign({
      tenantId: "demo-tenant",
      brandId: "nordic-roast",
      mode: "pro",
      campaignId: "camp-stage-run",
    });
    await engine.resumeCampaign("demo-tenant", "nordic-roast", "camp-stage-run");
    await engine.approveStage("demo-tenant", "nordic-roast", "camp-stage-run", "S0_CATALOG");
    await engine.resumeCampaign("demo-tenant", "nordic-roast", "camp-stage-run");
    await engine.approveStage("demo-tenant", "nordic-roast", "camp-stage-run", "S1B_PM_PRODUCT");
    await engine.resumeCampaign("demo-tenant", "nordic-roast", "camp-stage-run");
    await engine.approveStage("demo-tenant", "nordic-roast", "camp-stage-run", "S2_STRATEGY");

    await expect(
      engine.runStage("demo-tenant", "nordic-roast", "camp-stage-run", "S4_CREATIVE"),
    ).rejects.toThrow(/STAGE_NOT_READY/);
    await expect(
      engine.runStage("demo-tenant", "nordic-roast", "camp-stage-run", "S3_COPY", {
        expectedRoleId: "strategist",
      }),
    ).rejects.toThrow(/STAGE_ROLE_MISMATCH/);

    const state = await engine.runStage(
      "demo-tenant",
      "nordic-roast",
      "camp-stage-run",
      "S3_COPY",
      { expectedRoleId: "copywriter" },
    );
    expect(state.stages.S3_COPY?.status).toBe("waiting_gate");
    expect(state.stages.S4_CREATIVE?.status).toBe("pending");
    expect(mock.calls.some((call) => call.stage === "S4_CREATIVE")).toBe(false);

    await expect(
      engine.runStage("demo-tenant", "nordic-roast", "camp-stage-run", "S3_COPY"),
    ).rejects.toThrow(/STAGE_WAITING_GATE/);

    await engine.approveStage("demo-tenant", "nordic-roast", "camp-stage-run", "S3_COPY");
    await expect(
      engine.runStage("demo-tenant", "nordic-roast", "camp-stage-run", "S3_COPY"),
    ).rejects.toThrow(/STAGE_ALREADY_DONE/);
  });
});

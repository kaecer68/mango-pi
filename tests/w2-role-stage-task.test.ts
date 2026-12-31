import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CampaignEngine } from "../core/engine/state-machine";
import { RunManager } from "../core/runtime/run-manager";
import { createUiApp } from "../ui/server";
import { createMockLLM } from "./helpers/mock-llm";
import { makeTempTenantsCopy, mockModel, repoRoot } from "./helpers/test-utils";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

async function json(res: Response): Promise<any> {
  return (await res.json()) as any;
}

describe("W2 role bot stage task：完整對話 → 確認 → run → 關卡狀態", () => {
  it("copywriter 提出 run_stage_task，確認套用後實際只執行 S3，並停在人工 gate", async () => {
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
    const campaignId = "camp-w2-full";
    await engine.createCampaign({
      tenantId: "demo-tenant",
      brandId: "nordic-roast",
      mode: "pro",
      campaignId,
    });
    await engine.resumeCampaign("demo-tenant", "nordic-roast", campaignId);
    await engine.approveStage("demo-tenant", "nordic-roast", campaignId, "S0_CATALOG");
    await engine.resumeCampaign("demo-tenant", "nordic-roast", campaignId);
    await engine.approveStage("demo-tenant", "nordic-roast", campaignId, "S1B_PM_PRODUCT");
    await engine.resumeCampaign("demo-tenant", "nordic-roast", campaignId);
    await engine.approveStage("demo-tenant", "nordic-roast", campaignId, "S2_STRATEGY");

    const runManager = new RunManager({
      tenantsRoot: temp.tenantsRoot,
      registryDir,
      engineFactory: () => engine,
    });
    const app = createUiApp({
      tenantsRoot: temp.tenantsRoot,
      registryDir,
      serveSpa: false,
      engine,
      runManager,
      harnessResponder: async () => ({
        reply: "已提出執行目前文案關卡。",
        proposal: {
          kind: "run_stage_task",
          title: "執行目前關卡任務",
          payload: { note: "請執行 S3 文案關卡" },
        },
      }) as any,
    });
    const qs = new URLSearchParams({
      tenant: "demo-tenant",
      brand: "nordic-roast",
      page: "/verify",
      campaignId,
      stageId: "S3_COPY",
      mode: "collab",
    }).toString();
    const ctxRes = await app.request(`/api/harness/v2/context?${qs}`);
    expect(ctxRes.status).toBe(200);
    const ctx = await json(ctxRes);
    expect(ctx.scope.allowedProposalKinds).toContain("run_stage_task");
    const chatRes = await app.request("/api/harness/v2/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        scopeVersion: 2,
        tenant: "demo-tenant",
        brand: "nordic-roast",
        page: "/verify",
        campaignId,
        stageId: "S3_COPY",
        roleIntent: "copywriter",
        mode: "collab",
        message: "請執行 S3 文案關卡",
        history: [],
        sourceScope: ctx.scope,
        contextKey: ctx.contextKey,
      }),
    });
    const chat = await json(chatRes);
    expect(chatRes.status, JSON.stringify(chat)).toBe(200);
    expect(chat.proposal.kind).toBe("run_stage_task");
    expect(chat.proposal.target.kind).toBe("campaign_stage");
    const applyRes = await app.request("/api/harness/v2/apply", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        scopeVersion: 2,
        tenant: "demo-tenant",
        brand: "nordic-roast",
        page: "/verify",
        campaignId,
        stageId: "S3_COPY",
        roleIntent: "copywriter",
        mode: "collab",
        message: undefined,
        history: [],
        sourceScope: ctx.scope,
        contextKey: ctx.contextKey,
        proposalId: chat.proposal.proposalId,
        target: chat.proposal.target,
      }),
    });
    const applied = await json(applyRes);
    expect(applyRes.status, JSON.stringify(applied)).toBe(200);
    expect(applied.applied).toBe(true);
    const runId = applied.result.run_id as string;
    expect(runId).toBeTruthy();
    const finished = await runManager.waitForRun(runId, 20000);
    expect(finished?.status).toBe("completed");
    const state = await engine.getCampaignStatus("demo-tenant", "nordic-roast", campaignId);
    expect(state.stages.S3_COPY?.status).toBe("waiting_gate");
    expect(state.stages.S4_CREATIVE?.status).toBe("pending");
    expect(mock.calls.some((call) => call.stage === "S4_CREATIVE")).toBe(false);
    const traceLines = fs
      .readFileSync(
        path.join(temp.tenantsRoot, "demo-tenant", "campaigns", "nordic-roast", campaignId, "trace.jsonl"),
        "utf8",
      )
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(traceLines.some((entry) => entry.role_id === "copywriter")).toBe(true);
  });
});

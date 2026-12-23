import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createUiApp } from "../ui/server";
import { CampaignEngine, type CampaignState } from "../core/engine/state-machine";
import { RunManager } from "../core/runtime/run-manager";
import { sha256Text } from "../core/runtime/yaml-guard";
import { createDemoWorkspace, type DemoWorkspace } from "./helpers/m4a-fixture";

const REGISTRY_DIR = path.join(process.cwd(), "registry");

async function createHarness() {
  const fixture = createDemoWorkspace("mkt-api-");
  const homeSkillsDir = fs.mkdtempSync(path.join(os.tmpdir(), "mkt-skills-"));
  fs.mkdirSync(path.join(homeSkillsDir, "copywriting", "references"), { recursive: true });
  fs.writeFileSync(
    path.join(homeSkillsDir, "copywriting", "SKILL.md"),
    `---
name: copywriting
description: 測試用文案方法論
---
# Copywriting
Ask the user to confirm tone before writing.
`,
    "utf8",
  );
  fs.writeFileSync(
    path.join(homeSkillsDir, "copywriting", "references", "guide.md"),
    "guide content\n",
    "utf8",
  );
  const engine = new CampaignEngine({
    tenantsRoot: fixture.root,
    registryDir: REGISTRY_DIR,
    recordToCatalog: false,
  });
  const created = await engine.createCampaign({
    tenantId: fixture.tenantId,
    brandId: fixture.brandId,
    mode: "pro",
    productId: fixture.productId,
    campaignId: "camp-api",
  });
  const campaignDir = created.campaignDir;
  fs.mkdirSync(path.join(campaignDir, "artifacts", "reviews"), { recursive: true });
  fs.mkdirSync(path.join(campaignDir, "drafts"), { recursive: true });

  const copyBundle = {
    product_id: fixture.productId,
    copy_items: [
      {
        item_id: "threads_01",
        channel: "threads",
        content_path: "drafts/copy_threads_01.md",
      },
    ],
  };
  const copyRaw = `${JSON.stringify(copyBundle, null, 2)}\n`;
  const draftContent = "提供清楚步驟與可核對資訊，歡迎查看。";
  const copyArtifactRel = "artifacts/04_copy_bundle.json";
  const draftRel = "drafts/copy_threads_01.md";
  fs.writeFileSync(path.join(campaignDir, copyArtifactRel), copyRaw, "utf8");
  fs.writeFileSync(path.join(campaignDir, draftRel), draftContent, "utf8");

  const brief = {
    report_path: "drafts/05_art_brief.md",
    brief_items: [
      {
        brief_id: "card_b",
        source_copy_ref: "threads_01",
        asset_type: "poster",
        render_strategy: "hybrid_bg_plus_layout",
        aspect_ratio: "1:1",
        dimensions: { width: 1080, height: 1080 },
        layout_grammar: {
          family: "floating_card",
          alignment: "left",
          surface_style: "light_clean",
          accent_variant: "primary",
          badge_position: "top_left",
        },
        visual_concept: {
          subject: "合成示意",
          mood: "沉穩",
          color_palette: ["#f5f5f5"],
          negative_constraints: ["不捏造"],
        },
        typography_overlay: {
          enabled: true,
          headline: "安全標題",
          subheadline: "清楚副標",
          cta_badge: "查看",
        },
        selling_axis: "product_feature",
      },
    ],
  };
  const briefRaw = `${JSON.stringify(brief, null, 2)}\n`;
  const briefArtifactRel = "artifacts/05_art_brief.json";
  const briefDraftRel = "drafts/05_art_brief.md";
  fs.writeFileSync(path.join(campaignDir, briefArtifactRel), briefRaw, "utf8");
  fs.writeFileSync(path.join(campaignDir, briefDraftRel), "視覺簡報", "utf8");

  fs.writeFileSync(
    path.join(campaignDir, "artifacts", "reviews", "S3_COPY_attempt1.json"),
    `${JSON.stringify({ verdict: "PASS", summary: "審查通過", issues: [] }, null, 2)}\n`,
    "utf8",
  );
  fs.writeFileSync(
    path.join(campaignDir, "trace.jsonl"),
    `${JSON.stringify({ run_id: "camp-api:S3_COPY:maker:1", role_id: "copywriter", status: "completed" })}\n`,
    "utf8",
  );

  const statePath = path.join(campaignDir, "campaign_state.json");
  const state = JSON.parse(fs.readFileSync(statePath, "utf8")) as CampaignState;
  state.stages.S0_CATALOG!.status = "approved";
  state.stages.S1A_PM_MACRO!.status = "approved";
  state.stages.S1B_PM_PRODUCT!.status = "approved";
  state.stages.S2_STRATEGY!.status = "approved";
  const s3 = state.stages.S3_COPY!;
  s3.status = "waiting_gate";
  s3.attempts = 1;
  s3.output_paths = [copyArtifactRel, draftRel];
  s3.output_hashes = {
    [copyArtifactRel]: sha256Text(copyRaw),
    [draftRel]: sha256Text(draftContent),
  };
  s3.last_gate1a = { verdict: "PASS", blockingCount: 0, warnCount: 0 };
  s3.gate_history.push({
    at: new Date().toISOString(),
    action: "gate1a",
    source: "engine",
    verdict: "PASS",
  });
  const s4 = state.stages.S4_CREATIVE!;
  s4.status = "approved";
  s4.attempts = 1;
  s4.output_paths = [briefArtifactRel, briefDraftRel];
  s4.output_hashes = {
    [briefArtifactRel]: sha256Text(briefRaw),
    [briefDraftRel]: sha256Text("視覺簡報"),
  };
  fs.writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");

  const runManager = new RunManager({ tenantsRoot: fixture.root, registryDir: REGISTRY_DIR });
  const app = createUiApp({
    tenantsRoot: fixture.root,
    registryDir: REGISTRY_DIR,
    engine,
    runManager,
    homeSkillsDir,
  });
  return {
    fixture,
    engine,
    runManager,
    app,
    homeSkillsDir,
    campaignDir,
    copyArtifactRel,
    draftRel,
    draftContent,
    briefArtifactRel,
    briefRaw,
    cleanup: () => {
      fixture.cleanup();
      fs.rmSync(homeSkillsDir, { recursive: true, force: true });
    },
  };
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

async function harness() {
  const h = await createHarness();
  cleanups.push(h.cleanup);
  return h;
}

describe("Control Plane REST / SSE API", () => {
  it("tenants / brands / workflows / roles 端點正常", async () => {
    const h = await harness();
    const tenantsRes = await h.app.request("/api/tenants");
    expect(tenantsRes.status).toBe(200);
    const tenantsBody = await tenantsRes.json();
    expect(tenantsBody.ok).toBe(true);
    expect(tenantsBody.tenants[0].tenant_id).toBe("demo-tenant");
    expect(tenantsBody.tenants[0].brands[0].brand_id).toBe("nordic-roast");

    const brandRes = await h.app.request("/api/brands/demo-tenant/nordic-roast");
    expect(brandRes.status).toBe(200);
    const brandBody = await brandRes.json();
    expect(brandBody.brand.brand_id).toBe("nordic-roast");
    expect(brandBody.brand.products_catalog.some((p: any) => p.product_id === "prod_demo")).toBe(true);

    const workflowsRes = await h.app.request("/api/workflows?tenant=demo-tenant");
    expect(workflowsRes.status).toBe(200);
    const workflowsBody = await workflowsRes.json();
    expect(workflowsBody.ok).toBe(true);
    const full = workflowsBody.workflows.find((w: any) => w.id === "full-launch");
    expect(full.stage_count).toBeGreaterThanOrEqual(7);
    expect(full.stages.some((s: any) => s.id === "S4_CREATIVE" && s.role === "art-director")).toBe(true);

    const rolesRes = await h.app.request("/api/roles?tenant=demo-tenant");
    expect(rolesRes.status).toBe(200);
    const rolesBody = await rolesRes.json();
    expect(rolesBody.roles.some((r: any) => r.ref === "copywriter")).toBe(true);
    const detailRes = await h.app.request(
      "/api/roles/detail?ref=reviewers/copy-auditor&tenant=demo-tenant",
    );
    expect(detailRes.status).toBe(200);
    const detailBody = await detailRes.json();
    expect(detailBody.role.forbidden_tools_locked).toEqual(
      expect.arrayContaining(["write_draft"]),
    );
  });

  it("skills 掃描 homeSkillsDir、提示互動衝突、反查已掛載角色與 detail", async () => {
    const h = await harness();
    const res = await h.app.request("/api/skills");
    expect(res.status).toBe(200);
    const body = await res.json();
    const skill = body.skills.find((s: any) => s.name === "copywriting");
    expect(skill).toBeTruthy();
    expect(skill.source).toBe("home");
    expect(skill.interaction_conflicts.length).toBeGreaterThan(0);
    expect(skill.interaction_conflicts.join("\n")).toContain("Ask the user");
    expect(skill.mounted_roles).toContain("copywriter");
    const detailRes = await h.app.request("/api/skills/copywriting");
    expect(detailRes.status).toBe(200);
    const detailBody = await detailRes.json();
    expect(detailBody.skill.content).toContain("# Copywriting");
    expect(detailBody.skill.references).toContain("references/guide.md");
  });

  it("launch/preview 為 dry-run 且回傳完整 stages", async () => {
    const h = await harness();
    const res = await h.app.request("/api/launch/preview", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenantId: "demo-tenant",
        brandId: "nordic-roast",
        mode: "pro",
        productId: "prod_demo",
      }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.pipeline_id).toBe("full-launch");
    expect(body.stages.length).toBeGreaterThanOrEqual(7);
    expect(body.stages[0].stage_id).toBe("S0_CATALOG");
    expect(body.stages[0].satisfied).toBe(true);
    expect(body.stages.find((s: any) => s.stage_id === "S3_COPY").requires_contracts).toEqual([
      "positioning@v1",
      "campaign_plan@v1",
    ]);
  });

  it("stage detail 回傳三欄真相（inputs/artifact/drafts/gate1a/reviews/history/trace）與 stale-preview", async () => {
    const h = await harness();
    const res = await h.app.request(
      "/api/campaigns/demo-tenant/nordic-roast/camp-api/stages/S3_COPY",
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.stage.stage_id).toBe("S3_COPY");
    expect(body.stage.status).toBe("waiting_gate");
    expect(body.stage.artifact.copy_items.length).toBe(1);
    expect(body.stage.drafts.length).toBe(1);
    expect(body.stage.drafts[0].path).toBe("drafts/copy_threads_01.md");
    expect(body.stage.gate1a.verdict).toBe("PASS");
    expect(body.stage.reviews.length).toBe(1);
    expect(body.stage.gate_history.length).toBeGreaterThan(0);
    expect(body.stage.trace.length).toBeGreaterThan(0);

    const previewRes = await h.app.request(
      "/api/campaigns/demo-tenant/nordic-roast/camp-api/stages/S3_COPY/stale-preview",
    );
    expect(previewRes.status).toBe(200);
    const preview = await previewRes.json();
    expect(preview.target).toBe("S3_COPY");
    expect(preview.affected).toContain("S4_CREATIVE");
  });

  it("S3 draft API：樂觀鎖 409、合法寫入重跑 Gate 1A、禁用詞回傳 BLOCK", async () => {
    const h = await harness();
    const pathUrl = "/api/campaigns/demo-tenant/nordic-roast/camp-api/stages/S3_COPY/drafts";
    const conflict = await h.app.request(pathUrl, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        path: h.draftRel,
        content: "新的文案內容",
        expectedSha256: "0".repeat(64),
      }),
    });
    expect(conflict.status).toBe(409);
    const conflictBody = await conflict.json();
    expect(conflictBody.ok).toBe(false);
    expect(conflictBody.code).toBe("CONFLICT");

    const sha = sha256Text(h.draftContent);
    const okRes = await h.app.request(pathUrl, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        path: h.draftRel,
        content: "新的安全文案內容，提供清楚步驟與可核對資訊。",
        expectedSha256: sha,
      }),
    });
    expect(okRes.status).toBe(200);
    const okBody = await okRes.json();
    expect(okBody.ok).toBe(true);
    expect(okBody.sha256).not.toBe(sha);
    expect(okBody.gate1a.verdict).not.toBe("BLOCK");
    expect(fs.readFileSync(path.join(h.campaignDir, h.draftRel), "utf8")).toBe(
      "新的安全文案內容，提供清楚步驟與可核對資訊。",
    );

    const currentSha = okBody.sha256;
    const blockRes = await h.app.request(pathUrl, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        path: h.draftRel,
        content: "保證第一名，立即見效。",
        expectedSha256: currentSha,
      }),
    });
    expect(blockRes.status).toBe(422);
    const blockBody = await blockRes.json();
    expect(blockBody.ok).toBe(false);
    expect(blockBody.code).toBe("VALIDATION_ERROR");
    expect(blockBody.detail.verdict).toBe("BLOCK");
    expect(blockBody.error).toContain("Gate 1A");
    expect(fs.readFileSync(path.join(h.campaignDir, h.draftRel), "utf8")).toBe(
      "新的安全文案內容，提供清楚步驟與可核對資訊。",
    );
  });

  it("S4 brief API：樂觀鎖 409 與 Gate 1A 422", async () => {
    const h = await harness();
    const url = "/api/campaigns/demo-tenant/nordic-roast/camp-api/stages/S4_CREATIVE/briefs/card_b";
    const conflict = await h.app.request(url, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        patch: { selling_axis: "pain_anxiety" },
        expectedSha256: "0".repeat(64),
      }),
    });
    expect(conflict.status).toBe(409);
    const blocked = await h.app.request(url, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        patch: { typography_overlay: { headline: "保證第一名" } },
        expectedSha256: sha256Text(h.briefRaw),
      }),
    });
    expect(blocked.status).toBe(422);
    const blockedBody = await blocked.json();
    expect(blockedBody.ok).toBe(false);
    expect(blockedBody.code).toBe("VALIDATION_ERROR");
    expect(blockedBody.detail.verdict).toBe("BLOCK");
  });

  it("SSE 歷史重播與 abort API", async () => {
    const h = await harness();
    const finished = await h.runManager.startRun({
      tenantId: "demo-tenant",
      brandId: "nordic-roast",
      campaignId: "camp-api",
      action: "sse-demo",
      fn: async ({ emit }) => {
        emit({ type: "tool_start", toolName: "write_draft", turn: 1 });
        emit({ type: "tool_end", toolName: "write_draft", toolOk: true, toolSummary: "ok" });
      },
    });
    await h.runManager.waitForRun(finished.run_id, 3000);
    const sse = await h.app.request(`/api/runs/${finished.run_id}/events`);
    expect(sse.status).toBe(200);
    expect(sse.headers.get("content-type") ?? "").toContain("text/event-stream");
    const sseText = await sse.text();
    expect(sseText).toContain("run_start");
    expect(sseText).toContain("tool_start");
    expect(sseText).toContain("tool_end");
    expect(sseText).toContain("run_end");
    expect(sseText.indexOf("run_start")).toBeLessThan(sseText.indexOf("tool_start"));

    const runsRes = await h.app.request("/api/runs?tenant=demo-tenant&campaign=camp-api");
    expect(runsRes.status).toBe(200);
    const runsBody = await runsRes.json();
    expect(runsBody.runs.some((r: any) => r.run_id === finished.run_id && r.status === "completed")).toBe(true);

    const long = await h.runManager.startRun({
      tenantId: "demo-tenant",
      brandId: "nordic-roast",
      campaignId: "camp-api",
      action: "long",
      fn: ({ abortSignal, emit }) =>
        new Promise<void>((resolve) => {
          abortSignal.addEventListener(
            "abort",
            () => {
              emit({ type: "log", message: "stopping" });
              resolve();
            },
            { once: true },
          );
        }),
    });
    const abortRes = await h.app.request(`/api/runs/${long.run_id}/abort`, { method: "POST" });
    expect(abortRes.status).toBe(200);
    const abortBody = await abortRes.json();
    expect(abortBody.ok).toBe(true);
    expect(abortBody.aborted).toBe(true);
    await h.runManager.waitForRun(long.run_id, 3000);
    const runRes = await h.app.request(`/api/runs/${long.run_id}`);
    expect(runRes.status).toBe(200);
    const runBody = await runRes.json();
    expect(runBody.run.status).toBe("aborted");
  });

  it("路徑穿越一律 400/403", async () => {
    const h = await harness();
    const paths = [
      "/api/brands/..%2Fetc/nordic-roast",
      "/api/campaigns/demo-tenant/nordic-roast/..%2F..%2Fetc/stages/S3_COPY",
      "/api/skills/..%2Fetc",
      "/api/campaigns/demo-tenant/nordic-roast/camp-api/stages/%2e%2e",
    ];
    for (const p of paths) {
      const res = await h.app.request(p);
      expect([400, 403]).toContain(res.status);
    }
  });
});

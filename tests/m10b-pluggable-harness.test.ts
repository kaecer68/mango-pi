import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { afterEach, describe, expect, it } from "vitest";
import { createAssistantMessageEventStream, type Model } from "@mariozechner/pi-ai";
import type { StreamFn } from "@mariozechner/pi-agent-core";
import { createUiApp } from "../ui/server";
import {
  HARNESS_CAPABILITY_CATALOG,
  brandHarnessOverridePath,
  listHarnessPresets,
  loadHarnessPreset,
  resetHarnessOverride,
  resolveEffectiveHarness,
  saveHarnessOverride,
  tenantHarnessOverridePath,
  validateHarnessConfig,
} from "../core/runtime/harness-assembler";
import { sha256Text } from "../core/runtime/yaml-guard";
import {
  computeCheckpointHash,
  loadCheckpoints,
} from "../core/runtime/durable-checkpoint";
import { runVisualProduction } from "../core/engine/visual-production";
import { CampaignEngine } from "../core/engine/state-machine";
import { MockImageAdapter } from "../adapters/image/image-mock";
import type { RenderRequest, RenderResult } from "../adapters/base";
import { createMockLLM } from "./helpers/mock-llm";
import { makeTempTenantsCopy, mockModel, repoRoot } from "./helpers/test-utils";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});
const registryDir = path.join(repoRoot(), "registry");

function setupApp() {
  const temp = makeTempTenantsCopy();
  cleanups.push(temp.cleanup);
  const configPath = path.join(temp.tempRoot, "mkt.config.local.yaml");
  fs.writeFileSync(configPath, fs.readFileSync(path.join(repoRoot(), "mkt.config.yaml"), "utf8"), "utf8");
  const app = createUiApp({
    tenantsRoot: temp.tenantsRoot,
    registryDir,
    serveSpa: false,
    configPath,
    credentialsPath: path.join(temp.tempRoot, ".credentials.yaml"),
    modelCatalogCachePath: path.join(temp.tempRoot, ".model-catalog.cache.json"),
    providerCenterEnv: {},
  });
  return { temp, app };
}

async function jsonRequest(
  app: ReturnType<typeof createUiApp>,
  url: string,
  init?: RequestInit,
): Promise<{ status: number; text: string; body: any }> {
  const res = await app.request(url, {
    ...init,
    headers: {
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...(init?.headers ?? {}),
    },
  });
  const text = await res.text();
  let body: any = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  return { status: res.status, text, body };
}

function vlmPassStream(counter?: { calls: number }): StreamFn {
  return () => {
    if (counter) counter.calls += 1;
    const message: any = {
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: "qa-pass",
          name: "submit_contract",
          arguments: {
            verdict: "PASS",
            score: 90,
            summary: "視覺品檢通過",
            text_artifact_detected: false,
            contrast_ok: true,
            subject_occluded: false,
            vlm_tags: ["ok"],
            issues: [],
          },
        },
      ],
      api: "faux",
      provider: "faux",
      model: "mock-vlm",
      usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 150, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "toolUse",
      timestamp: Date.now(),
    };
    const stream = createAssistantMessageEventStream();
    stream.push({ type: "done", reason: "toolUse", message });
    stream.end(message);
    return stream;
  };
}

function twoBriefCampaignDir(tempRoot: string) {
  const campaignDir = path.join(tempRoot, "tenants", "demo-tenant", "campaigns", "nordic-roast", "camp-m10b");
  fs.mkdirSync(path.join(campaignDir, "artifacts", "visual"), { recursive: true });
  fs.mkdirSync(path.join(campaignDir, "drafts"), { recursive: true });
  fs.writeFileSync(
    path.join(campaignDir, "campaign_state.json"),
    JSON.stringify({ campaign_id: "camp-m10b", stages: {} }, null, 2),
    "utf8",
  );
  return campaignDir;
}

function twoBriefs() {
  const mk = (id: string) => ({
    brief_id: id,
    source_copy_ref: "drafts/copy.md",
    asset_type: "blog_illustration",
    render_strategy: "direct_image",
    aspect_ratio: "1:1",
    dimensions: { width: 128, height: 128 },
    visual_concept: { subject: "測試主體", mood: "乾淨", color_palette: ["#112233"], negative_constraints: [] },
  });
  return { report_path: "drafts/05_art_brief.md", brief_items: [mk("AB-1"), mk("AB-2")] };
}

class FailSecondAdapter extends MockImageAdapter {
  readonly requests: RenderRequest[] = [];
  failIds: Set<string>;
  constructor(failIds: string[]) {
    super({ unitCostUsd: 0 });
    this.failIds = new Set(failIds);
  }
  async execute(req: RenderRequest): Promise<RenderResult> {
    this.requests.push(req);
    const briefId = String(req.metadata?.brief_id ?? "");
    if (this.failIds.has(briefId)) {
      throw new Error("MiniMax 回應中找不到 image_base64 或 image_urls 圖片資料");
    }
    return super.execute(req);
  }
}

describe("M10B 模組 1：4 套底座範本與 3 層繼承", () => {
  it("載入 4 套範本、預設 full-agency-studio、tenant→brand 繼承與 sha256", () => {
    const presets = listHarnessPresets(registryDir);
    expect(presets.map((p) => p.id).sort()).toEqual([
      "compliance-strict",
      "copy-master-only",
      "fast-social-sprint",
      "full-agency-studio",
    ]);
    expect(presets.find((p) => p.id === "full-agency-studio")?.is_default).toBe(true);
    const full = loadHarnessPreset(registryDir, "full-agency-studio");
    expect(full.params.vlm_mode).toBe("blocking");
    expect(full.capabilities.pi_agent_core).toBe(true);
    const copy = loadHarnessPreset(registryDir, "copy-master-only");
    expect(copy.capabilities.image_generation).toBe(false);
    expect(copy.capabilities.playwright_layout).toBe(false);
    expect(copy.capabilities.vlm_visual_qa).toBe(false);
    expect(copy.capabilities.video_flow_bridge).toBe(false);

    const temp = makeTempTenantsCopy();
    cleanups.push(temp.cleanup);
    const tenantDir = path.join(temp.tenantsRoot, "demo-tenant");
    const brandDir = path.join(tenantDir, "brands", "nordic-roast");
    const engineDefault = resolveEffectiveHarness(registryDir, tenantDir, brandDir);
    expect(engineDefault.source_scope).toBe("engine");
    expect(engineDefault.preset_id).toBe("full-agency-studio");
    expect(engineDefault.tenant_sha256).toBeNull();

    const fast = loadHarnessPreset(registryDir, "fast-social-sprint");
    saveHarnessOverride(
      path.join(tenantDir, "overrides"),
      { preset_id: "fast-social-sprint", capabilities: fast.capabilities, params: fast.params },
      undefined,
      registryDir,
    );
    const tenantEff = resolveEffectiveHarness(registryDir, tenantDir, brandDir);
    expect(tenantEff.source_scope).toBe("tenant");
    expect(tenantEff.preset_id).toBe("fast-social-sprint");
    expect(tenantEff.capabilities.checker_dual_review).toBe(false);
    expect(tenantEff.params.vlm_mode).toBe("warn_only");
    expect(tenantEff.tenant_override_exists).toBe(true);
    expect(tenantEff.tenant_sha256).toBeTruthy();

    const strict = loadHarnessPreset(registryDir, "compliance-strict");
    saveHarnessOverride(
      brandDir,
      { preset_id: "compliance-strict", capabilities: strict.capabilities, params: strict.params },
      undefined,
      registryDir,
    );
    const brandEff = resolveEffectiveHarness(registryDir, tenantDir, brandDir);
    expect(brandEff.source_scope).toBe("brand");
    expect(brandEff.preset_id).toBe("compliance-strict");
    expect(brandEff.params.vlm_min_score).toBe(80);
    expect(brandEff.params.default_risk_appetite).toBe("safe");
    expect(brandEff.params.max_auto_revisions).toBe(3);
    expect(brandEff.brand_sha256).toBeTruthy();

    // 同 preset 局部覆寫時，品牌層應保留租戶層未覆寫的微調參數
    fs.writeFileSync(
      tenantHarnessOverridePath(tenantDir),
      "preset_id: full-agency-studio\nparams:\n  vlm_min_score: 75\n",
      "utf8",
    );
    fs.writeFileSync(
      brandHarnessOverridePath(brandDir),
      "capabilities:\n  always_on_newsjack: false\n",
      "utf8",
    );
    const partialMerged = resolveEffectiveHarness(registryDir, tenantDir, brandDir);
    expect(partialMerged.source_scope).toBe("brand");
    expect(partialMerged.preset_id).toBe("full-agency-studio");
    expect(partialMerged.params.vlm_min_score).toBe(75);
    expect(partialMerged.capabilities.always_on_newsjack).toBe(false);
  });
});

describe("M10B 模組 3：安全硬邊界、依賴防呆與 YAML 樂觀鎖", () => {
  it("關閉 sandbox_fs / contract_validator / reviewer_tool_lock 回 400", async () => {
    const { app } = setupApp();
    const full = loadHarnessPreset(registryDir, "full-agency-studio");
    for (const immutableId of ["sandbox_fs", "contract_validator", "reviewer_tool_lock"]) {
      const res = await jsonRequest(app, "/api/setup/harness", {
        method: "PUT",
        body: JSON.stringify({
          tenant: "demo-tenant",
          scope: "tenant",
          preset_id: "full-agency-studio",
          capabilities: { ...full.capabilities, [immutableId]: false },
          params: full.params,
        }),
      });
      expect(res.status).toBe(400);
      expect(res.body.error).toContain("安全硬邊界");
      expect(res.body.error).toContain(immutableId);
    }
  });

  it("vlm_visual_qa 開啟但關閉 image_generation 與 playwright_layout 回 400", async () => {
    const { app } = setupApp();
    const full = loadHarnessPreset(registryDir, "full-agency-studio");
    const res = await jsonRequest(app, "/api/setup/harness", {
      method: "PUT",
      body: JSON.stringify({
        tenant: "demo-tenant",
        scope: "tenant",
        preset_id: "full-agency-studio",
        capabilities: {
          ...full.capabilities,
          image_generation: false,
          playwright_layout: false,
          vlm_visual_qa: true,
        },
        params: full.params,
      }),
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain("依賴矛盾");
    expect(res.body.error).toContain("vlm_visual_qa");
    expect(() =>
      validateHarnessConfig(
        { ...full.capabilities, image_generation: false, playwright_layout: false, vlm_visual_qa: true },
        full.params,
      ),
    ).toThrow(/依賴矛盾/);
  });

  it("YAML 註解保留、過期 expected_sha256 回 409、reset 恢復上層預設", async () => {
    const { app, temp } = setupApp();
    const tenantDir = path.join(temp.tenantsRoot, "demo-tenant");
    const file = tenantHarnessOverridePath(tenantDir);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const initial = "# 我的底座註解請保留\npreset_id: full-agency-studio\ncapabilities: {}\nparams: {}\n";
    fs.writeFileSync(file, initial, "utf8");
    const oldSha = sha256Text(initial);
    const full = loadHarnessPreset(registryDir, "full-agency-studio");
    const update = await jsonRequest(app, "/api/setup/harness", {
      method: "PUT",
      body: JSON.stringify({
        tenant: "demo-tenant",
        scope: "tenant",
        preset_id: "full-agency-studio",
        capabilities: { ...full.capabilities, checker_dual_review: false },
        params: full.params,
        expected_sha256: oldSha,
      }),
    });
    expect(update.status).toBe(200);
    const raw = fs.readFileSync(file, "utf8");
    expect(raw).toContain("# 我的底座註解請保留");
    const parsed = parseYaml(raw) as any;
    expect(parsed.capabilities.checker_dual_review).toBe(false);

    const stale = await jsonRequest(app, "/api/setup/harness", {
      method: "PUT",
      body: JSON.stringify({
        tenant: "demo-tenant",
        scope: "tenant",
        preset_id: "full-agency-studio",
        capabilities: full.capabilities,
        params: full.params,
        expected_sha256: oldSha,
      }),
    });
    expect(stale.status).toBe(409);

    const reset = await jsonRequest(app, "/api/setup/harness/reset", {
      method: "POST",
      body: JSON.stringify({
        tenant: "demo-tenant",
        scope: "tenant",
        expected_sha256: update.body.config_sha256,
      }),
    });
    expect(reset.status).toBe(200);
    expect(fs.existsSync(file)).toBe(false);
    expect(reset.body.snapshot.effective.source_scope).toBe("engine");
    expect(reset.body.snapshot.effective.preset_id).toBe("full-agency-studio");
  });
});

describe("M10B 模組 2：Pi Durable Checkpoints 與單卡容錯", () => {
  it("第一次 S5 第 2 張失敗；第二次命中第 1 張 checkpoint_hit 只重跑第 2 張；清除後重新生成", async () => {
    const { temp, app } = setupApp();
    const campaignDir = twoBriefCampaignDir(temp.tempRoot);
    const events: Array<{ type: string; toolName?: string; toolOk?: boolean; toolSummary?: string }> = [];
    const firstAdapter = new FailSecondAdapter(["AB-2"]);
    const first = await runVisualProduction({
      tenantId: "demo-tenant",
      brandId: "nordic-roast",
      campaignId: "camp-m10b",
      campaignDir,
      tenantDir: temp.tempRoot,
      brief: twoBriefs(),
      model: mockModel(),
      streamFn: vlmPassStream(),
      imageAdapter: firstAdapter,
      brandNonNegotiables: "品牌規則",
      registryDir,
      recordToCatalog: false,
      onEvent: (ev) => events.push(ev as any),
    });
    expect(first.manifest.items).toHaveLength(2);
    expect(first.manifest.items[0]?.vlm_verdict).toBe("PASS");
    expect(first.manifest.items[1]?.vlm_verdict).toBe("FAIL");
    expect(first.manifest.items[1]?.fallback_triggered).toBe(true);
    const ck1 = loadCheckpoints(campaignDir);
    expect(ck1.stages.S5_PRODUCTION?.items["AB-1"]?.status).toBe("completed");
    expect(ck1.stages.S5_PRODUCTION?.items["AB-2"]?.status).toBe("failed");

    const secondAdapter = new FailSecondAdapter([]);
    const secondEvents: Array<{ type: string; toolName?: string; toolOk?: boolean }> = [];
    const second = await runVisualProduction({
      tenantId: "demo-tenant",
      brandId: "nordic-roast",
      campaignId: "camp-m10b",
      campaignDir,
      tenantDir: temp.tempRoot,
      brief: twoBriefs(),
      model: mockModel(),
      streamFn: vlmPassStream(),
      imageAdapter: secondAdapter,
      brandNonNegotiables: "品牌規則",
      registryDir,
      recordToCatalog: false,
      onEvent: (ev) => secondEvents.push(ev as any),
    });
    expect(second.manifest.items).toHaveLength(2);
    expect(secondAdapter.requests).toHaveLength(1);
    expect(secondAdapter.requests[0]?.metadata?.brief_id).toBe("AB-2");
    expect(secondEvents.some((ev) => ev.toolName === "checkpoint_hit" && ev.type === "tool_start")).toBe(true);
    expect(secondEvents.some((ev) => ev.toolName === "checkpoint_hit" && ev.type === "tool_end" && ev.toolOk === true)).toBe(true);
    const ck2 = loadCheckpoints(campaignDir);
    expect(ck2.stages.S5_PRODUCTION?.items["AB-1"]?.status).toBe("completed");
    expect(ck2.stages.S5_PRODUCTION?.items["AB-2"]?.status).toBe("completed");

    const getCk = await jsonRequest(app, "/api/campaigns/demo-tenant/nordic-roast/camp-m10b/checkpoints");
    expect(getCk.status).toBe(200);
    expect(getCk.body.total_completed).toBe(2);
    const del = await jsonRequest(app, "/api/campaigns/demo-tenant/nordic-roast/camp-m10b/checkpoints/S5_PRODUCTION", {
      method: "DELETE",
    });
    expect(del.status).toBe(200);
    expect(del.body.cleared).toBe(2);
    expect(del.body.total_completed).toBe(0);

    const thirdAdapter = new FailSecondAdapter([]);
    await runVisualProduction({
      tenantId: "demo-tenant",
      brandId: "nordic-roast",
      campaignId: "camp-m10b",
      campaignDir,
      tenantDir: temp.tempRoot,
      brief: twoBriefs(),
      model: mockModel(),
      streamFn: vlmPassStream(),
      imageAdapter: thirdAdapter,
      brandNonNegotiables: "品牌規則",
      registryDir,
      recordToCatalog: false,
    });
    expect(thirdAdapter.requests).toHaveLength(2);
  }, 30000);

  it("skipVlm 跳過 VLM 並記 skipped_by_harness；關閉 checker_dual_review 時 S1B 跳過 Checker", async () => {
    const { temp } = setupApp();
    const campaignDir = twoBriefCampaignDir(temp.tempRoot);
    const counter = { calls: 0 };
    const { manifest } = await runVisualProduction({
      tenantId: "demo-tenant",
      brandId: "nordic-roast",
      campaignId: "camp-m10b-skip",
      campaignDir,
      tenantDir: temp.tempRoot,
      brief: twoBriefs(),
      model: mockModel(),
      streamFn: vlmPassStream(counter),
      imageAdapter: new FailSecondAdapter([]),
      brandNonNegotiables: "品牌規則",
      registryDir,
      recordToCatalog: false,
      skipVlm: true,
    });
    expect(counter.calls).toBe(0);
    expect(manifest.items[0]?.vlm_verdict).toBe("PASS");
    expect(manifest.items[0]?.vlm_tags).toContain("skipped_by_harness");
    expect(manifest.items[0]?.vlm_summary).toContain("跳過 VLM");

    const temp2 = makeTempTenantsCopy();
    cleanups.push(temp2.cleanup);
    const tenantDir = path.join(temp2.tenantsRoot, "demo-tenant");
    const full = loadHarnessPreset(registryDir, "full-agency-studio");
    saveHarnessOverride(
      path.join(tenantDir, "overrides"),
      {
        preset_id: "full-agency-studio",
        capabilities: { ...full.capabilities, checker_dual_review: false },
        params: full.params,
      },
      undefined,
      registryDir,
    );
    const mock = createMockLLM({ s3CopyRevisions: 1 });
    const engine = new CampaignEngine({
      tenantsRoot: temp2.tenantsRoot,
      registryDir,
      model: mockModel(),
      streamFn: mock.streamFn,
    });
    await engine.createCampaign({
      tenantId: "demo-tenant",
      brandId: "nordic-roast",
      mode: "pro",
      url: "https://nordic-roast.example/",
      campaignId: "camp-skip-checker",
    });
    await engine.resumeCampaign("demo-tenant", "nordic-roast", "camp-skip-checker");
    await engine.approveStage("demo-tenant", "nordic-roast", "camp-skip-checker", "S0_CATALOG");
    const state = await engine.resumeCampaign("demo-tenant", "nordic-roast", "camp-skip-checker");
    expect(state.stages.S1B_PM_PRODUCT?.status).toBe("waiting_gate");
    const skipped = state.stages.S1B_PM_PRODUCT?.gate_history?.some(
      (entry) => entry.action === "checker_skipped_by_harness",
    );
    expect(skipped).toBe(true);
    expect(mock.checkerCounts["S1B_PM_PRODUCT:reviewers/positioning-auditor"] ?? 0).toBe(0);
  }, 30000);
});

describe("M10B 模組 3：harness snapshot 欄位", () => {
  it("GET /api/setup/harness 與 harness snapshot 帶出 active_harness_preset/scope/enabled_capabilities", async () => {
    const { app } = setupApp();
    const get = await jsonRequest(app, "/api/setup/harness?tenant=demo-tenant&brand=nordic-roast");
    expect(get.status).toBe(200);
    expect(get.body.presets).toHaveLength(4);
    expect(get.body.catalog.length).toBe(HARNESS_CAPABILITY_CATALOG.length);
    expect(get.body.effective.preset_id).toBe("full-agency-studio");
    const snap = await jsonRequest(app, "/api/harness/chat", {
      method: "POST",
      body: JSON.stringify({
        tenant: "demo-tenant",
        brand: "nordic-roast",
        mode: "intel",
        message: "請說明目前底座",
        roleId: "strategist",
      }),
    });
    expect(snap.status).toBe(200);
    expect(snap.body.harness.active_harness_preset).toBe("full-agency-studio");
    expect(snap.body.harness.harness_scope).toBe("engine");
    expect(Array.isArray(snap.body.harness.enabled_capabilities)).toBe(true);
    expect(snap.body.harness.enabled_capabilities).toContain("pi_agent_core");
  });
});

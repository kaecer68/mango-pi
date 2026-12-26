import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { createUiApp } from "../ui/server";
import { RunManager } from "../core/runtime/run-manager";
import { CatalogDb } from "../core/db/catalog-db";
import { makeTempTenantsCopy, repoRoot } from "./helpers/test-utils";
import { makeTempConfig } from "./helpers/bot-test-utils";

const registryDir = path.join(repoRoot(), "registry");

function sha(content: string): string {
  return crypto.createHash("sha256").update(content, "utf8").digest("hex");
}

async function json(res: Response): Promise<any> {
  return (await res.json()) as any;
}

function seedCampaign(
  tenantsRoot: string,
  tenant: string,
  brand: string,
  campId: string,
  options: { name?: string; stages?: Record<string, any>; intel?: unknown } = {},
): string {
  const dir = path.join(tenantsRoot, tenant, "campaigns", brand, campId);
  fs.mkdirSync(path.join(dir, "inputs"), { recursive: true });
  fs.mkdirSync(path.join(dir, "drafts"), { recursive: true });
  fs.mkdirSync(path.join(dir, "artifacts", "reviews"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "inputs", "01_human_intel.json"),
    JSON.stringify(options.intel ?? { target_audience: "測試受眾", objections: [] }, null, 2),
    "utf8",
  );
  const stages =
    options.stages ??
    {
      S0_CATALOG: { status: "approved", role: "site-crawler", attempts: 1, revision_count: 0, input_hashes: {}, output_hashes: {}, output_paths: [], gate_history: [], revision_notes: [] },
      S1A_PM_MACRO: { status: "approved", role: "pm-macro", attempts: 1, revision_count: 0, input_hashes: {}, output_hashes: {}, output_paths: [], gate_history: [], revision_notes: [] },
      S1B_PM_PRODUCT: { status: "approved", role: "pm-product", attempts: 1, revision_count: 0, input_hashes: {}, output_hashes: {}, output_paths: [], gate_history: [], revision_notes: [] },
      S2_STRATEGY: { status: "approved", role: "strategist", attempts: 1, revision_count: 0, input_hashes: {}, output_hashes: {}, output_paths: [], gate_history: [], revision_notes: [] },
      S3_COPY: { status: "waiting_gate", role: "copywriter", attempts: 1, revision_count: 0, input_hashes: {}, output_hashes: {}, output_paths: ["drafts/copy_main.md"], gate_history: [], revision_notes: [] },
      S4_CREATIVE: { status: "pending", role: "art-director", attempts: 0, revision_count: 0, input_hashes: {}, output_hashes: {}, output_paths: [], gate_history: [], revision_notes: [] },
      S5_PRODUCTION: { status: "pending", role: "visual-production", attempts: 0, revision_count: 0, input_hashes: {}, output_hashes: {}, output_paths: [], gate_history: [], revision_notes: [] },
      S6_VAULT: { status: "pending", role: "asset-indexer", attempts: 0, revision_count: 0, input_hashes: {}, output_hashes: {}, output_paths: [], gate_history: [], revision_notes: [] },
    };
  const state = {
    schema_version: 1,
    campaign_id: campId,
    tenant_id: tenant,
    brand_id: brand,
    mode: "pro",
    pipeline_id: "full-launch",
    created_at: "2026-12-21T00:00:00.000Z",
    updated_at: "2026-12-21T00:00:00.000Z",
    inputs_snapshot: [],
    seed_contracts: [],
    stages,
    ...(options.name ? { name: options.name } : {}),
  };
  fs.writeFileSync(path.join(dir, "campaign_state.json"), JSON.stringify(state, null, 2), "utf8");
  return dir;
}

describe("Phase 2 Team API", () => {
  let temp: ReturnType<typeof makeTempTenantsCopy> | null = null;
  let extraCleanups: Array<() => void> = [];

  afterEach(() => {
    for (const fn of extraCleanups.splice(0)) fn();
    temp?.cleanup();
    temp = null;
  });

  it("roles list 回傳合併覆寫與 sha256、排除 internal_probe；tenant PATCH 保留註解與樂觀鎖 409", async () => {
    temp = makeTempTenantsCopy();
    const app = createUiApp({ tenantsRoot: temp.tenantsRoot, registryDir, serveSpa: false });
    const listRes = await app.request("/api/roles?tenant=demo-tenant");
    expect(listRes.status).toBe(200);
    const list = await json(listRes);
    expect(list.roles.some((r: any) => r.ref === "copywriter")).toBe(true);
    expect(list.roles.some((r: any) => r.ref === "site-crawler")).toBe(false);
    const copywriter = list.roles.find((r: any) => r.ref === "copywriter");
    expect(typeof copywriter.sha256).toBe("string");
    expect(copywriter.sha256).toHaveLength(64);

    const overrideFile = path.join(
      temp.tenantsRoot,
      "demo-tenant",
      "overrides",
      "roles",
      "copywriter",
      "profile.override.yaml",
    );
    fs.mkdirSync(path.dirname(overrideFile), { recursive: true });
    fs.writeFileSync(overrideFile, "# keep-this-comment\ndisplay_name: 舊名稱\n", "utf8");
    const currentSha = sha(fs.readFileSync(overrideFile, "utf8"));

    const conflict = await app.request("/api/roles/copywriter", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        expected_sha256: "deadbeef",
        patch: { display_name: "新名稱" },
      }),
    });
    expect(conflict.status).toBe(409);

    const updated = await app.request("/api/roles/copywriter", {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "If-Match": `"${currentSha}"` },
      body: JSON.stringify({
        tenant: "demo-tenant",
        patch: {
          display_name: "文案設計師（租戶）",
          skills_add: ["social"],
          overlay_append: "租戶額外要求：避免空泛形容詞。",
        },
      }),
    });
    expect(updated.status).toBe(200);
    const updatedBody = await json(updated);
    expect(updatedBody.role.display_name).toBe("文案設計師（租戶）");
    const saved = fs.readFileSync(overrideFile, "utf8");
    expect(saved).toContain("# keep-this-comment");
    expect(saved).toContain("文案設計師（租戶）");
    expect(saved).toContain("skills_add");
    expect(fs.readFileSync(path.dirname(overrideFile) + "/overlay.append.md", "utf8")).toContain("避免空泛形容詞");

    const afterList = await json(await app.request("/api/roles?tenant=demo-tenant"));
    const afterCopy = afterList.roles.find((r: any) => r.ref === "copywriter");
    expect(afterCopy.display_name).toBe("文案設計師（租戶）");
    expect(afterCopy.sha256).toBe(sha(saved));
  });

  it("engine scope 未帶 confirm_engine_edit 回 400；審查官解鎖 write_draft / 移除 forbidden_tools 回 400", async () => {
    temp = makeTempTenantsCopy();
    const app = createUiApp({ tenantsRoot: temp.tenantsRoot, registryDir, serveSpa: false });
    const basePath = path.join(registryDir, "roles", "copywriter", "profile.yaml");
    const before = fs.readFileSync(basePath, "utf8");
    const engineNoConfirm = await app.request("/api/roles/copywriter", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scope: "engine", patch: { display_name: "不應寫入" } }),
    });
    expect(engineNoConfirm.status).toBe(400);
    expect(fs.readFileSync(basePath, "utf8")).toBe(before);

    const unlockAllowed = await app.request("/api/roles/reviewers/copy-auditor", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        patch: { allowed_tools: ["write_draft", "submit_contract"] },
      }),
    });
    expect(unlockAllowed.status).toBe(400);

    const unlockForbidden = await app.request("/api/roles/reviewers%2Fcopy-auditor", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        patch: { forbidden_tools: ["bash", "edit"] },
      }),
    });
    expect(unlockForbidden.status).toBe(400);
  });

  it("自訂角色建立／衝突 409／刪除；內建刪除只寫 disabled 不刪 registry；restore-defaults 還原", async () => {
    temp = makeTempTenantsCopy();
    const configPath = makeTempConfig(extraCleanups);
    const app = createUiApp({ tenantsRoot: temp.tenantsRoot, registryDir, configPath, serveSpa: false });
    const createRes = await app.request("/api/roles", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        slug: "custom-reviewer",
        display_name: "自訂審查官",
        kind: "review",
        schema: "positioning.schema.json",
        skills: ["copy-editing"],
        model_binding: { provider: "custom-openai", model: "m-custom", thinking: "medium" },
      }),
    });
    expect(createRes.status).toBe(200);
    const created = await json(createRes);
    expect(created.role.display_name).toBe("自訂審查官");
    expect(created.role.model_binding?.provider).toBe("custom-openai");
    expect(created.role.model_binding?.model).toBe("m-custom");
    expect(created.role.role_meta).toBeUndefined();
    const customDir = path.join(
      temp.tenantsRoot,
      "demo-tenant",
      "overrides",
      "roles",
      "custom-reviewer",
    );
    const profileText = fs.readFileSync(path.join(customDir, "profile.yaml"), "utf8");
    expect(profileText).toContain("review_verdict.schema.json");
    expect(profileText).toContain("model_binding");
    expect(profileText).toContain("m-custom");
    expect(profileText).toContain("write_draft");
    expect(profileText).toContain("bash");
    expect(profileText).toContain("edit");
    expect(fs.existsSync(path.join(customDir, "overlay.md"))).toBe(true);

    const dup = await app.request("/api/roles", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        slug: "custom-reviewer",
        schema: "positioning.schema.json",
        model_binding: { provider: "custom-openai", model: "m-custom" },
      }),
    });
    expect(dup.status).toBe(409);

    const listWithCustom = await json(await app.request("/api/roles?tenant=demo-tenant"));
    expect(listWithCustom.roles.some((r: any) => r.ref === "custom-reviewer")).toBe(true);

    const delCustom = await app.request("/api/roles/custom-reviewer?tenant=demo-tenant", {
      method: "DELETE",
    });
    expect(delCustom.status).toBe(200);
    expect(fs.existsSync(customDir)).toBe(false);

    const builtInBase = path.join(registryDir, "roles", "copywriter", "profile.yaml");
    const baseBefore = fs.readFileSync(builtInBase, "utf8");
    const delBuiltin = await app.request("/api/roles/copywriter?tenant=demo-tenant", {
      method: "DELETE",
    });
    expect(delBuiltin.status).toBe(200);
    expect(fs.readFileSync(builtInBase, "utf8")).toBe(baseBefore);
    expect(
      fs.existsSync(
        path.join(temp.tenantsRoot, "demo-tenant", "overrides", "roles", "copywriter", "profile.override.yaml"),
      ),
    ).toBe(true);
    const hiddenList = await json(await app.request("/api/roles?tenant=demo-tenant"));
    expect(hiddenList.roles.some((r: any) => r.ref === "copywriter")).toBe(false);

    const restore = await app.request("/api/roles/restore-defaults", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant: "demo-tenant" }),
    });
    expect(restore.status).toBe(200);
    const restored = await json(restore);
    expect(restored.roles.some((r: any) => r.ref === "copywriter")).toBe(true);
    const restoredList = await json(await app.request("/api/roles?tenant=demo-tenant"));
    expect(restoredList.roles.some((r: any) => r.ref === "copywriter")).toBe(true);
  });

  it("roles metrics：無歷史回安全零值；有 usage_ledger 與審查裁決時真實彙整", async () => {
    temp = makeTempTenantsCopy();
    const app = createUiApp({ tenantsRoot: temp.tenantsRoot, registryDir, serveSpa: false });
    const zero = await app.request("/api/tenants/demo-tenant/roles/metrics");
    expect(zero.status).toBe(200);
    const zeroBody = await json(zero);
    expect(zeroBody.roles.strategist.total_count).toBe(0);
    expect(zeroBody.roles.strategist.pass_rate).toBe(0);
    expect(zeroBody.roles.strategist.top_rejection_reasons).toEqual([]);

    const tenantDir = path.join(temp.tenantsRoot, "demo-tenant");
    const db = CatalogDb.open(tenantDir);
    db.recordUsage({ role_id: "copywriter", provider: "mock", model: "m", estimated_usd: 0.1 });
    db.recordUsage({ role_id: "copywriter", provider: "mock", model: "m", estimated_usd: 0.3 });
    db.close();
    const campDir = seedCampaign(temp.tenantsRoot, "demo-tenant", "nordic-roast", "camp-metrics", {
      stages: {
        S3_COPY: {
          status: "approved",
          role: "copywriter",
          attempts: 2,
          revision_count: 1,
          input_hashes: {},
          output_hashes: {},
          output_paths: [],
          gate_history: [],
          revision_notes: [{ note: "承諾過度需修正" }],
        },
      },
    });
    fs.writeFileSync(
      path.join(campDir, "artifacts", "reviews", "S3_COPY_attempt1.json"),
      JSON.stringify({
        verdict: "REVISE",
        summary: "標題過度承諾",
        issues: [{ severity: "blocker", category: "禁用詞", message: "命中保證" }],
      }),
      "utf8",
    );
    const real = await json(await app.request("/api/tenants/demo-tenant/roles/metrics"));
    const cw = real.roles.copywriter;
    expect(cw.total_count).toBeGreaterThanOrEqual(1);
    expect(cw.pass_rate).toBeGreaterThan(0);
    expect(cw.total_cost_usd).toBeCloseTo(0.4, 5);
    expect(cw.avg_cost_usd).toBeCloseTo(0.2, 5);
    expect(cw.top_rejection_reasons[0].reason).toBe("承諾過度需修正");
    const reviewer = real.roles["reviewers/copy-auditor"];
    expect(reviewer.total_count).toBeGreaterThanOrEqual(1);
    expect(reviewer.intercept_rate).toBe(1);
    expect(reviewer.top_rejection_reasons.some((x: any) => x.reason.includes("禁用詞"))).toBe(true);
  });
});

describe("Phase 2 Target API", () => {
  let temp: ReturnType<typeof makeTempTenantsCopy> | null = null;
  let extraCleanups: Array<() => void> = [];

  afterEach(() => {
    for (const fn of extraCleanups.splice(0)) fn();
    temp?.cleanup();
    temp = null;
  });

  it("probe 使用注入 fetcher；subject/redlines 更新、註解保留與 409 樂觀鎖", async () => {
    temp = makeTempTenantsCopy();
    let probeCalls = 0;
    const app = createUiApp({
      tenantsRoot: temp.tenantsRoot,
      registryDir,
      serveSpa: false,
      siteProbeFetcher: async (url) => {
        probeCalls += 1;
        expect(url).toBe("https://probe.example/");
        return {
          status: 200,
          url,
          text: "<html><head><title>Probe 標題</title><meta name=\"description\" content=\"摘要\"></head><body><h1>主標</h1><a href=\"/about\">關於</a></body></html>",
        };
      },
    });
    const probe = await app.request("/api/targets/probe", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        url: "https://probe.example",
        maxLinks: 10,
        tenant_id: "demo-tenant",
        brand_id: "nordic-roast",
      }),
    });
    expect(probe.status).toBe(200);
    const probeBody = await json(probe);
    expect(probeCalls).toBe(1);
    expect(probeBody.ok).toBe(true);
    expect(probeBody.probe.title).toBe("Probe 標題");
    expect(probeBody.probe.internal_links).toContain("https://probe.example/about");

    const brandDir = path.join(temp.tenantsRoot, "demo-tenant", "brands", "nordic-roast");
    const cachedProbePath = path.join(brandDir, "site_probe.json");
    expect(fs.existsSync(cachedProbePath)).toBe(true);
    const cachedProbe = JSON.parse(fs.readFileSync(cachedProbePath, "utf8")) as {
      available?: boolean;
      title?: string;
      probed_at?: string;
    };
    expect(cachedProbe.available).toBe(true);
    expect(cachedProbe.title).toBe("Probe 標題");
    expect(typeof cachedProbe.probed_at).toBe("string");
    const brandPath = path.join(brandDir, "brand.yaml");
    const brandRaw = fs.readFileSync(brandPath, "utf8");
    const badSubject = await app.request("/api/brands/demo-tenant/nordic-roast/subject", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ owner_scale_goal: "10m", expected_sha256: "bad" }),
    });
    expect(badSubject.status).toBe(409);
    const subject = await app.request("/api/brands/demo-tenant/nordic-roast/subject", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        owner_scale_goal: "10m",
        mode: "url",
        base_url: "https://nordic-roast.example/subject",
        products: [{ product_id: "prod_test_new", name: "新產品" }],
        expected_sha256: sha(brandRaw),
      }),
    });
    expect(subject.status).toBe(200);
    const subjectBody = await json(subject);
    expect(subjectBody.sha256).toHaveLength(64);
    const brandAfter = fs.readFileSync(brandPath, "utf8");
    expect(brandAfter).toContain("owner_scale_goal: 10m");
    expect(brandAfter).toContain("mode: url");
    const catalog = JSON.parse(fs.readFileSync(path.join(brandDir, "products", "catalog.json"), "utf8"));
    expect(catalog.products[0].product_id).toBe("prod_test_new");
    const staleSubject = await app.request("/api/brands/demo-tenant/nordic-roast/subject", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ owner_scale_goal: "100m", expected_sha256: sha(brandRaw) }),
    });
    expect(staleSubject.status).toBe(409);

    const gatePath = path.join(brandDir, "gate-rules.yaml");
    const originalGate = "# 保留這行註解\n" + fs.readFileSync(gatePath, "utf8");
    fs.writeFileSync(gatePath, originalGate, "utf8");
    const badRedlines = await app.request("/api/brands/demo-tenant/nordic-roast/redlines", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ banned_words: ["新禁用"], expected_sha256: "nope" }),
    });
    expect(badRedlines.status).toBe(409);
    const redlines = await app.request("/api/brands/demo-tenant/nordic-roast/redlines", {
      method: "PUT",
      headers: { "Content-Type": "application/json", "If-Match": sha(originalGate) },
      body: JSON.stringify({
        banned_words: ["新禁用詞"],
        blocked_channels: ["threads"],
        tone: "專業、克制",
        public_contacts: ["contact@nordic-roast.example"],
        colors: ["#111111", "#eeeeee"],
        font_note: "主標使用無襯線",
      }),
    });
    expect(redlines.status).toBe(200);
    const gateAfter = fs.readFileSync(gatePath, "utf8");
    expect(gateAfter).toContain("# 保留這行註解");
    expect(gateAfter).toContain("新禁用詞");
    expect(gateAfter).toContain("threads");
    expect(gateAfter).toContain("專業、克制");
    const brandFinal = fs.readFileSync(brandPath, "utf8");
    expect(brandFinal).toContain("contact@nordic-roast.example");
    const tokens = JSON.parse(fs.readFileSync(path.join(brandDir, "design-tokens.json"), "utf8"));
    expect(tokens.colors).toEqual(["#111111", "#eeeeee"]);
    expect(tokens.font_note).toBe("主標使用無襯線");
  });

  it("campaign clone 複製 inputs 不改來源；active run 刪除回 409，結束後可刪除", async () => {
    temp = makeTempTenantsCopy();
    const runManager = new RunManager({ tenantsRoot: temp.tenantsRoot, registryDir });
    const app = createUiApp({
      tenantsRoot: temp.tenantsRoot,
      registryDir,
      serveSpa: false,
      runManager,
    });
    const sourceDir = seedCampaign(temp.tenantsRoot, "demo-tenant", "nordic-roast", "camp-source", {
      name: "來源",
      intel: { target_audience: "來源受眾", objections: ["怕太貴"] },
    });
    const sourceStateBefore = fs.readFileSync(path.join(sourceDir, "campaign_state.json"), "utf8");
    const sourceInputBefore = fs.readFileSync(path.join(sourceDir, "inputs", "01_human_intel.json"), "utf8");

    const clone = await app.request("/api/campaigns/demo-tenant/nordic-roast/camp-source/clone", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "複製專案", product_id: "prod_new", note: "clone note" }),
    });
    expect(clone.status).toBe(200);
    const cloneBody = await json(clone);
    expect(cloneBody.campaign_id).not.toBe("camp-source");
    expect(cloneBody.name).toBe("複製專案");
    expect(cloneBody.campaign.stages.S0_CATALOG.status).toBe("pending");
    const destDir = path.join(
      temp.tenantsRoot,
      "demo-tenant",
      "campaigns",
      "nordic-roast",
      cloneBody.campaign_id,
    );
    expect(
      fs.readFileSync(path.join(destDir, "inputs", "01_human_intel.json"), "utf8"),
    ).toBe(sourceInputBefore);
    const clonedState = JSON.parse(fs.readFileSync(path.join(destDir, "campaign_state.json"), "utf8"));
    expect(clonedState.campaign_id).toBe(cloneBody.campaign_id);
    expect(clonedState.name).toBe("複製專案");
    expect(clonedState.note).toBe("clone note");
    expect(clonedState.stages.S3_COPY.status).toBe("pending");
    expect(fs.readFileSync(path.join(sourceDir, "campaign_state.json"), "utf8")).toBe(sourceStateBefore);
    expect(fs.readFileSync(path.join(sourceDir, "inputs", "01_human_intel.json"), "utf8")).toBe(sourceInputBefore);

    const run = await runManager.startRun({
      tenantId: "demo-tenant",
      brandId: "nordic-roast",
      campaignId: "camp-source",
      action: "test-active",
      fn: ({ abortSignal }) =>
        new Promise<void>((resolve) => {
          abortSignal.addEventListener("abort", () => resolve(), { once: true });
        }),
    });
    const blockedDelete = await app.request("/api/campaigns/demo-tenant/nordic-roast/camp-source", {
      method: "DELETE",
    });
    expect(blockedDelete.status).toBe(409);
    runManager.abort(run.run_id);
    await runManager.waitForRun(run.run_id, 2000);
    const deleted = await app.request("/api/campaigns/demo-tenant/nordic-roast/camp-source", {
      method: "DELETE",
    });
    expect(deleted.status).toBe(200);
    expect(fs.existsSync(sourceDir)).toBe(false);
  });
});

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { StreamFn } from "@mariozechner/pi-agent-core";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
} from "@mariozechner/pi-ai";
import { SandboxFs } from "../core/runtime/sandbox-fs";
import { createContractTools } from "../core/runtime/contract-tool";
import { buildSystemPrompt, runIsolatedRole } from "../core/runtime/agent-factory";
import { CampaignEngine } from "../core/engine/state-machine";
import { RunManager } from "../core/runtime/run-manager";
import { runCheckerGate } from "../core/gates/checker-gate";
import { initBrand, initTenant } from "../core/tenant/workspace";
import { createUiApp } from "../ui/server";
import { CircuitBreaker } from "../core/runtime/circuit-breaker";
import { sanitizeErrorMessage } from "../core/runtime/error-sanitize";
import { createMockLLM } from "./helpers/mock-llm";
import { mockModel } from "./helpers/test-utils";

const REGISTRY_DIR = path.join(process.cwd(), "registry");
const cleanups: Array<() => void> = [];

function tempDir(prefix = "mkt-uat3-fix-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content.map((part) => part.text ?? "").join("\n");
}

function seedCatalogOnlyBrand(root: string): string {
  initTenant({ slug: "demo-tenant", tenantsRoot: root });
  initBrand({ tenant: "demo-tenant", brand: "nordic-roast", tenantsRoot: root });
  const brandDir = path.join(root, "demo-tenant", "brands", "nordic-roast");
  const catalogPath = path.join(brandDir, "products", "catalog.json");
  const catalog = JSON.parse(fs.readFileSync(catalogPath, "utf8")) as Record<string, unknown>;
  catalog.products = [
    {
      product_id: "prod_starter_box",
      name: "精品咖啡體驗盒",
      category: "咖啡體驗盒",
      description: "4 款單品咖啡豆，附風味卡與沖煮建議。",
    },
  ];
  fs.writeFileSync(catalogPath, `${JSON.stringify(catalog, null, 2)}\n`, "utf8");
  return brandDir;
}

describe("UAT-003 fix B：read_input 缺檔自癒與路徑脫敏", () => {
  it("讀不存在檔案與目錄時回傳可用檔案清單、無絕對路徑、details.ok=false", async () => {
    const dir = tempDir();
    const sandbox = new SandboxFs(dir);
    sandbox.writeText("inputs/readme.md", "hello");
    sandbox.writeText("inputs/products/selected_product.json", "{}");
    const bundle = createContractTools({
      sandbox,
      schema: { type: "object" },
      allowedDirs: ["drafts"],
    });

    const missing = await bundle.readInput.execute(
      "call-1",
      { relative_path: "inputs/missing.json" },
      undefined,
      undefined,
    );
    const missingText = textOf(missing);
    expect(missingText).toContain("READ_INPUT_ERROR");
    expect(missingText).toContain("目前可用檔案清單");
    expect(missingText).toContain("inputs/readme.md");
    expect(missingText).toContain("inputs/products/selected_product.json");
    expect(missingText).not.toContain(dir);
    expect(missingText).not.toMatch(/\/Users\/|\/tmp\/|\/var\//);
    const missingDetails = (missing as { details?: Record<string, unknown> }).details;
    expect(missingDetails?.ok).toBe(false);
    expect(missingDetails?.error).toBeTruthy();
    expect(Array.isArray(missingDetails?.available_files)).toBe(true);
    expect(missingDetails?.available_files).toContain("inputs/readme.md");

    const directory = await bundle.readInput.execute(
      "call-2",
      { relative_path: "inputs" },
      undefined,
      undefined,
    );
    const dirText = textOf(directory);
    expect(dirText).toContain("READ_INPUT_ERROR");
    expect(dirText).toContain("目前可用檔案清單");
    expect(dirText).not.toContain(dir);
    expect((directory as { details?: Record<string, unknown> }).details?.ok).toBe(false);
  });

  it("runIsolatedRole 的 read_input 失敗事件 toolOk=false 且 toolSummary 不含絕對路徑", async () => {
    const dir = tempDir();
    const sandbox = new SandboxFs(dir);
    sandbox.writeText("inputs/readme.md", "hello");
    const bundle = createContractTools({
      sandbox,
      schema: { type: "object" },
      allowedDirs: ["drafts"],
    });
    let callCount = 0;
    const streamFn: StreamFn = (_model, context) => {
      callCount += 1;
      const hasToolResult = context.messages.some((message) => message.role === "toolResult");
      const message: AssistantMessage = {
        role: "assistant",
        content: hasToolResult
          ? []
          : [
              {
                type: "toolCall",
                id: "call-1",
                name: "read_input",
                arguments: { relative_path: "inputs/missing.json" },
              },
            ],
        api: "faux",
        provider: "mock",
        model: "mock-model",
        usage: {
          input: 100,
          output: 20,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 120,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: hasToolResult ? "stop" : "toolUse",
        timestamp: Date.now(),
      };
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "done", reason: message.stopReason === "toolUse" ? "toolUse" : "stop", message });
      stream.end(message);
      return stream;
    };
    const events: Array<Record<string, unknown>> = [];
    await runIsolatedRole({
      roleId: "test-role",
      model: mockModel(),
      tools: bundle.tools,
      userPrompt: "測試 read_input 失敗事件",
      brandNonNegotiables: "品牌規則",
      roleOverlay: "角色規則",
      externalSkillMethodology: "方法論",
      streamFn,
      breakerConfig: { maxTurns: 4, maxTokens: 100000, maxCostUsd: 100 },
      contractState: bundle.state,
      onEvent: (event) => events.push(event as unknown as Record<string, unknown>),
    });
    expect(callCount).toBeGreaterThanOrEqual(2);
    const toolEnd = events.find(
      (event) => event.type === "tool_end" && event.toolName === "read_input",
    );
    expect(toolEnd).toBeTruthy();
    expect(toolEnd?.toolOk).toBe(false);
    const summary = String(toolEnd?.toolSummary ?? "");
    expect(summary).toContain("READ_INPUT_ERROR");
    expect(summary).not.toContain(dir);
    expect(summary).not.toMatch(/\/Users\/|\/tmp\/|\/var\//);
  });
});

describe("UAT-003 fix A/B：site_probe 快照與 prompt 檔案清單", () => {
  it("createCampaign 會快照品牌 site_probe.json；無探針或 URL 不符時寫入 available:false 降級", async () => {
    const root = tempDir();
    const brandDir = seedCatalogOnlyBrand(root);
    fs.writeFileSync(
      path.join(brandDir, "site_probe.json"),
      `${JSON.stringify(
        {
          available: true,
          ok: true,
          url: "https://nordic-roast.example/",
          title: "Nordic Probe",
          probed_at: "2026-12-23T00:00:00.000Z",
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    const engine = new CampaignEngine({
      tenantsRoot: root,
      registryDir: REGISTRY_DIR,
      recordToCatalog: false,
    });
    const created = await engine.createCampaign({
      tenantId: "demo-tenant",
      brandId: "nordic-roast",
      mode: "pro",
      url: "https://nordic-roast.example/box",
      productId: "prod_starter_box",
      campaignId: "camp-site-probe",
    });
    const snapshotPath = path.join(created.campaignDir, "inputs", "site_probe.json");
    expect(fs.existsSync(snapshotPath)).toBe(true);
    const snapshot = JSON.parse(fs.readFileSync(snapshotPath, "utf8")) as {
      available?: boolean;
      title?: string;
    };
    expect(snapshot.available).toBe(true);
    expect(snapshot.title).toBe("Nordic Probe");
    expect(
      created.state.inputs_snapshot.some((entry) => entry.snapshot_path === "inputs/site_probe.json"),
    ).toBe(true);

    const fallback = await engine.createCampaign({
      tenantId: "demo-tenant",
      brandId: "nordic-roast",
      mode: "pro",
      url: "https://other-site.example/",
      productId: "prod_starter_box",
      campaignId: "camp-site-probe-fallback",
    });
    const fallbackProbe = JSON.parse(
      fs.readFileSync(path.join(fallback.campaignDir, "inputs", "site_probe.json"), "utf8"),
    ) as { available?: boolean; url?: string; reason?: string };
    expect(fallbackProbe.available).toBe(false);
    expect(fallbackProbe.url).toBe("https://other-site.example/");
    expect(fallbackProbe.reason).toContain("待確認");
  });

  it("createCampaign 優先採用 opts.siteProbe", async () => {
    const root = tempDir();
    seedCatalogOnlyBrand(root);
    const engine = new CampaignEngine({
      tenantsRoot: root,
      registryDir: REGISTRY_DIR,
      recordToCatalog: false,
    });
    const created = await engine.createCampaign({
      tenantId: "demo-tenant",
      brandId: "nordic-roast",
      mode: "pro",
      url: "https://nordic-roast.example/",
      productId: "prod_starter_box",
      campaignId: "camp-site-probe-injected",
      siteProbe: {
        available: true,
        ok: true,
        url: "https://nordic-roast.example/",
        title: "Injected Probe",
        probed_at: "2026-12-23T00:00:00.000Z",
      },
    });
    const snapshot = JSON.parse(
      fs.readFileSync(path.join(created.campaignDir, "inputs", "site_probe.json"), "utf8"),
    ) as { title?: string };
    expect(snapshot.title).toBe("Injected Probe");
  });

  it("S0 prompt 明確列出實際 inputs 檔案清單（含 site_probe 與 selected_product）", async () => {
    const root = tempDir();
    seedCatalogOnlyBrand(root);
    const mock = createMockLLM();
    const engine = new CampaignEngine({
      tenantsRoot: root,
      registryDir: REGISTRY_DIR,
      model: mockModel(),
      streamFn: mock.streamFn,
      recordToCatalog: false,
    });
    await engine.createCampaign({
      tenantId: "demo-tenant",
      brandId: "nordic-roast",
      mode: "pro",
      url: "https://nordic-roast.example/",
      productId: "prod_starter_box",
      campaignId: "camp-prompt-list",
    });
    await engine.resumeCampaign("demo-tenant", "nordic-roast", "camp-prompt-list");
    const prompt = mock.calls[0]?.userPrompt ?? "";
    expect(prompt).toContain("inputs/site_probe.json");
    expect(prompt).toContain("inputs/products/selected_product.json");
    expect(prompt).toContain("inputs/products/catalog.json");
    expect(prompt).toContain("僅可讀取上方列出的實際存在檔案路徑");
    expect(prompt).toContain("嚴禁猜測未列出的檔名");
  });

  it("POST /api/campaigns/launch 會自動取得後端 probe 並寫入品牌快取與 campaign 快照", async () => {
    const root = tempDir();
    const brandDir = seedCatalogOnlyBrand(root);
    const engine = new CampaignEngine({
      tenantsRoot: root,
      registryDir: REGISTRY_DIR,
      recordToCatalog: false,
    });
    const runManager = new RunManager({
      tenantsRoot: root,
      registryDir: REGISTRY_DIR,
      engineFactory: () =>
        ({
          resumeCampaign: async () => ({}),
        }) as unknown as CampaignEngine,
    });
    let probeCalls = 0;
    const app = createUiApp({
      tenantsRoot: root,
      registryDir: REGISTRY_DIR,
      engine,
      runManager,
      serveSpa: false,
      siteProbeFetcher: async (url) => {
        probeCalls += 1;
        expect(url).toBe("https://nordic-roast.example/");
        return {
          status: 200,
          url,
          text: "<html><head><title>Auto Probe</title></head><body><h1>主標</h1><a href=\"/about\">關於</a></body></html>",
        };
      },
    });
    const res = await app.request("/api/campaigns/launch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenantId: "demo-tenant",
        brandId: "nordic-roast",
        mode: "pro",
        url: "https://nordic-roast.example/",
        productId: "prod_starter_box",
        campaignId: "camp-auto-probe",
      }),
    });
    expect(res.status).toBe(202);
    expect(probeCalls).toBe(1);
    const brandProbe = JSON.parse(
      fs.readFileSync(path.join(brandDir, "site_probe.json"), "utf8"),
    ) as { available?: boolean; title?: string };
    expect(brandProbe.available).toBe(true);
    expect(brandProbe.title).toBe("Auto Probe");
    const campaignProbe = JSON.parse(
      fs.readFileSync(
        path.join(root, "demo-tenant", "campaigns", "nordic-roast", "camp-auto-probe", "inputs", "site_probe.json"),
        "utf8",
      ),
    ) as { available?: boolean; title?: string };
    expect(campaignProbe.available).toBe(true);
    expect(campaignProbe.title).toBe("Auto Probe");
  });
});


describe("UAT-004 fix A/C：篇幅紀律、預設預算與路徑脫敏", () => {
  it("sanitizeErrorMessage 只遮罩作業系統絕對路徑，不誤傷網站相對路徑與 URL", () => {
    const masked = sanitizeErrorMessage(
      "錯誤：/Users/demo/project/file.md 與 /tmp/test/a.json 與 /private/var/demo/x 與 C:\\Users\\demo\\x.txt",
    );
    expect(masked).toContain("本機路徑已隱藏");
    expect(masked).not.toContain("/Users/demo/project/file.md");
    expect(masked).not.toContain("/tmp/test/a.json");
    expect(masked).not.toContain("/private/var/demo/x");
    expect(masked).not.toContain("C:\\Users\\demo\\x.txt");

    const safe = sanitizeErrorMessage(
      "主 CTA 為 /register 與 /pricing，詳見 https://nordic-roast.example/pricing",
    );
    expect(safe).not.toContain("本機路徑已隱藏");
    expect(safe).toContain("/register");
    expect(safe).toContain("/pricing");
    expect(safe).toContain("https://nordic-roast.example/pricing");
  });

  it("Layer 1 與 buildStageUserPrompt 都包含草稿篇幅紀律與修訂回合指引", () => {
    const systemPrompt = buildSystemPrompt({
      brandNonNegotiables: "品牌規則",
      roleOverlay: "角色規則",
      externalSkillMethodology: "方法論",
    });
    expect(systemPrompt).toContain("1,500–3,000 中文字");
    expect(systemPrompt).toContain("4,000 中文字");
    expect(systemPrompt).toContain("審查退回修訂");
    expect(systemPrompt).toContain("不得重寫成萬字長篇");

    const dir = tempDir();
    const sandbox = new SandboxFs(dir);
    sandbox.writeText("inputs/product-marketing.md", "# 品牌");
    const engine = new CampaignEngine({
      tenantsRoot: dir,
      registryDir: REGISTRY_DIR,
      recordToCatalog: false,
    });
    const prompt = (
      engine as unknown as {
        buildStageUserPrompt: (
          stageDef: Record<string, unknown>,
          state: Record<string, unknown>,
          sources: Record<string, unknown>,
          brand: Record<string, unknown>,
          notes: Array<{ source: string; note: string }>,
          sandbox: SandboxFs,
        ) => string;
      }
    ).buildStageUserPrompt(
      {
        id: "S1A_PM_MACRO",
        role: "pm-macro",
        name: "市場方向與戰場邊界",
        schema: "macro_market.schema.json",
        pointer_fields: ["report_path"],
        instructions: "完成市場方向",
      },
      {
        campaign_id: "camp-demo",
        tenant_id: "demo-tenant",
        brand_id: "nordic-roast",
        mode: "pro",
        pipeline_id: "full-launch",
        url: "https://nordic-roast.example/",
        stages: {},
        inputs_snapshot: [],
        seed_contracts: [],
      },
      { byName: {} },
      { brand_id: "nordic-roast", name: "Nordic Roast", display_name: "Nordic Roast" },
      [{ source: "checker", note: "補齊 proof_chain 的證據來源" }],
      sandbox,
    );
    expect(prompt).toContain("1,500–3,000 中文字");
    expect(prompt).toContain("4,000 中文字");
    expect(prompt).toContain("目前為審查修訂回合");
    expect(prompt).toContain("submit_contract");
  });

  it("CircuitBreaker 預設 maxTokens 為 150000", () => {
    const breaker = new CircuitBreaker();
    expect(breaker.maxTokens).toBe(150000);
  });

  it("runCheckerGate userPrompt 注入沙箱實際檔案清單與禁猜檔名規則", async () => {
    const dir = tempDir();
    const sandbox = new SandboxFs(dir);
    sandbox.writeText("inputs/product-marketing.md", "# 品牌說明");
    sandbox.writeText("drafts/03_campaign_plan.md", "# 作戰企劃");
    let capturedPrompt = "";
    const streamFn: StreamFn = (_model, context) => {
      const userMsg = context.messages.find((m) => m.role === "user");
      if (userMsg && typeof userMsg.content === "string") {
        capturedPrompt = userMsg.content;
      } else if (userMsg && Array.isArray(userMsg.content)) {
        capturedPrompt = userMsg.content
          .map((part) => ("text" in part && typeof part.text === "string" ? part.text : ""))
          .join("\n");
      }
      const hasToolResult = context.messages.some((message) => message.role === "toolResult");
      const msg: AssistantMessage = {
        role: "assistant",
        content: hasToolResult
          ? []
          : [
              {
                type: "toolCall",
                id: "call_checker_1",
                name: "submit_contract",
                arguments: {
                  verdict: "PASS",
                  summary: "審查通過",
                  issues: [],
                },
              },
            ],
        api: "faux",
        provider: "mock",
        model: "mock-model",
        usage: {
          input: 10,
          output: 10,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 20,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: hasToolResult ? "stop" : "toolUse",
        timestamp: Date.now(),
      };
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "done", reason: hasToolResult ? "stop" : "toolUse", message: msg });
      stream.end(msg);
      return stream;
    };
    const schema = JSON.parse(
      fs.readFileSync(path.join(REGISTRY_DIR, "schemas", "review_verdict.schema.json"), "utf8"),
    ) as Record<string, unknown>;
    await runCheckerGate({
      sandbox,
      roleId: "reviewers/strategy-auditor",
      stageId: "S2_STRATEGY",
      roleOverlay: "審查角色規則",
      skillMethodology: "方法論",
      brandNonNegotiables: "品牌規則",
      model: mockModel(),
      schema,
      upstreamContracts: {},
      currentContract: { report_path: "drafts/03_campaign_plan.md" },
      drafts: [{ path: "drafts/03_campaign_plan.md", content: "# 作戰企劃" }],
      streamFn,
      breakerConfig: { maxTurns: 3, maxTokens: 150000, maxCostUsd: 10 },
    });
    expect(capturedPrompt).toContain("## 沙箱實際存在檔案");
    expect(capturedPrompt).toContain("- inputs/product-marketing.md");
    expect(capturedPrompt).toContain("- drafts/03_campaign_plan.md");
    expect(capturedPrompt).toContain("嚴禁猜測未列出的檔名");
  });
});

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { StreamFn } from "@mariozechner/pi-agent-core";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type ToolCall,
} from "@mariozechner/pi-ai";
import {
  resolveComicPanelPrompt,
  resolveImagePrompt,
  runVisualProduction,
  type VisualQaContract,
} from "../core/engine/visual-production";
import { runCheckerGate } from "../core/gates/checker-gate";
import { CampaignEngine } from "../core/engine/state-machine";
import { TraceLogger } from "../core/engine/trace-logger";
import { CatalogDb } from "../core/db/catalog-db";
import { parseImageDimensions } from "../core/db/asset-indexer";
import { MockImageAdapter, generateMockPng } from "../adapters/image/image-mock";
import { NanoBananaImageAdapter } from "../adapters/image/image-nanobanana";
import {
  PlaywrightLayoutRenderer,
  type LayoutRenderer,
  type LayoutRenderInput,
  type LayoutRenderResult,
} from "../adapters/layout/layout-playwright";
import type { RenderAdapter, RenderRequest, RenderResult } from "../adapters/base";
import { createMockLLM } from "./helpers/mock-llm";
import { makeTempTenantsCopy, mockModel, repoRoot } from "./helpers/test-utils";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

const registryDir = path.join(repoRoot(), "registry");
const designTokens = JSON.parse(
  fs.readFileSync(
    path.join(repoRoot(), "examples", "demo-tenant", "brands", "nordic-roast", "design-tokens.json"),
    "utf8",
  ),
) as Record<string, unknown>;

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function setupCampaignDir(): { root: string; campaignDir: string } {
  const root = tempDir("visual-production-test-");
  const campaignDir = path.join(root, "campaigns", "nordic-roast", "camp-test");
  fs.mkdirSync(path.join(campaignDir, "artifacts"), { recursive: true });
  fs.mkdirSync(path.join(campaignDir, "drafts"), { recursive: true });
  return { root, campaignDir };
}

class SpyImageAdapter extends MockImageAdapter {
  readonly requests: RenderRequest[] = [];
  async execute(req: RenderRequest): Promise<RenderResult> {
    this.requests.push(req);
    return super.execute(req);
  }
}

function makeAssistantMessage(content: ToolCall[]): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: "faux",
    provider: "mock",
    model: "mock-model",
    usage: {
      input: 1000,
      output: 200,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 1200,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "toolUse",
    timestamp: Date.now(),
  };
}

function streamWithToolCalls(toolCalls: ToolCall[]) {
  const message = makeAssistantMessage(toolCalls);
  const stream = createAssistantMessageEventStream();
  stream.push({ type: "done", reason: "toolUse", message });
  stream.end(message);
  return stream;
}

interface VlmCaptureCall {
  briefId: string;
  label: string;
  images: Array<{ mimeType: string; data: string }>;
  toolNames: string[];
  systemPrompt: string;
}

function createVisualVlmMock(
  responseFor: (briefId: string, label: string) => Partial<VisualQaContract>,
): { streamFn: StreamFn; calls: VlmCaptureCall[] } {
  const calls: VlmCaptureCall[] = [];
  const streamFn: StreamFn = (_model, context) => {
    const last = context.messages[context.messages.length - 1] as any;
    let text = "";
    let images: Array<{ mimeType: string; data: string }> = [];
    if (typeof last?.content === "string") {
      text = last.content;
    } else if (Array.isArray(last?.content)) {
      text = last.content
        .filter((part: any) => part?.type === "text")
        .map((part: any) => part.text)
        .join("\n");
      images = last.content
        .filter((part: any) => part?.type === "image")
        .map((part: any) => ({ mimeType: String(part.mimeType), data: String(part.data) }));
    }
    const match = text.match(/\[CHECKER_GATE\] 階段：VISUAL_QA:([^:\n]+):([^\n]+)/);
    const briefId = match?.[1] ?? "";
    const label = match?.[2] ?? "";
    calls.push({
      briefId,
      label,
      images,
      toolNames: (context.tools ?? []).map((tool: any) => tool.name),
      systemPrompt: context.systemPrompt ?? "",
    });
    const qa: VisualQaContract = {
      verdict: "PASS",
      score: 90,
      summary: "視覺品檢通過",
      text_artifact_detected: false,
      contrast_ok: true,
      subject_occluded: false,
      vlm_tags: ["chinese_text_ok", "contrast_ok"],
      issues: [],
      ...responseFor(briefId, label),
    };
    const message = makeAssistantMessage([
      {
        type: "toolCall",
        id: `qa-${calls.length}`,
        name: "submit_contract",
        arguments: qa as unknown as Record<string, unknown>,
      },
    ]);
    const stream = createAssistantMessageEventStream();
    stream.push({ type: "done", reason: "toolUse", message });
    stream.end(message);
    return stream;
  };
  return { streamFn, calls };
}

function baseBriefItem(overrides: Record<string, unknown>): Record<string, any> {
  return {
    brief_id: "brief_main",
    source_copy_ref: "copy_threads_01.md",
    asset_type: "poster",
    render_strategy: "hybrid_bg_plus_layout",
    aspect_ratio: "4:5",
    dimensions: { width: 1080, height: 1350 },
    layout_grammar: {
      family: "full_bleed_scrim",
      alignment: "left",
      surface_style: "dark_glass",
      accent_variant: "primary",
      badge_position: "top_left",
    },
    visual_concept: {
      subject: "北歐烘焙咖啡體驗盒",
      mood: "冷靜專業",
      color_palette: ["#090a0e", "#52f0be"],
      negative_constraints: ["不可出現亂碼"],
      safe_zone_top_pct: 8,
      safe_zone_bottom_pct: 12,
    },
    typography_overlay: {
      enabled: true,
      headline: "把不同產區的風味帶回家。",
      subheadline: "每盒 4 款 20g 單品咖啡豆，附風味卡與沖煮建議。",
      cta_badge: "查看體驗盒",
      show_logo: true,
    },
    selling_axis: "pain_anxiety",
    ...overrides,
  };
}

describe("三層視覺分流 visual-production", () => {
  it("分流 1：blog_illustration 繞過 Playwright，僅呼叫 ImageAdapter + VLM", async () => {
    const { root, campaignDir } = setupCampaignDir();
    const spyImage = new SpyImageAdapter();
    let layoutCalls = 0;
    const layoutRenderer: LayoutRenderer = {
      async render(): Promise<LayoutRenderResult> {
        layoutCalls += 1;
        throw new Error("分流 1 不應呼叫 Playwright");
      },
    };
    const vlm = createVisualVlmMock(() => ({}));
    const brief = {
      report_path: "drafts/05_art_brief.md",
      brief_items: [
        baseBriefItem({
          brief_id: "brief_blog",
          asset_type: "blog_illustration",
          render_strategy: "hybrid_bg_plus_layout",
        }),
      ],
    };
    const { manifest } = await runVisualProduction({
      tenantId: "demo-tenant",
      brandId: "nordic-roast",
      campaignId: "camp-visual",
      campaignDir,
      tenantDir: root,
      brief,
      designTokens,
      imageAdapter: spyImage,
      layoutRenderer,
      model: mockModel(),
      streamFn: vlm.streamFn,
      brandNonNegotiables: "品牌規則",
      registryDir,
      recordToCatalog: false,
    });
    expect(layoutCalls).toBe(0);
    expect(spyImage.requests).toHaveLength(1);
    expect(vlm.calls).toHaveLength(1);
    expect(vlm.calls[0]?.images).toHaveLength(1);
    expect(vlm.calls[0]?.images[0]?.mimeType).toBe("image/png");
    expect(vlm.calls[0]?.images[0]?.data.length).toBeGreaterThan(100);
    expect(vlm.calls[0]?.toolNames).toEqual(expect.arrayContaining(["submit_contract"]));
    expect(vlm.calls[0]?.toolNames).not.toContain("write_draft");
    expect(vlm.calls[0]?.toolNames).not.toContain("read_input");
    expect(manifest.items[0]?.final_strategy).toBe("direct_image");
    expect(manifest.items[0]?.fallback_triggered).toBe(false);
    const finalAbs = path.join(campaignDir, manifest.items[0]!.final_path);
    expect(fs.existsSync(finalAbs)).toBe(true);
    expect(parseImageDimensions(fs.readFileSync(finalAbs))).toEqual({ width: 1080, height: 1350 });
  }, 30000);

  it(
    "分流 2：hybrid_bg_plus_layout 注入無字＋留白約束 → Playwright 疊字 → VLM 收到真實 image 附件",
    async () => {
      const { root, campaignDir } = setupCampaignDir();
      const spyImage = new SpyImageAdapter();
      let layoutCalls = 0;
      const realRenderer = new PlaywrightLayoutRenderer();
      const layoutRenderer: LayoutRenderer = {
        async render(input: LayoutRenderInput): Promise<LayoutRenderResult> {
          layoutCalls += 1;
          return realRenderer.render(input);
        },
      };
      const vlm = createVisualVlmMock(() => ({}));
      const brief = {
        report_path: "drafts/05_art_brief.md",
        brief_items: [baseBriefItem({ brief_id: "brief_hybrid" })],
      };
      const { manifest } = await runVisualProduction({
        tenantId: "demo-tenant",
        brandId: "nordic-roast",
        campaignId: "camp-visual",
        campaignDir,
        tenantDir: root,
        brief,
        designTokens,
        imageAdapter: spyImage,
        layoutRenderer,
        model: mockModel(),
        streamFn: vlm.streamFn,
        brandNonNegotiables: "品牌規則",
        registryDir,
        recordToCatalog: false,
      });
      expect(layoutCalls).toBe(1);
      expect(spyImage.requests).toHaveLength(1);
      expect(spyImage.requests[0]?.prompt).toContain("全幅僅有純視覺攝影畫面");
      expect(spyImage.requests[0]?.prompt).toContain("留白安全區");
      expect(manifest.items[0]?.initial_strategy).toBe("hybrid_bg_plus_layout");
      expect(manifest.items[0]?.final_strategy).toBe("hybrid_bg_plus_layout");
      expect(manifest.items[0]?.generator_adapter).toContain("layout-playwright");
      expect(manifest.items[0]?.background_path).toBeTruthy();
      expect(manifest.items[0]?.final_path).toBeTruthy();
      const bgAbs = path.join(campaignDir, manifest.items[0]!.background_path!);
      const finalAbs = path.join(campaignDir, manifest.items[0]!.final_path);
      expect(fs.existsSync(bgAbs)).toBe(true);
      expect(fs.existsSync(finalAbs)).toBe(true);
      expect(parseImageDimensions(fs.readFileSync(finalAbs))).toEqual({ width: 1080, height: 1350 });

      expect(vlm.calls).toHaveLength(1);
      const attachment = vlm.calls[0]!.images[0];
      expect(attachment).toBeDefined();
      const attachedBuf = Buffer.from(attachment!.data, "base64");
      expect([...attachedBuf.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
      expect(attachment!.data).toBe(fs.readFileSync(finalAbs).toString("base64"));
      expect(vlm.calls[0]!.toolNames).not.toContain("write_draft");

      const trace = new TraceLogger(path.join(campaignDir, "trace.jsonl")).readAll();
      expect(trace.some((entry) => entry.role_id === "image-adapter")).toBe(true);
      expect(trace.some((entry) => entry.role_id === "layout-playwright")).toBe(true);
      expect(trace.some((entry) => entry.role_id === "reviewers/vlm-visual-qa")).toBe(true);
    },
    30000,
  );

  it(
    "分流 3：ai_native_poster 連續 2 次 text_artifact_detected 自動降級 hybrid 並記錄 fallback",
    async () => {
      const { root, campaignDir } = setupCampaignDir();
      const spyImage = new SpyImageAdapter();
      const layoutRenderer = new PlaywrightLayoutRenderer();
      let layoutCalls = 0;
      const countingLayout: LayoutRenderer = {
        async render(input: LayoutRenderInput): Promise<LayoutRenderResult> {
          layoutCalls += 1;
          return layoutRenderer.render(input);
        },
      };
      const vlm = createVisualVlmMock((_briefId, label) => {
        if (label.startsWith("ai_native_attempt")) {
          return {
            verdict: "FAIL",
            score: 20,
            summary: "偵測到 AI 生成亂碼文字",
            text_artifact_detected: true,
            vlm_tags: ["text_artifact_detected"],
            issues: [{ severity: "blocker", message: "文字出現亂碼" }],
          };
        }
        return { verdict: "PASS", score: 88, text_artifact_detected: false };
      });
      const brief = {
        report_path: "drafts/05_art_brief.md",
        brief_items: [
          baseBriefItem({
            brief_id: "brief_poster",
            render_strategy: "ai_native_poster",
          }),
        ],
      };
      const { manifest } = await runVisualProduction({
        tenantId: "demo-tenant",
        brandId: "nordic-roast",
        campaignId: "camp-visual",
        campaignDir,
        tenantDir: root,
        brief,
        designTokens,
        imageAdapter: spyImage,
        layoutRenderer: countingLayout,
        model: mockModel(),
        streamFn: vlm.streamFn,
        brandNonNegotiables: "品牌規則",
        registryDir,
        recordToCatalog: false,
      });
      expect(vlm.calls).toHaveLength(3);
      expect(vlm.calls[0]?.label).toBe("ai_native_attempt_1");
      expect(vlm.calls[1]?.label).toBe("ai_native_attempt_2");
      expect(vlm.calls[2]?.label).toContain("hybrid_qa");
      for (const call of vlm.calls) {
        expect(call.images).toHaveLength(1);
        expect(call.toolNames).not.toContain("write_draft");
      }
      expect(layoutCalls).toBe(1);
      expect(spyImage.requests).toHaveLength(3);
      const item = manifest.items[0]!;
      expect(item.initial_strategy).toBe("ai_native_poster");
      expect(item.final_strategy).toBe("hybrid_bg_plus_layout");
      expect(item.fallback_triggered).toBe(true);
      expect(item.fallback_reason).toContain("text_artifact_detected");
      expect(item.attempts).toBe(3);
      expect(item.vlm_verdict).toBe("PASS");
      expect(item.generator_adapter).toContain("layout-playwright");
      expect(item.media_units).toBe(3);
      expect(fs.existsSync(path.join(campaignDir, item.final_path))).toBe(true);
      expect(fs.existsSync(path.join(campaignDir, item.background_path!))).toBe(true);

      const trace = new TraceLogger(path.join(campaignDir, "trace.jsonl")).readAll();
      expect(trace.filter((entry) => entry.role_id === "image-adapter")).toHaveLength(3);
      expect(trace.filter((entry) => entry.role_id === "layout-playwright")).toHaveLength(1);
      expect(trace.filter((entry) => entry.role_id === "reviewers/vlm-visual-qa")).toHaveLength(3);
      const fallbackTrace = trace.find(
        (entry) => entry.role_id === "visual-production" && entry.status === "fallback_triggered",
      );
      expect(fallbackTrace).toBeDefined();
      expect(fallbackTrace?.fallback_triggered).toBe(true);
      expect(String(fallbackTrace?.fallback_reason)).toContain("text_artifact_detected");
      expect(fallbackTrace?.initial_strategy).toBe("ai_native_poster");
      expect(fallbackTrace?.final_strategy).toBe("hybrid_bg_plus_layout");
    },
    30000,
  );
});

describe("image-nanobanana adapter", () => {
  const originalModel = process.env.GEMINI_IMAGE_MODEL;
  afterEach(() => {
    if (originalModel === undefined) delete process.env.GEMINI_IMAGE_MODEL;
    else process.env.GEMINI_IMAGE_MODEL = originalModel;
  });

  it("未設定 GEMINI_IMAGE_MODEL 時報錯（禁止寫死模型 ID）", async () => {
    delete process.env.GEMINI_IMAGE_MODEL;
    const adapter = new NanoBananaImageAdapter({
      apiKey: "test-key",
      fetcher: async () => ({ status: 200, json: async () => ({}) }),
    });
    await expect(
      adapter.execute({
        prompt: "test",
        width: 512,
        height: 512,
        outputDir: tempDir("nano-test-"),
        outputFileName: "out.png",
      }),
    ).rejects.toThrow(/GEMINI_IMAGE_MODEL/);
  });

  it("HTTP 429 指數退避重試成功，並解析 inlineData 寫檔回傳 mediaUnits: 1", async () => {
    const outDir = tempDir("nano-retry-");
    const png = generateMockPng(320, 240);
    const pngBase64 = png.toString("base64");
    let callCount = 0;
    const sleeps: number[] = [];
    const adapter = new NanoBananaImageAdapter({
      apiKey: "test-key",
      model: "test-gemini-image-model",
      maxRetries: 3,
      baseDelayMs: 10,
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
      fetcher: async () => {
        callCount += 1;
        if (callCount === 1) {
          return { status: 429, json: async () => ({ error: "rate limit" }) };
        }
        return {
          status: 200,
          json: async () => ({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      inlineData: {
                        mimeType: "image/png",
                        data: pngBase64,
                      },
                    },
                  ],
                },
              },
            ],
          }),
        };
      },
    });
    const result = await adapter.execute({
      prompt: "測試圖片",
      width: 320,
      height: 240,
      outputDir: outDir,
      outputFileName: "retry.png",
    });
    expect(callCount).toBe(2);
    expect(sleeps).toEqual([10]);
    expect(result.mediaUnits).toBe(1);
    expect(result.adapter).toBe("image-nanobanana");
    expect(result.metadata?.retries).toBe(1);
    const outPath = path.join(outDir, "retry.png");
    expect(fs.existsSync(outPath)).toBe(true);
    expect(fs.readFileSync(outPath).equals(png)).toBe(true);
  });

  it("正常回應直接解析 inlineData，不重試且回傳 mediaUnits: 1", async () => {
    const outDir = tempDir("nano-ok-");
    const png = generateMockPng(200, 300);
    let callCount = 0;
    const adapter = new NanoBananaImageAdapter({
      apiKey: "test-key",
      credentialNamespace: "TENANT_DEMO",
      model: "test-gemini-image-model",
      sleepFn: async () => {
        throw new Error("不應呼叫 sleep");
      },
      fetcher: async () => {
        callCount += 1;
        return {
          status: 200,
          json: async () => ({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      inlineData: {
                        mimeType: "image/png",
                        data: png.toString("base64"),
                      },
                    },
                  ],
                },
              },
            ],
          }),
        };
      },
    });
    const result = await adapter.execute({
      prompt: "正常生成",
      width: 200,
      height: 300,
      outputDir: outDir,
      outputFileName: "ok.png",
    });
    expect(callCount).toBe(1);
    expect(result.mediaUnits).toBe(1);
    expect(result.estimatedCostUsd).toBeGreaterThan(0);
    const buffer = fs.readFileSync(path.join(outDir, "ok.png"));
    expect(parseImageDimensions(buffer)).toEqual({ width: 200, height: 300 });
  });
});

describe("M2 E2E：S3 approved → S4 → S5 → S6 與 stale", () => {
  it(
    "S4（art-director + brief-auditor）→ S5 visual-production + vlm-visual-qa → S6 vault；S4 revise 使 S5/S6 stale",
    async () => {
      const temp = makeTempTenantsCopy();
      cleanups.push(temp.cleanup);
      const m1Mock = createMockLLM({ s3CopyRevisions: 1 });
      const engine1 = new CampaignEngine({
        tenantsRoot: temp.tenantsRoot,
        registryDir,
        model: mockModel(),
        streamFn: m1Mock.streamFn,
      });
      await engine1.createCampaign({
        tenantId: "demo-tenant",
        brandId: "nordic-roast",
        mode: "pro",
        campaignId: "camp-e2e",
      });
      await engine1.resumeCampaign("demo-tenant", "nordic-roast", "camp-e2e");
      await engine1.approveStage("demo-tenant", "nordic-roast", "camp-e2e", "S0_CATALOG");
      await engine1.resumeCampaign("demo-tenant", "nordic-roast", "camp-e2e");
      await engine1.approveStage("demo-tenant", "nordic-roast", "camp-e2e", "S1B_PM_PRODUCT");
      await engine1.resumeCampaign("demo-tenant", "nordic-roast", "camp-e2e");
      await engine1.approveStage("demo-tenant", "nordic-roast", "camp-e2e", "S2_STRATEGY");
      await engine1.resumeCampaign("demo-tenant", "nordic-roast", "camp-e2e");
      await engine1.approveStage("demo-tenant", "nordic-roast", "camp-e2e", "S3_COPY");
      const campaignDir = path.join(
        temp.tenantsRoot,
        "demo-tenant",
        "campaigns",
        "nordic-roast",
        "camp-e2e",
      );

      const captures: Array<{
        kind: string;
        toolNames: string[];
        images: number;
      }> = [];
      const m2ArtBrief = {
        report_path: "drafts/05_art_brief.md",
        brief_items: [baseBriefItem({ brief_id: "brief_e2e" })],
      };
      const m2StreamFn: StreamFn = (_model, context) => {
        const userMessages = context.messages.filter((message: any) => message.role === "user");
        const last = userMessages[userMessages.length - 1] as any;
        let text = "";
        let images = 0;
        if (typeof last?.content === "string") {
          text = last.content;
        } else if (Array.isArray(last?.content)) {
          text = last.content
            .filter((part: any) => part?.type === "text")
            .map((part: any) => part.text)
            .join("\n");
          images = last.content.filter((part: any) => part?.type === "image").length;
        }
        const toolNames = (context.tools ?? []).map((tool: any) => tool.name);
        if (text.includes("[CHECKER_GATE] 階段：S4_CREATIVE")) {
          captures.push({ kind: "brief-auditor", toolNames, images });
          return streamWithToolCalls([
            {
              type: "toolCall",
              id: "brief-review-1",
              name: "submit_contract",
              arguments: {
                verdict: "PASS",
                summary: "Art Brief 與定位及文案一致。",
                issues: [{ severity: "info", message: "安全區配置合理。" }],
              },
            },
          ]);
        }
        if (text.includes("[CHECKER_GATE] 階段：VISUAL_QA:")) {
          captures.push({ kind: "vlm-visual-qa", toolNames, images });
          const qa: VisualQaContract = {
            verdict: "PASS",
            score: 92,
            summary: "視覺品檢通過",
            text_artifact_detected: false,
            contrast_ok: true,
            subject_occluded: false,
            vlm_tags: ["chinese_text_ok", "contrast_ok"],
            issues: [],
          };
          return streamWithToolCalls([
            {
              type: "toolCall",
              id: `vlm-${captures.length}`,
              name: "submit_contract",
              arguments: qa as unknown as Record<string, unknown>,
            },
          ]);
        }
        if (text.includes("[STAGE] S4_CREATIVE")) {
          const hasWrite = context.messages.some(
            (message: any) => message.role === "toolResult" && message.toolName === "write_draft",
          );
          if (!hasWrite) {
            return streamWithToolCalls([
              {
                type: "toolCall",
                id: "s4-draft",
                name: "write_draft",
                arguments: {
                  relative_path: "drafts/05_art_brief.md",
                  content: "# 視覺構想\n\n採用 hybrid_bg_plus_layout 與 full_bleed_scrim。",
                },
              },
            ]);
          }
          return streamWithToolCalls([
            {
              type: "toolCall",
              id: "s4-submit",
              name: "submit_contract",
              arguments: m2ArtBrief as unknown as Record<string, unknown>,
            },
          ]);
        }
        throw new Error(`M2 mock 未預期收到的提示：${text.slice(0, 300)}`);
      };

      const spyImage = new SpyImageAdapter();
      const engine2 = new CampaignEngine({
        tenantsRoot: temp.tenantsRoot,
        registryDir,
        model: mockModel(),
        streamFn: m2StreamFn,
        imageAdapter: spyImage,
        layoutRenderer: new PlaywrightLayoutRenderer(),
      });

      let state = await engine2.resumeCampaign("demo-tenant", "nordic-roast", "camp-e2e");
      expect(state.stages.S4_CREATIVE?.status).toBe("waiting_gate");
      expect(fs.existsSync(path.join(campaignDir, "artifacts", "05_art_brief.json"))).toBe(true);
      const briefAuditorCall = captures.find((call) => call.kind === "brief-auditor");
      expect(briefAuditorCall).toBeDefined();
      expect(briefAuditorCall?.toolNames).not.toContain("write_draft");
      expect(briefAuditorCall?.toolNames).toContain("submit_contract");

      await engine2.approveStage("demo-tenant", "nordic-roast", "camp-e2e", "S4_CREATIVE");
      state = await engine2.resumeCampaign("demo-tenant", "nordic-roast", "camp-e2e");
      expect(state.stages.S5_PRODUCTION?.status).toBe("waiting_gate");
      expect(fs.existsSync(path.join(campaignDir, "artifacts", "05_production_manifest.json"))).toBe(true);
      const vlmCalls = captures.filter((call) => call.kind === "vlm-visual-qa");
      expect(vlmCalls.length).toBeGreaterThan(0);
      expect(vlmCalls[0]?.toolNames).not.toContain("write_draft");
      expect(vlmCalls[0]?.toolNames.sort()).toEqual(["submit_contract"]);
      expect(vlmCalls[0]?.images).toBe(1);

      await engine2.approveStage("demo-tenant", "nordic-roast", "camp-e2e", "S5_PRODUCTION");
      state = await engine2.resumeCampaign("demo-tenant", "nordic-roast", "camp-e2e");
      expect(state.stages.S6_VAULT?.status).toBe("approved");
      const vaultFile = path.join(campaignDir, "artifacts", "06_vault_manifest.json");
      expect(fs.existsSync(vaultFile)).toBe(true);
      const vaultManifest = JSON.parse(fs.readFileSync(vaultFile, "utf8")) as Record<string, any>;
      expect(vaultManifest.vault_records).toHaveLength(1);

      const db = CatalogDb.open(path.join(temp.tenantsRoot, "demo-tenant"));
      try {
        const assets = db.queryAssets({ brandId: "nordic-roast", campaignId: "camp-e2e" });
        expect(assets).toHaveLength(1);
        expect(assets[0]?.brief_id).toBe("brief_e2e");
        expect(assets[0]?.status).toBe("approved");
        expect(assets[0]?.commercial_cleared).toBe(true);
        expect(assets[0]?.license_type).toBe("ofl_font");
        expect(assets[0]?.lineage.campaign_id).toBe("camp-e2e");
        expect(assets[0]?.lineage.selling_axis).toBe("pain_anxiety");
        expect(assets[0]?.file_path).toMatch(/^assets\/approved\/nordic-roast\//);
        expect(fs.existsSync(path.join(temp.tenantsRoot, "demo-tenant", assets[0]!.file_path))).toBe(true);

        const usage = db.summarizeUsage({ campaignId: "camp-e2e" });
        const roles = new Set(usage.entries.map((entry) => entry.role_id));
        expect(roles.has("art-director")).toBe(true);
        expect(roles.has("reviewers/brief-auditor")).toBe(true);
        expect(roles.has("image-adapter")).toBe(true);
        expect(roles.has("layout-playwright")).toBe(true);
        expect(roles.has("reviewers/vlm-visual-qa")).toBe(true);
        expect(usage.media_units).toBeGreaterThanOrEqual(1);
        expect(usage.estimated_usd).toBeGreaterThan(0);

        const campaignRow = db.db.prepare("SELECT * FROM campaigns WHERE id = ?").get("camp-e2e") as any;
        expect(campaignRow).toBeDefined();
        expect(campaignRow.status).toBe("completed");
      } finally {
        db.close();
      }

      // S4 revise → S5 / S6 自動 stale
      state = await engine2.reviseStage(
        "demo-tenant",
        "nordic-roast",
        "camp-e2e",
        "S4_CREATIVE",
        "調整視覺焦點。",
      );
      expect(state.stages.S4_CREATIVE?.status).toBe("revised");
      expect(state.stages.S5_PRODUCTION?.status).toBe("stale");
      expect(state.stages.S6_VAULT?.status).toBe("stale");
    },
    40000,
  );
});


describe("UAT-009-FIX visual-production：SSE 事件與繁中致命 VLM 錯誤", () => {
  it("hybrid poster 會發送 image_generate / layout_render / vlm_qa 的 tool_start 與 tool_end", async () => {
    const { root, campaignDir } = setupCampaignDir();
    const events: Array<{ type: string; roleId: string; toolName?: string; toolOk?: boolean; toolSummary?: string }> = [];
    const vlm = createVisualVlmMock(() => ({}));
    const brief = {
      report_path: "drafts/05_art_brief.md",
      brief_items: [
        baseBriefItem({
          brief_id: "AB-EVT",
          asset_type: "poster",
          render_strategy: "hybrid_bg_plus_layout",
          dimensions: { width: 360, height: 450 },
        }),
      ],
    };
    await runVisualProduction({
      tenantId: "demo-tenant",
      brandId: "nordic-roast",
      campaignId: "camp-evt",
      campaignDir,
      tenantDir: root,
      brief,
      designTokens,
      imageAdapter: new SpyImageAdapter(),
      layoutRenderer: new PlaywrightLayoutRenderer(),
      model: mockModel(),
      streamFn: vlm.streamFn,
      brandNonNegotiables: "品牌規則",
      registryDir,
      recordToCatalog: false,
      onEvent: (ev) => events.push(ev as any),
    });
    const names = events.map((e) => e.toolName);
    expect(names).toContain("image_generate");
    expect(names).toContain("layout_render");
    expect(names).toContain("vlm_qa");
    for (const toolName of ["image_generate", "layout_render", "vlm_qa"]) {
      expect(events.some((e) => e.toolName === toolName && e.type === "tool_start")).toBe(true);
      expect(events.some((e) => e.toolName === toolName && e.type === "tool_end")).toBe(true);
      expect(
        events.some((e) => e.toolName === toolName && (e.toolSummary ?? "").includes("AB-EVT")),
      ).toBe(true);
    }
  }, 40000);

  it("VLM 401 致命錯誤轉為可操作繁中訊息並脫敏", async () => {
    const { root, campaignDir } = setupCampaignDir();
    const events: Array<{ type: string; toolName?: string; toolOk?: boolean }> = [];
    const makeErrorStream = (errorMessage: string) => {
      const s = createAssistantMessageEventStream();
      const msg: any = {
        role: "assistant",
        content: [],
        api: "faux",
        provider: "faux",
        model: "mock-vlm",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "error",
        errorMessage,
        timestamp: Date.now(),
      };
      s.push({ type: "error", reason: "error", error: msg });
      s.end(msg);
      return s;
    };
    let caughtMessage = "";
    try {
      await runVisualProduction({
        tenantId: "demo-tenant",
        brandId: "nordic-roast",
        campaignId: "camp-vlm-401-cn",
        campaignDir,
        tenantDir: root,
        brief: {
          report_path: "drafts/05_art_brief.md",
          brief_items: [
            baseBriefItem({
              brief_id: "AB-401",
              asset_type: "blog_illustration",
              render_strategy: "direct_image",
              dimensions: { width: 128, height: 128 },
            }),
          ],
        },
        model: mockModel(),
        streamFn: (() => makeErrorStream("401 Incorrect API key provided: sk-secret123456")) as any,
        brandNonNegotiables: "品牌規則",
        registryDir,
        recordToCatalog: false,
        onEvent: (ev) => events.push(ev as any),
      });
    } catch (error) {
      caughtMessage = error instanceof Error ? error.message : String(error);
    }
    expect(caughtMessage).toContain("金鑰無效或已過期（HTTP 401）");
    expect(caughtMessage).toContain("Setup → 模型與供應商");
    expect(caughtMessage).toContain("測試連線");
    expect(caughtMessage).not.toContain("sk-secret123456");
    expect(events.some((e) => e.toolName === "vlm_qa" && e.type === "tool_end" && e.toolOk === false)).toBe(true);
  }, 30000);
});


describe("UAT-009B-FIX visual-production：VLM prompt、halted_tokens 與單卡容錯", () => {
  it("visual_qa_verdict schema：prompt 不含 persuasion_scorecard、不列 PNG、只掛 submit_contract", async () => {
    const dir = tempDir("uat9b-vlm-prompt-");
    const campaignDir = path.join(dir, "campaign");
    fs.mkdirSync(path.join(campaignDir, "artifacts", "visual"), { recursive: true });
    fs.mkdirSync(path.join(campaignDir, "drafts"), { recursive: true });
    fs.writeFileSync(path.join(campaignDir, "artifacts", "visual", "AB-01_final.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    fs.writeFileSync(path.join(campaignDir, "drafts", "note.md"), "文字草稿");
    const sandbox = new (await import("../core/runtime/sandbox-fs")).SandboxFs(campaignDir);
    const schema = JSON.parse(
      fs.readFileSync(path.join(registryDir, "schemas", "visual_qa_verdict.schema.json"), "utf8"),
    );
    let capturedPrompt = "";
    let capturedTools: string[] = [];
    const streamFn: StreamFn = (_model, context) => {
      const last = context.messages[context.messages.length - 1] as any;
      capturedPrompt =
        typeof last?.content === "string"
          ? last.content
          : Array.isArray(last?.content)
            ? last.content.filter((p: any) => p?.type === "text").map((p: any) => p.text).join("\n")
            : "";
      capturedTools = (context.tools ?? []).map((tool: any) => tool.name);
      const message = makeAssistantMessage([
        {
          type: "toolCall",
          id: "qa-1",
          name: "submit_contract",
          arguments: {
            verdict: "PASS",
            score: 90,
            summary: "視覺品檢通過",
            text_artifact_detected: false,
            contrast_ok: true,
            subject_occluded: false,
            vlm_tags: ["clear"],
            issues: [],
          },
        },
      ]);
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "done", reason: "toolUse", message });
      stream.end(message);
      return stream;
    };
    await runCheckerGate({
      sandbox,
      roleId: "reviewers/vlm-visual-qa",
      stageId: "VISUAL_QA:AB-01:AB-01_hybrid_qa",
      roleOverlay: "視覺品檢官",
      skillMethodology: "",
      brandNonNegotiables: "品牌規則",
      model: mockModel(),
      schema,
      schemaName: "visual_qa_verdict.schema.json",
      upstreamContracts: {},
      currentContract: { brief_id: "AB-01" },
      drafts: [],
      gate1aSummary: "視覺品檢",
      attachments: [{ mimeType: "image/png", dataBase64: Buffer.from([0x89, 0x50]).toString("base64") }],
      streamFn,
    });
    expect(capturedPrompt).not.toContain("persuasion_scorecard");
    expect(capturedPrompt).not.toContain("說服力計分卡");
    expect(capturedPrompt).not.toContain("AB-01_final.png");
    expect(capturedPrompt).toContain("圖片已直接附於本訊息中");
    expect(capturedPrompt).toContain("嚴禁對 `.png`/`.jpg` 呼叫 `read_input`");
    expect(capturedTools).toEqual(["submit_contract"]);
  });

  it("halted_tokens 第一次即回 FAIL，不重試第二次", async () => {
    const { root, campaignDir } = setupCampaignDir();
    let calls = 0;
    const streamFn: StreamFn = () => {
      calls += 1;
      const stream = createAssistantMessageEventStream();
      const msg: any = {
        role: "assistant",
        content: [{ type: "text", text: "too long" }],
        api: "faux",
        provider: "faux",
        model: "mock-vlm",
        usage: {
          input: 50000,
          output: 100,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 50100,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: Date.now(),
      };
      stream.push({ type: "done", reason: "stop", message: msg });
      stream.end(msg);
      return stream;
    };
    const result = await runVisualProduction({
      tenantId: "demo-tenant",
      brandId: "nordic-roast",
      campaignId: "camp-halted",
      campaignDir,
      tenantDir: root,
      brief: {
        report_path: "drafts/05_art_brief.md",
        brief_items: [
          baseBriefItem({
            brief_id: "AB-HALT",
            asset_type: "blog_illustration",
            render_strategy: "direct_image",
            dimensions: { width: 128, height: 128 },
          }),
        ],
      },
      model: mockModel(),
      streamFn,
      brandNonNegotiables: "品牌規則",
      registryDir,
      recordToCatalog: false,
    });
    expect(calls).toBe(1);
    expect(result.manifest.items[0]?.vlm_verdict).toBe("FAIL");
    expect(result.manifest.items[0]?.vlm_tags).toContain("vlm_runtime_error");
  }, 30000);

  it("單張非驗證生圖失敗不中斷整批，仍寫入 manifest 並記 FAIL/fallback", async () => {
    const { root, campaignDir } = setupCampaignDir();
    class FailOneAdapter extends MockImageAdapter {
      async execute(req: RenderRequest): Promise<RenderResult> {
        if (req.metadata?.brief_id === "AB-FAIL") {
          throw new Error("MiniMax 回應中找不到 image_base64 或 image_urls 圖片資料");
        }
        return super.execute(req);
      }
    }
    const vlm = createVisualVlmMock(() => ({}));
    const result = await runVisualProduction({
      tenantId: "demo-tenant",
      brandId: "nordic-roast",
      campaignId: "camp-one-fail",
      campaignDir,
      tenantDir: root,
      brief: {
        report_path: "drafts/05_art_brief.md",
        brief_items: [
          baseBriefItem({
            brief_id: "AB-OK",
            asset_type: "blog_illustration",
            render_strategy: "direct_image",
            dimensions: { width: 128, height: 128 },
          }),
          baseBriefItem({
            brief_id: "AB-FAIL",
            asset_type: "blog_illustration",
            render_strategy: "direct_image",
            dimensions: { width: 128, height: 128 },
          }),
        ],
      },
      designTokens,
      imageAdapter: new FailOneAdapter({ unitCostUsd: 0 }),
      model: mockModel(),
      streamFn: vlm.streamFn,
      brandNonNegotiables: "品牌規則",
      registryDir,
      recordToCatalog: false,
    });
    expect(result.manifest.items).toHaveLength(2);
    expect(result.manifest.items[0]?.brief_id).toBe("AB-OK");
    expect(result.manifest.items[0]?.vlm_verdict).toBe("PASS");
    const failed = result.manifest.items[1]!;
    expect(failed.brief_id).toBe("AB-FAIL");
    expect(failed.vlm_verdict).toBe("FAIL");
    expect(failed.fallback_triggered).toBe(true);
    expect(failed.fallback_reason).toContain("生圖失敗");
  }, 30000);

  it("resolveComicPanelPrompt 不含觸發畫格／氣泡／亂碼的詞彙", () => {
    const prompt = resolveComicPanelPrompt(
      {
        visual_concept: {
          subject: "北歐咖啡主角 2×2 四格敘事圖組",
          mood: "溫暖自然",
          color_palette: ["#0E1B2C"],
          negative_constraints: ["不可出現文字"],
        },
      },
      { scene_visual: "車內看著名片" },
      0,
    );
    for (const forbidden of [
      "2×2",
      "2x2",
      "四格漫畫",
      "四格",
      "圖組",
      "敘事圖",
      "漫畫",
      "分鏡",
      "格線",
      "框線",
      "對話氣泡",
      "字幕",
      "看板",
      "文字",
      "字元",
      "字母",
      "漢字",
      "海報",
    ]) {
      expect(prompt).not.toContain(forbidden);
    }
    expect(prompt).toContain("單一完整插畫畫面");
    expect(prompt).toContain("北歐咖啡主角");
    expect(prompt).toContain("車內看著名片");
  });

  it("resolveComicPanelPrompt：單格只留該格場景，排除引號文字、Playwright 指令與箭頭多場景", () => {
    const panelPrompt = resolveComicPanelPrompt(
      {
        visual_concept: {
          subject:
            "2×2 四格敘事圖組：車內看名片→雙手翻訊息→會議室門口寒暄→手機語音記下「怎麼認識」",
          mood: "日常寫實、冷靜敘事",
          color_palette: ["#F4F7FB", "#0E1B2C"],
        },
      },
      {
        scene_visual:
          "會議室門口，你微微點頭寒暄，對方表情禮貌而陌生；背景浮出「很高興認識您」的重影（同句兩種字級，Playwright 疊字，禁止 AI 生成）。",
      },
      2,
    );
    expect(panelPrompt).toContain("會議室門口");
    expect(panelPrompt).toContain("微微點頭寒暄");
    expect(panelPrompt).toContain("日常寫實、冷靜敘事");
    expect(panelPrompt).toContain("#F4F7FB");
    expect(panelPrompt).toContain("#0E1B2C");
    expect(panelPrompt).not.toContain("很高興認識您");
    expect(panelPrompt).not.toContain("Playwright");
    expect(panelPrompt).not.toContain("疊字");
    expect(panelPrompt).not.toContain("大字");
    expect(panelPrompt).not.toContain("→");
    expect(panelPrompt).not.toContain("車內看名片");
    expect(panelPrompt).not.toContain("「");
    expect(panelPrompt).not.toContain("」");

    const arrowScenePrompt = resolveComicPanelPrompt(
      {
        visual_concept: {
          subject: "主角阿明：車內→會議室→手機",
          mood: "冷靜",
          color_palette: ["#0E1B2C"],
        },
      },
      { scene_visual: "車內看名片→會議室門口寒暄→手機語音記錄" },
      1,
    );
    expect(arrowScenePrompt).toContain("會議室門口寒暄");
    expect(arrowScenePrompt).toContain("主體：主角阿明");
    expect(arrowScenePrompt).not.toContain("車內看名片");
    expect(arrowScenePrompt).not.toContain("手機語音記錄");
    expect(arrowScenePrompt).not.toContain("→");
  });

  it("resolveImagePrompt：hybrid 背景移除大字與引號文字，保留色票與氛圍；ai_native 維持主標題疊字", () => {
    const briefItem = {
      visual_concept: {
        subject: "大字「誰懂這個」為主體，後方虛化群組與通訊錄姓名欄（抽象線條，不辨識真實人名）。",
        mood: "銳利、直白、略帶自嘲",
        color_palette: ["#1F6FEB", "#0E1B2C"],
      },
      typography_overlay: {
        headline: "想起的是誰懂這個，不是名字",
        subheadline: "忘記名字，用「誰懂這個」也能找。",
      },
    };
    const hybridPrompt = resolveImagePrompt(briefItem, "hybrid_bg");
    expect(hybridPrompt).toContain("虛化群組與通訊錄姓名欄");
    expect(hybridPrompt).toContain("銳利、直白、略帶自嘲");
    expect(hybridPrompt).toContain("#1F6FEB");
    expect(hybridPrompt).toContain("#0E1B2C");
    expect(hybridPrompt).toContain("全幅僅有純視覺攝影畫面");
    expect(hybridPrompt).not.toContain("大字");
    expect(hybridPrompt).not.toContain("誰懂這個");
    expect(hybridPrompt).not.toContain("「");
    expect(hybridPrompt).not.toContain("」");

    const nativePrompt = resolveImagePrompt(briefItem, "ai_native");
    expect(nativePrompt).toContain("主標題：「想起的是誰懂這個，不是名字」");
    expect(nativePrompt).toContain("副標題：「忘記名字，用「誰懂這個」也能找。」");
  });
});

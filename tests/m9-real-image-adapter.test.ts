import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  MiniMaxImageAdapter,
  mapMiniMaxAspectRatio,
  type MiniMaxFetcher,
} from "../adapters/image/image-minimax";
import { resolveImageAdapter } from "../adapters/image/resolver";
import { MockImageAdapter, generateMockPng } from "../adapters/image/image-mock";
import {
  PlaywrightLayoutRenderer,
  buildLayoutHtml,
} from "../adapters/layout/layout-playwright";
import type { RenderAdapter, RenderRequest, RenderResult } from "../adapters/base";
import { runVisualProduction, type VisualQaContract } from "../core/engine/visual-production";
import { parseImageDimensions } from "../core/db/asset-indexer";
import { loadLocalEnv, mapKimiCodeApiKey } from "../core/runtime/env-loader";
import { createAssistantMessageEventStream, type AssistantMessage, type ToolCall } from "@mariozechner/pi-ai";
import { createMockLLM } from "./helpers/mock-llm";
import { mockModel, repoRoot } from "./helpers/test-utils";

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

function withEnv(values: Record<string, string | undefined>, fn: () => Promise<void> | void): Promise<void> {
  const keys = Object.keys(values);
  const previous: Record<string, string | undefined> = {};
  for (const key of keys) {
    previous[key] = process.env[key];
    if (values[key] === undefined) delete process.env[key];
    else process.env[key] = values[key];
  }
  const restore = () => {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  };
  try {
    const result = fn();
    if (result instanceof Promise) {
      return result.finally(restore);
    }
    restore();
    return Promise.resolve();
  } catch (error) {
    restore();
    return Promise.reject(error);
  }
}

function makeResponse(params: {
  status: number;
  json?: () => Promise<any>;
  text?: () => Promise<string>;
  arrayBuffer?: () => Promise<ArrayBuffer>;
}) {
  return {
    status: params.status,
    ok: params.status >= 200 && params.status < 300,
    ...(params.json ? { json: params.json } : {}),
    ...(params.text ? { text: params.text } : {}),
    ...(params.arrayBuffer ? { arrayBuffer: params.arrayBuffer } : {}),
  };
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

function vlmPassStream(): any {
  const qa: VisualQaContract = {
    verdict: "PASS",
    score: 90,
    summary: "視覺品檢通過",
    text_artifact_detected: false,
    contrast_ok: true,
    subject_occluded: false,
    vlm_tags: ["chinese_text_ok", "contrast_ok"],
    issues: [],
  };
  return (_model: any, _context: any) => {
    const message = makeAssistantMessage([
      {
        type: "toolCall",
        id: `qa-${Date.now()}`,
        name: "submit_contract",
        arguments: qa as unknown as Record<string, unknown>,
      },
    ]);
    const stream = createAssistantMessageEventStream();
    stream.push({ type: "done", reason: "toolUse", message });
    stream.end(message);
    return stream;
  };
}

function baseRequest(outDir: string, overrides: Partial<RenderRequest> = {}): RenderRequest {
  return {
    prompt: "北歐烘焙咖啡體驗盒，無文字",
    width: 1080,
    height: 1350,
    aspectRatio: "4:5",
    outputDir: outDir,
    outputFileName: "out.png",
    assetType: "poster",
    renderStrategy: "hybrid_bg_plus_layout",
    colorPalette: ["#090a0e", "#52f0be"],
    ...overrides,
  };
}

describe("M9 模組 1：MiniMaxImageAdapter", () => {
  it("base64 回應、CN 端點自動選擇、4:5 映射為 3:4、Bearer key 正確送出", async () => {
    const outDir = tempDir("m9-minimax-b64-");
    const png = generateMockPng(64, 80);
    let seenUrl = "";
    let seenInit: any;
    const fetcher: MiniMaxFetcher = async (url, init) => {
      seenUrl = url;
      seenInit = init;
      return makeResponse({
        status: 200,
        json: async () => ({ data: { image_base64: [png.toString("base64")] } }),
      });
    };
    await withEnv(
      { MINIMAX_CN_API_KEY: "test-cn-key", MINIMAX_API_KEY: undefined, MINIMAX_IMAGE_MODEL: undefined },
      async () => {
        const adapter = new MiniMaxImageAdapter({ fetcher, sleepFn: async () => {} });
        const result = await adapter.execute(baseRequest(outDir));
        expect(adapter.name).toBe("image-minimax");
        expect(result.adapter).toBe("image-minimax");
        expect(seenUrl).toBe("https://api.minimaxi.com/v1/image_generation");
        expect(seenInit.headers.Authorization).toBe("Bearer test-cn-key");
        const body = JSON.parse(seenInit.body);
        expect(body.model).toBe("image-01");
        expect(body.aspect_ratio).toBe("3:4");
        expect(body.response_format).toBe("base64");
        expect(body.prompt_optimizer).toBe(false);
        expect(result.outputFiles[0]?.path).toBe(path.join(outDir, "out.png"));
        expect(fs.existsSync(path.join(outDir, "out.png"))).toBe(true);
        expect(parseImageDimensions(fs.readFileSync(path.join(outDir, "out.png")))).toEqual({ width: 64, height: 80 });
        expect(result.metadata?.retries).toBe(0);
      },
    );
  });

  it("global 端點、選項 apiKey 優先於環境金鑰、URL 下載回應寫檔", async () => {
    const outDir = tempDir("m9-minimax-url-");
    const png = generateMockPng(48, 48);
    const calls: Array<{ url: string; method: string }> = [];
    const fetcher: MiniMaxFetcher = async (url, init) => {
      calls.push({ url, method: init.method });
      if (init.method === "POST") {
        return makeResponse({
          status: 200,
          json: async () => ({ data: { image_urls: ["https://cdn.example.com/generated.png"] } }),
        });
      }
      return makeResponse({
        status: 200,
        arrayBuffer: async () => png.buffer.slice(png.byteOffset, png.byteOffset + png.byteLength) as ArrayBuffer,
      });
    };
    await withEnv({ MINIMAX_CN_API_KEY: undefined, MINIMAX_API_KEY: "env-global-key" }, async () => {
      const adapter = new MiniMaxImageAdapter({ apiKey: "option-key", fetcher, sleepFn: async () => {} });
      const result = await adapter.execute(baseRequest(outDir, { outputFileName: "url.png" }));
      expect(calls[0]?.url).toBe("https://api.minimax.io/v1/image_generation");
      expect(calls[1]?.url).toBe("https://cdn.example.com/generated.png");
      expect(fs.existsSync(path.join(outDir, "url.png"))).toBe(true);
      expect(result.outputFiles[0]?.mimeType).toBe("image/png");
    });
  });

  it("429 指數退避重試成功、5xx 重試後失敗；錯誤訊息脫敏", async () => {
    const outDir = tempDir("m9-minimax-retry-");
    const png = generateMockPng(32, 32);
    const sleeps: number[] = [];
    let attempts = 0;
    const fetcher: MiniMaxFetcher = async () => {
      attempts += 1;
      if (attempts === 1) return makeResponse({ status: 429, text: async () => "rate limited" });
      if (attempts === 2) return makeResponse({ status: 503, text: async () => "unavailable" });
      return makeResponse({
        status: 200,
        json: async () => ({ data: { image_base64: [png.toString("base64")] } }),
      });
    };
    const adapter = new MiniMaxImageAdapter({
      apiKey: "test-key",
      fetcher,
      baseDelayMs: 10,
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
    });
    const result = await adapter.execute(baseRequest(outDir, { outputFileName: "retry.png" }));
    expect(attempts).toBe(3);
    expect(sleeps).toEqual([10, 20]);
    expect(result.metadata?.retries).toBe(2);

    const errorAdapter = new MiniMaxImageAdapter({
      apiKey: "test-key",
      maxRetries: 0,
      fetcher: async () =>
        makeResponse({
          status: 400,
          text: async () => "Incorrect API key provided: sk-test****************b288",
        }),
    });
    await expect(
      errorAdapter.execute(baseRequest(outDir, { outputFileName: "err.png" })),
    ).rejects.toThrow(/\[REDACTED_API_KEY\]/);
    await expect(
      errorAdapter.execute(baseRequest(outDir, { outputFileName: "err2.png" })),
    ).rejects.not.toThrow(/sk-test/);
  });

  it("base_resp 1002 限流與空資料會指數退避重試成功；prompt_optimizer 預設 false", async () => {
    const outDir = tempDir("m9-minimax-baseresp-");
    const png = generateMockPng(32, 32);
    const bodies: any[] = [];
    let attempts = 0;
    const adapter = new MiniMaxImageAdapter({
      apiKey: "test-key",
      fetcher: async (_url, init) => {
        bodies.push(JSON.parse(String(init.body)));
        attempts += 1;
        if (attempts === 1) {
          return makeResponse({
            status: 200,
            json: async () => ({ base_resp: { status_code: 1002, status_msg: "rate limit" }, data: {} }),
          });
        }
        if (attempts === 2) {
          return makeResponse({
            status: 200,
            json: async () => ({ base_resp: { status_code: 0, status_msg: "success" }, data: {} }),
          });
        }
        return makeResponse({
          status: 200,
          json: async () => ({
            base_resp: { status_code: 0, status_msg: "success" },
            data: { image_base64: [png.toString("base64")] },
          }),
        });
      },
      sleepFn: async () => {},
    });
    const result = await adapter.execute(baseRequest(outDir, { outputFileName: "baseresp.png" }));
    expect(attempts).toBe(3);
    expect(result.metadata?.retries).toBe(2);
    expect(bodies.every((b) => b.prompt_optimizer === false)).toBe(true);
    expect(fs.existsSync(path.join(outDir, "baseresp.png"))).toBe(true);
  });

  it("內容安全 base_resp 1026 以中性安全提示重試一次成功", async () => {
    const outDir = tempDir("m9-minimax-safety-");
    const png = generateMockPng(32, 32);
    const bodies: any[] = [];
    let attempts = 0;
    const adapter = new MiniMaxImageAdapter({
      apiKey: "test-key",
      fetcher: async (_url, init) => {
        bodies.push(JSON.parse(String(init.body)));
        attempts += 1;
        if (attempts === 1) {
          return makeResponse({
            status: 200,
            json: async () => ({ base_resp: { status_code: 1026, status_msg: "sensitive content" }, data: {} }),
          });
        }
        return makeResponse({
          status: 200,
          json: async () => ({
            base_resp: { status_code: 0, status_msg: "success" },
            data: { image_base64: [png.toString("base64")] },
          }),
        });
      },
      sleepFn: async () => {},
    });
    const result = await adapter.execute(baseRequest(outDir, { outputFileName: "safe.png" }));
    expect(attempts).toBe(2);
    expect(bodies[0].prompt).not.toBe(bodies[1].prompt);
    expect(bodies[1].prompt).toContain("Neutral professional editorial photograph");
    expect(result.metadata?.retries).toBe(1);
  });

  it("base_resp 最終失敗訊息附脫敏 status_code 與 status_msg", async () => {
    const outDir = tempDir("m9-minimax-baseresp-fail-");
    const adapter = new MiniMaxImageAdapter({
      apiKey: "test-key",
      maxRetries: 0,
      fetcher: async () =>
        makeResponse({
          status: 200,
          json: async () => ({
            base_resp: { status_code: 1002, status_msg: "busy sk-secret123456" },
            data: {},
          }),
        }),
    });
    let caught = "";
    try {
      await adapter.execute(baseRequest(outDir, { outputFileName: "fail.png" }));
    } catch (error) {
      caught = error instanceof Error ? error.message : String(error);
    }
    expect(caught).toContain("status_code=1002");
    expect(caught).toContain("status_msg=");
    expect(caught).not.toContain("sk-secret123456");
  });

  it("比例映射 4:5→3:4，原生比例維持", () => {
    expect(mapMiniMaxAspectRatio("4:5")).toBe("3:4");
    expect(mapMiniMaxAspectRatio("16:9")).toBe("16:9");
    expect(mapMiniMaxAspectRatio("", 1080, 1350)).toBe("3:4");
    expect(mapMiniMaxAspectRatio("5:4")).toBe("4:3");
  });
});

describe("M9 模組 2：resolveImageAdapter 與 KIMI_CODE_API_KEY 相容", () => {
  it("顯式設定 > 自動偵測憑證 > Mock fallback", () => {
    const explicit = resolveImageAdapter({
      env: { MKT_IMAGE_ADAPTER: "mock", MINIMAX_API_KEY: "x" },
      config: {},
    });
    expect(explicit.name).toBe("image-mock");

    const explicitMinimax = resolveImageAdapter({
      env: { MINIMAX_API_KEY: "x" },
      config: { image_adapter: "minimax" },
    });
    expect(explicitMinimax.name).toBe("image-minimax");

    const autoMinimax = resolveImageAdapter({
      env: { MINIMAX_CN_API_KEY: "cn-key" },
      config: {},
    });
    expect(autoMinimax.name).toBe("image-minimax");

    const nano = resolveImageAdapter({
      env: { GEMINI_API_KEY: "g", GEMINI_IMAGE_MODEL: "gemini-image-test" },
      config: {},
    });
    expect(nano.name).toBe("image-nanobanana");

    const comfy = resolveImageAdapter({
      env: { COMFYUI_BASE_URL: "http://127.0.0.1:8188" },
      config: {},
    });
    expect(comfy.name).toBe("image-comfyui");

    const fallback = resolveImageAdapter({ env: {}, config: {} });
    expect(fallback.name).toBe("image-mock");
    expect((fallback as MockImageAdapter).unitCostUsd).toBe(0);
  });

  it("KIMI_CODE_API_KEY 映射至 KIMI_API_KEY，且不覆寫既有 KIMI_API_KEY", () => {
    const env: Record<string, string | undefined> = { KIMI_CODE_API_KEY: "code-key" };
    expect(mapKimiCodeApiKey(env)).toBe(true);
    expect(env.KIMI_API_KEY).toBe("code-key");
    const existing: Record<string, string | undefined> = {
      KIMI_CODE_API_KEY: "code-key",
      KIMI_API_KEY: "existing-key",
    };
    expect(mapKimiCodeApiKey(existing)).toBe(false);
    expect(existing.KIMI_API_KEY).toBe("existing-key");
    const loadedEnv: Record<string, string | undefined> = { KIMI_CODE_API_KEY: "from-code" };
    loadLocalEnv([], loadedEnv);
    expect(loadedEnv.KIMI_API_KEY).toBe("from-code");
  });
});

class RecordingAdapter implements RenderAdapter {
  readonly name: string;
  readonly capabilities = {
    mediaTypes: ["image/png"],
    strategies: ["direct_image", "hybrid_bg_plus_layout", "ai_native_poster"],
    assetTypes: ["poster", "social_graphic", "blog_illustration", "product_mockup", "comic_4panel"],
    zeroExternalDeps: true,
  };
  readonly requests: RenderRequest[] = [];
  private readonly inner = new MockImageAdapter({ unitCostUsd: 0 });
  constructor(adapterName = "image-mock") {
    this.name = adapterName;
  }
  healthCheck() {
    return this.inner.healthCheck();
  }
  estimateCost(req: RenderRequest): number {
    return this.inner.estimateCost(req);
  }
  async execute(req: RenderRequest): Promise<RenderResult> {
    this.requests.push(req);
    return this.inner.execute(req);
  }
}

function comicBrief(overrides: Record<string, unknown> = {}): Record<string, any> {
  return {
    report_path: "drafts/05_art_brief.md",
    brief_items: [
      {
        brief_id: "AB-COMIC",
        source_copy_ref: "drafts/copy_comic.md",
        asset_type: "comic_4panel",
        render_strategy: "hybrid_bg_plus_layout",
        aspect_ratio: "1:1",
        dimensions: { width: 1080, height: 1080 },
        layout_grammar: {
          family: "comic_4panel_grid",
          alignment: "center",
          surface_style: "dark_glass",
          accent_variant: "primary",
          badge_position: "top_left",
        },
        visual_concept: {
          subject: "北歐烘焙咖啡體驗盒四格故事",
          mood: "溫暖真實",
          color_palette: ["#0f172a", "#52f0be", "#eec469"],
          negative_constraints: ["不可出現亂碼"],
          safe_zone_top_pct: 6,
          safe_zone_bottom_pct: 8,
        },
        typography_overlay: {
          enabled: true,
          headline: "見面前五分鐘。",
          subheadline: "四格漫畫分鏡",
          cta_badge: "查看體驗盒",
          show_logo: true,
        },
        comic_panels: [
          { panel_no: 1, beat: "起", scene_visual: "車內看名片", caption: "拜訪前五分鐘。", dialogue_or_vo: "你只有姓名與職稱。" },
          { panel_no: 2, beat: "承", scene_visual: "翻 LINE 與信件", caption: "翻 LINE、翻信件。", dialogue_or_vo: "上次聊到哪裡？" },
          { panel_no: 3, beat: "轉", scene_visual: "會議室門口寒暄", caption: "見過，又像沒見過。", dialogue_or_vo: "只能從頭自我介紹。" },
          { panel_no: 4, beat: "合", scene_visual: "手機語音記下脈絡", caption: "拍一張、講一句。", dialogue_or_vo: "那句話就擺在那裡。" },
        ],
        ...overrides,
      },
    ],
  };
}

describe("M9 模組 3：四格逐格獨立插畫與 layout", () => {
  it("visual-production 對 comic 逐格呼叫 4 次、寫入 panel_paths、Mock 標記 is_mock_placeholder", async () => {
    const root = tempDir("m9-visual-");
    const campaignDir = path.join(root, "campaigns", "nordic-roast", "camp-m9");
    fs.mkdirSync(path.join(campaignDir, "artifacts"), { recursive: true });
    const adapter = new RecordingAdapter();
    const { manifest } = await runVisualProduction({
      tenantId: "demo-tenant",
      brandId: "nordic-roast",
      campaignId: "camp-m9",
      campaignDir,
      tenantDir: root,
      brief: comicBrief(),
      designTokens,
      imageAdapter: adapter,
      layoutRenderer: new PlaywrightLayoutRenderer(),
      model: mockModel(),
      streamFn: vlmPassStream(),
      brandNonNegotiables: "品牌規則",
      registryDir,
      recordToCatalog: false,
    });
    expect(adapter.requests).toHaveLength(4);
    expect(adapter.requests.map((req) => req.outputFileName)).toEqual([
      "AB-COMIC_panel_1.png",
      "AB-COMIC_panel_2.png",
      "AB-COMIC_panel_3.png",
      "AB-COMIC_panel_4.png",
    ]);
    expect(adapter.requests[0]?.prompt).toContain("單一獨立場景");
    expect(adapter.requests[0]?.prompt).toContain("表面素淨無多餘標記");
    expect(adapter.requests[0]?.prompt).toContain("車內看名片");
    expect(adapter.requests[3]?.prompt).toContain("手機語音記下脈絡");
    const item = manifest.items[0]!;
    expect(item.panel_paths).toHaveLength(4);
    expect(item.is_mock_placeholder).toBe(true);
    expect(item.panel_paths?.[0]).toContain("AB-COMIC_panel_1.png");
    for (const rel of item.panel_paths ?? []) {
      expect(fs.existsSync(path.join(campaignDir, rel))).toBe(true);
    }
    expect(fs.existsSync(path.join(campaignDir, item.final_path))).toBe(true);
    expect(parseImageDimensions(fs.readFileSync(path.join(campaignDir, item.final_path)))).toEqual({
      width: 1080,
      height: 1080,
    });
  }, 40000);

  it("真實 adapter 名稱時 is_mock_placeholder=false", async () => {
    const root = tempDir("m9-visual-real-");
    const campaignDir = path.join(root, "campaigns", "nordic-roast", "camp-m9-real");
    fs.mkdirSync(path.join(campaignDir, "artifacts"), { recursive: true });
    const adapter = new RecordingAdapter("image-minimax");
    const { manifest } = await runVisualProduction({
      tenantId: "demo-tenant",
      brandId: "nordic-roast",
      campaignId: "camp-m9-real",
      campaignDir,
      tenantDir: root,
      brief: {
        report_path: "drafts/05_art_brief.md",
        brief_items: [
          {
            brief_id: "AB-POSTER",
            source_copy_ref: "drafts/copy.md",
            asset_type: "poster",
            render_strategy: "hybrid_bg_plus_layout",
            aspect_ratio: "4:5",
            dimensions: { width: 1080, height: 1350 },
            layout_grammar: { family: "full_bleed_scrim", alignment: "left" },
            visual_concept: { subject: "咖啡體驗盒", mood: "專業", color_palette: ["#090a0e"], negative_constraints: [] },
            typography_overlay: { enabled: true, headline: "主標", subheadline: "副標", cta_badge: "立即看" },
          },
        ],
      },
      designTokens,
      imageAdapter: adapter,
      layoutRenderer: new PlaywrightLayoutRenderer(),
      model: mockModel(),
      streamFn: vlmPassStream(),
      brandNonNegotiables: "品牌規則",
      registryDir,
      recordToCatalog: false,
    });
    expect(manifest.items[0]?.is_mock_placeholder).toBe(false);
  }, 30000);

  it("comic_4panel_grid 收到 4 張不同 panelImagePaths，HTML 各格使用不同圖檔，真實 Chromium 渲染 PNG", async () => {
    const dir = tempDir("m9-panels-");
    const panels = [
      ["#0f172a", "#52f0be"],
      ["#1e293b", "#60a5fa"],
      ["#312e81", "#a78bfa"],
      ["#3f1d2e", "#fb7185"],
    ].map((palette, idx) => {
      const file = path.join(dir, `panel-${idx + 1}.png`);
      fs.writeFileSync(file, generateMockPng(120, 120, palette));
      return file;
    });
    const built = buildLayoutHtml({
      item: {
        ...(comicBrief().brief_items[0] as any),
      },
      designTokens,
      panelImagePaths: panels,
      outputPath: path.join(dir, "unused.png"),
      width: 1080,
      height: 1080,
    });
    const uris = built.html.match(/data:image\/png;base64,[A-Za-z0-9+/=]+/g) ?? [];
    expect(new Set(uris).size).toBe(4);
    expect(built.html).not.toContain("四格漫畫分鏡");

    const outputPath = path.join(dir, "comic-panels.png");
    const renderer = new PlaywrightLayoutRenderer();
    const result = await renderer.render({
      item: { ...(comicBrief().brief_items[0] as any) },
      designTokens,
      panelImagePaths: panels,
      outputPath,
      width: 1080,
      height: 1080,
      aspectRatio: "1:1",
    });
    expect(result.family).toBe("comic_4panel_grid");
    expect(fs.existsSync(outputPath)).toBe(true);
    expect(parseImageDimensions(fs.readFileSync(outputPath))).toEqual({ width: 1080, height: 1080 });
  }, 40000);
});


const UAT9_JPEG_RED_BASE64 =
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAAgACADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDzKiiiviT+oAooooAKKKKACiiigD//2Q==";
const UAT9_JPEG_BLUE_BASE64 =
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAAgACADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDwqiiiv6VPlwooooAKKKKACiiigD//2Q==";

describe("UAT-009-FIX comic：JPEG-as-.png 四格單格插畫像素級回歸", () => {
  it("四格 panel 為 JPEG 存成 .png 時，HTML 使用單引號 url('data:image/jpeg;base64,...') 且兩次 comic 輸出 SHA-256 不同", async () => {
    const dir = tempDir("m9-uat9-jpeg-");
    const makePanels = (prefix: string, base64: string) =>
      [1, 2, 3, 4].map((idx) => {
        const file = path.join(dir, `${prefix}-panel-${idx}.png`);
        fs.writeFileSync(file, Buffer.from(base64, "base64"));
        return file;
      });
    const redPanels = makePanels("red", UAT9_JPEG_RED_BASE64);
    const bluePanels = makePanels("blue", UAT9_JPEG_BLUE_BASE64);
    const item = { ...(comicBrief().brief_items[0] as any) };
    const htmlRed = buildLayoutHtml({
      item,
      designTokens,
      panelImagePaths: redPanels,
      outputPath: path.join(dir, "unused.png"),
      width: 540,
      height: 540,
    });
    expect(htmlRed.html).toContain("url('data:image/jpeg;base64,");
    expect(htmlRed.html).not.toContain('url("data:');
    const htmlBlue = buildLayoutHtml({
      item,
      designTokens,
      panelImagePaths: bluePanels,
      outputPath: path.join(dir, "unused.png"),
      width: 540,
      height: 540,
    });
    expect(htmlBlue.html).toContain("url('data:image/jpeg;base64,");
    expect(htmlBlue.html).not.toContain('url("data:');

    const renderer = new PlaywrightLayoutRenderer();
    const redOut = path.join(dir, "comic-red.png");
    const blueOut = path.join(dir, "comic-blue.png");
    await renderer.render({ item, designTokens, panelImagePaths: redPanels, outputPath: redOut, width: 540, height: 540, aspectRatio: "1:1" });
    await renderer.render({ item, designTokens, panelImagePaths: bluePanels, outputPath: blueOut, width: 540, height: 540, aspectRatio: "1:1" });
    const crypto = await import("node:crypto");
    const hashRed = crypto.createHash("sha256").update(fs.readFileSync(redOut)).digest("hex");
    const hashBlue = crypto.createHash("sha256").update(fs.readFileSync(blueOut)).digest("hex");
    expect(hashRed).not.toBe(hashBlue);
    expect(parseImageDimensions(fs.readFileSync(redOut))).toEqual({ width: 540, height: 540 });
  }, 40000);
});

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAssistantMessageEventStream, type Model } from "@mariozechner/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { buildLayoutHtml } from "../adapters/layout/layout-playwright";
import { resolveCopyItemChannel } from "../core/engine/state-machine";
import { runVisualProduction } from "../core/engine/visual-production";
import { runDeterministicGate } from "../core/gates/deterministic-gate";
import { resolveModelAlias } from "../core/runtime/agent-factory";
import { sanitizeErrorMessage } from "../core/runtime/error-sanitize";
import { repoRoot } from "./helpers/test-utils";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("UAT-008 修復 1：resolveCopyItemChannel 與 Gate 1A platform 優先", () => {
  it("channel 誤填 social_post 但 platform 為 threads 時，解析為 threads 並攔截超字數", async () => {
    const channel = resolveCopyItemChannel({ channel: "social_post", platform: "Threads" });
    expect(channel).toBe("threads");
    expect(resolveCopyItemChannel({ channel: "linkedin" })).toBe("linkedin");
    expect(resolveCopyItemChannel({})).toBeUndefined();

    const longText = "這是一段超過上限的社群短貼文。".repeat(30);
    const result = await runDeterministicGate({
      brand: { brand_id: "nordic-roast", name: "Nordic Roast" },
      rules: { channel_limits: { threads: { max: 300 } } },
      documents: [{ path: "drafts/copy_bold.md", content: longText, channel }],
    });
    expect(result.verdict).toBe("BLOCK");
    expect(result.checks.some((c) => c.id === "channel_max_length" && c.severity === "BLOCK")).toBe(true);
  });
});

describe("UAT-008 修復 2：full_bleed_scrim 高對比淺白字與斜線轉換行", () => {
  it("light_clean 表面在 full_bleed_scrim 下仍輸出高對比淺白字色，且標題 ／ 轉為 <br />", () => {
    const built = buildLayoutHtml({
      item: {
        brief_id: "AB-01",
        asset_type: "poster",
        layout_grammar: { family: "full_bleed_scrim", surface_style: "light_clean", alignment: "left" },
        typography_overlay: {
          enabled: true,
          headline: "見面前五分鐘，／你只有姓名與職稱",
          subheadline: "第一行／第二行",
          cta_badge: "立即體驗",
        },
        visual_concept: { subject: "咖啡體驗盒", mood: "克制", color_palette: ["#0E1B2C"], negative_constraints: [] },
      },
      width: 1080,
      height: 1350,
      outputPath: "/tmp/uat008-test.png",
      designTokens: { brand_name: "Nordic Roast" },
    });
    expect(built.html).toContain("color:#f8fafc");
    expect(built.html).toContain("text-shadow:0 2px 12px rgba(0,0,0,0.45)");
    expect(built.html).toContain("見面前五分鐘，<br />你只有姓名與職稱");
    expect(built.html).toContain("第一行<br />第二行");
    expect(built.html).not.toContain("／");
  });
});

describe("UAT-008 修復 3：sanitizeErrorMessage 抹除 API 金鑰片段", () => {
  it("移除 OpenAI 遮蔽金鑰片段、Bearer token 與 api_key 賦值，保留 URL", () => {
    const raw =
      "401 Incorrect API key provided: sk-test********************b288. See https://platform.openai.com/account/api-keys. Bearer tok_abc123456 api_key=mysecret999";
    const cleaned = sanitizeErrorMessage(raw);
    expect(cleaned).not.toContain("sk-test");
    expect(cleaned).not.toContain("b288");
    expect(cleaned).not.toContain("tok_abc123456");
    expect(cleaned).not.toContain("mysecret999");
    expect(cleaned).toContain("[REDACTED_API_KEY]");
    expect(cleaned).toContain("Bearer [REDACTED_API_KEY]");
    expect(cleaned).toContain("api_key=[REDACTED_API_KEY]");
    expect(cleaned).toContain("https://platform.openai.com/account/api-keys");
  });
});

describe("UAT-008 修復 4：預設 fallback MockImageAdapter 免費記帳 $0", () => {
  it("未顯式傳入 imageAdapter 時，預設 MockImageAdapter estimated_usd 為 0", async () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "mango-pi-uat008-"));
    tempDirs.push(temp);
    const model: Model<any> = {
      id: "mock-vlm",
      name: "Mock VLM",
      api: "faux",
      provider: "faux",
      baseUrl: "http://127.0.0.1:1",
      reasoning: false,
      input: ["text", "image"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 16000,
      maxTokens: 2048,
    };
    const streamFn = () => {
      const s = createAssistantMessageEventStream();
      const content = [
        {
          type: "toolCall" as const,
          id: "tc_1",
          name: "submit_contract",
          arguments: {
            verdict: "PASS",
            score: 5,
            summary: "排版清楚",
            issues: [],
            vlm_tags: ["clear"],
            text_artifact_detected: false,
            contrast_ok: true,
            subject_occluded: false,
          },
        },
      ];
      const msg: any = {
        role: "assistant",
        content,
        api: "faux",
        provider: "faux",
        model: "mock-vlm",
        usage: {
          input: 10,
          output: 10,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 20,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "toolUse",
        timestamp: Date.now(),
      };
      s.push({ type: "done", reason: "toolUse", message: msg });
      s.end(msg);
      return s;
    };
    const result = await runVisualProduction({
      tenantId: "demo-tenant",
      brandId: "nordic-roast",
      campaignId: "camp-mock-free",
      campaignDir: temp,
      tenantDir: temp,
      brief: {
        report_path: "drafts/05_art_brief.md",
        brief_items: [
          {
            brief_id: "AB-FREE",
            source_copy_ref: "drafts/copy.md",
            asset_type: "blog_illustration",
            render_strategy: "direct_image",
            aspect_ratio: "1:1",
            dimensions: { width: 256, height: 256 },
            visual_concept: {
              subject: "咖啡豆特寫",
              mood: "乾淨",
              color_palette: ["#112233"],
              negative_constraints: ["文字"],
            },
          },
        ],
      },
      model,
      streamFn: streamFn as any,
      brandNonNegotiables: "品牌：Nordic Roast",
      registryDir: path.join(repoRoot(), "registry"),
      layoutRenderer: {
        async render() {
          throw new Error("should not run layout for direct_image");
        },
      },
    });
    expect(result.manifest.items[0]?.generator_adapter).toBe("image-mock");
    expect(result.manifest.items[0]?.estimated_usd).toBe(0);
  });
});

describe("UAT-008C 修復：resolveModelAlias 支援 max_tokens 與 VLM 預設 4096 封頂", () => {
  it("vlm-qa 未設定 max_tokens 時封頂 <= 4096；顯式設定 max_tokens: 2048 時準確覆寫", () => {
    const capped = resolveModelAlias("vlm-qa", {
      model_aliases: {
        "vlm-qa": {
          provider: "openrouter",
          model: "google/gemini-2.5-flash-lite",
          thinking: "off",
        },
      },
    });
    expect(capped.maxTokens).toBeLessThanOrEqual(4096);

    const explicit = resolveModelAlias("vlm-qa", {
      model_aliases: {
        "vlm-qa": {
          provider: "openrouter",
          model: "google/gemini-2.5-flash-lite",
          thinking: "off",
          max_tokens: 2048,
        },
      },
    });
    expect(explicit.maxTokens).toBe(2048);
  });
});

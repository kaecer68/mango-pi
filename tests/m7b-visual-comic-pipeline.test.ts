import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Ajv from "ajv";
import addFormats from "ajv-formats";
import { afterEach, describe, expect, it } from "vitest";
import type { StreamFn } from "@mariozechner/pi-agent-core";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type ToolCall,
} from "@mariozechner/pi-ai";
import {
  PlaywrightLayoutRenderer,
  buildLayoutHtml,
} from "../adapters/layout/layout-playwright";
import { generateMockPng, MockImageAdapter } from "../adapters/image/image-mock";
import { CatalogDb } from "../core/db/catalog-db";
import { parseImageDimensions } from "../core/db/asset-indexer";
import { CampaignEngine } from "../core/engine/state-machine";
import type { VisualQaContract } from "../core/engine/visual-production";
import { createUiApp } from "../ui/server";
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

function readSchema(name: string): Record<string, unknown> {
  return JSON.parse(
    fs.readFileSync(path.join(repoRoot(), "registry", "schemas", name), "utf8"),
  ) as Record<string, unknown>;
}

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const comicPanels = [
  { panel_no: 1, beat: "起", scene_visual: "展會後飯店桌面", caption: "一疊名片", dialogue_or_vo: "今晚先整理" },
  { panel_no: 2, beat: "承", scene_visual: "手機通訊錄", caption: "名字想不起來", dialogue_or_vo: "我記得他懂風味" },
  { panel_no: 3, beat: "轉", scene_visual: "抽屜堆滿名片", caption: "機會流失", dialogue_or_vo: "那條線被別人先用掉" },
  { panel_no: 4, beat: "合", scene_visual: "體驗盒頁面", caption: "用一句話找回", dialogue_or_vo: "現在就試" },
];

function baseBriefItem(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    brief_id: "brief_poster",
    source_copy_ref: "drafts/copy_main.md",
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
    selling_axis: "use_case",
    ...overrides,
  };
}

function comicBriefItem(): Record<string, unknown> {
  return baseBriefItem({
    brief_id: "brief_comic",
    source_copy_ref: "drafts/copy_comic.md",
    asset_type: "comic_4panel",
    aspect_ratio: "1:1",
    dimensions: { width: 1080, height: 1080 },
    layout_grammar: {
      family: "comic_4panel_grid",
      alignment: "center",
      surface_style: "dark_glass",
      accent_variant: "primary",
      badge_position: "top_left",
    },
    typography_overlay: {
      enabled: true,
      headline: "名片整理，也能找回下一條機會。",
      subheadline: "四格漫畫分鏡",
      cta_badge: "查看體驗盒",
      show_logo: true,
    },
    derived_from_master_id: "master_hero_safe",
    source_item_id: "comic_1",
    comic_panels: comicPanels,
    storyboard_bridge: {
      storyboard_id: "sb_brief_comic",
      music_style: "溫暖木吉他",
      shots: [{ shot_id: "shot_1", duration_sec: 2, prompt_zh: "展會後飯店桌面與一疊名片" }],
    },
  });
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

describe("M7B 模組 1：art_brief schema 向後相容與 comic_4panel", () => {
  const ajv = new Ajv({ allErrors: true, strict: false });
  addFormats(ajv);
  const validate = ajv.compile(readSchema("art_brief.schema.json"));

  const legacy = {
    report_path: "drafts/05_art_brief.md",
    brief_items: [baseBriefItem()],
  };
  const comic = {
    report_path: "drafts/05_art_brief.md",
    brief_items: [baseBriefItem(), comicBriefItem()],
  };

  it("舊格式 PASS；comic_4panel + comic_4panel_grid + 4 格 PASS", () => {
    expect(validate(legacy)).toBe(true);
    expect(validate(comic)).toBe(true);
  });

  it("缺格、無效 family 或缺少 comic_panels 欄位 FAIL", () => {
    expect(
      validate({
        ...comic,
        brief_items: [
          { ...comicBriefItem(), comic_panels: comicPanels.slice(0, 3) },
        ],
      }),
    ).toBe(false);
    expect(
      validate({
        ...comic,
        brief_items: [
          {
            ...comicBriefItem(),
            layout_grammar: { family: "not_a_real_family" },
          },
        ],
      }),
    ).toBe(false);
    expect(
      validate({
        ...comic,
        brief_items: [
          {
            ...comicBriefItem(),
            comic_panels: comicPanels.map((panel, idx) =>
              idx === 0 ? { ...panel, dialogue_or_vo: undefined } : panel,
            ),
          },
        ],
      }),
    ).toBe(false);
  });
});

describe("M7B 模組 2：Playwright comic_4panel_grid 2×2 排版", () => {
  it("buildLayoutHtml 產生 4 格、格號、起承轉合與安全文案", () => {
    const built = buildLayoutHtml({
      item: {
        ...(comicBriefItem() as any),
      },
      designTokens,
      outputPath: "/tmp/unused-comic.png",
      width: 1080,
      height: 1080,
    });
    expect(built.family).toBe("comic_4panel_grid");
    expect(built.html.match(/class="comic-panel"/g)).toHaveLength(4);
    expect(built.html).toContain("起");
    expect(built.html).toContain("承");
    expect(built.html).toContain("轉");
    expect(built.html).toContain("合");
    expect(built.html).toContain("今晚先整理");
    expect(built.html).not.toContain("四格漫畫分鏡");
  });

  it(
    "真實 Chromium 渲染 comic_4panel_grid 1080×1080 與 1080×1350 PNG",
    async () => {
      const outDir = tempDir("m7b-comic-layout-");
      const renderer = new PlaywrightLayoutRenderer();
      expect(renderer.findExecutable()).toBeTruthy();

      const bgSquare = path.join(outDir, "bg-square.png");
      fs.writeFileSync(bgSquare, generateMockPng(1080, 1080, ["#101216", "#52f0be", "#eec469"]));
      const bgVertical = path.join(outDir, "bg-vertical.png");
      fs.writeFileSync(bgVertical, generateMockPng(1080, 1350, ["#101216", "#181b1f", "#eec469"]));

      for (const [width, height, bg] of [
        [1080, 1080, bgSquare],
        [1080, 1350, bgVertical],
      ] as const) {
        const outputPath = path.join(outDir, `comic-${width}x${height}.png`);
        const result = await renderer.render({
          item: {
            ...(comicBriefItem() as any),
            dimensions: { width, height },
          },
          designTokens,
          backgroundPath: bg,
          outputPath,
          width,
          height,
          aspectRatio: `${width}:${height}`,
        });
        expect(result.family).toBe("comic_4panel_grid");
        expect(fs.existsSync(outputPath)).toBe(true);
        const buffer = fs.readFileSync(outputPath);
        expect([...buffer.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
        expect(parseImageDimensions(buffer)).toEqual({ width, height });
      }
    },
    40000,
  );
});

describe("M7B 模組 3：visual-production 與 Assets 血緣樹串接", () => {
  it(
    "S4→S5→S6 產出海報與四格漫畫，manifest 繼承 master_id/item_id 並掛入 Assets 血緣樹",
    async () => {
      const temp = makeTempTenantsCopy();
      cleanups.push(temp.cleanup);
      const campaignId = "camp-m7b";
      const engine = new CampaignEngine({
        tenantsRoot: temp.tenantsRoot,
        registryDir,
        model: mockModel(),
        imageAdapter: new MockImageAdapter(),
        layoutRenderer: new PlaywrightLayoutRenderer(),
      });
      const { campaignDir } = await engine.createCampaign({
        tenantId: "demo-tenant",
        brandId: "nordic-roast",
        mode: "pro",
        campaignId,
      });
      fs.mkdirSync(path.join(campaignDir, "drafts"), { recursive: true });
      fs.mkdirSync(path.join(campaignDir, "artifacts"), { recursive: true });
      fs.writeFileSync(
        path.join(campaignDir, "drafts", "master_hero_safe.md"),
        "故事母本：把不同產區風味整理成可在家比較的體驗盒。",
        "utf8",
      );
      fs.writeFileSync(path.join(campaignDir, "drafts", "copy_main.md"), "海報主標與 CTA", "utf8");
      fs.writeFileSync(path.join(campaignDir, "drafts", "copy_comic.md"), "四格漫畫：起承轉合。", "utf8");
      fs.writeFileSync(
        path.join(campaignDir, "artifacts", "02b_positioning.json"),
        JSON.stringify(
          {
            product_id: "prod_starter_box",
            primary_axis: "pain_anxiety",
            positioning_statement: "把不同產區風味整理成可在家比較的體驗盒。",
            target_segment: "喜歡在家手沖的咖啡愛好者",
            report_path: "drafts/02b_positioning.md",
          },
          null,
          2,
        ),
        "utf8",
      );
      fs.writeFileSync(
        path.join(campaignDir, "artifacts", "04_copy_bundle.json"),
        JSON.stringify(
          {
            product_id: "prod_starter_box",
            story_masters: [
              {
                master_id: "master_hero_safe",
                spice_tier: "safe",
                content_path: "drafts/master_hero_safe.md",
                selling_axis: "use_case",
                recommended_derivatives: ["social_post", "comic_4panel", "poster_copy"],
                pillar: "實用",
                perspective_lens: "practitioner",
                source_trigger: "evergreen_scene",
                topic_fingerprint: "nordic-box-safe",
              },
            ],
            copy_items: [
              {
                item_id: "social_1",
                channel: "threads",
                carrier_type: "social_post",
                content_path: "drafts/copy_main.md",
                derived_from_master_id: "master_hero_safe",
              },
              {
                item_id: "comic_1",
                channel: "instagram",
                carrier_type: "comic_4panel",
                content_path: "drafts/copy_comic.md",
                derived_from_master_id: "master_hero_safe",
                panels: comicPanels,
              },
            ],
          },
          null,
          2,
        ),
        "utf8",
      );

      const statePath = path.join(campaignDir, "campaign_state.json");
      const seededState = JSON.parse(fs.readFileSync(statePath, "utf8")) as any;
      for (const id of ["S0_CATALOG", "S1A_PM_MACRO", "S1B_PM_PRODUCT", "S2_STRATEGY", "S3_COPY"]) {
        const st = seededState.stages[id];
        if (!st) continue;
        st.status = "approved";
        st.attempts = 1;
        st.approved_at = "2026-12-23T00:00:00.000Z";
        st.output_paths =
          id === "S1B_PM_PRODUCT"
            ? ["artifacts/02b_positioning.json"]
            : id === "S3_COPY"
              ? ["artifacts/04_copy_bundle.json"]
              : [];
      }
      fs.writeFileSync(statePath, JSON.stringify(seededState, null, 2), "utf8");

      const artBrief = {
        report_path: "drafts/05_art_brief.md",
        brief_items: [
          baseBriefItem({
            derived_from_master_id: "master_hero_safe",
            source_item_id: "social_1",
          }),
          comicBriefItem(),
        ],
      };
      const vlmCalls: string[] = [];
      const streamFn: StreamFn = (_model, context) => {
        const userMessages = context.messages.filter((message: any) => message.role === "user");
        const last = userMessages[userMessages.length - 1] as any;
        let text = "";
        if (typeof last?.content === "string") {
          text = last.content;
        } else if (Array.isArray(last?.content)) {
          text = last.content
            .filter((part: any) => part?.type === "text")
            .map((part: any) => part.text)
            .join("\n");
        }
        if (text.includes("[CHECKER_GATE] 階段：S4_CREATIVE")) {
          return streamWithToolCalls([
            {
              type: "toolCall",
              id: "brief-review",
              name: "submit_contract",
              arguments: {
                verdict: "PASS",
                summary: "Art Brief 與故事母本及派生資產一致。",
                issues: [],
              },
            },
          ]);
        }
        if (text.includes("[CHECKER_GATE] 階段：VISUAL_QA:")) {
          const match = text.match(/\[CHECKER_GATE\] 階段：VISUAL_QA:([^:\n]+)/);
          vlmCalls.push(match?.[1] ?? "");
          const qa: VisualQaContract = {
            verdict: "PASS",
            score: 91,
            summary: "視覺品檢通過",
            text_artifact_detected: false,
            contrast_ok: true,
            subject_occluded: false,
            vlm_tags: ["chinese_text_ok", "contrast_ok"],
            issues: [{ severity: "info", message: "版面清楚。" }],
          };
          return streamWithToolCalls([
            {
              type: "toolCall",
              id: `vlm-${vlmCalls.length}`,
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
                  content: "# 視覺構想\n\n海報與四格漫畫 Art Brief。",
                },
              },
            ]);
          }
          return streamWithToolCalls([
            {
              type: "toolCall",
              id: "s4-submit",
              name: "submit_contract",
              arguments: artBrief as unknown as Record<string, unknown>,
            },
          ]);
        }
        throw new Error(`M7B mock 未預期提示：${text.slice(0, 240)}`);
      };

      const engine2 = new CampaignEngine({
        tenantsRoot: temp.tenantsRoot,
        registryDir,
        model: mockModel(),
        streamFn,
        imageAdapter: new MockImageAdapter(),
        layoutRenderer: new PlaywrightLayoutRenderer(),
      });
      let state = await engine2.resumeCampaign("demo-tenant", "nordic-roast", campaignId);
      expect(state.stages.S4_CREATIVE?.status).toBe("waiting_gate");
      await engine2.approveStage("demo-tenant", "nordic-roast", campaignId, "S4_CREATIVE");
      state = await engine2.resumeCampaign("demo-tenant", "nordic-roast", campaignId);
      expect(state.stages.S5_PRODUCTION?.status).toBe("waiting_gate");
      const manifestPath = path.join(campaignDir, "artifacts", "05_production_manifest.json");
      expect(fs.existsSync(manifestPath)).toBe(true);
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as any;
      expect(manifest.items).toHaveLength(2);
      const poster = manifest.items.find((item: any) => item.brief_id === "brief_poster");
      const comic = manifest.items.find((item: any) => item.brief_id === "brief_comic");
      expect(poster).toBeDefined();
      expect(comic).toBeDefined();
      expect(poster.master_id).toBe("master_hero_safe");
      expect(poster.item_id).toBe("social_1");
      expect(comic.master_id).toBe("master_hero_safe");
      expect(comic.item_id).toBe("comic_1");
      expect(comic.asset_type).toBe("comic_4panel");
      expect(comic.final_strategy).toBe("hybrid_bg_plus_layout");
      expect(vlmCalls).toHaveLength(2);
      const comicAbs = path.join(campaignDir, comic.final_path);
      expect(fs.existsSync(comicAbs)).toBe(true);
      expect(parseImageDimensions(fs.readFileSync(comicAbs))).toEqual({ width: 1080, height: 1080 });
      const posterAbs = path.join(campaignDir, poster.final_path);
      expect(parseImageDimensions(fs.readFileSync(posterAbs))).toEqual({ width: 1080, height: 1350 });
      expect(comic.vlm_summary).toBe("視覺品檢通過");
      expect(comic.vlm_flags).toEqual({
        text_artifact_detected: false,
        contrast_ok: true,
        subject_occluded: false,
      });

      await engine2.approveStage("demo-tenant", "nordic-roast", campaignId, "S5_PRODUCTION");
      state = await engine2.resumeCampaign("demo-tenant", "nordic-roast", campaignId);
      expect(state.stages.S6_VAULT?.status).toBe("approved");

      const tenantDir = path.join(temp.tenantsRoot, "demo-tenant");
      const db = CatalogDb.open(tenantDir);
      try {
        const assets = db.queryAssets({ brandId: "nordic-roast", campaignId });
        expect(assets).toHaveLength(2);
        const posterAsset = assets.find((asset) => asset.brief_id === "brief_poster");
        const comicAsset = assets.find((asset) => asset.brief_id === "brief_comic");
        expect(posterAsset?.lineage.master_id).toBe("master_hero_safe");
        expect(posterAsset?.lineage.item_id).toBe("social_1");
        expect(comicAsset?.lineage.master_id).toBe("master_hero_safe");
        expect(comicAsset?.lineage.item_id).toBe("comic_1");
      } finally {
        db.close();
      }

      const app = createUiApp({
        tenantsRoot: temp.tenantsRoot,
        registryDir,
        serveSpa: false,
      });
      const res = await app.request("/api/assets/demo-tenant/tree");
      expect(res.status).toBe(200);
      const body = (await res.json()) as any;
      expect(body.ok).toBe(true);
      expect(body.trees).toHaveLength(1);
      const master = body.trees[0];
      expect(master.master_id).toBe("master_hero_safe");
      expect(master.visual_assets).toHaveLength(2);
      expect(master.visual_assets.map((asset: any) => asset.asset_type).sort()).toEqual([
        "comic_4panel",
        "poster",
      ]);
      expect(master.visual_assets.every((asset: any) => asset.lineage.master_id === "master_hero_safe")).toBe(true);
    },
    60000,
  );
});

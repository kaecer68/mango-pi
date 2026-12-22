import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  PlaywrightLayoutRenderer,
  buildLayoutHtml,
  escapeHtml,
} from "../adapters/layout/layout-playwright";
import { generateMockPng } from "../adapters/image/image-mock";
import { parseImageDimensions } from "../core/db/asset-indexer";
import { repoRoot } from "./helpers/test-utils";

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "layout-playwright-test-"));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const designTokens = JSON.parse(
  fs.readFileSync(
    path.join(repoRoot(), "examples", "demo-tenant", "brands", "nordic-roast", "design-tokens.json"),
    "utf8",
  ),
) as Record<string, unknown>;

describe("Playwright 參數化 Layout Grammar 渲染", () => {
  it("escapeHtml 與 buildLayoutHtml 會轉義標題／品牌特殊字元，避免 HTML 注入", () => {
    expect(escapeHtml(`<script>alert("x")</script>&'`)).toBe(
      "&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&amp;&#39;",
    );
    const built = buildLayoutHtml({
      item: {
        dimensions: { width: 1080, height: 1350 },
        layout_grammar: { family: "full_bleed_scrim", alignment: "left" },
        visual_concept: { subject: "測試", mood: "冷靜", color_palette: [], negative_constraints: [] },
        typography_overlay: {
          enabled: true,
          headline: "<img src=x onerror=alert(1)>",
          subheadline: "副標 & <b>粗體</b>",
          cta_badge: "\"立即\"",
        },
      },
      designTokens: { ...designTokens, brand_name: "品牌<script>" },
      outputPath: "/tmp/unused.png",
      width: 1080,
      height: 1350,
    });
    expect(built.html).not.toContain("<img src=x");
    expect(built.html).not.toContain("品牌<script>");
    expect(built.html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(built.html).toContain("品牌&lt;script&gt;");
  });

  it("top_left CTA badge 與品牌 Logo 不重疊：logo 改靠右、badge 留在左側", () => {
    const built = buildLayoutHtml({
      item: {
        dimensions: { width: 1080, height: 1350 },
        layout_grammar: {
          family: "floating_card",
          alignment: "left",
          surface_style: "dark_glass",
          accent_variant: "primary",
          badge_position: "top_left",
        },
        visual_concept: { subject: "測試主題", mood: "冷靜", color_palette: [], negative_constraints: [] },
        typography_overlay: {
          enabled: true,
          headline: "主標題",
          subheadline: "副標題",
          cta_badge: "查看體驗盒",
          show_logo: true,
        },
      },
      designTokens,
      outputPath: "/tmp/unused-top-left.png",
      width: 1080,
      height: 1350,
    });
    const logoRule = built.html.match(/\.brand-logo\s*\{([^}]*)\}/)?.[1] ?? "";
    const badgeRule = built.html.match(/\.badge-top_left\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(logoRule).toContain("right:");
    expect(logoRule).toContain("left:auto");
    expect(logoRule).not.toMatch(/left:\s*\d/);
    expect(badgeRule).toContain("left:");
    // 兩者不會共用同一個 top+left 座標：logo 無 left 像素值，badge 有 left 像素值
    expect(/left:\s*\d+px/.test(logoRule)).toBe(false);
    expect(/left:\s*\d+px/.test(badgeRule)).toBe(true);
  });

  it(
    "真實 Chromium 渲染 full_bleed_scrim（4:5 1080×1350）與 editorial_split（16:9 1200×675）",
    async () => {
      const outDir = tempDir();
      const renderer = new PlaywrightLayoutRenderer();
      expect(renderer.findExecutable()).toBeTruthy();

      const bgVertical = path.join(outDir, "bg-vertical.png");
      fs.writeFileSync(bgVertical, generateMockPng(1080, 1350, ["#090a0e", "#101216", "#52f0be"]));
      const bgHorizontal = path.join(outDir, "bg-horizontal.png");
      fs.writeFileSync(bgHorizontal, generateMockPng(1200, 675, ["#101216", "#181b1f", "#eec469"]));

      const fullBleedOut = path.join(outDir, "full_bleed_scrim.png");
      const fullBleed = await renderer.render({
        item: {
          brief_id: "test_full_bleed",
          dimensions: { width: 1080, height: 1350 },
          layout_grammar: {
            family: "full_bleed_scrim",
            alignment: "left",
            surface_style: "dark_glass",
            accent_variant: "primary",
            badge_position: "top_left",
          },
          visual_concept: {
            subject: "北歐烘焙咖啡體驗盒。",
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
        },
        designTokens,
        backgroundPath: bgVertical,
        outputPath: fullBleedOut,
        width: 1080,
        height: 1350,
        aspectRatio: "4:5",
      });
      expect(fullBleed.family).toBe("full_bleed_scrim");
      expect(fullBleed.variables).toEqual({
        alignment: "left",
        surface_style: "dark_glass",
        accent_variant: "primary",
        badge_position: "top_left",
      });
      expect(fs.existsSync(fullBleedOut)).toBe(true);
      const fullBuf = fs.readFileSync(fullBleedOut);
      expect([...fullBuf.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
      expect(parseImageDimensions(fullBuf)).toEqual({ width: 1080, height: 1350 });

      const editorialOut = path.join(outDir, "editorial_split.png");
      const editorial = await renderer.render({
        item: {
          brief_id: "test_editorial",
          dimensions: { width: 1200, height: 675 },
          layout_grammar: {
            family: "editorial_split",
            alignment: "center",
            surface_style: "light_clean",
            accent_variant: "gold",
            badge_position: "bottom_right",
          },
          visual_concept: {
            subject: "北歐烘焙咖啡體驗盒",
            mood: "乾淨可信",
            color_palette: ["#101216", "#eec469"],
            negative_constraints: ["不可出現錯誤品牌名"],
            safe_zone_top_pct: 8,
            safe_zone_bottom_pct: 10,
          },
          typography_overlay: {
            enabled: true,
            headline: "先看證據，再談修法",
            subheadline: "抽樣 6 個頁面與 3 個站點檔，逐項附上規則原文。",
            cta_badge: "查看範例",
            show_logo: true,
          },
        },
        designTokens,
        backgroundPath: bgHorizontal,
        outputPath: editorialOut,
        width: 1200,
        height: 675,
        aspectRatio: "16:9",
      });
      expect(editorial.family).toBe("editorial_split");
      expect(editorial.variables).toEqual({
        alignment: "center",
        surface_style: "light_clean",
        accent_variant: "gold",
        badge_position: "bottom_right",
      });
      expect(fs.existsSync(editorialOut)).toBe(true);
      const editorialBuf = fs.readFileSync(editorialOut);
      expect([...editorialBuf.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
      expect(parseImageDimensions(editorialBuf)).toEqual({ width: 1200, height: 675 });
    },
    30000,
  );
});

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


const JPEG_RED_BASE64 =
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAAgACADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDzKiiiviT+oAooooAKKKKACiiigD//2Q==";
const JPEG_BLUE_BASE64 =
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAAgACADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDwqiiiv6VPlwooooAKKKKACiiigD//2Q==";

describe("UAT-009-FIX layout：JPEG 存成 .png 的 magic bytes 與單引號 data URI 回歸", () => {
  it("兩個不同顏色 JPEG-as-.png 渲染 full_bleed_scrim，HTML 用單引號 url('data:image/jpeg;base64,...') 且輸出 SHA-256 不同", async () => {
    const dir = tempDir();
    const red = path.join(dir, "bg-red.png");
    const blue = path.join(dir, "bg-blue.png");
    fs.writeFileSync(red, Buffer.from(JPEG_RED_BASE64, "base64"));
    fs.writeFileSync(blue, Buffer.from(JPEG_BLUE_BASE64, "base64"));
    const item: any = {
      brief_id: "AB-JPEG",
      asset_type: "poster",
      dimensions: { width: 540, height: 675 },
      layout_grammar: { family: "full_bleed_scrim", alignment: "left" },
      visual_concept: { subject: "測試", mood: "冷靜", color_palette: ["#0E1B2C"], negative_constraints: [] },
      typography_overlay: { enabled: true, headline: "底圖測試", subheadline: "JPEG magic bytes", cta_badge: "立即看" },
    };
    const htmlRed = buildLayoutHtml({
      item,
      designTokens,
      backgroundPath: red,
      outputPath: path.join(dir, "unused.png"),
      width: 540,
      height: 675,
    });
    expect(htmlRed.html).toContain("url('data:image/jpeg;base64,");
    expect(htmlRed.html).not.toContain('url("data:');
    const htmlBlue = buildLayoutHtml({
      item,
      designTokens,
      backgroundPath: blue,
      outputPath: path.join(dir, "unused.png"),
      width: 540,
      height: 675,
    });
    expect(htmlBlue.html).toContain("url('data:image/jpeg;base64,");
    expect(htmlBlue.html).not.toContain('url("data:');

    const renderer = new PlaywrightLayoutRenderer();
    const redOut = path.join(dir, "final-red.png");
    const blueOut = path.join(dir, "final-blue.png");
    await renderer.render({ item, designTokens, backgroundPath: red, outputPath: redOut, width: 540, height: 675, aspectRatio: "4:5" });
    await renderer.render({ item, designTokens, backgroundPath: blue, outputPath: blueOut, width: 540, height: 675, aspectRatio: "4:5" });
    const crypto = await import("node:crypto");
    const hashRed = crypto.createHash("sha256").update(fs.readFileSync(redOut)).digest("hex");
    const hashBlue = crypto.createHash("sha256").update(fs.readFileSync(blueOut)).digest("hex");
    expect(hashRed).not.toBe(hashBlue);
    expect(parseImageDimensions(fs.readFileSync(redOut))).toEqual({ width: 540, height: 675 });
  }, 40000);

  it("淺色品牌渲染 floating_card dark_glass 保持白字；typographic_hero 防重疊且淺色 kicker 自動切深色", () => {
    const lightTokens = {
      brand_name: "Light Brand",
      theme: {
        bg: "#f5f5f5",
        surface: "#ffffff",
        surface2: "#f5f5f5",
        fg: "#0f172a",
        muted: "#64748b",
        accent: "#0d9488",
        accent_fg: "#ffffff",
        gold: "#d97706",
      },
    };
    const floating = buildLayoutHtml({
      item: {
        brief_id: "AB-DARK-GLASS",
        layout_grammar: { family: "floating_card", surface_style: "dark_glass" },
        typography_overlay: { headline: "高對比測試", subheadline: "深色玻璃卡應為白字", show_logo: true },
      },
      designTokens: lightTokens,
      outputPath: "/tmp/unused-fc.png",
      width: 1080,
      height: 1350,
    });
    const fcCardMatch = floating.html.match(/class="fc-card" style="([^"]+)"/)?.[1] ?? "";
    expect(fcCardMatch).toContain("color: #f8fafc");
    expect(fcCardMatch).not.toContain("color: #0f172a");
    expect(floating.html).toContain('class="brand-logo" style="font-size:24px; font-weight:700; letter-spacing:0.04em; color:#f8fafc;');

    const hero = buildLayoutHtml({
      item: {
        brief_id: "AB-HERO",
        layout_grammar: { family: "typographic_hero", alignment: "left", accent_variant: "secondary" },
        typography_overlay: { headline: "不重疊標題", subheadline: "副標題不該壓到右圖", show_logo: true },
      },
      designTokens: lightTokens,
      outputPath: "/tmp/unused-hero.png",
      width: 1200,
      height: 1200,
    });
    const heroContent = hero.html.match(/class="content th-content" style="([^"]+)"/)?.[1] ?? "";
    expect(heroContent).toContain("max-width:56%");
    expect(heroContent).not.toContain("max-width:72%");
    const kicker = hero.html.match(/class="th-kicker" style="([^"]+)"/)?.[1] ?? "";
    expect(kicker).toContain("color:#0f172a");
  });
});

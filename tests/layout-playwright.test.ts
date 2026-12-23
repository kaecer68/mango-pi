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

describe("P1 art brief contract：必出聲明／必引提問句、solid_brand 色票與 headline 兩行上限", () => {
  const lightTokens = {
    brand_name: "Light Brand",
    theme: {
      bg: "#f7f8f6",
      surface: "#ffffff",
      surface2: "#edf2ee",
      fg: "#141c18",
      muted: "#4b5952",
      accent: "#0f766e",
      accent_fg: "#ffffff",
      gold: "#d97706",
    },
  };

  it("新欄位 required_disclaimer 渲染於 CTA badge 所屬 CTA 區（DOM 在 badge 之前）", () => {
    const built = buildLayoutHtml({
      item: {
        brief_id: "AB-P1",
        layout_grammar: {
          family: "full_bleed_scrim",
          alignment: "left",
          surface_style: "dark_glass",
          badge_position: "bottom_left",
        },
        typography_overlay: {
          enabled: true,
          headline: "主標題",
          cta_badge: "立即體驗",
          required_disclaimer: "它不是公開平台，也不會替你自動私訊誰。",
        },
        visual_concept: { subject: "測試", mood: "冷靜", color_palette: [], negative_constraints: [] },
      },
      designTokens: lightTokens,
      outputPath: "/tmp/unused-disclaimer.png",
      width: 1080,
      height: 1350,
    });
    const disclaimerIdx = built.html.indexOf('class="cta-disclaimer"');
    const badgeIdx = built.html.indexOf('class="badge badge-bottom_left"');
    expect(disclaimerIdx).toBeGreaterThan(-1);
    expect(badgeIdx).toBeGreaterThan(disclaimerIdx);
    expect(built.html).toContain("它不是公開平台，也不會替你自動私訊誰。");
    expect(built.html).toContain(".cta-zone .badge { order:3; position:static; }");
  });

  it("新欄位 required_cta_question 以純文字渲染，不產生連結或 QR", () => {
    const question = "你上一次想不起名字，是為了哪一件事？";
    const built = buildLayoutHtml({
      item: {
        brief_id: "AB-P1-Q",
        layout_grammar: {
          family: "typographic_hero",
          alignment: "center",
          surface_style: "solid_brand",
          accent_variant: "secondary",
        },
        typography_overlay: {
          enabled: true,
          headline: "想起的是誰懂這個，不是名字",
          subheadline: "忘記名字，用「誰懂這個」也能找。",
          cta_badge: "",
          required_cta_question: question,
        },
        visual_concept: {
          subject: "大字",
          mood: "直白",
          color_palette: ["#1F6FEB", "#0E1B2C", "#FFFFFF"],
          negative_constraints: [],
        },
      },
      designTokens: lightTokens,
      outputPath: "/tmp/unused-question.png",
      width: 1200,
      height: 1200,
    });
    expect(built.html).toContain(`<div class="cta-question"`);
    expect(built.html).toContain(question);
    expect(built.html).not.toMatch(/<a\b/i);
    expect(built.html).not.toMatch(/<img\b[^>]*qr/i);
    expect(built.html).not.toContain("class=\"badge ");
  });

  it("新欄位缺省時從 negative_constraints 的 [必出]／[必引] 擷取原文並去除註解；一般負面約束不產生文字", () => {
    const built = buildLayoutHtml({
      item: {
        brief_id: "AB-P1-LEGACY",
        layout_grammar: {
          family: "floating_card",
          surface_style: "dark_glass",
          badge_position: "bottom_right",
        },
        typography_overlay: {
          enabled: true,
          headline: "主標題",
          cta_badge: "先跑一次",
        },
        visual_concept: {
          subject: "測試",
          mood: "冷靜",
          color_palette: [],
          negative_constraints: [
            "[必出] 它不是公開平台，也不會替你自動私訊誰。（逐字取自 copy_poster_ts2.md，置於 CTA 上方；缺漏即退件）",
            "[必引] 你上一次想不起名字，是為了哪一件事？（逐字取自 copy_items[].pb03_x，不得改寫；此為本件唯一 CTA 元素，為文字提問句而非連結）",
            "不得出現亂碼",
            "[豁免] 本件無連結，不置邊界句",
          ],
        },
      },
      designTokens: lightTokens,
      outputPath: "/tmp/unused-legacy.png",
      width: 1200,
      height: 1200,
    });
    expect(built.html).toContain("它不是公開平台，也不會替你自動私訊誰。");
    expect(built.html).toContain("你上一次想不起名字，是為了哪一件事？");
    expect(built.html).not.toContain("逐字取自");
    expect(built.html).not.toContain("不得出現亂碼");
    expect(built.html).not.toContain("本件無連結");
  });

  it("新欄位優先於 legacy negative_constraints", () => {
    const built = buildLayoutHtml({
      item: {
        brief_id: "AB-P1-EXPLICIT",
        layout_grammar: { family: "full_bleed_scrim" },
        typography_overlay: {
          enabled: true,
          headline: "主標",
          cta_badge: "看更多",
          required_disclaimer: "新欄位聲明原文。",
        },
        visual_concept: {
          subject: "測試",
          mood: "冷靜",
          color_palette: [],
          negative_constraints: ["[必出] 舊的聲明原文。（逐字取自 copy.md）"],
        },
      },
      designTokens: lightTokens,
      outputPath: "/tmp/unused-explicit.png",
      width: 1080,
      height: 1350,
    });
    expect(built.html).toContain("新欄位聲明原文。");
    expect(built.html).not.toContain("舊的聲明原文");
  });

  it("typographic_hero solid_brand 使用 brief color_palette 實色（#1F6FEB）且不再是 #f7f8f6 淺底；缺省回退 design tokens", () => {
    const withBriefPalette = buildLayoutHtml({
      item: {
        brief_id: "AB-P1-SOLID",
        layout_grammar: {
          family: "typographic_hero",
          alignment: "center",
          surface_style: "solid_brand",
          accent_variant: "secondary",
        },
        typography_overlay: {
          enabled: true,
          headline: "想起的是誰懂這個，不是名字",
          subheadline: "忘記名字，用「誰懂這個」也能找。",
          cta_badge: "",
        },
        visual_concept: {
          subject: "大字",
          mood: "直白",
          color_palette: ["#1F6FEB", "#0E1B2C", "#5B8DEF", "#FFFFFF"],
          negative_constraints: [],
        },
      },
      designTokens: lightTokens,
      outputPath: "/tmp/unused-solid.png",
      width: 1200,
      height: 1200,
    });
    const thBg = withBriefPalette.html.match(/class="th-bg" style="([^"]+)"/)?.[1] ?? "";
    expect(thBg).toContain("background:#1F6FEB");
    expect(thBg).not.toContain("#f7f8f6");
    expect(withBriefPalette.html).not.toContain("#f7f8f6");
    const thContent = withBriefPalette.html.match(/class="content th-content" style="([^"]+)"/)?.[1] ?? "";
    expect(thContent).toContain("color:#f8fafc");

    const fallback = buildLayoutHtml({
      item: {
        brief_id: "AB-P1-SOLID-FALLBACK",
        layout_grammar: {
          family: "typographic_hero",
          alignment: "center",
          surface_style: "solid_brand",
        },
        typography_overlay: { enabled: true, headline: "品牌實色" },
        visual_concept: { subject: "主題", mood: "冷靜", color_palette: [], negative_constraints: [] },
      },
      designTokens: lightTokens,
      outputPath: "/tmp/unused-solid-fallback.png",
      width: 1200,
      height: 1200,
    });
    const fallbackBg = fallback.html.match(/class="th-bg" style="([^"]+)"/)?.[1] ?? "";
    expect(fallbackBg).toContain("background:#0f766e");
  });

  it("dark_glass 維持白字高對比（不回歸為深字）", () => {
    const built = buildLayoutHtml({
      item: {
        brief_id: "AB-P1-DARK",
        layout_grammar: { family: "floating_card", surface_style: "dark_glass" },
        typography_overlay: { enabled: true, headline: "高對比", subheadline: "深色玻璃卡", cta_badge: "立即看" },
      },
      designTokens: lightTokens,
      outputPath: "/tmp/unused-dark.png",
      width: 1080,
      height: 1350,
    });
    const fcCard = built.html.match(/class="fc-card" style="([^"]+)"/)?.[1] ?? "";
    expect(fcCard).toContain("color: #f8fafc");
    expect(fcCard).not.toContain("color: #0f172a");
  });

  it("AB-06 floating_card headline 字級收斂至卡片寬度內，DOM 實測最多兩行且不溢出卡片", async () => {
    const built = buildLayoutHtml({
      item: {
        brief_id: "AB-06",
        dimensions: { width: 1080, height: 1350 },
        layout_grammar: {
          family: "floating_card",
          alignment: "center",
          surface_style: "dark_glass",
          accent_variant: "primary",
          badge_position: "bottom_right",
        },
        typography_overlay: {
          enabled: true,
          headline: "見面前五分鐘，／你只有姓名與職稱",
          subheadline: "一個把名片變成可以回想的名單的地方。你講一句怎麼認識、聊到哪裡，它就替你留著。",
          cta_badge: "先跑一次自己的名單",
          show_logo: true,
          required_disclaimer: "它不是公開平台，也不會替你自動私訊誰。",
        },
        visual_concept: {
          subject: "人物看手機名片",
          mood: "克制",
          color_palette: ["#0E1B2C", "#1F6FEB", "#F4F7FB", "#FFFFFF"],
          negative_constraints: [],
          safe_zone_top_pct: 10,
          safe_zone_bottom_pct: 20,
        },
      },
      designTokens: lightTokens,
      outputPath: "/tmp/unused-ab06.png",
      width: 1080,
      height: 1350,
    });
    const h1Style = built.html.match(/<h1 class="headline" style="([^"]+)"/)?.[1] ?? "";
    const fontPx = Number(h1Style.match(/font-size:(\d+)px/)?.[1] ?? "0");
    expect(fontPx).toBeGreaterThan(0);
    expect(fontPx * 8).toBeLessThanOrEqual(Math.round(1080 * 0.65));
    expect(built.html).toContain(".fc-card .headline { display:-webkit-box; -webkit-line-clamp:2;");
    expect(built.html).toContain("見面前五分鐘，<br />你只有姓名與職稱");

    const { chromium } = await import("playwright-core");
    const renderer = new PlaywrightLayoutRenderer();
    const executablePath = renderer.findExecutable();
    expect(executablePath).toBeTruthy();
    const browser = await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
      args: ["--no-sandbox", "--disable-gpu"],
    });
    try {
      const page = await browser.newPage({ viewport: { width: 1080, height: 1350 } });
      await page.setContent(built.html, { waitUntil: "load" });
      const metrics = await page.evaluate(() => {
        const h1 = document.querySelector(".fc-card .headline") as HTMLElement | null;
        const card = document.querySelector(".fc-card") as HTMLElement | null;
        if (!h1 || !card) return null;
        const range = document.createRange();
        range.selectNodeContents(h1);
        const tops = new Set<number>();
        for (const rect of Array.from(range.getClientRects())) {
          if (rect.width > 0 && rect.height > 0) tops.add(Math.round(rect.top));
        }
        const h1Rect = h1.getBoundingClientRect();
        const cardRect = card.getBoundingClientRect();
        return {
          lines: tops.size,
          text: h1.textContent ?? "",
          overflowX: h1.scrollWidth > h1.clientWidth + 1,
          insideCard:
            h1Rect.left >= cardRect.left - 1 &&
            h1Rect.right <= cardRect.right + 1 &&
            h1Rect.top >= cardRect.top - 1 &&
            h1Rect.bottom <= cardRect.bottom + 1,
        };
      });
      expect(metrics).not.toBeNull();
      expect(metrics!.text).toContain("職稱");
      expect(metrics!.lines).toBeLessThanOrEqual(2);
      expect(metrics!.overflowX).toBe(false);
      expect(metrics!.insideCard).toBe(true);
      await page.close();
    } finally {
      await browser.close();
    }
  }, 30000);

  it("typographic_hero 無 badge 的底部 cta-question 不與 subheadline 重疊（AB-03 類似案例 DOM bounding box）", async () => {
    const question = "你上一次想不起名字，是為了哪一件事？";
    const built = buildLayoutHtml({
      item: {
        brief_id: "AB-03-LIKE",
        dimensions: { width: 1200, height: 1200 },
        layout_grammar: {
          family: "typographic_hero",
          alignment: "center",
          surface_style: "solid_brand",
          accent_variant: "secondary",
          badge_position: "bottom_right",
        },
        typography_overlay: {
          enabled: true,
          headline: "想起的是誰懂這個，不是名字",
          subheadline: "忘記名字，用「誰懂這個」也能找。",
          cta_badge: "",
          show_logo: true,
          required_cta_question: question,
        },
        visual_concept: {
          subject: "大字",
          mood: "直白",
          color_palette: ["#1F6FEB", "#0E1B2C", "#5B8DEF", "#FFFFFF"],
          negative_constraints: [],
          safe_zone_top_pct: 12,
          safe_zone_bottom_pct: 20,
        },
      },
      designTokens: lightTokens,
      outputPath: "/tmp/unused-ab03-like.png",
      width: 1200,
      height: 1200,
    });
    expect(built.html).toContain('class="cta-zone cta-zone-flow"');
    expect(built.html).toContain(question);

    const { chromium } = await import("playwright-core");
    const renderer = new PlaywrightLayoutRenderer();
    const executablePath = renderer.findExecutable();
    expect(executablePath).toBeTruthy();
    const browser = await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
      args: ["--no-sandbox", "--disable-gpu"],
    });
    try {
      const page = await browser.newPage({ viewport: { width: 1200, height: 1200 } });
      await page.setContent(built.html, { waitUntil: "load" });
      const metrics = await page.evaluate(() => {
        const rectOf = (selector: string) => {
          const el = document.querySelector(selector) as HTMLElement | null;
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { top: r.top, bottom: r.bottom, left: r.left, right: r.right };
        };
        const h1 = document.querySelector(".headline") as HTMLElement | null;
        let headlineLines = 0;
        if (h1) {
          const range = document.createRange();
          range.selectNodeContents(h1);
          const tops = new Set<number>();
          for (const rect of Array.from(range.getClientRects())) {
            if (rect.width > 0 && rect.height > 0) tops.add(Math.round(rect.top));
          }
          headlineLines = tops.size;
        }
        return {
          headline: rectOf(".headline"),
          subheadline: rectOf(".subheadline"),
          question: rectOf(".cta-question"),
          headlineLines,
        };
      });
      expect(metrics).not.toBeNull();
      const { headline, subheadline, question: questionRect, headlineLines } = metrics!;
      expect(headline).not.toBeNull();
      expect(subheadline).not.toBeNull();
      expect(questionRect).not.toBeNull();
      expect(headlineLines).toBeLessThanOrEqual(2);
      // 三個區塊垂直依序排列且互不相交
      expect(headline!.bottom).toBeLessThanOrEqual(subheadline!.top + 1);
      expect(subheadline!.bottom).toBeLessThanOrEqual(questionRect!.top + 1);
      expect(questionRect!.bottom).toBeLessThanOrEqual(1200);
      await page.close();
    } finally {
      await browser.close();
    }
  }, 30000);
});

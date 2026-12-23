import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";

export type LayoutFamily =
  | "full_bleed_scrim"
  | "editorial_split"
  | "floating_card"
  | "typographic_hero"
  | "comic_4panel_grid";
export type LayoutAlignment = "left" | "center" | "right";
export type SurfaceStyle = "dark_glass" | "light_clean" | "solid_brand" | "minimal_border";
export type AccentVariant = "primary" | "secondary" | "gold" | "muted";
export type BadgePosition = "top_left" | "top_right" | "bottom_left" | "bottom_right";

export interface LayoutGrammar {
  family: LayoutFamily;
  alignment?: LayoutAlignment;
  surface_style?: SurfaceStyle;
  accent_variant?: AccentVariant;
  badge_position?: BadgePosition;
}

export interface ComicPanelInput {
  panel_no?: number;
  beat?: string;
  scene_visual?: string;
  caption?: string;
  dialogue_or_vo?: string;
}

export interface LayoutBriefItem {
  brief_id?: string;
  asset_type?: string;
  derived_from_master_id?: string;
  source_item_id?: string;
  comic_panels?: ComicPanelInput[];
  storyboard_bridge?: Record<string, unknown>;
  dimensions?: { width: number; height: number };
  aspect_ratio?: string;
  layout_grammar?: Partial<LayoutGrammar>;
  visual_concept?: {
    subject?: string;
    mood?: string;
    color_palette?: string[];
    negative_constraints?: string[];
    safe_zone_top_pct?: number;
    safe_zone_bottom_pct?: number;
  };
  typography_overlay?: {
    enabled?: boolean;
    headline?: string;
    subheadline?: string;
    cta_badge?: string;
    show_logo?: boolean;
    /** 必出聲明原文（例如負責任邊界句）；渲染於 CTA badge 上方。 */
    required_disclaimer?: string;
    /** 必引 CTA 提問句原文；以純文字渲染，不產生連結或 QR。 */
    required_cta_question?: string;
  };
}

export interface LayoutRenderInput {
  item: LayoutBriefItem;
  designTokens?: Record<string, unknown>;
  backgroundPath?: string;
  panelImagePaths?: string[];
  outputPath: string;
  width: number;
  height: number;
  aspectRatio?: string;
}

export interface LayoutRenderResult {
  outputPath: string;
  width: number;
  height: number;
  family: LayoutFamily;
  variables: {
    alignment: LayoutAlignment;
    surface_style: SurfaceStyle;
    accent_variant: AccentVariant;
    badge_position: BadgePosition;
  };
}

export interface LayoutRenderer {
  render(input: LayoutRenderInput): Promise<LayoutRenderResult>;
}

export interface PlaywrightLayoutOptions {
  executablePath?: string;
  browserCacheDir?: string;
  launchArgs?: string[];
}

/** 將四格漫畫節拍正規化為純繁體中文（去除 setup/friction/stakes/resolution 等英文技術詞）。 */
export function formatComicBeat(raw: string | undefined, idx: number): string {
  const beatFallback = ["起", "承", "轉", "合"];
  const fallback = beatFallback[idx] ?? `第${idx + 1}格`;
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return fallback;
  const englishMap: Record<string, string> = {
    setup: "起",
    friction: "承",
    stakes: "轉",
    twist: "轉",
    turn: "轉",
    resolution: "合",
    payoff: "合",
    cta: "合",
  };
  const lower = trimmed.toLowerCase();
  if (englishMap[lower]) return englishMap[lower]!;
  // 含有中文字時，移除夾雜的英文技術詞與多餘空白
  if (/[\u4e00-\u9fff]/.test(trimmed)) {
    const zhOnly = trimmed.replace(/[A-Za-z][A-Za-z0-9_-]*/g, "").replace(/\s+/g, " ").trim();
    return zhOnly || fallback;
  }
  return trimmed;
}

/** 將純文字跳脫 HTML，並把換行或中文分行斜線「／」轉為 <br />，避免斜線直接印在海報上。 */
export function formatMultilineHtml(raw: unknown): string {
  return escapeHtml(raw)
    .replace(/\r?\n/g, "<br />")
    .replace(/\s*／\s*/g, "<br />");
}

export function escapeHtml(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (char) => {
    switch (char) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      case "'":
        return "&#39;";
      default:
        return char;
    }
  });
}

function walkFindFile(root: string, names: Set<string>, maxDepth: number): string | undefined {
  const stack: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
  while (stack.length > 0) {
    const { dir, depth } = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isFile() && names.has(entry.name)) {
        return full;
      }
      if (entry.isDirectory() && depth < maxDepth && entry.name !== "Frameworks") {
        stack.push({ dir: full, depth: depth + 1 });
      }
    }
  }
  return undefined;
}

function sortedVersionDirs(cacheDir: string, prefix: string): string[] {
  if (!fs.existsSync(cacheDir)) return [];
  const dirs = fs
    .readdirSync(cacheDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith(prefix))
    .map((entry) => {
      const suffix = entry.name.slice(prefix.length);
      return { name: entry.name, version: /^\d+$/.test(suffix) ? Number(suffix) : -1 };
    })
    .filter((item) => item.version >= 0)
    .sort((a, b) => b.version - a.version)
    .map((item) => path.join(cacheDir, item.name));
  return dirs;
}

/** 自動探索本機 Playwright Chromium：env → macOS/Linux ms-playwright 快取 → Playwright 預設路徑。 */
export function findChromiumExecutable(options: PlaywrightLayoutOptions = {}): string | undefined {
  const envPath = options.executablePath ?? process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  if (envPath && fs.existsSync(envPath)) return envPath;

  const cacheDirs = options.browserCacheDir
    ? [options.browserCacheDir]
    : [
        path.join(os.homedir(), "Library", "Caches", "ms-playwright"),
        path.join(os.homedir(), ".cache", "ms-playwright"),
      ];
  const chromiumNames = new Set(["Google Chrome for Testing", "Chromium", "chrome"]);
  const headlessNames = new Set(["chrome-headless-shell"]);
  for (const cacheDir of cacheDirs) {
    for (const dir of sortedVersionDirs(cacheDir, "chromium-")) {
      const found = walkFindFile(dir, chromiumNames, 7);
      if (found) return found;
    }
    for (const dir of sortedVersionDirs(cacheDir, "chromium_headless_shell-")) {
      const found = walkFindFile(dir, headlessNames, 5);
      if (found) return found;
    }
  }
  try {
    const defaultPath = chromium.executablePath();
    if (defaultPath && fs.existsSync(defaultPath)) return defaultPath;
  } catch {
    // ignore
  }
  return undefined;
}

const MANDATED_MARKER_RE = /^(\[(必出|必引)\])\s*([\s\S]+)$/;

function stripMandatedNote(raw: string): string {
  return raw
    .replace(/（[^）]*逐字取自[^）]*）/g, "")
    .replace(/\([^)]*逐字取自[^)]*\)/g, "")
    .trim();
}

export interface RequiredBriefText {
  disclaimer?: string;
  ctaQuestion?: string;
}

/**
 * 取得必出聲明與必引 CTA 提問句原文。
 * 優先採用 typography_overlay 新欄位；缺省時才從 visual_concept.negative_constraints
 * 的 [必出]／[必引] 條目擷取（去除標記與「（逐字取自…）」註解）。
 * 一般負面約束（無標記）不產生任何文字。
 */
export function resolveRequiredBriefText(item: LayoutBriefItem): RequiredBriefText {
  const overlay = item.typography_overlay ?? {};
  const explicitDisclaimer =
    typeof overlay.required_disclaimer === "string" ? overlay.required_disclaimer.trim() : "";
  const explicitQuestion =
    typeof overlay.required_cta_question === "string" ? overlay.required_cta_question.trim() : "";
  const legacyDisclaimer: string[] = [];
  const legacyQuestion: string[] = [];
  const constraints = Array.isArray(item.visual_concept?.negative_constraints)
    ? item.visual_concept!.negative_constraints
    : [];
  for (const raw of constraints) {
    if (typeof raw !== "string") continue;
    const match = raw.trim().match(MANDATED_MARKER_RE);
    if (!match) continue;
    const text = stripMandatedNote(match[3] ?? "");
    if (!text) continue;
    if (match[2] === "必出") legacyDisclaimer.push(text);
    else legacyQuestion.push(text);
  }
  const disclaimer = explicitDisclaimer || legacyDisclaimer.join(" ");
  const ctaQuestion = explicitQuestion || legacyQuestion.join(" ");
  return {
    ...(disclaimer ? { disclaimer } : {}),
    ...(ctaQuestion ? { ctaQuestion } : {}),
  };
}

function sanitizeColor(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  if (/^#[0-9a-fA-F]{3,8}$/.test(trimmed)) return trimmed;
  if (/^rgba?\(\s*[\d.%\s,]+\)$/.test(trimmed)) return trimmed;
  if (/^[a-zA-Z]+$/.test(trimmed)) return trimmed;
  return fallback;
}

interface Palette {
  bg: string;
  surface: string;
  surface2: string;
  fg: string;
  muted: string;
  accent: string;
  accentFg: string;
  gold: string;
}

function getPalette(tokens: Record<string, unknown> | undefined): Palette {
  const theme = (tokens?.theme && typeof tokens.theme === "object"
    ? tokens.theme
    : {}) as Record<string, unknown>;
  const colors = (tokens?.colors && typeof tokens.colors === "object"
    ? tokens.colors
    : {}) as Record<string, unknown>;
  const pick = (key: string, fallback: string): string =>
    sanitizeColor(theme[key] ?? colors[key], fallback);
  return {
    bg: pick("bg", "#090a0e"),
    surface: pick("surface", "#101216"),
    surface2: pick("surface2", "#181b1f"),
    fg: pick("fg", "#f2f6f4"),
    muted: pick("muted", "#9aa6a1"),
    accent: pick("accent", "#52f0be"),
    accentFg: pick("accent_fg", "#06281d"),
    gold: pick("gold", "#eec469"),
  };
}

function detectImageMime(buffer: Buffer): string | undefined {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return "image/png";
  }
  if (
    buffer.length >= 12 &&
    buffer.toString("ascii", 0, 4) === "RIFF" &&
    buffer.toString("ascii", 8, 12) === "WEBP"
  ) {
    return "image/webp";
  }
  if (
    buffer.length >= 4 &&
    buffer[0] === 0x47 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x38
  ) {
    return "image/gif";
  }
  return undefined;
}

function dataUriForFile(filePath?: string): string | undefined {
  if (!filePath || !fs.existsSync(filePath)) return undefined;
  const buffer = fs.readFileSync(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const mime =
    detectImageMime(buffer) ??
    (ext === ".jpg" || ext === ".jpeg"
      ? "image/jpeg"
      : ext === ".webp"
        ? "image/webp"
        : ext === ".gif"
          ? "image/gif"
          : "image/png");
  const base64 = buffer.toString("base64");
  return `data:${mime};base64,${base64}`;
}

function isLightHexColor(color: string): boolean {
  const match = color.trim().match(/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/);
  if (!match) return false;
  let hex = match[1]!;
  if (hex.length === 3) {
    hex = hex
      .split("")
      .map((ch) => ch + ch)
      .join("");
  }
  const r = Number.parseInt(hex.slice(0, 2), 16);
  const g = Number.parseInt(hex.slice(2, 4), 16);
  const b = Number.parseInt(hex.slice(4, 6), 16);
  const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return luminance > 0.65;
}

function extractBriefPalette(item: LayoutBriefItem): string[] {
  const raw = item.visual_concept?.color_palette;
  if (!Array.isArray(raw)) return [];
  const colors: string[] = [];
  for (const value of raw) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (trimmed && sanitizeColor(trimmed, "") === trimmed) colors.push(trimmed);
  }
  return colors;
}

function textWidthUnits(text: string): number {
  let units = 0;
  for (const ch of Array.from(text)) {
    if (/\s/.test(ch)) units += 0.35;
    else if (/[\u0000-\u00ff]/.test(ch)) units += 0.6;
    else units += 1;
  }
  return units;
}

/**
 * 依容器可用寬度計算標題字級：顯式分行（換行或「／」）最多兩行且不溢出容器。
 * 取「最長單行」與「總字數／2」的較大需求，確保單行不超寬、自然換行也不超過兩行。
 */
export function fitHeadlineFontSize(
  rawHeadline: string,
  availableWidth: number,
  baseFontSize: number,
  options: { minFontSize?: number; safety?: number } = {},
): number {
  const lines = String(rawHeadline ?? "")
    .split(/\r?\n|\s*／\s*/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return baseFontSize;
  const lineUnits = lines.map((line) => textWidthUnits(line));
  const totalUnits = lineUnits.reduce((sum, value) => sum + value, 0);
  // 單行標題允許自然換成兩行；已顯式分行者，每一行都必須放得下且總行數不超過兩行。
  const twoLineUnits = Math.ceil(totalUnits / 2);
  const requiredUnits = lines.length === 1 ? twoLineUnits : Math.max(...lineUnits, twoLineUnits);
  if (!Number.isFinite(requiredUnits) || requiredUnits <= 0 || availableWidth <= 0) {
    return baseFontSize;
  }
  const safety = options.safety ?? 0.96;
  const fit = Math.floor((availableWidth * safety) / requiredUnits);
  const minFontSize = options.minFontSize ?? Math.max(16, Math.round(baseFontSize * 0.4));
  return Math.max(minFontSize, Math.min(baseFontSize, fit));
}

function estimateTextBlockHeight(
  text: string,
  fontSize: number,
  maxWidth: number,
  paddingX: number,
  paddingY: number,
  lineHeight = 1.45,
): number {
  const innerWidth = Math.max(1, maxWidth - paddingX * 2);
  const textUnits = textWidthUnits(text);
  const lines = Math.max(1, Math.ceil((textUnits * fontSize) / innerWidth));
  return lines * fontSize * lineHeight + paddingY * 2;
}

/** 估計底部 CTA 區塊高度，供 typographic_hero 內容區保留底部空間，避免文字重疊。 */
function estimateCtaZoneHeight(args: {
  disclaimer?: string;
  ctaQuestion?: string;
  ctaBadge?: boolean;
  maxWidth: number;
  disclaimerFontPx: number;
  questionFontPx: number;
  badgeFontPx: number;
}): number {
  const heights: number[] = [];
  if (args.disclaimer) {
    heights.push(
      estimateTextBlockHeight(args.disclaimer, args.disclaimerFontPx, args.maxWidth, 16, 10),
    );
  }
  if (args.ctaQuestion) {
    heights.push(
      estimateTextBlockHeight(args.ctaQuestion, args.questionFontPx, args.maxWidth, 20, 12),
    );
  }
  if (args.ctaBadge) heights.push(args.badgeFontPx + 28 + 2);
  if (heights.length === 0) return 0;
  const gapTotal = (heights.length - 1) * 12;
  return Math.ceil(heights.reduce((sum, value) => sum + value, 0) + gapTotal);
}

function surfaceCss(
  surface: SurfaceStyle,
  palette: Palette,
  solidBrand?: { bg: string; fg: string },
): string {
  switch (surface) {
    case "light_clean":
      return `background: rgba(255,255,255,0.92); color: #141c18; border: 1px solid rgba(20,28,24,0.12);`;
    case "solid_brand": {
      const bg = solidBrand?.bg ?? palette.accent;
      const fg = solidBrand?.fg ?? palette.accentFg;
      return `background: ${bg}; color: ${fg}; border: 1px solid ${bg};`;
    }
    case "minimal_border":
      return `background: rgba(9,10,14,0.38); color: #f8fafc; border: 1px solid rgba(255,255,255,0.42); backdrop-filter: blur(4px);`;
    case "dark_glass":
    default:
      return `background: rgba(16,18,22,0.72); color: #f8fafc; border: 1px solid rgba(255,255,255,0.18); backdrop-filter: blur(18px);`;
  }
}

function accentForVariant(variant: AccentVariant, palette: Palette): string {
  if (variant === "gold") return palette.gold;
  if (variant === "secondary") return palette.surface2;
  if (variant === "muted") return palette.muted;
  return palette.accent;
}

export interface BuiltLayoutHtml {
  html: string;
  family: LayoutFamily;
  variables: LayoutRenderResult["variables"];
}

export function buildLayoutHtml(input: LayoutRenderInput): BuiltLayoutHtml {
  const palette = getPalette(input.designTokens);
  const item = input.item;
  const grammar = item.layout_grammar ?? {};
  const family: LayoutFamily = grammar.family ?? "full_bleed_scrim";
  const alignment: LayoutAlignment = grammar.alignment ?? "left";
  const surfaceStyle: SurfaceStyle = grammar.surface_style ?? "dark_glass";
  const accentVariant: AccentVariant = grammar.accent_variant ?? "primary";
  const badgePosition: BadgePosition = grammar.badge_position ?? "bottom_right";
  const width = input.width;
  const height = input.height;
  const brandName = escapeHtml(
    typeof input.designTokens?.brand_name === "string" ? input.designTokens.brand_name : "品牌",
  );
  const overlay = item.typography_overlay ?? {};
  const headlineRaw = overlay.headline ?? item.visual_concept?.subject ?? "以可驗證的證據，說清楚品牌價值";
  const headline = formatMultilineHtml(headlineRaw);
  const subheadline = formatMultilineHtml(overlay.subheadline ?? "");
  const ctaBadge = escapeHtml(overlay.cta_badge ?? "");
  const requiredText = resolveRequiredBriefText(item);
  const disclaimerText = requiredText.disclaimer ?? "";
  const ctaQuestionText = requiredText.ctaQuestion ?? "";
  const showLogo = overlay.show_logo !== false;
  const topPct = Math.min(40, Math.max(0, item.visual_concept?.safe_zone_top_pct ?? 8));
  const bottomPct = Math.min(40, Math.max(0, item.visual_concept?.safe_zone_bottom_pct ?? 10));
  const topPx = Math.round((height * topPct) / 100);
  const bottomPx = Math.round((height * bottomPct) / 100);
  const sidePx = Math.round(width * 0.075);
  const accent = accentForVariant(accentVariant, palette);
  const briefPalette = extractBriefPalette(item);
  const briefPrimary = briefPalette[0];
  const solidBrandBg = briefPrimary ?? palette.accent;
  const solidBrandFg = isLightHexColor(solidBrandBg) ? "#0f172a" : "#f8fafc";
  const surfaceStyleCss = surfaceCss(surfaceStyle, palette, { bg: solidBrandBg, fg: solidBrandFg });
  const bgUri = dataUriForFile(input.backgroundPath);
  const bgFallbackStart = briefPalette[0] ?? palette.bg;
  const bgFallbackMid = briefPalette[1] ?? palette.surface2;
  const bgFallbackEnd = briefPalette[2] ?? briefPalette[0] ?? palette.accent;
  const bgCss = bgUri
    ? `background-image: url('${bgUri}'); background-size: cover; background-position: center;`
    : `background: linear-gradient(135deg, ${bgFallbackStart} 0%, ${bgFallbackMid} 55%, ${bgFallbackEnd} 140%);`;
  const alignCss =
    alignment === "center" ? "text-align: center; align-items: center;" : alignment === "right" ? "text-align: right; align-items: flex-end;" : "text-align: left; align-items: flex-start;";

  const isLightCanvas = surfaceStyle === "light_clean";
  const heroBg = isLightCanvas
    ? "#f8fafc"
    : surfaceStyle === "solid_brand"
      ? solidBrandBg
      : palette.bg;
  const heroIsLightBg = isLightCanvas || isLightHexColor(heroBg);
  const heroTextColor = heroIsLightBg
    ? "#0f172a"
    : surfaceStyle === "solid_brand"
      ? solidBrandFg
      : palette.fg;
  const heroKickerColor =
    heroIsLightBg && (isLightCanvas || isLightHexColor(accent)) ? "#0f172a" : accent;
  const panelTextColor =
    surfaceStyle === "light_clean"
      ? "#0f172a"
      : surfaceStyle === "solid_brand"
        ? solidBrandFg
        : "#f8fafc";
  const previewFrameBorder = isLightCanvas
    ? "2px solid rgba(15,23,42,0.32)"
    : `2px solid ${accent}`;
  const previewFrameShadow = isLightCanvas
    ? "0 18px 42px rgba(15,23,42,0.24), 0 4px 12px rgba(15,23,42,0.16)"
    : "0 18px 50px rgba(0,0,0,0.35)";
  const logoPositionCss =
    badgePosition === "top_left" && ctaBadge
      ? `right:${sidePx}px; left:auto;`
      : `left:${sidePx}px; right:auto;`;
  const logoHtml = showLogo
    ? `<div class="brand-logo" style="font-size:${Math.max(18, Math.round(width * 0.022))}px; font-weight:700; letter-spacing:0.04em;">${brandName}</div>`
    : "";
  const ctaHtml = ctaBadge
    ? `<div class="badge badge-${badgePosition}" style="background:${accent}; color:${palette.accentFg};">${ctaBadge}</div>`
    : "";
  const ctaEdgePx = Math.max(24, Math.round(height * 0.045));
  const disclaimerFontPx = Math.max(15, Math.round(Math.min(width, height) * 0.021));
  const questionFontPx = Math.max(18, Math.round(Math.min(width, height) * 0.03));
  const disclaimerHtml = disclaimerText
    ? `<div class="cta-disclaimer" style="font-size:${disclaimerFontPx}px;">${escapeHtml(disclaimerText)}</div>`
    : "";
  const questionHtml = ctaQuestionText
    ? `<div class="cta-question" style="font-size:${questionFontPx}px;">${escapeHtml(ctaQuestionText)}</div>`
    : "";
  const hasCtaZone = Boolean(disclaimerHtml || questionHtml || ctaHtml);
  const ctaZoneHtml = hasCtaZone
    ? ctaBadge
      ? `<div class="cta-zone cta-zone-${badgePosition}">${disclaimerHtml}${questionHtml}${ctaHtml}</div>`
      : `<div class="cta-zone cta-zone-flow" style="left:${sidePx}px; right:${sidePx}px; bottom:${Math.max(24, bottomPx)}px; max-width:none; align-items:${alignment === "center" ? "center" : alignment === "right" ? "flex-end" : "flex-start"}; text-align:${alignment};">${disclaimerHtml}${questionHtml}${ctaHtml}</div>`
    : "";
  const badgeFontPx = Math.max(18, Math.round(width * 0.022));
  const ctaZoneEstimatedHeight = hasCtaZone
    ? estimateCtaZoneHeight({
        disclaimer: disclaimerText || undefined,
        ctaQuestion: ctaQuestionText || undefined,
        ctaBadge: Boolean(ctaBadge),
        maxWidth: ctaBadge ? Math.round(width * 0.72) : width - sidePx * 2,
        disclaimerFontPx,
        questionFontPx,
        badgeFontPx,
      })
    : 0;
  // typographic_hero 內容為滿版垂直置中，需把底部 CTA 區高度計入 padding-bottom 保留區。
  const heroBottomReservePx = hasCtaZone ? ctaZoneEstimatedHeight + 24 : 0;
  const baseCss = `
    * { box-sizing: border-box; }
    html, body { margin:0; padding:0; width:${width}px; height:${height}px; overflow:hidden; }
    body { font-family: 'Noto Sans TC', 'PingFang TC', 'Heiti TC', 'Microsoft JhengHei', sans-serif; position:relative; }
    .brand-logo { position:absolute; top:${Math.max(24, Math.round(height * 0.045))}px; ${logoPositionCss} z-index:6; opacity:0.95; }
    .badge { position:absolute; z-index:7; padding:14px 24px; border-radius:999px; font-size:${Math.max(18, Math.round(width * 0.022))}px; font-weight:700; letter-spacing:0.03em; box-shadow:0 8px 24px rgba(0,0,0,0.22); }
    .badge-top_left { top:${Math.max(24, Math.round(height * 0.045))}px; left:${sidePx}px; }
    .badge-top_right { top:${Math.max(24, Math.round(height * 0.045))}px; right:${sidePx}px; }
    .badge-bottom_left { bottom:${Math.max(24, Math.round(height * 0.045))}px; left:${sidePx}px; }
    .badge-bottom_right { bottom:${Math.max(24, Math.round(height * 0.045))}px; right:${sidePx}px; }
    .cta-zone { position:absolute; z-index:7; display:flex; flex-direction:column; gap:12px; max-width:72%; }
    .cta-zone-bottom_left { bottom:${ctaEdgePx}px; left:${sidePx}px; align-items:flex-start; text-align:left; }
    .cta-zone-bottom_right { bottom:${ctaEdgePx}px; right:${sidePx}px; align-items:flex-end; text-align:right; }
    .cta-zone-top_left { top:${ctaEdgePx}px; left:${sidePx}px; align-items:flex-start; text-align:left; }
    .cta-zone-top_right { top:${ctaEdgePx}px; right:${sidePx}px; align-items:flex-end; text-align:right; }
    .cta-zone .badge { order:3; position:static; }
    .cta-disclaimer { order:1; max-width:100%; padding:10px 16px; border-radius:12px; background:rgba(15,23,42,0.78); color:#f8fafc; border:1px solid rgba(255,255,255,0.2); font-weight:600; line-height:1.45; text-align:left; }
    .cta-question { order:2; max-width:100%; padding:12px 20px; border-radius:16px; background:rgba(15,23,42,0.78); color:#f8fafc; border:1px solid rgba(255,255,255,0.24); font-weight:700; line-height:1.45; text-align:left; }
    .headline { font-size:${Math.round(Math.min(width, height) * 0.086)}px; line-height:1.18; font-weight:800; letter-spacing:-0.015em; margin:0; text-wrap:balance; }
    .fc-card .headline { display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden; }
    .subheadline { font-size:${Math.round(Math.min(width, height) * 0.034)}px; line-height:1.55; margin-top:20px; opacity:0.88; max-width:${Math.round(width * 0.62)}px; }
    .content { position:relative; z-index:4; display:flex; flex-direction:column; justify-content:center; width:100%; height:100%; }
  `;
  let body = "";
  if (family === "full_bleed_scrim") {
    const gradient =
      alignment === "left"
        ? `linear-gradient(90deg, rgba(0,0,0,0.82) 0%, rgba(0,0,0,0.42) 52%, rgba(0,0,0,0.08) 100%)`
        : alignment === "right"
          ? `linear-gradient(270deg, rgba(0,0,0,0.82) 0%, rgba(0,0,0,0.42) 52%, rgba(0,0,0,0.08) 100%)`
          : `linear-gradient(180deg, rgba(0,0,0,0.35) 0%, rgba(0,0,0,0.76) 100%)`;
    const scrimLogoHtml = showLogo
      ? `<div class="brand-logo" style="font-size:${Math.max(18, Math.round(width * 0.022))}px; font-weight:700; letter-spacing:0.04em; color:#f8fafc; text-shadow:0 2px 12px rgba(0,0,0,0.45);">${brandName}</div>`
      : "";
    body = `
      <div class="fb-bg" style="position:absolute; inset:0; ${bgCss}"></div>
      <div class="fb-scrim" style="position:absolute; inset:0; background:${gradient};"></div>
      ${scrimLogoHtml}
      <div class="content fb-content" style="padding:${topPx}px ${sidePx}px ${bottomPx}px; ${alignCss} color:#f8fafc; text-shadow:0 2px 12px rgba(0,0,0,0.45);">
        <h1 class="headline">${headline}</h1>
        ${subheadline ? `<p class="subheadline">${subheadline}</p>` : ""}
      </div>
      ${ctaZoneHtml}
    `;
  } else if (family === "editorial_split") {
    const vertical = height >= width;
    const layoutCss = vertical
      ? `grid-template-columns: 1fr; grid-template-rows: 56% 44%;`
      : `grid-template-columns: 46% 54%; grid-template-rows: 1fr;`;
    const edLogoColor = panelTextColor;
    body = `
      <div class="ed-container" style="display:grid; width:100%; height:100%; ${layoutCss}">
        <div class="ed-image" style="${bgCss} border:${previewFrameBorder}; box-shadow:${previewFrameShadow}; border-radius:18px;"></div>
        <div class="ed-panel" style="${surfaceStyleCss} color:${panelTextColor}; padding:${topPx}px ${sidePx}px ${bottomPx}px; display:flex; flex-direction:column; justify-content:center; ${alignCss}">
          ${showLogo ? `<div class="brand-logo-inline" style="font-size:${Math.max(16, Math.round(width * 0.02))}px; font-weight:700; margin-bottom:20px; color:${edLogoColor};">${brandName}</div>` : ""}
          <h1 class="headline">${headline}</h1>
          ${subheadline ? `<p class="subheadline">${subheadline}</p>` : ""}
        </div>
      </div>
      ${ctaZoneHtml}
    `;
  } else if (family === "floating_card") {
    const fcLogoHtml = showLogo
      ? `<div class="brand-logo" style="font-size:${Math.max(18, Math.round(width * 0.022))}px; font-weight:700; letter-spacing:0.04em; color:#f8fafc; text-shadow:0 2px 12px rgba(0,0,0,0.45);">${brandName}</div>`
      : "";
    // 卡片內文寬 = 卡片寬 76% 扣掉左右內距各 5.5%（= 65%），標題字級需在此寬度內最多兩行。
    const fcHeadlinePx = fitHeadlineFontSize(
      headlineRaw,
      Math.round(width * 0.65),
      Math.round(Math.min(width, height) * 0.086),
    );
    body = `
      <div class="fc-bg" style="position:absolute; inset:0; ${bgCss}"></div>
      <div class="fc-dim" style="position:absolute; inset:0; background:rgba(0,0,0,0.28);"></div>
      ${fcLogoHtml}
      <div class="content" style="padding:${topPx}px ${sidePx}px ${bottomPx}px; ${alignCss}">
        <div class="fc-card" style="${surfaceStyleCss} border-radius:28px; padding:${Math.round(height * 0.065)}px ${Math.round(width * 0.055)}px; width:${Math.round(width * 0.76)}px; box-shadow:0 24px 70px rgba(0,0,0,0.32); ${alignCss}">
          <h1 class="headline" style="font-size:${fcHeadlinePx}px;">${headline}</h1>
          ${subheadline ? `<p class="subheadline">${subheadline}</p>` : ""}
        </div>
      </div>
      ${ctaZoneHtml}
    `;
  } else {
    // typographic_hero
    const visualSide = alignment === "right" ? "left" : "right";
    const heroMarginCss = alignment === "right" ? "margin-left:auto;" : "";
    const thContentInnerWidth = Math.max(1, Math.round(width * 0.56) - sidePx * 2);
    const heroHeadlinePx = fitHeadlineFontSize(
      headlineRaw,
      thContentInnerWidth,
      Math.round(Math.min(width, height) * 0.1),
      { minFontSize: Math.max(24, Math.round(width * 0.02)) },
    );
    const thPaddingBottom = bottomPx + heroBottomReservePx;
    body = `
      <div class="th-bg" style="position:absolute; inset:0; background:${heroBg};"></div>
      <div class="th-accent" style="position:absolute; top:0; left:0; width:100%; height:${Math.max(10, Math.round(height * 0.018))}px; background:${accent};"></div>
      <div class="th-visual" style="position:absolute; ${visualSide}:${sidePx}px; bottom:${bottomPx}px; width:${Math.round(width * 0.32)}px; height:${Math.round(height * 0.46)}px; border:${previewFrameBorder}; border-radius:20px; ${bgCss}; box-shadow:${previewFrameShadow};"></div>
      <div class="content th-content" style="padding:${topPx}px ${sidePx}px ${thPaddingBottom}px; max-width:56%; ${heroMarginCss} ${alignCss} color:${heroTextColor};">
        <div class="th-kicker" style="color:${heroKickerColor}; font-size:${Math.max(16, Math.round(width * 0.018))}px; font-weight:700; letter-spacing:0.18em; text-transform:uppercase; margin-bottom:22px;">${brandName}</div>
        <h1 class="headline" style="font-size:${heroHeadlinePx}px;">${headline}</h1>
        ${subheadline ? `<p class="subheadline">${subheadline}</p>` : ""}
      </div>
      ${ctaZoneHtml}
    `;
  }
  if (family === "comic_4panel_grid") {
    const rawPanels = Array.isArray(item.comic_panels) ? item.comic_panels : [];
    if (rawPanels.length !== 4) {
      throw new Error("comic_4panel_grid 需要恰好 4 格 comic_panels");
    }
    const panelPositions = ["0% 0%", "100% 0%", "0% 100%", "100% 100%"];
    const panelUris = Array.isArray(input.panelImagePaths)
      ? input.panelImagePaths.map((file) => dataUriForFile(file))
      : [];
    const panels = rawPanels.map((panel, idx) => ({
      no: idx + 1,
      beat: escapeHtml(formatComicBeat(panel?.beat, idx)),
      scene: escapeHtml(panel?.scene_visual ?? ""),
      caption: escapeHtml(panel?.caption ?? ""),
      dialogue: escapeHtml(panel?.dialogue_or_vo ?? ""),
    }));
    const outer = Math.max(22, Math.round(Math.min(width, height) * 0.036));
    const gap = Math.max(10, Math.round(Math.min(width, height) * 0.016));
    const panelRadius = Math.max(12, Math.round(Math.min(width, height) * 0.018));
    const panelBg = (idx: number): string => {
      const panelUri = panelUris[idx];
      if (panelUri) {
        return `background-image:url('${panelUri}'); background-size:cover; background-position:center;`;
      }
      if (bgUri) {
        return `background-image:url('${bgUri}'); background-size:200% 200%; background-position:${panelPositions[idx]};`;
      }
      const mix = idx % 2 === 0 ? palette.accent : palette.gold;
      return `background:linear-gradient(135deg, ${palette.surface2} 0%, ${palette.bg} 58%, ${mix} 145%);`;
    };
    const comicCss = `
      .comic-page { position:relative; width:${width}px; height:${height}px; padding:${outer}px; display:flex; flex-direction:column; gap:${gap}px; background:${palette.bg}; overflow:hidden; }
      .comic-head { flex:0 0 auto; display:flex; align-items:center; justify-content:space-between; gap:16px; min-height:${Math.round(height * 0.06)}px; color:${palette.fg}; }
      .comic-brand { font-size:${Math.max(18, Math.round(width * 0.023))}px; font-weight:800; letter-spacing:0.08em; color:${accent}; white-space:nowrap; }
      .comic-title { font-size:${Math.max(18, Math.round(Math.min(width, height) * 0.027))}px; font-weight:800; line-height:1.25; text-align:right; max-width:74%; display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden; }
      .comic-grid { flex:1 1 auto; min-height:0; display:grid; grid-template-columns:1fr 1fr; grid-template-rows:1fr 1fr; gap:${gap}px; }
      .comic-panel { position:relative; overflow:hidden; border-radius:${panelRadius}px; border:3px solid rgba(255,255,255,0.24); background:${palette.surface}; box-shadow:0 10px 28px rgba(0,0,0,0.26); }
      .comic-visual { position:absolute; inset:0; background-size:cover; background-position:center; }
      .comic-shade { position:absolute; inset:0; background:linear-gradient(180deg, rgba(0,0,0,0.06) 0%, rgba(0,0,0,0.10) 42%, rgba(0,0,0,0.78) 100%); }
      .comic-top { position:absolute; top:${Math.round(outer * 0.38)}px; left:${Math.round(outer * 0.38)}px; right:${Math.round(outer * 0.38)}px; z-index:3; display:flex; align-items:center; justify-content:space-between; gap:8px; }
      .comic-no { display:inline-flex; align-items:center; justify-content:center; min-width:${Math.max(36, Math.round(width * 0.042))}px; padding:6px 10px; border-radius:999px; background:${accent}; color:${palette.accentFg}; font-size:${Math.max(15, Math.round(width * 0.018))}px; font-weight:800; letter-spacing:0.04em; }
      .comic-beat { padding:6px 12px; border-radius:999px; background:rgba(15,23,42,0.78); color:#f8fafc; border:1px solid rgba(255,255,255,0.28); font-size:${Math.max(14, Math.round(width * 0.017))}px; font-weight:700; }
      .comic-caption { position:absolute; z-index:2; left:${Math.round(outer * 0.38)}px; right:${Math.round(outer * 0.38)}px; top:${Math.round(outer * 1.55)}px; padding:9px 13px; border-radius:10px; background:rgba(15,23,42,0.78); color:#f8fafc; font-size:${Math.max(14, Math.round(Math.min(width, height) * 0.017))}px; line-height:1.35; font-weight:600; display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden; }
      .comic-bubble { position:absolute; z-index:3; left:${Math.round(outer * 0.38)}px; right:${Math.round(outer * 0.38)}px; bottom:${Math.round(outer * 0.22)}px; max-width:88%; padding:10px 14px; border-radius:18px 18px 18px 4px; background:rgba(255,255,255,0.94); color:#141c18; font-size:${Math.max(14, Math.round(Math.min(width, height) * 0.0185))}px; line-height:1.4; font-weight:700; box-shadow:0 8px 20px rgba(0,0,0,0.22); display:-webkit-box; -webkit-line-clamp:3; -webkit-box-orient:vertical; overflow:hidden; }
      .comic-foot { flex:0 0 auto; display:flex; flex-wrap:wrap; align-items:center; justify-content:flex-end; gap:14px; min-height:${Math.max(0, Math.round(height * 0.012))}px; color:${palette.muted}; }
      .comic-sub { font-size:${Math.max(13, Math.round(width * 0.016))}px; line-height:1.35; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
      .comic-cta { flex:0 0 auto; padding:9px 18px; border-radius:999px; background:${accent}; color:${palette.accentFg}; font-size:${Math.max(14, Math.round(width * 0.017))}px; font-weight:800; }
    `;
    body = `
      <div class="comic-page">
        <div class="comic-head">
          ${showLogo ? `<div class="comic-brand">${brandName}</div>` : `<div></div>`}
          ${headline ? `<div class="comic-title">${headline}</div>` : ""}
        </div>
        <div class="comic-grid">
          ${panels
            .map(
              (panel, idx) => `<div class="comic-panel" data-panel-no="${panel.no}" aria-label="${panel.scene}">
                <div class="comic-visual" style="${panelBg(idx)}"></div>
                <div class="comic-shade"></div>
                <div class="comic-top"><span class="comic-no">${String(panel.no).padStart(2, "0")}</span><span class="comic-beat">${panel.beat}</span></div>
                ${panel.caption ? `<div class="comic-caption">${panel.caption}</div>` : ""}
                ${panel.dialogue ? `<div class="comic-bubble">${panel.dialogue}</div>` : ""}
              </div>`,
            )
            .join("")}
        </div>
        <div class="comic-foot">
          ${disclaimerHtml}${questionHtml}${ctaBadge ? `<div class="comic-cta">${ctaBadge}</div>` : ""}
        </div>
      </div>
    `;
    const comicHtml = `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><title>MANGO-PI Comic Layout</title><style>${baseCss}${comicCss}</style></head><body class="family-${family}">${body}</body></html>`;
    return {
      html: comicHtml,
      family,
      variables: {
        alignment,
        surface_style: surfaceStyle,
        accent_variant: accentVariant,
        badge_position: badgePosition,
      },
    };
  }
  const html = `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><title>MANGO-PI Layout</title><style>${baseCss}</style></head><body class="family-${family}" style="${surfaceStyle === "light_clean" ? "background:#ffffff;" : ""}">${body}</body></html>`;
  return {
    html,
    family,
    variables: {
      alignment,
      surface_style: surfaceStyle,
      accent_variant: accentVariant,
      badge_position: badgePosition,
    },
  };
}

export class PlaywrightLayoutRenderer implements LayoutRenderer {
  private readonly options: PlaywrightLayoutOptions;

  constructor(options: PlaywrightLayoutOptions = {}) {
    this.options = options;
  }

  findExecutable(): string | undefined {
    return findChromiumExecutable(this.options);
  }

  async render(input: LayoutRenderInput): Promise<LayoutRenderResult> {
    if (!Number.isInteger(input.width) || !Number.isInteger(input.height) || input.width <= 0 || input.height <= 0) {
      throw new Error("寬高必須為正整數");
    }
    fs.mkdirSync(path.dirname(input.outputPath), { recursive: true });
    const built = buildLayoutHtml(input);
    const executablePath = this.findExecutable();
    const browser = await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
      args: this.options.launchArgs ?? ["--no-sandbox", "--disable-gpu"],
    });
    try {
      const context = await browser.newContext({
        viewport: { width: input.width, height: input.height },
        deviceScaleFactor: 1,
      });
      const page = await context.newPage();
      await page.setContent(built.html, { waitUntil: "load" });
      await page.evaluate(async () => {
        await document.fonts.ready;
      });
      await page.screenshot({
        path: input.outputPath,
        type: "png",
        clip: { x: 0, y: 0, width: input.width, height: input.height },
      });
      await context.close();
    } finally {
      await browser.close();
    }
    return {
      outputPath: input.outputPath,
      width: input.width,
      height: input.height,
      family: built.family,
      variables: built.variables,
    };
  }
}

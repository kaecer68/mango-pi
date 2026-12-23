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

function surfaceCss(surface: SurfaceStyle, palette: Palette): string {
  switch (surface) {
    case "light_clean":
      return `background: rgba(255,255,255,0.92); color: #141c18; border: 1px solid rgba(20,28,24,0.12);`;
    case "solid_brand":
      return `background: ${palette.accent}; color: ${palette.accentFg}; border: 1px solid ${palette.accent};`;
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
  const headline = formatMultilineHtml(
    overlay.headline ?? item.visual_concept?.subject ?? "以可驗證的證據，說清楚品牌價值",
  );
  const subheadline = formatMultilineHtml(overlay.subheadline ?? "");
  const ctaBadge = escapeHtml(overlay.cta_badge ?? "");
  const showLogo = overlay.show_logo !== false;
  const topPct = Math.min(40, Math.max(0, item.visual_concept?.safe_zone_top_pct ?? 8));
  const bottomPct = Math.min(40, Math.max(0, item.visual_concept?.safe_zone_bottom_pct ?? 10));
  const topPx = Math.round((height * topPct) / 100);
  const bottomPx = Math.round((height * bottomPct) / 100);
  const sidePx = Math.round(width * 0.075);
  const accent = accentForVariant(accentVariant, palette);
  const surfaceStyleCss = surfaceCss(surfaceStyle, palette);
  const bgUri = dataUriForFile(input.backgroundPath);
  const bgCss = bgUri
    ? `background-image: url('${bgUri}'); background-size: cover; background-position: center;`
    : `background: linear-gradient(135deg, ${palette.bg} 0%, ${palette.surface2} 55%, ${palette.accent} 140%);`;
  const alignCss =
    alignment === "center" ? "text-align: center; align-items: center;" : alignment === "right" ? "text-align: right; align-items: flex-end;" : "text-align: left; align-items: flex-start;";

  const isLightCanvas = surfaceStyle === "light_clean";
  const heroBg = isLightCanvas ? "#f8fafc" : palette.bg;
  const heroIsLightBg = isLightCanvas || isLightHexColor(heroBg);
  const heroTextColor = heroIsLightBg ? "#0f172a" : palette.fg;
  const heroKickerColor =
    heroIsLightBg && (isLightCanvas || isLightHexColor(accent)) ? "#0f172a" : accent;
  const panelTextColor =
    surfaceStyle === "light_clean"
      ? "#0f172a"
      : surfaceStyle === "solid_brand"
        ? palette.accentFg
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
    .headline { font-size:${Math.round(Math.min(width, height) * 0.086)}px; line-height:1.18; font-weight:800; letter-spacing:-0.015em; margin:0; text-wrap:balance; }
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
      ${ctaHtml}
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
      ${ctaHtml}
    `;
  } else if (family === "floating_card") {
    const fcLogoHtml = showLogo
      ? `<div class="brand-logo" style="font-size:${Math.max(18, Math.round(width * 0.022))}px; font-weight:700; letter-spacing:0.04em; color:#f8fafc; text-shadow:0 2px 12px rgba(0,0,0,0.45);">${brandName}</div>`
      : "";
    body = `
      <div class="fc-bg" style="position:absolute; inset:0; ${bgCss}"></div>
      <div class="fc-dim" style="position:absolute; inset:0; background:rgba(0,0,0,0.28);"></div>
      ${fcLogoHtml}
      <div class="content" style="padding:${topPx}px ${sidePx}px ${bottomPx}px; ${alignCss}">
        <div class="fc-card" style="${surfaceStyleCss} border-radius:28px; padding:${Math.round(height * 0.065)}px ${Math.round(width * 0.055)}px; width:${Math.round(width * 0.76)}px; box-shadow:0 24px 70px rgba(0,0,0,0.32); ${alignCss}">
          <h1 class="headline">${headline}</h1>
          ${subheadline ? `<p class="subheadline">${subheadline}</p>` : ""}
        </div>
      </div>
      ${ctaHtml}
    `;
  } else {
    // typographic_hero
    const visualSide = alignment === "right" ? "left" : "right";
    const heroMarginCss = alignment === "right" ? "margin-left:auto;" : "";
    body = `
      <div class="th-bg" style="position:absolute; inset:0; background:${heroBg};"></div>
      <div class="th-accent" style="position:absolute; top:0; left:0; width:100%; height:${Math.max(10, Math.round(height * 0.018))}px; background:${accent};"></div>
      <div class="th-visual" style="position:absolute; ${visualSide}:${sidePx}px; bottom:${bottomPx}px; width:${Math.round(width * 0.32)}px; height:${Math.round(height * 0.46)}px; border:${previewFrameBorder}; border-radius:20px; ${bgCss}; box-shadow:${previewFrameShadow};"></div>
      <div class="content th-content" style="padding:${topPx}px ${sidePx}px ${bottomPx}px; max-width:56%; ${heroMarginCss} ${alignCss} color:${heroTextColor};">
        <div class="th-kicker" style="color:${heroKickerColor}; font-size:${Math.max(16, Math.round(width * 0.018))}px; font-weight:700; letter-spacing:0.18em; text-transform:uppercase; margin-bottom:22px;">${brandName}</div>
        <h1 class="headline" style="font-size:${Math.round(Math.min(width, height) * 0.1)}px;">${headline}</h1>
        ${subheadline ? `<p class="subheadline">${subheadline}</p>` : ""}
      </div>
      ${ctaHtml}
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
      .comic-foot { flex:0 0 auto; display:flex; align-items:center; justify-content:flex-end; gap:14px; min-height:${Math.max(0, Math.round(height * 0.012))}px; color:${palette.muted}; }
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
          ${ctaBadge ? `<div class="comic-cta">${ctaBadge}</div>` : ""}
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

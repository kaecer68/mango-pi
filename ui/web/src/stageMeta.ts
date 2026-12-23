import type { CampaignSummary, RunInfo, StageStatus } from "../../../shared/types";

export const DEFAULT_STAGE_ORDER = [
  "S0_CATALOG",
  "S1A_PM_MACRO",
  "S1B_PM_PRODUCT",
  "S2_STRATEGY",
  "S3_COPY",
  "S4_CREATIVE",
  "S5_PRODUCTION",
  "S6_VAULT",
];

export const STAGE_META: Record<
  string,
  { code: string; label: string; short: string; description: string; icon: string }
> = {
  S0_CATALOG: {
    code: "S0",
    label: "網站盤點與產品分類",
    short: "網站盤點",
    description: "網址健檢、全站產品盤點與本次目標產品選擇",
    icon: "◎",
  },
  S1A_PM_MACRO: {
    code: "S1A",
    label: "大 PM 市場與競品",
    short: "市場競品",
    description: "市場摘要、競品矩陣、SWOT 與市場缺口",
    icon: "◈",
  },
  S1B_PM_PRODUCT: {
    code: "S1B",
    label: "小 PM 單品定位與四維賣法",
    short: "單品定位",
    description: "主力賣法軸、客群、反人設、價值主張與證據點",
    icon: "◇",
  },
  S2_STRATEGY: {
    code: "S2",
    label: "行銷路徑企劃",
    short: "路徑企劃",
    description: "AARRR 漏斗、渠道 × 場景矩陣與素材分流",
    icon: "⌘",
  },
  S3_COPY: {
    code: "S3",
    label: "多渠道分流文案",
    short: "文案分流",
    description: "各渠道文案草稿、Markdown 修訂器、Gate 1A 與 Checker",
    icon: "✎",
  },
  S4_CREATIVE: {
    code: "S4",
    label: "視覺構想與 Art Brief",
    short: "視覺 Brief",
    description: "逐張 Art Brief 卡片、三層渲染策略與 typography overlay",
    icon: "▣",
  },
  S5_PRODUCTION: {
    code: "S5",
    label: "渲染與視覺品檢",
    short: "渲染品檢",
    description: "視覺渲染、VLM 品檢與 fallback 紀錄（M4C 收編）",
    icon: "◉",
  },
  S6_VAULT: {
    code: "S6",
    label: "入庫與血緣回流",
    short: "入庫血緣",
    description: "素材入庫、SHA-256 去重與 lineage（M4C 收編）",
    icon: "▤",
  },
};

export function stageMeta(stageId: string) {
  return (
    STAGE_META[stageId] ?? {
      code: stageId.replace(/^S/, "S").split("_")[0] ?? stageId,
      label: stageId,
      short: stageId,
      description: "",
      icon: "•",
    }
  );
}

export function stageOrderFor(campaign?: CampaignSummary | null): string[] {
  const order = [...DEFAULT_STAGE_ORDER];
  if (campaign?.stages) {
    for (const id of Object.keys(campaign.stages)) {
      if (!order.includes(id)) order.push(id);
    }
  }
  return order;
}

export const AXIS_LABELS: Record<string, string> = {
  product_feature: "產品功能",
  ideology: "理念價值",
  use_case: "使用情境",
  pain_anxiety: "痛點焦慮",
};

export const ASSET_TYPE_LABELS: Record<string, string> = {
  poster: "海報",
  social_graphic: "社群圖",
  blog_illustration: "文章插圖",
  product_mockup: "產品樣機",
};

export const RENDER_STRATEGY_LABELS: Record<string, string> = {
  direct_image: "Direct Image（直接生成）",
  hybrid_bg_plus_layout: "Hybrid（背景生成＋版面疊字）",
  ai_native_poster: "AI Native Poster（原生海報）",
};

export const LAYOUT_FAMILY_LABELS: Record<string, string> = {
  full_bleed_scrim: "Full Bleed Scrim（滿版遮罩）",
  editorial_split: "Editorial Split（編輯分割）",
  floating_card: "Floating Card（浮動卡片）",
  typographic_hero: "Typographic Hero（字體主視覺）",
};

export const ALIGNMENT_LABELS: Record<string, string> = {
  left: "左對齊",
  center: "居中",
  right: "右對齊",
};

export const SURFACE_STYLE_LABELS: Record<string, string> = {
  dark_glass: "深色玻璃",
  light_clean: "明亮簡潔",
  solid_brand: "品牌實色",
  minimal_border: "極簡邊框",
};

export const ACCENT_VARIANT_LABELS: Record<string, string> = {
  primary: "主色",
  secondary: "輔色",
  gold: "金色",
  muted: "低調",
};

export const BADGE_POSITION_LABELS: Record<string, string> = {
  top_left: "左上",
  top_right: "右上",
  bottom_left: "左下",
  bottom_right: "右下",
};

export const CHANNEL_LABELS: Record<string, string> = {
  linkedin: "LinkedIn",
  facebook: "Facebook",
  threads: "Threads",
  x: "X / Twitter",
  instagram: "Instagram",
  short_video: "短影音",
  paid_ads: "付費廣告",
  email: "Email",
  blog: "部落格",
  landing: "落地頁",
};

export function channelLabel(channel?: string): string {
  if (!channel) return "未指定渠道";
  return CHANNEL_LABELS[channel] ?? channel;
}

export const RUN_STATUS_LABELS: Record<string, string> = {
  running: "執行中",
  completed: "已完成",
  failed: "失敗",
  aborted: "已中止",
  interrupted: "已中斷",
};

export function runStatusLabel(status?: string | null): string {
  return status ? (RUN_STATUS_LABELS[status] ?? status) : "未知";
}

export function formatUsd(value?: number | null): string {
  if (value === undefined || value === null || Number.isNaN(Number(value))) return "—";
  const n = Number(value);
  if (n === 0) return "$0.00";
  if (n < 0.01) return `$${n.toFixed(4)}`;
  return `$${n.toFixed(2)}`;
}

export function formatNumber(value?: number | null, fractionDigits = 0): string {
  if (value === undefined || value === null || Number.isNaN(Number(value))) return "—";
  return Number(value).toLocaleString("zh-Hant-TW", {
    maximumFractionDigits: fractionDigits,
  });
}

export function formatPercent(value: number, total: number): string {
  if (!total || total <= 0) return "0%";
  return `${Math.min(100, Math.round((value / total) * 100))}%`;
}

export function formatDate(value?: string | null): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString("zh-Hant-TW", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

export function formatTime(value?: string | null): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleTimeString("zh-Hant-TW", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

export function truncate(value: string, max = 140): string {
  if (value.length <= max) return value;
  return `${value.slice(0, max - 1)}…`;
}

export function statusIsActive(status?: string | null): boolean {
  return status === "running";
}

export function campaignHasActiveRun(campaign: CampaignSummary, runs: RunInfo[]): RunInfo | null {
  return (
    runs.find(
      (run) =>
        run.status === "running" &&
        run.tenant_id === campaign.tenant_id &&
        run.brand_id === campaign.brand_id &&
        run.campaign_id === campaign.campaign_id,
    ) ?? null
  );
}

export function stageStatusOf(campaign: CampaignSummary, stageId: string): StageStatus {
  const raw = campaign.stages?.[stageId]?.status;
  return (raw ?? "pending") as StageStatus;
}

export const STAGE_PLAIN_LABELS: Record<string, string> = {
  S0_CATALOG: "網站盤點與產品分類",
  S1A_PM_MACRO: "市場方向與戰場邊界",
  S1B_PM_PRODUCT: "產品價值與賣法定義",
  S2_STRATEGY: "導流、說服架構與分發藍圖",
  S3_COPY: "依載體定稿文案與腳本",
  S4_CREATIVE: "視覺構想與 Art Brief",
  S5_PRODUCTION: "渲染與視覺品檢",
  S6_VAULT: "授權總檢與草稿推送",
  S7: "漏斗監測與輿情回灌",
  S0: "網站盤點與產品分類",
  S1: "市場方向與戰場邊界",
  S2: "導流、說服架構與分發藍圖",
  S3: "依載體定稿文案與腳本",
  S4: "視覺構想與 Art Brief",
  S5: "渲染與視覺品檢",
  S6: "授權總檢與草稿推送",
};

export function stagePlainLabel(stageId?: string | null): string {
  if (!stageId) return "依角色職責";
  return STAGE_PLAIN_LABELS[stageId] ?? "專屬關卡";
}

export function humanizeStageText(text: string): string {
  let out = String(text ?? "");
  const keys = Object.keys(STAGE_PLAIN_LABELS).sort((a, b) => b.length - a.length);
  for (const key of keys) {
    if (!out.includes(key)) continue;
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out.replace(new RegExp(`\\b${escaped}\\b`, "g"), STAGE_PLAIN_LABELS[key]!);
  }
  return out;
}

export const FUNNEL_METRIC_LABELS: Record<string, string> = {
  impressions: "曝光量",
  ctr: "點擊率",
  bounce_3s: "3 秒跳出率",
  scroll_depth: "捲動深度",
  add_to_cart: "加購率",
  checkout: "結帳率",
};

export function funnelMetricLabel(key: string): string {
  return FUNNEL_METRIC_LABELS[key] ?? humanizeFunnelText(key);
}

export function humanizeFunnelText(text: string): string {
  let out = humanizeStageText(text);
  const keys = Object.keys(FUNNEL_METRIC_LABELS).sort((a, b) => b.length - a.length);
  for (const key of keys) {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out.replace(new RegExp(`\\b${escaped}\\b`, "g"), FUNNEL_METRIC_LABELS[key]!);
  }
  return out;
}

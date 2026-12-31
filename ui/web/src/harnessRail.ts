/**
 * HarnessChatRail 的前端純函式（runtime-neutral、無 DOM 相依）。
 *
 * 規則（規劃 v3 §4）：前端只送 pathname + 明確 scope intent；resolved
 * role / model / skills / capabilities / contextKey 一律以 server v2 context 為準。
 */
import {
  isCanonicalStageId,
  resolvePageKeyFromPathname,
  type CanonicalStageId,
  type HarnessPageKey,
  type HarnessProposalKind,
} from "../../../shared/harness-scope";
import type {
  HarnessProposalV2,
  HarnessScopeV2,
  HarnessSnapshotV2,
} from "../../../shared/types";

export interface HarnessScopeIntent {
  pageKey: HarnessPageKey | null;
  roleIntent: string | null;
  stageId: string | null;
  workflowId: string | null;
}

export interface HarnessScopeInputUi {
  /** setup 不帶 tenant；其餘頁面必填（由 readiness 檢查）。 */
  tenant?: string;
  brand?: string;
  page: string;
  campaignId?: string;
  stageId?: CanonicalStageId;
  roleIntent?: string;
  workflowId?: string;
  mode: string;
  assetId?: string;
  writeTarget?: { tenant?: string; brand?: string; campaignId?: string };
  harnessProfileId?: string;
}

const BRAND_AND_CAMPAIGN_PAGES: ReadonlyArray<HarnessPageKey> = [
  "home",
  "team",
  "target",
  "workflow",
  "verify",
  "campaign",
];

const ROLE_INTENT_PAGES: ReadonlyArray<HarnessPageKey> = [
  "home",
  "team",
  "target",
  "verify",
  "campaign",
  "assets",
];

/**
 * 由目前 pathname + workspace 選擇 + 頁面 intent 組出 v2 scope 輸入。
 * 不推導 resolved 角色／模型；Teams/Target/Verify 的 intent 僅是使用者明確選取。
 * Home / Assets / Setup 不假造 strategist。
 */
export function buildHarnessScopeInput(args: {
  pathname: string;
  tenantId: string;
  brandId: string;
  campaignId: string;
  intent: HarnessScopeIntent | null | undefined;
  mode: string;
  selectedAssetId?: string | null;
  assetWriteTarget?: { brandId: string; campaignId: string } | null;
}): HarnessScopeInputUi {
  const pageKey = resolvePageKeyFromPathname(args.pathname);
  const mode = args.mode || "intel";
  if (pageKey === "setup") {
    // 系統設定助理：後端允許完全無 tenant/brand，不帶 fallback id。
    return { page: args.pathname, mode };
  }
  const input: HarnessScopeInputUi = {
    tenant: args.tenantId || "",
    page: args.pathname,
    mode,
  };
  if (pageKey && BRAND_AND_CAMPAIGN_PAGES.includes(pageKey)) {
    if (args.brandId) input.brand = args.brandId;
    if (args.campaignId) input.campaignId = args.campaignId;
  }
  const intent = args.intent && pageKey && args.intent.pageKey === pageKey ? args.intent : null;
  if (intent) {
    if (intent.roleIntent && pageKey && ROLE_INTENT_PAGES.includes(pageKey)) {
      input.roleIntent = intent.roleIntent;
    }
    if (
      intent.stageId &&
      pageKey &&
      (pageKey === "verify" || pageKey === "campaign" || pageKey === "workflow") &&
      isCanonicalStageId(intent.stageId) &&
      // workflow 的 stage facts 需 campaignId；沒有專案時只送 workflowId（advisory）。
      (pageKey !== "workflow" || Boolean(args.campaignId))
    ) {
      input.stageId = intent.stageId;
    }
    if (pageKey === "workflow" && intent.workflowId) {
      input.workflowId = intent.workflowId;
    }
  }
  if (pageKey === "assets" && args.selectedAssetId && args.selectedAssetId.trim()) {
    input.assetId = args.selectedAssetId.trim();
    if (args.assetWriteTarget && args.assetWriteTarget.brandId) {
      input.writeTarget = {
        tenant: args.tenantId,
        brand: args.assetWriteTarget.brandId,
        ...(args.assetWriteTarget.campaignId
          ? { campaignId: args.assetWriteTarget.campaignId }
          : {}),
      };
    }
  }
  return input;
}

export type HarnessScopeReadinessStatus = "loading" | "blocked" | "ready";

export interface HarnessScopeReadinessInput {
  pathname: string;
  mode: string;
  intent: HarnessScopeIntent | null | undefined;
  tenantId: string;
  brandId: string;
  campaignId: string;
  workspaceLoading: boolean;
  campaignsLoading: boolean;
  rolesLoading: boolean;
  tenantKnown: boolean;
  tenantHasBrands: boolean;
  brandKnown: boolean;
  campaignKnown: boolean;
  rolesCount: number;
  selectedAssetId?: string | null;
  assetWriteTarget?: { brandId: string; campaignId: string } | null;
}

export interface HarnessScopeReadinessResult {
  status: HarnessScopeReadinessStatus;
  pageKey: HarnessPageKey | null;
  message?: string;
  scopeInput?: HarnessScopeInputUi;
}

/**
 * 判斷目前頁面 context GET 的前提資料是否齊全（純函式，不發 request）。
 * - 未齊（loading）或缺少必要資料（blocked）→ 不 fetch，UI 顯示 skeleton / 友善空狀態。
 * - ready → 回傳已組好的 scopeInput（tenant/brand/campaign/stage/workflow/roleIntent）。
 * page 規則與 server resolver 一致：home/team/target 需 tenant+brand；team 另需 roleIntent；
 * assets 需 tenant；workflow 需 tenant+brand+workflowId；verify/campaign 需
 * tenant+brand+campaignId（且必須在已載入 campaigns 中）+ canonical stageId；
 * setup 不需 tenant/brand，直接送 page=/setup。
 */
export function resolveHarnessScopeReadiness(
  input: HarnessScopeReadinessInput,
): HarnessScopeReadinessResult {
  const pageKey = resolvePageKeyFromPathname(input.pathname);
  if (!pageKey) {
    return {
      status: "blocked",
      pageKey: null,
      message: "找不到此頁面的工作範圍；請回到首頁重新選擇。",
    };
  }
  const build = (args: {
    tenantId: string;
    brandId: string;
    campaignId: string;
    intent: HarnessScopeIntent | null | undefined;
  }) => ({
    status: "ready" as const,
    pageKey,
    scopeInput: buildHarnessScopeInput({
      pathname: input.pathname,
      tenantId: args.tenantId,
      brandId: args.brandId,
      campaignId: args.campaignId,
      intent: args.intent,
      mode: input.mode,
      selectedAssetId: pageKey === "assets" ? input.selectedAssetId ?? null : null,
      assetWriteTarget: pageKey === "assets" ? input.assetWriteTarget ?? null : null,
    }),
  });
  if (pageKey === "setup") {
    return build({ tenantId: "", brandId: "", campaignId: "", intent: null });
  }
  if (input.workspaceLoading) {
    return { status: "loading", pageKey, message: "正在載入行銷目標資訊…" };
  }
  if (!input.tenantId) {
    return {
      status: "blocked",
      pageKey,
      message: "尚未建立或選擇行銷目標；請從上方選擇，或按「新建」。",
    };
  }
  if (!input.tenantKnown) {
    return {
      status: "blocked",
      pageKey,
      message: `找不到行銷目標「${input.tenantId}」；請從上方重新選擇。`,
    };
  }
  if (pageKey === "assets") {
    return build({
      tenantId: input.tenantId,
      brandId: "",
      campaignId: "",
      intent: input.intent,
    });
  }
  if (!input.tenantHasBrands) {
    return {
      status: "blocked",
      pageKey,
      message: "目前沒有可用的行銷目標；請按上方「新建」建立。",
    };
  }
  if (!input.brandId) {
    return { status: "loading", pageKey, message: "正在載入行銷目標資訊…" };
  }
  if (!input.brandKnown) {
    return {
      status: "blocked",
      pageKey,
      message: `找不到行銷目標「${input.brandId}」；請從上方重新選擇。`,
    };
  }
  const effectiveCampaignId = input.campaignKnown ? input.campaignId : "";
  if (pageKey === "team") {
    if (input.rolesLoading) {
      return { status: "loading", pageKey, message: "正在載入角色清單…" };
    }
    const roleIntent = input.intent?.pageKey === "team" ? input.intent.roleIntent : null;
    if (!roleIntent) {
      if (input.rolesCount > 0) {
        return { status: "loading", pageKey, message: "正在選取角色…" };
      }
      return {
        status: "blocked",
        pageKey,
        message: "此客戶尚無可選角色；請先到 Team 建立角色。",
      };
    }
    return build({
      tenantId: input.tenantId,
      brandId: input.brandId,
      campaignId: effectiveCampaignId,
      intent: input.intent,
    });
  }
  if (pageKey === "workflow") {
    const workflowId =
      input.intent?.pageKey === "workflow" ? input.intent.workflowId : null;
    if (!workflowId) {
      return { status: "loading", pageKey, message: "正在讀取流程設定（workflowId）…" };
    }
    return build({
      tenantId: input.tenantId,
      brandId: input.brandId,
      campaignId: effectiveCampaignId,
      intent: input.intent,
    });
  }
  if (pageKey === "verify" || pageKey === "campaign") {
    if (input.campaignsLoading) {
      return { status: "loading", pageKey, message: "正在載入專案清單…" };
    }
    if (!input.campaignId) {
      return {
        status: "blocked",
        pageKey,
        message: "尚未選擇專案；請先到 Target 選擇或建立專案。",
      };
    }
    if (!input.campaignKnown) {
      return {
        status: "blocked",
        pageKey,
        message: `找不到專案「${input.campaignId}」；請確認網址或從 Top Bar 選擇現有專案。`,
      };
    }
    const stageId = input.intent?.pageKey === pageKey ? input.intent.stageId : null;
    if (!stageId) {
      return { status: "loading", pageKey, message: "正在確認目前關卡…" };
    }
    if (!isCanonicalStageId(stageId)) {
      return {
        status: "blocked",
        pageKey,
        message: `目前關卡「${stageId}」不是有效的 canonical stage；請重新選擇關卡。`,
      };
    }
    return build({
      tenantId: input.tenantId,
      brandId: input.brandId,
      campaignId: input.campaignId,
      intent: input.intent,
    });
  }
  if (pageKey === "target") {
    // Target 的 backfill 是 campaign-scoped：等 campaigns 清單載入後再決定帶不帶 campaignId。
    if (input.campaignsLoading) {
      return { status: "loading", pageKey, message: "正在載入專案清單…" };
    }
    return build({
      tenantId: input.tenantId,
      brandId: input.brandId,
      campaignId: effectiveCampaignId,
      intent: input.intent,
    });
  }
  // home
  return build({
    tenantId: input.tenantId,
    brandId: input.brandId,
    campaignId: effectiveCampaignId,
    intent: input.intent,
  });
}

/** chats 分桶：server scopeKey（含 mode）＋目前 mode；可再帶 route 標籤隔離不同工作模式。 */
export function scopeBucketKey(scopeKey: string, mode: string, routeTag?: string | null): string {
  return routeTag ? `${scopeKey}::${mode}::${routeTag}` : `${scopeKey}::${mode}`;
}

export function isAbortError(error: unknown): boolean {
  if (!error) return false;
  if (typeof error === "object" && "name" in error) {
    return (error as { name?: unknown }).name === "AbortError";
  }
  return false;
}

const HIDDEN_JSON_FALLBACK = "（AI 回覆格式異常，已隱藏原始內容）";

/**
 * 顯示前淨化回覆：malformed / 純 JSON 內容不得原樣顯示；
 * 若 JSON 物件內有 reply/message/text 字串則取用該文字。
 */
export function safeDisplayText(raw: unknown): string {
  const text = typeof raw === "string" ? raw : raw == null ? "" : String(raw);
  const trimmed = text.trim();
  if (!trimmed) return "";
  let candidate = trimmed;
  if (candidate.startsWith("```")) {
    candidate = candidate
      .replace(/^```[a-zA-Z0-9_-]*\s*/, "")
      .replace(/```$/, "")
      .trim();
  }
  if (candidate.startsWith("{") || candidate.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        for (const key of ["reply", "message", "text"]) {
          const value = record[key];
          if (typeof value === "string" && value.trim()) return safeDisplayText(value);
        }
        return HIDDEN_JSON_FALLBACK;
      }
      if (typeof parsed === "string" && parsed.trim()) return parsed.trim();
      return HIDDEN_JSON_FALLBACK;
    } catch {
      return HIDDEN_JSON_FALLBACK;
    }
  }
  return text;
}

const QUICK_LABEL_RULES: ReadonlyArray<[RegExp, string]> = [
  [/競品動向|競品動態/, "競品動態"],
  [/抗拒點/, "抗拒點私訊"],
  [/痛點場景/, "真實痛點場景"],
  [/白白損失|不解決/, "不解決的代價"],
  [/質感好一點/, "模糊指令簡報"],
  [/流量不足/, "流量不足補導流"],
  [/改寫文案/, "改寫文案"],
  [/角色技能|建技能/, "建立角色技能"],
  [/邊界與建議/, "邊界與建議"],
];

export function quickPromptLabel(prompt: string): string {
  const text = prompt.trim();
  if (!text) return "";
  for (const [pattern, label] of QUICK_LABEL_RULES) {
    if (pattern.test(text)) return label;
  }
  return text.length > 16 ? `${text.slice(0, 15)}…` : text;
}

export interface QuickChip {
  label: string;
  message: string;
}

/** quick chips 一律由 server snapshot.quick_prompts 產生（訊息＝原文），只縮短顯示標籤。 */
export function buildQuickChips(prompts: ReadonlyArray<string> | null | undefined): QuickChip[] {
  if (!Array.isArray(prompts)) return [];
  const seen = new Set<string>();
  const chips: QuickChip[] = [];
  for (const raw of prompts) {
    if (typeof raw !== "string") continue;
    const message = raw.trim();
    if (!message || seen.has(message)) continue;
    seen.add(message);
    chips.push({ label: quickPromptLabel(message), message });
  }
  return chips;
}

export interface RailHistorySource {
  role: "user" | "ai";
  text: string;
  error?: boolean;
  pending?: boolean;
}

export interface RailHistoryEntry {
  role: "user" | "assistant";
  content: string;
}

/** 只帶目前 bucket 的最近 N 則 user/assistant 純文字；失敗／錯誤訊息不進 history。 */
export function buildChatHistory(
  messages: ReadonlyArray<RailHistorySource>,
  options: { limit?: number; maxChars?: number } = {},
): RailHistoryEntry[] {
  const limit = options.limit ?? 8;
  const maxChars = options.maxChars ?? 2000;
  return messages
    .filter((msg) => !msg.error && !msg.pending && (msg.role === "user" || msg.role === "ai"))
    .filter((msg) => typeof msg.text === "string" && msg.text.trim().length > 0)
    .slice(-limit)
    .map((msg) => ({
      role: msg.role === "user" ? "user" : "assistant",
      content: msg.text.length > maxChars ? msg.text.slice(0, maxChars) : msg.text,
    }));
}

export const PROPOSAL_KIND_LABELS: Record<string, string> = {
  backfill_market_gap: "回填市場缺口",
  backfill_pain_stakes: "回填痛點與代價",
  backfill_objection: "回填客戶抗拒點",
  normalize_creative_brief: "正規化創意簡報",
  route_s3_traffic: "轉回 S3 補強導流",
  update_s4_copy: "更新 S3 文案草稿",
  run_stage_task: "執行目前關卡任務",
  install_skill: "安裝租戶角色技能",
  update_assistant_model: "更新 AI 助理模型",
  update_role_model_binding: "更新角色模型",
  revise_asset: "修改資產",
  regenerate_asset: "重新生成資產",
  create_asset_variant: "建立資產變體",
  update_asset_metadata: "更新資產資訊",
};

export function proposalKindLabel(kind: HarnessProposalKind | string): string {
  return PROPOSAL_KIND_LABELS[String(kind)] ?? String(kind);
}

export function proposalNeedsCampaign(proposal: Pick<HarnessProposalV2, "target">): boolean {
  return proposal.target?.kind === "campaign_artifact" || proposal.target?.kind === "campaign_stage";
}

export function proposalScopeMatches(
  proposal: Pick<HarnessProposalV2, "sourceScope"> | null | undefined,
  scopeKey: string | null | undefined,
): boolean {
  if (!proposal || !scopeKey) return false;
  return proposal.sourceScope?.scopeKey === scopeKey;
}

/**
 * apply 前置檢查（與 server 規則一致的前端守門，非授權）。
 * 回傳 null 表示可送 apply；否則回傳繁中原因（前端禁用按鈕並顯示）。
 */
export function applyBlockReason(
  proposal: HarnessProposalV2,
  scope: HarnessScopeV2 | null | undefined,
  options: { contextReady?: boolean } = {},
): string | null {
  if (!scope || options.contextReady === false) {
    return "目前工作範圍尚未解析完成，請稍候再套用。";
  }
  if (
    proposal.sourceScope?.scopeKey &&
    proposal.sourceScope.scopeKey !== scope.scopeKey
  ) {
    return "此提案屬於其他工作範圍，已停用。";
  }
  if (!scope.allowedProposalKinds.includes(proposal.kind)) {
    return "目前工作範圍不允許套用此提案。";
  }
  if (proposal.target?.kind === "tenant_role_skill") {
    if (proposal.target.tenant !== scope.tenant) {
      return "提案目標租戶與目前工作範圍不同，已停用。";
    }
    if (proposal.target.roleId !== scope.roleId) {
      return "提案目標角色與目前工作範圍不同，已停用。";
    }
    return null;
  }
  if (proposal.target?.kind === "assistant_model") {
    return null;
  }
  if (proposal.target?.kind === "tenant_role_model") {
    if (proposal.target.tenant !== scope.tenant) {
      return "提案目標租戶與目前工作範圍不同，已停用。";
    }
    if (proposal.target.roleId !== scope.roleId) {
      return "提案目標角色與目前工作範圍不同，已停用。";
    }
    return null;
  }
  if (proposal.target?.kind === "campaign_stage") {
    if (!scope.campaignId || !proposal.target.campaignId) {
      return "此提案需要先選定專案（campaign）；請先到 Target 選擇或建立專案。";
    }
    if (proposal.target.campaignId !== scope.campaignId) {
      return "提案目標專案與目前工作範圍不同，已停用。";
    }
    if (scope.brand && proposal.target.brand !== scope.brand) {
      return "提案目標品牌與目前工作範圍不同，已停用。";
    }
    if (scope.stageId && proposal.target.stageId !== scope.stageId) {
      return "提案目標關卡與目前工作範圍不同，已停用。";
    }
    if (scope.roleId && proposal.target.roleId !== scope.roleId) {
      return "提案目標角色與目前工作範圍不同，已停用。";
    }
    return null;
  }
  if (proposal.target?.kind === "campaign_artifact") {
    if (!scope.campaignId || !proposal.target.campaignId) {
      return "此提案需要先選定專案（campaign）；請先到 Target 選擇或建立專案。";
    }
    if (proposal.target.campaignId !== scope.campaignId) {
      return "提案目標專案與目前工作範圍不同，已停用。";
    }
    if (scope.brand && proposal.target.brand !== scope.brand) {
      return "提案目標品牌與目前工作範圍不同，已停用。";
    }
    if (scope.stageId && proposal.target.stageId !== scope.stageId) {
      return "提案目標關卡與目前工作範圍不同，已停用。";
    }
    if (scope.roleId && proposal.target.roleId !== scope.roleId) {
      return "提案目標角色與目前工作範圍不同，已停用。";
    }
    return null;
  }
  return "提案目標格式不完整，無法套用。";
}

export function formatJsonValue(value: unknown): string {
  if (value === undefined) return "（無）";
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export function shortSha(value: unknown): string {
  if (typeof value !== "string" || !value) return "";
  return value.length > 12 ? `${value.slice(0, 12)}…` : value;
}

export function contextGreeting(
  snapshot: HarnessSnapshotV2 | null | undefined,
  scope: HarnessScopeV2 | null | undefined,
): string {
  if (!snapshot || !scope) return "";
  if (snapshot.advisory_only || scope.allowedProposalKinds.length === 0) {
    return `我是「${snapshot.role_name}」。直接輸入訊息，或選下面的快捷問題。`;
  }
  const actions = snapshot.allowed_proposal_kinds
    .map((kind) => proposalKindLabel(kind))
    .join("、");
  return `我是「${snapshot.role_name}」。目前可協助：${actions}。直接輸入訊息，或選下面的快捷問題。`;
}

export function contextPlaceholder(
  scope: HarnessScopeV2 | null | undefined,
  _snapshot: HarnessSnapshotV2 | null | undefined,
): string {
  if (scope?.page === "team") return "輸入想新增或調整的角色技能內容…";
  return "輸入訊息或提問…";
}

export const PAGE_LABELS: Record<string, string> = {
  home: "Home 總覽",
  team: "Team 角色",
  target: "Target 標的",
  workflow: "Workflow 流程",
  verify: "Verify 關卡",
  campaign: "專案關卡",
  assets: "Assets 素材",
  setup: "Setup 設定",
};

export function pageLabel(page: string | null | undefined): string {
  return PAGE_LABELS[String(page)] ?? String(page ?? "");
}

/** Harness 助理模型設定入口（Setup → 模型與供應商 → AI 工作區助理模型）。 */
export const ASSISTANT_MODEL_SETUP_HREF = "/setup?tab=models&focus=assistant";

/** 角色執行模型來源顯示（SSOT §9.2/§9.3）。 */
export const ROLE_EXECUTION_SOURCE_LABELS: Record<string, string> = {
  role_binding: "角色明確綁定",
  stage_alias: "關卡 alias（虛擬執行器）",
  pipeline_alias: "流程 alias（虛擬執行器）",
  config_alias: "全域 alias（虛擬執行器）",
  none: "未解析",
};

export interface RailModelDisplay {
  value: string;
  notes: string[];
  configured: boolean;
}

function uniqueNotes(notes: Array<string | undefined | null>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of notes) {
    const text = typeof raw === "string" ? raw.trim() : "";
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
  }
  return out;
}

/**
 * 右側 Harness 卡的「角色執行模型」顯示（與 AI 助理模型分離）。
 * 不使用舊 alias 槽位名稱誤導；缺少角色 binding 時明確標示，不假裝有模型。
 */
export function roleExecutionModelDisplay(
  snapshot: HarnessSnapshotV2 | null | undefined,
): RailModelDisplay {
  if (!snapshot) return { value: "—", notes: [], configured: false };
  const notes = uniqueNotes(snapshot.model_warnings ?? []);
  const exec = snapshot.role_execution_model ?? null;
  if (!exec) {
    if (snapshot.actor_type === "role") {
      const missing = `角色「${snapshot.role_id ?? snapshot.role_name}」尚未設定明確模型綁定；請至 Team 角色設定選擇模型。`;
      return {
        value: "尚未設定（請至 Team 角色設定選擇模型）",
        notes: notes.length > 0 ? notes : [missing],
        configured: false,
      };
    }
    return { value: "不適用（此工作範圍沒有角色執行模型）", notes, configured: false };
  }
  if (!exec.resolved) {
    if (snapshot.actor_type === "role") {
      const missing = `角色「${exec.role_id ?? snapshot.role_id ?? snapshot.role_name}」尚未設定明確模型綁定；請至 Team 角色設定選擇模型。`;
      return {
        value: "尚未設定（請至 Team 角色設定選擇模型）",
        notes: notes.length > 0 ? notes : [missing],
        configured: false,
      };
    }
    return {
      value: "未設定",
      notes: notes.length > 0 ? notes : ["無法解析目前工作範圍的角色執行模型。"],
      configured: false,
    };
  }
  const sourceLabel = ROLE_EXECUTION_SOURCE_LABELS[exec.source] ?? exec.source;
  const thinkingPart = exec.thinking ? `thinking：${exec.thinking}；` : "";
  return {
    value: `${exec.resolved}（${thinkingPart}來源：${sourceLabel}）`,
    notes,
    configured: true,
  };
}

/**
 * 右側 Harness 卡的「AI 助理模型」顯示（獨立全域 assistant_model；SSOT §9.3）。
 * 絕不使用角色執行模型代替；未設定／金鑰未就緒／視覺不足都回傳可讀提示。
 */
export function assistantModelDisplay(
  snapshot: HarnessSnapshotV2 | null | undefined,
): RailModelDisplay {
  if (!snapshot) return { value: "—", notes: [], configured: false };
  const notes = uniqueNotes(snapshot.assistant_warnings ?? []);
  const assistant = snapshot.assistant_model ?? null;
  if (!assistant || !assistant.configured || !assistant.provider || !assistant.model) {
    const missing =
      "尚未設定 AI 工作區助理模型（assistant_model）；請至 Setup → 模型與供應商 → AI 工作區助理模型選擇模型。";
    return {
      value: "尚未設定（僅影響 AI 工作區；不會改用角色執行模型）",
      notes: notes.length > 0 ? notes : [missing],
      configured: false,
    };
  }
  const parts = [
    `thinking：${assistant.thinking || "off"}`,
    assistant.credential_ready ? "金鑰就緒" : "金鑰未就緒",
  ];
  if (assistant.vision_ready || (assistant.capabilities ?? []).includes("vision")) {
    parts.push("具視覺能力");
  }
  if (!assistant.credential_ready) {
    const credNote =
      assistant.missing_reason ??
      `助理模型 ${assistant.provider}/${assistant.model} 的 API 金鑰未就緒；請先於 Setup 儲存金鑰。`;
    if (!notes.some((note) => note.includes("金鑰") || note.includes("credential"))) {
      notes.push(credNote);
    }
  }
  return {
    value: `${assistant.provider}/${assistant.model}（${parts.join("；")}）`,
    notes: uniqueNotes(notes),
    configured: true,
  };
}

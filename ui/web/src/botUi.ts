/**
 * Phase 4 Bot UI 切片的前端純函式（runtime-neutral、無 DOM 相依）。
 *
 * 原則（proposal §11）：
 * - roster 只顯示白話身份、有效模型來源／可用性、能做不能做與缺什麼。
 * - 主流程不輸出 fingerprint / sha / digest / raw kind（bot_id、kind code 等留在程式內部）。
 * - 原始 provider/model 與 capability id 只放在「進階診斷」字串。
 */
import type {
  BotChatResponseDto,
  BotConversationDto,
  BotMessageDto,
  BotModelResolutionView,
  BotProposalDto,
  BotPurposeModelsView,
  BotSnapshotView,
} from "../../../shared/bot-types";
import { isCanonicalStageId, resolvePageKeyFromPathname } from "../../../shared/harness-scope";
import { PROPOSAL_KIND_LABELS, safeDisplayText } from "./harnessRail";
import { sortRolesForRail } from "./roleMeta";

// ── feature flag ───────────────────────────────────────────────────────────

/**
 * UI：預設開啟 Bot UI（per-bot roster／conversation／durable proposals）。
 * legacy 回退：`?botUi=0`（會寫入 localStorage `mango.botUi = "0"`）或 localStorage `"0"`；
 * `?botUi=1` 可重新開啟並覆蓋 storage。純函式只判斷目前輸入，不碰 storage。
 */
export function resolveBotUiEnabled(search: string, storedValue?: string | null): boolean {
  const rawSearch = search.startsWith("?") ? search : `?${search}`;
  let param: string | null = null;
  try {
    param = new URLSearchParams(rawSearch).get("botUi");
  } catch {
    param = null;
  }
  if (param !== null) {
    const normalized = param.trim().toLowerCase();
    if (["0", "false", "off", "no"].includes(normalized)) return false;
    if (["1", "true", "on", "yes"].includes(normalized)) return true;
  }
  if (storedValue === undefined || storedValue === null) return true;
  const normalizedStored = storedValue.trim().toLowerCase();
  if (["0", "false", "off", "no"].includes(normalizedStored)) return false;
  return true;
}

/** 讓 UI 記住 flag：只在 URL 明確指定時回傳要寫入的值；未指定回 null（不動既有值）。 */
export function botUiFlagPreferenceFromSearch(search: string): "1" | "0" | null {
  const rawSearch = search.startsWith("?") ? search : `?${search}`;
  let param: string | null = null;
  try {
    param = new URLSearchParams(rawSearch).get("botUi");
  } catch {
    param = null;
  }
  if (param === null) return null;
  const normalized = param.trim().toLowerCase();
  if (["0", "false", "off", "no"].includes(normalized)) return "0";
  if (["1", "true", "on", "yes"].includes(normalized)) return "1";
  return null;
}

// ── 白話標籤 ────────────────────────────────────────────────────────────────

export const BOT_KIND_LABELS: Record<string, string> = {
  role: "角色代理",
  orchestrator: "總指揮",
  "workspace-assistant": "AI 工作區助理",
};

export const BOT_STATUS_LABELS: Record<string, string> = {
  active: "可用",
  disabled: "已停用",
  deleted: "已刪除（僅保留歷史）",
};

export const BOT_MODEL_SOURCE_LABELS: Record<string, string> = {
  bot_purpose_override: "此 bot 的專用覆寫",
  bot_primary: "此 bot 的主要設定",
  project_stage_model: "此專案關卡覆寫",
  project_role_binding: "此專案角色覆寫",
};

const MODEL_REASON_LABELS: Record<string, string> = {
  BOT_UNAVAILABLE: "此 bot 目前不可用",
  BOT_MODEL_NOT_CONFIGURED: "尚未設定模型",
  PROJECT_MODEL_OVERRIDE_INVALID: "專案覆寫的模型設定無效",
  MODEL_DISABLED: "模型已停用",
  CREDENTIAL_NOT_READY: "模型金鑰尚未就緒",
};

const MODEL_REASON_ACTIONS: Record<string, string> = {
  BOT_UNAVAILABLE: "此 bot 目前不可用；請檢查角色設定是否完整或重新建立。",
  BOT_MODEL_NOT_CONFIGURED: "尚未設定模型；請到 Team 設定角色模型，或到 Setup 設定總指揮模型。",
  PROJECT_MODEL_OVERRIDE_INVALID: "專案覆寫的模型設定無效；請到 Target 或專案設定修正。",
  MODEL_DISABLED: "模型已被停用；請重新選擇可用模型。",
  CREDENTIAL_NOT_READY: "模型金鑰尚未就緒；請到 Setup → 模型與供應商設定金鑰。",
};

const TOOL_LABELS: Record<string, string> = {
  inspect_asset: "檢視素材",
  compare_asset: "比較素材",
  analyze_visual: "分析圖片內容",
  read_campaign_context: "讀取專案內容",
};

/**
 * final route 的警告 code → 主流程白話提示。
 * 只以 code 對照，不轉傳 warning.message（可能含 raw bot id，違反 §11.1 主流程不顯示工程欄位）。
 */
const CAPABILITY_WARNING_LABELS: Record<string, string> = {
  "bot_model_capability_missing:vision":
    "目前對話模型沒有看圖能力，只能讀取素材資料，不能分析圖片內容。",
  assistant_vision_unavailable:
    "目前對話模型沒有看圖能力，只能讀取素材資料，不能分析圖片內容。",
  pi_base_vlm_visual_qa_disabled: "目前系統關閉視覺分析，不能分析圖片內容。",
  asset_selection_required: "請先選取素材，才能使用素材工具與修改提案。",
};

function uniqueStrings(items: Array<string | undefined | null>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const text = typeof item === "string" ? item.trim() : "";
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
  }
  return out;
}

function modelSourceLabel(source: string | null | undefined): string | null {
  if (!source) return null;
  return BOT_MODEL_SOURCE_LABELS[source] ?? "設定來源未標示";
}

function proposalCapabilityLabel(kind: string): string {
  return PROPOSAL_KIND_LABELS[kind] ?? "其他變更提案";
}

function toolCapabilityLabel(tool: string): string {
  return TOOL_LABELS[tool] ?? "資料工具";
}

export interface BotModelDisplay {
  available: boolean;
  tone: "ok" | "warn" | "error";
  /** 主流程白話摘要（不含 digest / fingerprint / bot kind）。 */
  summary: string;
  sourceLabel: string | null;
  missing: string[];
  /** 進階診斷（可含原始 provider/model 與來源代碼；永不含 digest）。 */
  advanced: string[];
}

function unavailableTone(reasonCode: string): "warn" | "error" {
  if (
    reasonCode === "BOT_MODEL_NOT_CONFIGURED" ||
    reasonCode === "CREDENTIAL_NOT_READY" ||
    reasonCode === "PROJECT_MODEL_OVERRIDE_INVALID"
  ) {
    return "warn";
  }
  return "error";
}

export function buildBotModelDisplay(
  view: BotModelResolutionView | null | undefined,
): BotModelDisplay | null {
  if (!view) return null;
  if (view.available) {
    const model = view.model;
    const sourceLabel = modelSourceLabel(model.model_source);
    const credentialReady = model.credential_ready !== false;
    const advanced = [
      `供應商／模型：${model.provider}/${model.model}`,
      `thinking：${model.thinking}${model.max_tokens !== undefined ? `；max_tokens：${model.max_tokens}` : ""}`,
      `來源代碼：${model.model_source}`,
    ];
    if (model.capabilities.length > 0) {
      advanced.push(`模型能力：${model.capabilities.join("、")}`);
    }
    return {
      available: true,
      tone: credentialReady ? "ok" : "warn",
      summary: credentialReady
        ? `可用${sourceLabel ? ` · 來源：${sourceLabel}` : ""}`
        : "模型已設定，但金鑰尚未就緒",
      sourceLabel,
      missing: credentialReady
        ? []
        : ["模型金鑰尚未就緒；請到 Setup → 模型與供應商設定金鑰。"],
      advanced,
    };
  }
  const reasonCode = view.reason_code;
  const reasonLabel = MODEL_REASON_LABELS[reasonCode] ?? "模型目前不可用";
  const sourceLabel = modelSourceLabel(view.model_source);
  const advanced = [`原因代碼：${reasonCode}`];
  if (view.model_source) advanced.push(`來源代碼：${view.model_source}`);
  if (view.nominal_binding) {
    const nb = view.nominal_binding;
    advanced.push(
      `名義模型：${nb.provider}/${nb.model}（thinking：${nb.thinking}${nb.max_tokens !== undefined ? `；max_tokens：${nb.max_tokens}` : ""}）`,
    );
  }
  if (view.detail_code) advanced.push(`隔離原因代碼：${view.detail_code}`);
  return {
    available: false,
    tone: unavailableTone(reasonCode),
    summary: `不可用 · ${reasonLabel}${sourceLabel ? `（來源：${sourceLabel}）` : ""}`,
    sourceLabel,
    missing: [MODEL_REASON_ACTIONS[reasonCode] ?? "請檢查此 bot 與專案的模型設定。"],
    advanced,
  };
}

export interface BotRosterCard {
  /** 只供左右欄分組／排序，不是 API id，也不會被渲染。 */
  railGroup: "exec" | "review" | "core";
  kindLabel: string;
  name: string;
  description: string;
  statusLabel: string;
  statusTone: "ok" | "warn" | "error";
  available: boolean;
  chat: BotModelDisplay;
  execute: BotModelDisplay | null;
  review: BotModelDisplay | null;
  responderLabel: string;
  offlineOnly: boolean;
  canDo: string[];
  cannotDo: string[];
  missing: string[];
  notes: string[];
  /** final route 的白話能力提示（例：目前模型沒有看圖能力）；永不轉傳 raw warning.message。 */
  capabilityWarnings: string[];
  advanced: {
    capabilities: string[];
    modelLines: string[];
    reasonCodes: string[];
  };
}

const EMPTY_MODEL_VIEW = {
  available: false as const,
  reason_code: "BOT_UNAVAILABLE" as const,
  purpose: "chat" as const,
  effective_bot_digest: "",
  project_config_digest: "",
  message: "",
};

function railGroupOf(bot: BotSnapshotView): "exec" | "review" | "core" {
  if (bot.kind !== "role") return "core";
  return (bot.role_ref ?? "").startsWith("reviewers/") ? "review" : "exec";
}

export function buildBotRosterCard(
  bot: BotSnapshotView,
  options: {
    finalRoute?: {
      allowed_tools: string[] | null;
      allowed_proposal_kinds: string[] | null;
      warnings?: ReadonlyArray<{ code?: string | null; message?: string | null }> | null;
    } | null;
    /** capabilities 回應的 models（已套用專案 execute/review 覆寫）；缺省時用 bot snapshot 的 models。 */
    scopedModels?: BotPurposeModelsView | null;
  } = {},
): BotRosterCard {
  const kindLabel = BOT_KIND_LABELS[bot.kind] ?? "Bot";
  const offlineOnly = bot.responder_mode !== "model";
  const models = options.scopedModels ?? bot.models;
  const chat =
    buildBotModelDisplay(models?.chat ?? EMPTY_MODEL_VIEW) ??
    buildBotModelDisplay(EMPTY_MODEL_VIEW)!;
  const execute = buildBotModelDisplay(models?.execute ?? null);
  const review = buildBotModelDisplay(models?.review ?? null);
  const declared = bot.declared_capabilities ?? { tools: [], proposal_kinds: [] };
  const finalRoute = options.finalRoute;
  const proposalKinds = Array.isArray(finalRoute?.allowed_proposal_kinds)
    ? finalRoute!.allowed_proposal_kinds
    : Array.isArray(declared.proposal_kinds)
      ? declared.proposal_kinds
      : [];
  const tools = Array.isArray(finalRoute?.allowed_tools)
    ? finalRoute!.allowed_tools
    : Array.isArray(declared.tools)
      ? declared.tools
      : [];

  const statusLabel = !bot.available
    ? "設定隔離中"
    : bot.status !== "active"
      ? (BOT_STATUS_LABELS[bot.status] ?? "狀態不明")
      : !chat.available
        ? "對話模型不可用"
        : "可用";
  const statusTone: BotRosterCard["statusTone"] = !bot.available
    ? "error"
    : bot.status !== "active"
      ? "warn"
      : chat.available
        ? (chat.tone === "ok" ? "ok" : "warn")
        : chat.tone;

  const canDo: string[] = [];
  if (bot.available && bot.status === "active" && chat.available) {
    canDo.push(offlineOnly ? "離線規則對話" : "對話討論");
  }
  for (const kind of proposalKinds) canDo.push(proposalCapabilityLabel(kind));
  for (const tool of tools) canDo.push(toolCapabilityLabel(tool));

  const cannotDo: string[] = [];
  if (!bot.available) cannotDo.push("執行任何工作（設定隔離中）");
  else if (bot.status === "deleted") cannotDo.push("執行工作（已刪除，僅保留歷史）");
  else if (bot.status !== "active") cannotDo.push("執行工作（已停用）");
  if (!chat.available) cannotDo.push("進行模型對話（缺少可用模型）");
  if (bot.available && bot.status === "active" && offlineOnly && chat.available) {
    cannotDo.push("呼叫模型回覆（目前為離線規則）");
  }
  if (proposalKinds.length === 0) cannotDo.push("提出變更提案");
  else cannotDo.push("直接改檔（變更需經提案確認）");
  if (tools.length === 0) cannotDo.push("呼叫資料工具");

  const missing: string[] = [];
  if (bot.available) {
    missing.push(...chat.missing);
    if (execute && !execute.available) {
      missing.push(`執行模型：${execute.missing[0] ?? execute.summary}`);
    }
    if (review && !review.available) {
      missing.push(`審查模型：${review.missing[0] ?? review.summary}`);
    }
    if (offlineOnly && chat.available) {
      missing.push("尚未接入模型回覆器；目前只會用離線規則回覆。");
    }
    if (bot.status === "disabled") {
      missing.push("此 bot 已停用；不會執行任何工作。");
    } else if (bot.status === "deleted") {
      missing.push("此 bot 已刪除；僅保留歷史對話。");
    }
  } else {
    missing.push(...chat.missing);
    missing.push("此 bot 的設定目前被隔離；請檢查角色設定或重新建立。");
  }

  const notes: string[] = [];
  if (bot.available && offlineOnly) {
    notes.push("目前為離線規則回覆，不會呼叫模型。");
  }
  if (bot.available && bot.status === "active") {
    notes.push(
      finalRoute
        ? "以上是此 bot 在目前專案與頁面範圍內可做的事。"
        : "以上是此 bot 的通常能力；目前畫面能做什麼，仍會依專案與關卡範圍縮減。",
    );
  }

  const capabilityWarnings = uniqueStrings(
    (finalRoute?.warnings ?? []).map((warning) => {
      const code = typeof warning?.code === "string" ? warning.code : "";
      return code ? CAPABILITY_WARNING_LABELS[code] : undefined;
    }),
  );

  const modelLines: string[] = [];
  modelLines.push(...chat.advanced.map((line) => `對話模型｜${line}`));
  if (execute) modelLines.push(...execute.advanced.map((line) => `執行模型｜${line}`));
  if (review) modelLines.push(...review.advanced.map((line) => `審查模型｜${line}`));

  const reasonCodes: string[] = [];
  if (!chat.available) {
    const chatView = models?.chat;
    if (chatView && !chatView.available) reasonCodes.push(chatView.reason_code);
  }
  if (execute && !execute.available && models?.execute && !models.execute.available) {
    reasonCodes.push(`execute:${models.execute.reason_code}`);
  }
  if (review && !review.available && models?.review && !models.review.available) {
    reasonCodes.push(`review:${models.review.reason_code}`);
  }

  return {
    railGroup: railGroupOf(bot),
    kindLabel,
    name: bot.display_name || kindLabel,
    description: safeDisplayText(bot.description ?? ""),
    statusLabel,
    statusTone,
    available: bot.available && bot.status === "active",
    chat,
    execute,
    review,
    responderLabel: offlineOnly ? "離線規則回覆（不呼叫模型）" : "模型回覆",
    offlineOnly,
    canDo: uniqueStrings(canDo),
    cannotDo: uniqueStrings(cannotDo),
    missing: uniqueStrings(missing),
    notes: uniqueStrings(notes),
    capabilityWarnings,
    advanced: {
      capabilities: uniqueStrings([...proposalKinds, ...tools]),
      modelLines: uniqueStrings(modelLines),
      reasonCodes: uniqueStrings(reasonCodes),
    },
  };
}

export interface BotRosterGroup {
  key: "exec" | "review" | "core";
  label: string;
  bots: BotSnapshotView[];
  cards: BotRosterCard[];
}

/**
 * Roster 分組：沿用既有左右欄的「執行專家／把關審查官」順序，再加核心助理。
 * 注意：role ref 只用於排序，不回傳給畫面。
 */
export function buildBotRosterGroups(bots: ReadonlyArray<BotSnapshotView>): BotRosterGroup[] {
  const roleBots = bots.filter((bot) => bot.kind === "role");
  const sortedRoleBots = sortRolesForRail(
    roleBots.map((bot) => ({ ref: bot.role_ref ?? bot.id, id: bot.id, bot })),
  ).map((row) => row.bot);
  const coreBots = bots
    .filter((bot) => bot.kind !== "role")
    .sort((a, b) => {
      const order = ["workspace-assistant", "orchestrator"];
      const ai = order.indexOf(a.id);
      const bi = order.indexOf(b.id);
      if (ai !== -1 || bi !== -1) {
        if (ai === -1) return 1;
        if (bi === -1) return -1;
        return ai - bi;
      }
      return a.id.localeCompare(b.id);
    });
  const all = [...sortedRoleBots, ...coreBots];
  const groups: Array<{ key: BotRosterGroup["key"]; label: string }> = [
    { key: "exec", label: "執行專家" },
    { key: "review", label: "把關審查官" },
    { key: "core", label: "核心助理" },
  ];
  return groups
    .map(({ key, label }) => {
      const members = all.filter((bot) => railGroupOf(bot) === key);
      return {
        key,
        label,
        bots: members,
        cards: members.map((bot) => buildBotRosterCard(bot)),
      };
    })
    .filter((group) => group.bots.length > 0);
}

// ── capabilities query（bot + 目前 scope）──────────────────────────────────

const BOT_CAPABILITIES_BRAND_PAGES: readonly string[] = [
  "home",
  "team",
  "target",
  "workflow",
  "verify",
  "campaign",
];

export interface BotCapabilitiesQuery {
  page: string;
  brand?: string;
  campaignId?: string;
  stageId?: string;
  assetId?: string;
  writeTarget?: { tenant: string; brand: string; campaignId?: string };
}

/**
 * 組 GET /api/bots/:botId/capabilities 的 scope 輸入（與 legacy harness scope 規則一致）：
 * - brand/campaign 只在需要品牌的頁面送；setup 不送 tenant/brand。
 * - assets 只有在已選素材時送 assetId，並以素材所屬品牌/專案當 writeTarget。
 * - 沒有 writeTarget 時 server 會誠實回唯讀（asset mutation 不在 final route）。
 */
export function buildBotCapabilitiesQuery(args: {
  pathname: string;
  tenantId: string;
  brandId: string;
  campaignId: string;
  stageId?: string | null;
  selectedAssetId?: string | null;
  assetWriteTarget?: { brandId: string; campaignId: string } | null;
}): BotCapabilitiesQuery {
  const pathname = args.pathname || "/";
  const pageKey = resolvePageKeyFromPathname(pathname);
  const query: BotCapabilitiesQuery = { page: pathname };
  if (!pageKey || pageKey === "setup") return query;
  if (BOT_CAPABILITIES_BRAND_PAGES.includes(pageKey)) {
    if (args.brandId) query.brand = args.brandId;
    if (args.campaignId) query.campaignId = args.campaignId;
  }
  const stageId = args.stageId?.trim();
  if (
    stageId &&
    isCanonicalStageId(stageId) &&
    (pageKey === "verify" ||
      pageKey === "campaign" ||
      (pageKey === "workflow" && Boolean(args.campaignId)))
  ) {
    query.stageId = stageId;
  }
  if (pageKey === "assets") {
    const assetId = args.selectedAssetId?.trim();
    if (assetId) {
      query.assetId = assetId;
      if (args.assetWriteTarget?.brandId) {
        query.writeTarget = {
          tenant: args.tenantId,
          brand: args.assetWriteTarget.brandId,
          ...(args.assetWriteTarget.campaignId
            ? { campaignId: args.assetWriteTarget.campaignId }
            : {}),
        };
      }
    }
  }
  return query;
}

// ── conversations / chat 顯示純函式 ─────────────────────────────────────────

export interface BotConversationScopePayload {
  scope_kind: "tenant" | "brand" | "campaign";
  brand_id?: string;
  campaign_id?: string;
}

/**
 * 依目前 workspace 選擇決定新 conversation 的固定 scope。
 * 只有 campaign 清單確認存在時才用 campaign scope，避免送出 404 的猜測值。
 */
export function buildBotConversationScope(args: {
  brandId: string;
  campaignId: string;
  campaignKnown: boolean;
}): BotConversationScopePayload {
  const brandId = args.brandId.trim();
  const campaignId = args.campaignId.trim();
  if (brandId && campaignId && args.campaignKnown) {
    return { scope_kind: "campaign", brand_id: brandId, campaign_id: campaignId };
  }
  if (brandId) {
    return { scope_kind: "brand", brand_id: brandId };
  }
  return { scope_kind: "tenant" };
}

/** /chat 的 turn scope 必須完全等於 conversation 的固定 scope（tenant 不得帶 brand）。 */
export function buildBotChatTurnScope(
  conversation: Pick<BotConversationDto, "scope_kind" | "brand_id" | "campaign_id">,
): { brand?: string; campaign?: string } {
  if (conversation.scope_kind === "tenant") return {};
  if (conversation.scope_kind === "brand") {
    return conversation.brand_id ? { brand: conversation.brand_id } : {};
  }
  const scope: { brand?: string; campaign?: string } = {};
  if (conversation.brand_id) scope.brand = conversation.brand_id;
  if (conversation.campaign_id) scope.campaign = conversation.campaign_id;
  return scope;
}

export function botConversationScopeLabel(
  conversation: Pick<BotConversationDto, "scope_kind" | "brand_id" | "campaign_id">,
  names: { brandName?: string | null; campaignName?: string | null } = {},
): string {
  if (conversation.scope_kind === "brand") {
    return `品牌範圍：${names.brandName || conversation.brand_id || "目前品牌"}`;
  }
  if (conversation.scope_kind === "campaign") {
    const label = names.campaignName || conversation.campaign_id || "目前專案";
    return `專案範圍：${label}`;
  }
  return "客戶範圍";
}

export function botConversationLabel(
  conversation: Pick<BotConversationDto, "title" | "created_at" | "scope_kind" | "brand_id" | "campaign_id">,
  names: { brandName?: string | null; campaignName?: string | null } = {},
): string {
  const title = safeDisplayText(conversation.title ?? "");
  const date =
    typeof conversation.created_at === "string" && conversation.created_at.length >= 10
      ? conversation.created_at.slice(0, 10)
      : "";
  const base = title || (date ? `未命名對話（${date}）` : "未命名對話");
  return `${base} · ${botConversationScopeLabel(conversation, names)}`;
}

export const BOT_MESSAGE_PAGE_SIZE = 20;

export interface BotChatUiMessage {
  id: string;
  /** server 的 monotonic seq；只用於分頁與排序，不是 digest。 */
  seq: number;
  role: "user" | "ai" | "note";
  text: string;
  note?: string;
}

/**
 * 只把 role / 訊息文字 / 穩定顯示 id / seq 帶進 UI；
 * digest、fingerprint、scope_key 等工程欄位一律不轉傳。
 */
export function toUiBotMessages(messages: ReadonlyArray<BotMessageDto>): BotChatUiMessage[] {
  const out: BotChatUiMessage[] = [];
  for (const message of messages) {
    const raw = typeof message.content_text === "string" ? message.content_text : "";
    if (!raw.trim()) continue;
    if (message.role === "user") {
      out.push({ id: message.message_id, seq: message.seq, role: "user", text: safeDisplayText(raw) });
    } else if (message.role === "assistant") {
      out.push({ id: message.message_id, seq: message.seq, role: "ai", text: safeDisplayText(raw) });
    } else if (message.role === "tool") {
      out.push({ id: message.message_id, seq: message.seq, role: "note", text: "工具結果已記錄。" });
    }
  }
  return out;
}

/** 還有沒有更舊訊息：server seq 從 1 起算，最早 seq > 1 即代表可再往前抓。 */
export function hasOlderBotMessages(messages: ReadonlyArray<Pick<BotChatUiMessage, "seq">>): boolean {
  if (messages.length === 0) return false;
  let minSeq = Number.POSITIVE_INFINITY;
  for (const message of messages) {
    if (typeof message.seq === "number" && Number.isFinite(message.seq) && message.seq < minSeq) {
      minSeq = message.seq;
    }
  }
  return Number.isFinite(minSeq) && minSeq > 1;
}

export function maxBotMessageSeq(messages: ReadonlyArray<Pick<BotChatUiMessage, "seq">>): number {
  let maxSeq = 0;
  for (const message of messages) {
    if (typeof message.seq === "number" && Number.isFinite(message.seq) && message.seq > maxSeq) {
      maxSeq = message.seq;
    }
  }
  return maxSeq;
}

/** 把較舊的一頁 prepend 到目前訊息，依 seq 排序並以 id 去重。 */
export function mergeOlderBotMessages(
  current: ReadonlyArray<BotChatUiMessage>,
  older: ReadonlyArray<BotChatUiMessage>,
): BotChatUiMessage[] {
  const byId = new Map<string, BotChatUiMessage>();
  for (const message of older) byId.set(message.id, message);
  for (const message of current) byId.set(message.id, message);
  return [...byId.values()].sort((a, b) => a.seq - b.seq);
}

/** chat 失敗後重抓 history 時，判斷伺服器是否已持久化剛才那則 user 訊息。 */
export function hasPersistedUserMessage(
  messages: ReadonlyArray<Pick<BotChatUiMessage, "seq" | "role" | "text">>,
  previousMaxSeq: number,
  text: string,
): boolean {
  const target = text.trim();
  if (!target) return false;
  return messages.some(
    (message) =>
      message.role === "user" &&
      typeof message.seq === "number" &&
      message.seq > previousMaxSeq &&
      message.text.trim() === target,
  );
}

export function botConversationStatusLabel(status: string): string {
  if (status === "open") return "可對話";
  if (status === "archived") return "已封存（唯讀）";
  if (status === "deleted") return "已刪除（僅保留歷史）";
  return "狀態不明";
}

export function botChatReplyNote(
  response: Pick<BotChatResponseDto, "responder_mode">,
): string | undefined {
  return response.responder_mode === "offline_rules"
    ? "目前為離線規則回覆，未呼叫模型。"
    : undefined;
}

/** 送聊天失敗時的可行動繁中訊息（不直接露出錯誤碼給主流程）。 */
export function botActionErrorMessage(error: unknown): string {
  const err = (error ?? {}) as { status?: unknown; code?: unknown; message?: unknown };
  const code = typeof err.code === "string" ? err.code : "";
  const rawMessage = typeof err.message === "string" ? safeDisplayText(err.message) : "";
  if (code === "CONVERSATION_ARCHIVED") {
    return "此對話已封存，只能閱讀；請建立新對話後再送出。";
  }
  if (code === "CONVERSATION_SCOPE_MISMATCH") {
    return "對話綁定的範圍與目前選擇不符；請建立新對話再送出。";
  }
  if (code === "CHAT_REQUEST_NEEDS_RECONCILE") {
    return `上次模型回覆尚未完成對帳，系統不會自動重試；請確認狀態後建立新對話再試。${rawMessage ? `（${rawMessage}）` : ""}`;
  }
  if (code === "BOT_UNAVAILABLE") {
    return `此 bot 目前不可用：${rawMessage || "請檢查模型與角色設定。"}`;
  }
  if (code === "BOT_NOT_FOUND" || code === "INVALID_BOT_ID") {
    return "找不到這個 bot；請重新整理頁面後再試。";
  }
  if (code === "CLIENT_HISTORY_NOT_ALLOWED") {
    return "介面不應夾帶舊對話歷史；請重新整理頁面後再試。";
  }
  if (rawMessage) return rawMessage;
  const status = typeof err.status === "number" ? err.status : 0;
  return status ? `操作失敗（HTTP ${status}），請稍後再試。` : "操作失敗，請稍後再試。";
}

export function botProposalStatusLabel(status: string): string {
  switch (status) {
    case "pending":
      return "等待確認";
    case "confirmed":
      return "已確認，待套用";
    case "applying":
      return "套用中";
    case "applied":
      return "已套用";
    case "rejected":
      return "已拒絕";
    case "expired":
      return "已過期";
    case "stale":
      return "已失效";
    case "needs_reconcile":
      return "需要人工確認";
    case "failed":
      return "套用失敗";
    default:
      return "狀態不明";
  }
}

export function botProposalKindLabel(kind: string): string {
  return PROPOSAL_KIND_LABELS[kind as keyof typeof PROPOSAL_KIND_LABELS] ?? "設定提案";
}

export function botProposalSummary(proposal: BotProposalDto): string {
  const confirmation = (proposal.confirmation ?? {}) as { targetLabel?: unknown };
  if (typeof confirmation.targetLabel === "string" && confirmation.targetLabel.trim()) {
    const raw = safeDisplayText(confirmation.targetLabel.trim());
    if (!raw.includes("tenant=") && !raw.includes("role=") && !raw.includes("slug=")) return raw;
    if (raw.includes("角色模型")) return raw.replace(/（tenant=.*?）/, "");
  }
  const target = (proposal.target ?? {}) as { kind?: unknown; roleId?: unknown; slug?: unknown; artifact?: unknown };
  if (target.kind === "assistant_model") return "AI 工作區助理模型";
  if (target.kind === "tenant_role_model") {
    return typeof target.roleId === "string" && target.roleId ? `角色模型：${target.roleId}` : "角色模型";
  }
  if (target.kind === "tenant_role_skill") {
    return typeof target.slug === "string" && target.slug ? `角色技能：${target.slug}` : "角色技能";
  }
  if (target.kind === "campaign_stage") {
    return "執行目前關卡任務";
  }
  if (typeof target.artifact === "string" && target.artifact) return "內容檔案更新";
  return botProposalKindLabel(proposal.kind);
}

export function botProposalCanConfirm(proposal: Pick<BotProposalDto, "status">): boolean {
  return proposal.status === "pending";
}

export function botProposalCanApply(proposal: Pick<BotProposalDto, "status">): boolean {
  return proposal.status === "confirmed";
}

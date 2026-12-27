/**
 * Phase 4 Bot UI 切片純函式測試（no DOM / no provider）：
 * roster 白話顯示、模型來源／可用性／缺什麼、conversation scope 隔離、隱私欄位不轉傳。
 */
import { describe, expect, it } from "vitest";
import type {
  BotConversationDto,
  BotMessageDto,
  BotModelResolutionView,
  BotProposalDto,
  BotSnapshotView,
} from "../shared/bot-types";
import {
  botActionErrorMessage,
  botChatReplyNote,
  botConversationLabel,
  botConversationScopeLabel,
  botConversationStatusLabel,
  botProposalCanApply,
  botProposalCanConfirm,
  botProposalKindLabel,
  botProposalStatusLabel,
  botProposalSummary,
  botUiFlagPreferenceFromSearch,
  buildBotChatTurnScope,
  buildBotConversationScope,
  buildBotModelDisplay,
  buildBotRosterCard,
  buildBotRosterGroups,
  hasOlderBotMessages,
  hasPersistedUserMessage,
  maxBotMessageSeq,
  mergeOlderBotMessages,
  resolveBotUiEnabled,
  toUiBotMessages,
} from "../ui/web/src/botUi";

const SECRET_DIGEST = "DIGEST_MUST_NOT_LEAK_9f2c";
const SECRET_FINGERPRINT = "FINGERPRINT_MUST_NOT_LEAK_7a1b";

function availableModel(overrides: Partial<Extract<BotModelResolutionView, { available: true }>["model"]> = {}) {
  return {
    tenant_id: "demo-tenant",
    bot_id: "role:copywriter",
    effective_bot_digest: SECRET_DIGEST,
    resolved_model_digest: SECRET_DIGEST,
    project_config_digest: SECRET_DIGEST,
    purpose: "chat" as const,
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    thinking: "low" as const,
    model_source: "bot_primary" as const,
    source_ref: "role:copywriter",
    capabilities: ["vision"],
    credential_ready: true,
    ...overrides,
  };
}

function availableView(
  source: "bot_primary" | "bot_purpose_override" | "project_role_binding" | "project_stage_model" = "bot_primary",
): BotModelResolutionView {
  return {
    available: true,
    model: availableModel({ model_source: source }),
  };
}

function makeBot(overrides: Partial<BotSnapshotView> = {}): BotSnapshotView {
  const model = availableView();
  const base: BotSnapshotView = {
    botApiVersion: 1,
    tenant: "demo-tenant",
    id: "role:copywriter",
    kind: "role",
    role_ref: "copywriter",
    display_name: "文案設計",
    description: "依載體分流輸出定稿文案與腳本",
    status: "active",
    bot_revision: 2,
    effective_bot_digest: SECRET_DIGEST,
    display_digest: SECRET_DIGEST,
    section_digests: {
      model_section_digest: SECRET_DIGEST,
      capability_section_digest: SECRET_DIGEST,
      a2a_section_digest: SECRET_DIGEST,
      prompt_section_digest: SECRET_DIGEST,
    },
    projection_state: null,
    projection: "derived_readonly",
    available: true,
    declared_capabilities: {
      tools: [],
      proposal_kinds: ["update_s4_copy", "install_skill"],
    },
    profiles: ["content-collab"],
    prompt_modules: ["base-assistant"],
    skills: [],
    models: {
      chat: model,
      execute: availableView("project_role_binding"),
      review: availableView("project_stage_model"),
      a2a_summary: model,
    },
    responder_mode: "model",
    responder_configured: true,
  };
  return { ...base, ...overrides };
}

function makeCoreBot(id: "workspace-assistant" | "orchestrator", overrides: Partial<BotSnapshotView> = {}): BotSnapshotView {
  const base = makeBot({
    id,
    kind: id === "orchestrator" ? "orchestrator" : "workspace-assistant",
    role_ref: null,
    display_name: id === "orchestrator" ? "總指揮" : "AI 工作區助理",
    description: "",
    declared_capabilities: { tools: [], proposal_kinds: [] },
    models: {
      chat: availableView(),
      execute: null,
      review: null,
      a2a_summary: availableView(),
    },
  });
  return { ...base, ...overrides };
}

function makeConversation(overrides: Partial<BotConversationDto> = {}): BotConversationDto {
  return {
    conversation_id: "conv_1",
    tenant_id: "demo-tenant",
    bot_id: "role:copywriter",
    scope_kind: "campaign",
    brand_id: "nordic-roast",
    campaign_id: "camp-1",
    title: "文案討論",
    status: "open",
    created_at: "2026-12-27T01:02:03.000Z",
    updated_at: "2026-12-27T01:02:03.000Z",
    ...overrides,
  };
}

describe("botUi：UI flag 預設關閉（legacy v2 不受影響）", () => {
  it("沒有 query 與 storage → false", () => {
    expect(resolveBotUiEnabled("", null)).toBe(false);
    expect(resolveBotUiEnabled("?x=1", "0")).toBe(false);
  });

  it("?botUi=1 或 storage=1 才開啟；?botUi=0 可覆蓋 storage", () => {
    expect(resolveBotUiEnabled("?botUi=1", null)).toBe(true);
    expect(resolveBotUiEnabled("?foo=1&botUi=true", null)).toBe(true);
    expect(resolveBotUiEnabled("?botUi=0", "1")).toBe(false);
    expect(resolveBotUiEnabled("", "1")).toBe(true);
    expect(botUiFlagPreferenceFromSearch("?botUi=1")).toBe("1");
    expect(botUiFlagPreferenceFromSearch("?botUi=0")).toBe("0");
    expect(botUiFlagPreferenceFromSearch("?foo=1")).toBeNull();
  });
});

describe("botUi：roster 卡片（白話身份、模型來源、能做不能做、缺什麼）", () => {
  it("可用 bot：顯示白話身份、模型來源、能力與限制；不洩漏 digest／fingerprint／raw id", () => {
    const card = buildBotRosterCard(makeBot());
    expect(card.kindLabel).toBe("角色代理");
    expect(card.name).toBe("文案設計");
    expect(card.statusLabel).toBe("可用");
    expect(card.statusTone).toBe("ok");
    expect(card.available).toBe(true);
    expect(card.chat.available).toBe(true);
    expect(card.chat.summary).toContain("可用");
    expect(card.chat.summary).toContain("此 bot 的主要設定");
    expect(card.chat.missing).toEqual([]);
    expect(card.execute?.summary).toContain("此專案角色覆寫");
    expect(card.review?.summary).toContain("此專案關卡覆寫");
    expect(card.canDo).toContain("對話討論");
    expect(card.canDo).toContain("更新 S3 文案草稿");
    expect(card.canDo).toContain("安裝租戶角色技能");
    expect(card.cannotDo).toContain("呼叫資料工具");
    expect(card.cannotDo).toContain("直接改檔（變更需經提案確認）");
    expect(card.missing).toEqual([]);
    expect(card.notes.join(" ")).toContain("依專案與關卡範圍縮減");
    expect(card.advanced.modelLines.join(" ")).toContain("anthropic/claude-sonnet-4-5");

    const serialized = JSON.stringify(card);
    expect(serialized).not.toContain(SECRET_DIGEST);
    expect(serialized).not.toContain(SECRET_FINGERPRINT);
    expect(serialized).not.toContain("effective_bot_digest");
    expect(serialized).not.toContain("fingerprint");
    expect(serialized).not.toContain("role:copywriter");
    expect(serialized).not.toContain("workspace-assistant");
    // 卡片沒有原始 kind 欄位（只有白話 kindLabel）。
    expect((card as unknown as Record<string, unknown>).kind).toBeUndefined();
  });

  it("K3：能力卡使用 final route 的 allowed 能力，而非 declared", () => {
    const card = buildBotRosterCard(makeBot(), {
      finalRoute: {
        allowed_tools: ["read_input"],
        allowed_proposal_kinds: ["update_s4_copy"],
      },
    });
    expect(card.canDo).toContain("更新 S3 文案草稿");
    expect(card.canDo).not.toContain("安裝租戶角色技能");
    expect(card.notes.join(" ")).toContain("目前專案與頁面範圍內");
  });

  it("模型不可用：對應可行動的缺什麼，且摘要不顯示原因代碼", () => {
    const bot = makeBot({
      models: {
        chat: {
          available: false,
          reason_code: "MODEL_DISABLED",
          purpose: "chat",
          effective_bot_digest: SECRET_DIGEST,
          project_config_digest: SECRET_DIGEST,
          message: "MODEL_DISABLED raw message",
          nominal_binding: { provider: "anthropic", model: "claude-sonnet-4-5", thinking: "low" },
          model_source: "bot_primary",
        },
        execute: null,
        review: null,
        a2a_summary: availableView(),
      },
      responder_mode: "offline_rules",
      responder_configured: false,
    });
    const card = buildBotRosterCard(bot);
    expect(card.chat.available).toBe(false);
    expect(card.chat.tone).toBe("error");
    expect(card.chat.summary).toBe("不可用 · 模型已停用（來源：此 bot 的主要設定）");
    expect(card.chat.missing[0]).toContain("模型已被停用");
    expect(card.cannotDo).toContain("進行模型對話（缺少可用模型）");
    expect(card.missing.join(" ")).toContain("模型已被停用");
    expect(card.advanced.reasonCodes).toContain("MODEL_DISABLED");
    expect(card.chat.advanced.join(" ")).toContain("claude-sonnet-4-5");
  });

  it("缺模型設定與金鑰未就緒：amber tone 與各自行動指引", () => {
    const noModel = buildBotModelDisplay({
      available: false,
      reason_code: "BOT_MODEL_NOT_CONFIGURED",
      purpose: "chat",
      effective_bot_digest: SECRET_DIGEST,
      project_config_digest: SECRET_DIGEST,
      message: "",
    });
    expect(noModel?.tone).toBe("warn");
    expect(noModel?.summary).toContain("尚未設定模型");
    expect(noModel?.missing[0]).toContain("Team");
    const noCred = buildBotModelDisplay({
      available: false,
      reason_code: "CREDENTIAL_NOT_READY",
      purpose: "chat",
      effective_bot_digest: SECRET_DIGEST,
      project_config_digest: SECRET_DIGEST,
      message: "",
    });
    expect(noCred?.missing[0]).toContain("Setup");
    expect(buildBotModelDisplay(null)).toBeNull();
  });

  it("離線規則回覆：明示不呼叫模型並列入缺什麼", () => {
    const bot = makeBot({ responder_mode: "offline_rules", responder_configured: false });
    const card = buildBotRosterCard(bot);
    expect(card.offlineOnly).toBe(true);
    expect(card.notes.join(" ")).toContain("離線規則回覆");
    expect(card.missing.join(" ")).toContain("尚未接入模型回覆器");
    expect(card.canDo).toContain("離線規則對話");
    expect(card.cannotDo).toContain("呼叫模型回覆（目前為離線規則）");
  });

  it("隔離中的 bot：狀態隔離中、不可執行、缺什麼提醒檢查設定", () => {
    const bot = makeBot({
      available: false,
      quarantine_reason_code: "PROVISIONING_INCOMPLETE",
      quarantine_message: "secret path /tmp/...",
      declared_capabilities: { tools: [], proposal_kinds: [] },
      models: {
        chat: {
          available: false,
          reason_code: "BOT_UNAVAILABLE",
          purpose: "chat",
          effective_bot_digest: "",
          project_config_digest: "",
          message: "quarantine",
          detail_code: "PROVISIONING_INCOMPLETE",
        },
        execute: null,
        review: null,
        a2a_summary: {
          available: false,
          reason_code: "BOT_UNAVAILABLE",
          purpose: "a2a_summary",
          effective_bot_digest: "",
          project_config_digest: "",
          message: "",
        },
      },
      responder_mode: "offline_rules",
      responder_configured: false,
    });
    const card = buildBotRosterCard(bot);
    expect(card.statusLabel).toBe("設定隔離中");
    expect(card.statusTone).toBe("error");
    expect(card.available).toBe(false);
    expect(card.cannotDo).toContain("執行任何工作（設定隔離中）");
    expect(card.missing.join(" ")).toContain("隔離");
    expect(JSON.stringify(card)).not.toContain("secret path");
  });

  it("roster 分組：執行專家、把關審查官、核心助理", () => {
    const bots = [
      makeCoreBot("workspace-assistant"),
      makeBot(),
      makeCoreBot("orchestrator"),
      makeBot({
        id: "role:reviewers/copy-auditor",
        role_ref: "reviewers/copy-auditor",
        display_name: "文案審查官",
      }),
    ];
    const groups = buildBotRosterGroups(bots);
    expect(groups.map((group) => group.key)).toEqual(["exec", "review", "core"]);
    expect(groups.map((group) => group.label)).toEqual(["執行專家", "把關審查官", "核心助理"]);
    expect(groups[0]!.bots[0]!.id).toBe("role:copywriter");
    expect(groups[1]!.bots[0]!.id).toBe("role:reviewers/copy-auditor");
    expect(groups[2]!.bots.map((bot) => bot.id)).toEqual(["workspace-assistant", "orchestrator"]);
    for (const group of groups) {
      const serialized = JSON.stringify(group.cards);
      expect(serialized).not.toContain(SECRET_DIGEST);
      expect(serialized).not.toContain("fingerprint");
    }
  });
});

describe("botUi：conversation scope 與 server-only history 顯示", () => {
  it("新對話 scope 只在 campaign 已確認時用 campaign，否则退 brand/tenant", () => {
    expect(buildBotConversationScope({ brandId: "nordic-roast", campaignId: "camp-1", campaignKnown: true }))
      .toEqual({ scope_kind: "campaign", brand_id: "nordic-roast", campaign_id: "camp-1" });
    expect(buildBotConversationScope({ brandId: "nordic-roast", campaignId: "camp-1", campaignKnown: false }))
      .toEqual({ scope_kind: "brand", brand_id: "nordic-roast" });
    expect(buildBotConversationScope({ brandId: "", campaignId: "", campaignKnown: false }))
      .toEqual({ scope_kind: "tenant" });
  });

  it("turn scope 完全等於 conversation 固定 scope（tenant 不帶 brand/campaign）", () => {
    expect(buildBotChatTurnScope(makeConversation({ scope_kind: "tenant", brand_id: null, campaign_id: null })))
      .toEqual({});
    expect(buildBotChatTurnScope(makeConversation({ scope_kind: "brand", campaign_id: null })))
      .toEqual({ brand: "nordic-roast" });
    expect(buildBotChatTurnScope(makeConversation()))
      .toEqual({ brand: "nordic-roast", campaign: "camp-1" });
  });

  it("對話標籤顯示白話範圍，不顯示 scope key／digest", () => {
    const conv = makeConversation({ title: "品牌定位討論" });
    expect(botConversationScopeLabel(conv, { brandName: "北歐烘焙", campaignName: "冬季新品" }))
      .toBe("專案範圍：冬季新品");
    expect(botConversationLabel(conv, { brandName: "北歐烘焙", campaignName: "冬季新品" }))
      .toBe("品牌定位討論 · 專案範圍：冬季新品");
    const untitled = makeConversation({ title: null, created_at: "2026-12-27T00:00:00.000Z" });
    expect(botConversationLabel(untitled, { campaignName: "冬季新品" }))
      .toBe("未命名對話（2026-12-27） · 專案範圍：冬季新品");
    expect(botConversationScopeLabel(makeConversation({ scope_kind: "tenant", brand_id: null, campaign_id: null })))
      .toBe("客戶範圍");
  });

  it("messages 轉 UI 只帶文字與角色，digest／fingerprint／scope key 不轉傳", () => {
    const raw = [
      {
        message_id: "m1",
        conversation_id: "conv_1",
        seq: 1,
        role: "user",
        content_text: "請幫我改寫文案",
        created_at: "2026-12-27T00:00:00Z",
        route_fingerprint: SECRET_FINGERPRINT,
        resolved_model_digest: SECRET_DIGEST,
        scope_key: "tenant:demo|bot:role:copywriter|scope:campaign",
      },
      {
        message_id: "m2",
        conversation_id: "conv_1",
        seq: 2,
        role: "assistant",
        content_text: "好的，先確認語氣。",
        created_at: "2026-12-27T00:00:01Z",
        route_fingerprint: SECRET_FINGERPRINT,
      },
      {
        message_id: "m3",
        conversation_id: "conv_1",
        seq: 3,
        role: "tool",
        content_text: "{\"ok\":true}",
        created_at: "2026-12-27T00:00:02Z",
      },
      {
        message_id: "m4",
        conversation_id: "conv_1",
        seq: 4,
        role: "assistant",
        content_text: "",
        created_at: "2026-12-27T00:00:03Z",
      },
    ] as Array<BotMessageDto & Record<string, unknown>>;
    const ui = toUiBotMessages(raw);
    expect(ui).toEqual([
      { id: "m1", seq: 1, role: "user", text: "請幫我改寫文案" },
      { id: "m2", seq: 2, role: "ai", text: "好的，先確認語氣。" },
      { id: "m3", seq: 3, role: "note", text: "工具結果已記錄。" },
    ]);
    const serialized = JSON.stringify(ui);
    expect(serialized).not.toContain(SECRET_DIGEST);
    expect(serialized).not.toContain(SECRET_FINGERPRINT);
    expect(serialized).not.toContain("scope_key");
    expect(serialized).not.toContain("route_fingerprint");
  });

  it("offline 回覆提示與可行動錯誤訊息", () => {
    expect(botChatReplyNote({ responder_mode: "offline_rules" })).toContain("未呼叫模型");
    expect(botChatReplyNote({ responder_mode: "model" })).toBeUndefined();
    expect(botActionErrorMessage({ code: "CONVERSATION_ARCHIVED", message: "raw" }))
      .toContain("已封存");
    expect(botActionErrorMessage({ code: "CONVERSATION_SCOPE_MISMATCH", message: "raw" }))
      .toContain("範圍");
    expect(botActionErrorMessage({ code: "CHAT_REQUEST_NEEDS_RECONCILE", message: "detail" }))
      .toContain("不會自動重試");
    expect(botActionErrorMessage({ code: "BOT_UNAVAILABLE", message: "模型尚未設定" }))
      .toContain("模型尚未設定");
    expect(botActionErrorMessage({ status: 500, message: "" })).toContain("HTTP 500");
  });
});

describe("botUi：舊訊息分頁與 chat 失敗後 server history 重對帳", () => {
  it("hasOlderBotMessages 以最早 seq 判斷；maxBotMessageSeq 取最大 seq", () => {
    expect(hasOlderBotMessages([])).toBe(false);
    expect(hasOlderBotMessages([{ seq: 1 }, { seq: 2 }])).toBe(false);
    expect(hasOlderBotMessages([{ seq: 7 }, { seq: 26 }])).toBe(true);
    expect(hasOlderBotMessages([{ seq: 1 }, { seq: 20 }])).toBe(false);
    expect(maxBotMessageSeq([{ seq: 3 }, { seq: 9 }, { seq: 5 }])).toBe(9);
    expect(maxBotMessageSeq([])).toBe(0);
  });

  it("mergeOlderBotMessages 會排序、去重，且保留較新的覆寫", () => {
    const current = [
      { id: "m3", seq: 3, role: "user" as const, text: "三" },
      { id: "m4", seq: 4, role: "ai" as const, text: "四" },
    ];
    const older = [
      { id: "m1", seq: 1, role: "user" as const, text: "一" },
      { id: "m2", seq: 2, role: "ai" as const, text: "二" },
      { id: "m3", seq: 3, role: "user" as const, text: "三（舊）" },
    ];
    const merged = mergeOlderBotMessages(current, older);
    expect(merged.map((message) => message.id)).toEqual(["m1", "m2", "m3", "m4"]);
    expect(merged.find((message) => message.id === "m3")?.text).toBe("三");
    expect(merged.map((message) => message.seq)).toEqual([1, 2, 3, 4]);
    expect(hasOlderBotMessages(merged)).toBe(false);
  });

  it("hasPersistedUserMessage：只有 seq 大於先前最大值的新 user 訊息才算已持久化", () => {
    const messages = [
      { id: "m1", seq: 1, role: "user" as const, text: "舊訊息" },
      { id: "m2", seq: 2, role: "ai" as const, text: "舊回覆" },
      { id: "m3", seq: 3, role: "user" as const, text: "請改寫" },
    ];
    expect(hasPersistedUserMessage(messages, 2, "請改寫")).toBe(true);
    expect(hasPersistedUserMessage(messages, 2, "不同文字")).toBe(false);
    expect(hasPersistedUserMessage(messages, 3, "請改寫")).toBe(false);
    expect(hasPersistedUserMessage(messages, 2, "  請改寫  ")).toBe(true);
    expect(hasPersistedUserMessage(messages, 2, " ")).toBe(false);
  });

  it("conversation 狀態白話標籤", () => {
    expect(botConversationStatusLabel("open")).toBe("可對話");
    expect(botConversationStatusLabel("archived")).toBe("已封存（唯讀）");
    expect(botConversationStatusLabel("deleted")).toBe("已刪除（僅保留歷史）");
  });
});

describe("Phase 4 Bot UI：durable proposal card helpers", () => {
  function proposal(overrides: Partial<BotProposalDto> = {}): BotProposalDto {
    return {
      proposal_id: "prop-1",
      tenant_id: "demo-tenant",
      bot_id: "workspace-assistant",
      kind: "update_role_model_binding",
      status: "pending",
      scope_key: "scope-1",
      target: { kind: "tenant_role_model", roleId: "copywriter" },
      payload: {},
      confirmation: { targetLabel: "角色模型：文案設計（tenant=demo-tenant / role=copywriter）" },
      confirmed_by: null,
      confirmed_at: null,
      result: null,
      error_code: null,
      created_at: "2026-12-27T00:00:00.000Z",
      updated_at: "2026-12-27T00:00:00.000Z",
      expires_at: "2026-12-28T00:00:00.000Z",
      ...overrides,
    };
  }

  it("kind/status 使用白話；targetLabel 去掉 tenant/role 工程字樣", () => {
    expect(botProposalKindLabel("update_role_model_binding")).toContain("角色");
    expect(botProposalStatusLabel("pending")).toBe("等待確認");
    expect(botProposalStatusLabel("confirmed")).toBe("已確認，待套用");
    expect(botProposalStatusLabel("needs_reconcile")).toBe("需要人工確認");
    expect(botProposalSummary(proposal())).toBe("角色模型：文案設計");
    expect(botProposalSummary(proposal({
      confirmation: {},
      target: { kind: "assistant_model" },
    }))).toBe("AI 工作區助理模型");
  });

  it("只有 pending 可確認／拒絕，只有 confirmed 可套用；不把 digest 欄位放進摘要", () => {
    expect(botProposalCanConfirm(proposal({ status: "pending" }))).toBe(true);
    expect(botProposalCanApply(proposal({ status: "pending" }))).toBe(false);
    expect(botProposalCanConfirm(proposal({ status: "confirmed" }))).toBe(false);
    expect(botProposalCanApply(proposal({ status: "confirmed" }))).toBe(true);
    expect(botProposalSummary(proposal())).not.toContain("tenant=");
    expect(botProposalSummary(proposal())).not.toContain("digest");
  });
});

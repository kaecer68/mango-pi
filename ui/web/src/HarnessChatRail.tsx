import { useEffect, useMemo, useRef, useState } from "react";
import type { HarnessProposal, HarnessSnapshot } from "../../../shared/types";
import { ApiError, api } from "./api";
import { useWorkspace } from "./WorkspaceContext";
import { roleLabel } from "./roleMeta";
import { IClose, ISend, ITrash } from "./icons3";

type ChatMode = "intel" | "collab";
interface ChatMessage {
  role: "user" | "ai";
  text: string;
  proposal?: HarnessProposal;
  applied?: boolean;
  applyError?: string;
  guard?: boolean;
}

const QUICK_CHIPS: Record<ChatMode, Array<{ label: string; message: string }>> = {
  intel: [
    { label: "真實痛點場景", message: "客戶最常在什麼真實工作或生活瞬間卡住、後悔或白白浪費時間？" },
    { label: "不解決的代價", message: "還沒用我們之前，客戶因為這個問題實際損失了什麼機會、時間或信任成本？" },
    { label: "買單觸發句", message: "過去哪一句實話或對比，曾讓客戶當場點頭決定試用？" },
    { label: "抗拒點私訊", message: "客戶私訊反映：想試用但擔心導入太麻煩，一直不敢下決定" },
    { label: "競品動態", message: "競品推出低價方案搶市，客戶開始比較價格" },
    { label: "「高級一點」模糊指令", message: "幫我把圖畫高級一點" },
    { label: "「沒流量重畫圖」錯誤歸因", message: "現在沒流量，叫美工重畫圖" },
  ],
  collab: [
    { label: "建技能", message: "幫此角色生成「拆彈開場」專屬技能" },
    { label: "改寫文案", message: "把 S4 目前載體改寫得更精簡" },
    { label: "抗拒點私訊", message: "客戶私訊反映：想試用但擔心導入太麻煩，一直不敢下決定" },
  ],
};

function proposalTitle(proposal: HarnessProposal): string {
  return (
    proposal.title ||
    ({
      backfill_objection: "回填客戶抗拒點至 S2",
      backfill_pain_stakes: "回填痛點場景與不解決的代價",
      backfill_market_gap: "回填競品心智空缺至 S1",
      normalize_creative_brief: "正規化模糊創意簡報",
      route_s3_traffic: "駁回改圖，轉回 S3 補強導流",
      install_skill: "安裝租戶技能",
      update_s4_copy: "更新 S3 文案草稿",
    } as Record<string, string>)[proposal.kind] ||
    proposal.kind
  );
}

function proposalDesc(proposal: HarnessProposal): string {
  if (proposal.description) return String(proposal.description);
  if (proposal.kind === "backfill_objection") {
    return String(proposal.objection ?? proposal.text ?? "將一手客戶阻力寫入定位抗拒點與情報庫。");
  }
  if (proposal.kind === "backfill_pain_stakes") {
    const field = String(proposal.field ?? "");
    if (field === "trigger_scenes") return "將真實痛點場景回填 S1B positioning 的 trigger_scenes 與情報庫。";
    if (field === "cost_of_inaction") return "將不解決的代價回填 S1B positioning 的 cost_of_inaction 與情報庫。";
    return "將買單觸發句回填 S1B positioning 的 top_objections 與情報庫。";
  }
  if (proposal.kind === "backfill_market_gap") {
    return String(proposal.mental_gap ?? proposal.text ?? "更新市場總監的競品心智空缺。");
  }
  if (proposal.kind === "normalize_creative_brief") {
    return "轉為可驗收的字數、留白、字體層級與定價質感規範。";
  }
  if (proposal.kind === "route_s3_traffic") {
    return "流量不足屬上游導流問題，先補強 S3 切角，不重畫素材。";
  }
  if (proposal.kind === "install_skill") {
    return "寫入租戶覆寫技能，不污染公開引擎。";
  }
  if (proposal.kind === "update_s4_copy") {
    return "送出前先跑 Gate 1A；命中品牌紅線會阻擋且不覆寫原稿。";
  }
  return "";
}

export function HarnessChatRail() {
  const {
    selectedTenantId,
    selectedBrandId,
    selectedCampaignId,
    selectedCampaign,
    setSelectedCampaignId,
    selectedRoleRef,
    selectedRole,
    brandDetail,
    dataVersion,
    refreshAll,
  } = useWorkspace();
  const [mode, setMode] = useState<ChatMode>("intel");
  const [chats, setChats] = useState<Record<ChatMode, ChatMessage[]>>({ intel: [], collab: [] });
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [chatError, setChatError] = useState<string | null>(null);
  const [harness, setHarness] = useState<HarnessSnapshot | null>(null);
  const boxRef = useRef<HTMLDivElement | null>(null);

  const fallbackHarness = useMemo<HarnessSnapshot>(() => {
    const role = selectedRole;
    const gateRules = (brandDetail?.gate_rules ?? {}) as Record<string, unknown>;
    const banned = Array.isArray(gateRules.banned_words)
      ? (gateRules.banned_words as unknown[]).filter((x): x is string => typeof x === "string")
      : [];
    const blocked = Array.isArray(gateRules.blocked_channels)
      ? (gateRules.blocked_channels as unknown[]).filter((x): x is string => typeof x === "string")
      : [];
    const locked: string[] = [];
    if (brandDetail?.display_name || brandDetail?.name) locked.push(`品牌：${brandDetail.display_name || brandDetail.name}`);
    if (brandDetail?.base_url) locked.push(`官網：${brandDetail.base_url}`);
    if (brandDetail?.owner_scale_goal) locked.push(`規模目標：${brandDetail.owner_scale_goal}`);
    if (selectedCampaign) locked.push(`專案：${selectedCampaign.name || selectedCampaign.campaign_id}`);
    if (locked.length === 0) locked.push("目前專案上游契約與品牌事實");
    const boundaries: string[] = [];
    if (banned.length) boundaries.push(`禁用詞：${banned.join("、")}`);
    if (blocked.length) boundaries.push(`禁發渠道：${blocked.join("、")}`);
    if (boundaries.length === 0) boundaries.push("不得捏造未查證事實或越權修改上游");
    return {
      role_id: selectedRoleRef || selectedRole?.ref || "strategist",
      role_name: selectedRole ? roleLabel(selectedRole) : "MANGO-PI 情報分類器",
      model_alias: selectedRole?.default_model_alias || "balanced",
      locked_truths: locked,
      active_skills: selectedRole?.skills ?? [],
      hard_boundaries: boundaries,
    };
  }, [selectedRole, selectedRoleRef, brandDetail, selectedCampaign]);

  useEffect(() => {
    setHarness(null);
  }, [selectedTenantId, selectedBrandId, selectedRoleRef]);

  const currentHarness = harness ?? fallbackHarness;
  const riskAppetiteLabel =
    brandDetail?.risk_appetite === "safe"
      ? "穩健 Safe"
      : brandDetail?.risk_appetite === "wild"
        ? "破格 Wild"
        : "進攻 Bold";
  const messages = chats[mode];

  useEffect(() => {
    if (boxRef.current) boxRef.current.scrollTop = boxRef.current.scrollHeight;
  }, [messages.length, mode, busy]);

  const updateMessages = (next: ChatMessage[]) => {
    setChats((prev) => ({ ...prev, [mode]: next }));
  };

  const send = async (preset?: string) => {
    const text = (preset ?? input).trim();
    if (!text || busy) return;
    if (!selectedTenantId || !selectedBrandId) {
      setChatError("尚未選定客戶或品牌，請先從 Top Bar 選擇。");
      return;
    }
    if (!preset) setInput("");
    setChatError(null);
    setBusy(true);
    const userMsg: ChatMessage = { role: "user", text };
    updateMessages([...chats[mode], userMsg]);
    try {
      const response = await api.harnessChat({
        tenant: selectedTenantId,
        brand: selectedBrandId,
        ...(selectedCampaignId ? { campId: selectedCampaignId } : {}),
        ...(selectedRoleRef ? { roleId: selectedRoleRef } : {}),
        mode,
        message: text,
      });
      if (response.harness) setHarness(response.harness);
      const aiMsg: ChatMessage = {
        role: "ai",
        text: response.reply || "（沒有回覆文字）",
        ...(response.proposal ? { proposal: response.proposal } : {}),
        ...(response.guard ? { guard: true } : {}),
      };
      setChats((prev) => ({ ...prev, [mode]: [...prev[mode], aiMsg] }));
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught);
      setChats((prev) => ({
        ...prev,
        [mode]: [...prev[mode], { role: "ai", text: `無法取得 Harness 回覆：${message}` }],
      }));
    } finally {
      setBusy(false);
    }
  };

  const applyProposal = async (index: number) => {
    if (!selectedTenantId || !selectedBrandId) {
      setChatError("尚未選定客戶或品牌。");
      return;
    }
    const msg = chats[mode][index];
    if (!msg?.proposal || msg.applied) return;
    let targetCampId = selectedCampaignId;
    if (!targetCampId) {
      try {
        const list = await api.listCampaigns({ tenant: selectedTenantId, brand: selectedBrandId });
        if (list.length > 0) {
          targetCampId = list[0]!.campaign_id;
          setSelectedCampaignId(targetCampId);
        }
      } catch {
        // 下方統一提示
      }
    }
    if (!targetCampId) {
      setChatError("此回填需要先選定一個專案；請先到 Target 建立或選取專案。");
      return;
    }
    setChatError(null);
    const next = [...chats[mode]];
    try {
      await api.harnessApply({
        tenant: selectedTenantId,
        brand: selectedBrandId,
        campId: targetCampId,
        proposal: msg.proposal,
      });
      next[index] = { ...msg, applied: true, applyError: undefined };
      updateMessages(next);
      await refreshAll();
    } catch (caught) {
      const message =
        caught instanceof ApiError
          ? `${caught.status === 422 ? "Gate 1A 紅線攔截：" : "套用失敗："}${caught.message}`
          : caught instanceof Error
            ? caught.message
            : String(caught);
      next[index] = { ...msg, applyError: message };
      updateMessages(next);
    }
  };

  const clearChat = () => {
    setChats((prev) => ({ ...prev, [mode]: [] }));
    setChatError(null);
  };

  return (
    <aside className="right-rail" id="rightRail" data-data-version={dataVersion}>
      <div className="chat-head">
        <div className="between">
          <strong style={{ fontSize: 13.5 }}>AI Harness 控制台</strong>
          <div className="row" style={{ gap: 4 }}>
            <button type="button" className="icon-only" style={{ width: 27, height: 27 }} onClick={clearChat} title="清空對話" aria-label="清空對話">
              <ITrash width={13} height={13} />
            </button>
            <button type="button" className="icon-only" style={{ width: 27, height: 27 }} onClick={() => window.dispatchEvent(new CustomEvent("mango-toggle-right"))} title="收合 (⌘J)" aria-label="收合">
              <IClose width={13} height={13} />
            </button>
          </div>
        </div>

        <div className="harness-card" data-testid="harness-card">
          <div className="harness-row">
            <span className="harness-k">身分</span>
            <span className="harness-v" style={{ color: "#fff", fontWeight: 700 }}>
              {currentHarness.role_name}（{currentHarness.role_id}）
            </span>
          </div>
          <div className="harness-row">
            <span className="harness-k">模型槽</span>
            <span className="harness-v">{currentHarness.model_alias}</span>
          </div>
          <div className="harness-row">
            <span className="harness-k">風險胃納</span>
            <span className="harness-v">{riskAppetiteLabel}</span>
          </div>
          <div className="harness-row">
            <span className="harness-k">鎖定真相</span>
            <span className="harness-v">
              {currentHarness.locked_truths
                .map((item) => String(item).replace(/\*\*/g, "").trim())
                .filter((item) => item && item !== "{}" && item !== "[]")
                .join(" ｜ ") || "目前專案上游契約"}
            </span>
          </div>
          <div className="harness-row">
            <span className="harness-k">啟用技能</span>
            <span className="harness-v">{currentHarness.active_skills.join("、") || "尚未掛載技能"}</span>
          </div>
          <div className="harness-row">
            <span className="harness-k">硬邊界</span>
            <span className="harness-v" style={{ color: "#fde68a" }}>
              {currentHarness.hard_boundaries.join(" ｜ ")}
            </span>
          </div>
        </div>

        <div className="right-tabs">
          <button type="button" className={`right-tab ${mode === "intel" ? "active" : ""}`} onClick={() => setMode("intel")}>
            情報消化回填
          </button>
          <button type="button" className={`right-tab ${mode === "collab" ? "active" : ""}`} onClick={() => setMode("collab")}>
            協作修訂／建技能
          </button>
        </div>
      </div>

      <div className="chat-messages" ref={boxRef}>
        {messages.length === 0 && (
          <div className="msg ai">
            <div className="msg-label">Harness AI</div>
            <div>
              貼上原始客戶情報或指令，我會先檢查 Harness 邊界，再提出可回填至中間欄的參數提案。
            </div>
          </div>
        )}
        {messages.map((msg, index) => (
          <div className={`msg ${msg.role}`} key={`${msg.role}-${index}`}>
            <div className="msg-label">{msg.role === "user" ? "你" : "Harness AI"}</div>
            <div style={{ whiteSpace: "pre-wrap" }}>{msg.text}</div>
            {msg.proposal && (
              <div className={`proposal-card ${msg.guard ? "guard" : ""}`}>
                <div className="between">
                  <strong style={{ fontSize: 12.5 }}>{proposalTitle(msg.proposal)}</strong>
                  <span className={`pill ${msg.guard ? "pill-amber" : "pill-purple"}`}>
                    {msg.guard ? "防呆提案" : "可回填"}
                  </span>
                </div>
                <div className="tiny" style={{ color: "var(--ink-secondary)" }}>
                  {proposalDesc(msg.proposal)}
                </div>
                <button
                  type="button"
                  className={`btn btn-sm ${msg.applied ? "btn-green" : msg.guard ? "btn-amber" : "btn-grad"}`}
                  disabled={msg.applied}
                  onClick={() => void applyProposal(index)}
                >
                  {msg.applied ? "✓ 已套用至畫布" : "✓ 回填至中間欄參數 / 套用到畫布"}
                </button>
                {msg.applyError && (
                  <div className="banner banner-red" style={{ padding: "7px 9px" }}>
                    <span>{msg.applyError}</span>
                  </div>
                )}
              </div>
            )}
          </div>
        ))}
        {busy && (
          <div className="msg ai">
            <div className="msg-label">Harness AI</div>
            <div>正在讀取磁碟事證與組裝邊界卡…</div>
          </div>
        )}
        {chatError && (
          <div className="banner banner-red">
            <span>{chatError}</span>
          </div>
        )}
      </div>

      <div className="chat-quick">
        {QUICK_CHIPS[mode].map((chip) => (
          <button key={chip.label} type="button" className="quick-chip" onClick={() => void send(chip.message)} disabled={busy}>
            {chip.label}
          </button>
        ))}
      </div>

      <div className="chat-input-wrap">
        <div className="chat-input-row">
          <textarea
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder="貼上原始情報或輸入指令…"
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                void send();
              }
            }}
          />
          <button type="button" className="btn btn-grad" style={{ height: 44 }} onClick={() => void send()} disabled={busy || !input.trim()} title="發送 (⌘Enter)">
            <ISend width={14} height={14} /> 送出
          </button>
        </div>
      </div>
    </aside>
  );
}

import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from "react";
import type {
  HarnessProposalV2,
  HarnessScopeV2,
  HarnessV2ContextResponse,
} from "../../../shared/types";
import { ApiError, api } from "./api";
import { useWorkspace } from "./WorkspaceContext";
import { Link, usePathname } from "./router";
import { IClose, ISend, ITrash } from "./icons3";
import {
  ASSISTANT_MODEL_SETUP_HREF,
  applyBlockReason,
  assistantModelDisplay,
  buildChatHistory,
  buildQuickChips,
  contextGreeting,
  contextPlaceholder,
  formatJsonValue,
  isAbortError,
  pageLabel,
  proposalKindLabel,
  proposalScopeMatches,
  resolveHarnessScopeReadiness,
  roleExecutionModelDisplay,
  safeDisplayText,
  scopeBucketKey,
  shortSha,
  type HarnessScopeInputUi,
  type RailHistorySource,
} from "./harnessRail";

type ChatMode = "intel" | "collab";

interface ChatMessage {
  id: string;
  role: "user" | "ai";
  text: string;
  proposal?: HarnessProposalV2;
  applied?: boolean;
  alreadyApplied?: boolean;
  applyError?: string;
  applyNote?: string;
  guard?: boolean;
  error?: boolean;
  note?: string;
  retryText?: string;
}

interface ContextState {
  requestKey: string;
  status: "loading" | "ready" | "error";
  data?: HarnessV2ContextResponse;
  error?: string;
}

function apiErrorMessage(error: unknown): string {
  if (error instanceof ApiError) return safeDisplayText(error.message) || `請求失敗（HTTP ${error.status}）`;
  if (error instanceof Error) return safeDisplayText(error.message);
  return safeDisplayText(String(error));
}

function applyErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 422) return `Gate 1A 紅線攔截：${safeDisplayText(error.message)}`;
    if (error.code === "STALE_CONTEXT") {
      return `工作範圍已更新（stale context），請重試：${safeDisplayText(error.message)}`;
    }
    if (error.code === "CROSS_SCOPE" || error.code === "SCOPE_MISMATCH") {
      return `工作範圍不符，已拒絕套用：${safeDisplayText(error.message)}`;
    }
    return `套用失敗（HTTP ${error.status}）：${safeDisplayText(error.message)}`;
  }
  return `套用失敗：${safeDisplayText(error instanceof Error ? error.message : String(error))}`;
}

function proposalTargetFallback(proposal: HarnessProposalV2): string {
  const target = proposal.target;
  if (target.kind === "tenant_role_skill") {
    return `tenant=${target.tenant} / role=${target.roleId} / slug=${target.slug} → ${target.skillPath}`;
  }
  const parts = [
    `tenant=${target.tenant}`,
    `brand=${target.brand}`,
    `campaign=${target.campaignId}`,
    `stage=${target.stageId}`,
    `role=${target.roleId}`,
    target.artifact,
  ];
  if (target.path) parts.push(target.path);
  return parts.join(" / ");
}

function ProposalCard(props: {
  message: ChatMessage;
  scope: HarnessScopeV2 | null;
  contextReady: boolean;
  busyApply: boolean;
  expanded: boolean;
  onToggle: () => void;
  onApply: () => void;
}) {
  const { message, scope, contextReady, busyApply, expanded, onToggle, onApply } = props;
  const proposal = message.proposal;
  if (!proposal) return null;
  const confirmation = proposal.confirmation;
  const payload = proposal.payload ?? {};
  const target = proposal.target;
  const blockReason = message.applied
    ? null
    : applyBlockReason(proposal, scope, { contextReady });
  const disabled = Boolean(message.applied) || busyApply || blockReason !== null;
  const detailId = `proposal-detail-${message.id}`;

  let detail: ReactNode = null;
  const type = confirmation?.type;
  if (type === "unified_diff") {
    detail = (
      <>
        <div className="tiny">
          path：{String(payload.path ?? (target.kind === "campaign_artifact" ? target.path ?? "—" : "—"))}
          {" ｜ expected sha256："}
          {shortSha(payload.expected_sha256) || "（未提供）"}
        </div>
        <pre className="proposal-pre">{confirmation?.diff || "（沒有 diff）"}</pre>
      </>
    );
  } else if (type === "full_content") {
    const skillMd = confirmation?.after ?? String(payload.skill_md ?? "");
    detail = (
      <>
        <div className="tiny">
          角色：{target.kind === "tenant_role_skill" ? target.roleId : "—"}
          {" ｜ slug："}
          {target.kind === "tenant_role_skill" ? target.slug : "—"}
          {" ｜ 寫入路徑："}
          {target.kind === "tenant_role_skill" ? target.skillPath : "—"}
        </div>
        <pre className="proposal-pre">{skillMd || "（無內容）"}</pre>
      </>
    );
  } else if (type === "entries") {
    const entries = Array.isArray(confirmation?.entries) ? confirmation?.entries : [];
    detail = (
      <>
        <div className="tiny">新增 entries（{entries.length} 筆）</div>
        <pre className="proposal-pre">{formatJsonValue(entries)}</pre>
        {confirmation?.beforeJson !== undefined && (
          <>
            <div className="tiny">變更前</div>
            <pre className="proposal-pre">{formatJsonValue(confirmation.beforeJson)}</pre>
          </>
        )}
      </>
    );
  } else if (type === "json_preview") {
    detail = (
      <>
        <div className="tiny">變更前</div>
        <pre className="proposal-pre">{formatJsonValue(confirmation?.beforeJson)}</pre>
        <div className="tiny">變更後</div>
        <pre className="proposal-pre">{formatJsonValue(confirmation?.afterJson)}</pre>
      </>
    );
  } else {
    detail = <pre className="proposal-pre">{formatJsonValue(payload)}</pre>;
  }

  return (
    <div className={`proposal-card ${message.guard ? "guard" : ""}`} data-proposal-kind={proposal.kind}>
      <div className="between">
        <strong style={{ fontSize: 12.5 }}>
          {proposal.title || proposalKindLabel(proposal.kind)}
        </strong>
        <span className={`pill ${message.guard ? "pill-amber" : "pill-purple"}`}>
          {message.guard ? "防呆提案" : proposalKindLabel(proposal.kind)}
        </span>
      </div>
      {proposal.description && (
        <div className="tiny" style={{ color: "var(--ink-secondary)" }}>{proposal.description}</div>
      )}
      <div className="proposal-target tiny">
        <strong>精確目標：</strong>
        {confirmation?.targetLabel || proposalTargetFallback(proposal)}
      </div>
      {proposal.kind === "update_s4_copy" && (
        <div className="tiny">
          path：{String(payload.path ?? (target.kind === "campaign_artifact" ? target.path ?? "—" : "—"))}
          {" ｜ expected sha256："}
          {shortSha(payload.expected_sha256) || "（未提供）"}
        </div>
      )}
      <button
        type="button"
        className="btn btn-ghost btn-sm proposal-toggle"
        aria-expanded={expanded}
        aria-controls={detailId}
        onClick={onToggle}
      >
        {expanded ? "收合完整內容／diff" : "展開完整內容／diff"}
      </button>
      <div id={detailId} className="proposal-detail" hidden={!expanded}>
        {detail}
      </div>
      {!message.applied && blockReason && (
        <div className="tiny proposal-block" role="note">{blockReason}</div>
      )}
      {message.applyNote && <div className="tiny proposal-block ok">{message.applyNote}</div>}
      <button
        type="button"
        className={`btn btn-sm ${message.applied ? "btn-green" : message.guard ? "btn-amber" : "btn-grad"}`}
        disabled={disabled}
        onClick={onApply}
        aria-busy={busyApply}
      >
        {message.applied
          ? message.alreadyApplied
            ? "✓ 已套用（先前已完成）"
            : "✓ 已套用"
          : busyApply
            ? "套用中…"
            : "✓ 套用提案"}
      </button>
      {message.applyError && (
        <div className="banner banner-red proposal-error" role="alert">
          <span>{message.applyError}</span>
        </div>
      )}
    </div>
  );
}

export function HarnessChatRail() {
  const pathname = usePathname();
  const {
    tenants,
    campaigns,
    roles,
    loading,
    campaignsLoading,
    rolesLoading,
    selectedTenantId,
    selectedBrandId,
    selectedCampaignId,
    scopeIntent,
    dataVersion,
    refreshAll,
    harnessDrawerOpen,
    setHarnessDrawerOpen,
    isNarrowViewport,
  } = useWorkspace();

  const [mode, setMode] = useState<ChatMode>("intel");
  const [chats, setChats] = useState<Record<string, ChatMessage[]>>({});
  const chatsRef = useRef(chats);
  useEffect(() => {
    chatsRef.current = chats;
  }, [chats]);

  const [input, setInput] = useState("");
  const inputValueRef = useRef(input);
  useEffect(() => {
    inputValueRef.current = input;
  }, [input]);

  const [busyBuckets, setBusyBuckets] = useState<Record<string, boolean>>({});
  const [bucketErrors, setBucketErrors] = useState<Record<string, string | null>>({});
  const [applyingIds, setApplyingIds] = useState<Record<string, boolean>>({});
  const applyingRef = useRef<Set<string>>(new Set());
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  const [ctxState, setCtxState] = useState<ContextState | null>(null);
  const ctxStateRef = useRef<ContextState | null>(null);
  useEffect(() => {
    ctxStateRef.current = ctxState;
  }, [ctxState]);
  const readyKeyRef = useRef<string | null>(null);
  const seqRef = useRef(0);
  const [reloadNonce, setReloadNonce] = useState(0);
  useEffect(() => {
    const reload = () => setReloadNonce((value) => value + 1);
    window.addEventListener("mango-harness-context-reload", reload);
    return () => window.removeEventListener("mango-harness-context-reload", reload);
  }, []);

  const boxRef = useRef<HTMLDivElement | null>(null);
  const railRef = useRef<HTMLElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const previouslyFocusedRef = useRef<HTMLElement | null>(null);
  const idCounterRef = useRef(0);
  const newMessageId = (prefix: string) => `${prefix}-${Date.now()}-${++idCounterRef.current}`;
  const titleId = useId();

  // 前提資料 readiness（純函式）：不齊就不發 context GET，避免時機造成的 400/404。
  const readiness = useMemo(
    () => {
      const tenant = tenants.find((item) => item.tenant_id === selectedTenantId) ?? null;
      const brands = tenant?.brands ?? [];
      return resolveHarnessScopeReadiness({
        pathname,
        mode,
        intent: scopeIntent,
        tenantId: selectedTenantId,
        brandId: selectedBrandId,
        campaignId: selectedCampaignId,
        workspaceLoading: loading,
        campaignsLoading,
        rolesLoading,
        tenantKnown: Boolean(tenant),
        tenantHasBrands: brands.length > 0,
        brandKnown: Boolean(
          selectedBrandId && brands.some((brand) => brand.brand_id === selectedBrandId),
        ),
        campaignKnown: Boolean(
          selectedCampaignId &&
            campaigns.some((campaign) => campaign.campaign_id === selectedCampaignId),
        ),
        rolesCount: roles.length,
      });
    },
    [
      pathname,
      mode,
      scopeIntent,
      selectedTenantId,
      selectedBrandId,
      selectedCampaignId,
      loading,
      campaignsLoading,
      rolesLoading,
      tenants,
      campaigns,
      roles,
    ],
  );
  const scopeInput: HarnessScopeInputUi | null =
    readiness.status === "ready" ? readiness.scopeInput ?? null : null;
  const requestKey = useMemo(
    () => (scopeInput ? JSON.stringify(scopeInput) : null),
    [scopeInput],
  );
  const requestKeyRef = useRef(requestKey);
  useEffect(() => {
    requestKeyRef.current = requestKey;
  }, [requestKey]);

  // ── context GET：AbortController + sequence guard；前提未齊不送 request；切 scope 立即清舊 snapshot ──
  useEffect(() => {
    if (readiness.status !== "ready" || !scopeInput || !requestKey) {
      seqRef.current += 1;
      readyKeyRef.current = null;
      setCtxState(null);
      return;
    }
    const key = requestKey;
    const seq = ++seqRef.current;
    const previous = ctxStateRef.current;
    const preserve =
      readyKeyRef.current === key &&
      previous?.requestKey === key &&
      previous?.status === "ready";
    if (!preserve) {
      setCtxState({ requestKey: key, status: "loading" });
    }
    const controller = new AbortController();
    api
      .getHarnessV2Context(scopeInput, controller.signal)
      .then((data) => {
        if (seq !== seqRef.current) return;
        readyKeyRef.current = key;
        setCtxState({ requestKey: key, status: "ready", data });
      })
      .catch((error) => {
        if (seq !== seqRef.current || isAbortError(error)) return;
        readyKeyRef.current = null;
        setCtxState({ requestKey: key, status: "error", error: apiErrorMessage(error) });
      });
    return () => {
      controller.abort();
    };
    // scopeInput 由 requestKey 完整捕捉；只在 readiness/requestKey / reloadNonce 變動時重抓。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [readiness.status, requestKey, reloadNonce]);

  const contextReady =
    requestKey && ctxState?.requestKey === requestKey && ctxState.status === "ready" && ctxState.data
      ? ctxState.data
      : null;
  const prerequisiteLoading = readiness.status === "loading";
  const prerequisiteBlocked = readiness.status === "blocked";
  const contextLoading =
    prerequisiteLoading ||
    (readiness.status === "ready" &&
      (!ctxState || ctxState.requestKey !== requestKey || ctxState.status === "loading"));
  const loadingMessage = prerequisiteLoading
    ? readiness.message ?? "正在準備工作範圍…"
    : "正在解析目前工作範圍…";
  const blockedMessage = prerequisiteBlocked
    ? readiness.message ?? "目前無法使用此工作區。"
    : null;
  const contextError =
    readiness.status === "ready" &&
    ctxState?.requestKey === requestKey &&
    ctxState.status === "error"
      ? ctxState.error ?? "無法解析目前工作範圍"
      : null;
  const scope = contextReady?.scope ?? null;
  const snapshot = contextReady?.snapshot ?? null;
  const responderMode = contextReady?.responderMode ?? null;
  const bucketKey = scope ? scopeBucketKey(scope.scopeKey, mode) : null;
  const messages = bucketKey ? chats[bucketKey] ?? [] : [];
  const busy = bucketKey ? Boolean(busyBuckets[bucketKey]) : false;
  const chatError = bucketKey ? bucketErrors[bucketKey] ?? null : null;
  const quickChips = useMemo(
    () => buildQuickChips(snapshot?.quick_prompts),
    [snapshot?.quick_prompts],
  );

  useEffect(() => {
    if (boxRef.current) boxRef.current.scrollTop = boxRef.current.scrollHeight;
  }, [messages.length, bucketKey, busy]);

  // ── mobile drawer：dialog 屬性、focus trap、初始焦點、背景 inert、scroll lock、Esc、還原焦點 ──
  useEffect(() => {
    if (!isNarrowViewport || !harnessDrawerOpen) return;
    previouslyFocusedRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const focusInitial = () => {
      const textarea = textareaRef.current;
      const initial =
        textarea && !textarea.disabled
          ? textarea
          : railRef.current?.querySelector<HTMLElement>(
              'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
            );
      initial?.focus();
    };
    let focusRaf = 0;
    const focusTimer = window.setTimeout(() => {
      focusInitial();
      // drawer 以 visibility/transform 進場；transition 起始幀可能尚不可聚焦，於下一幀補一次（最多兩幀）。
      if (!railRef.current?.contains(document.activeElement)) {
        focusRaf = window.requestAnimationFrame(() => {
          focusInitial();
          if (!railRef.current?.contains(document.activeElement)) {
            focusRaf = window.requestAnimationFrame(focusInitial);
          }
        });
      }
    }, 0);
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const outside = Array.from(
      document.querySelectorAll<HTMLElement>(".topbar, .center, .left-rail"),
    );
    for (const element of outside) element.setAttribute("inert", "");
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setHarnessDrawerOpen(false);
        return;
      }
      if (event.key !== "Tab") return;
      const root = railRef.current;
      if (!root) return;
      const focusables = Array.from(
        root.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((element) => element.offsetParent !== null || element === document.activeElement);
      if (focusables.length === 0) {
        event.preventDefault();
        return;
      }
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      const active = document.activeElement;
      if (event.shiftKey) {
        if (active === first || !root.contains(active)) {
          event.preventDefault();
          last.focus();
        }
      } else if (active === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      window.clearTimeout(focusTimer);
      if (focusRaf) window.cancelAnimationFrame(focusRaf);
      document.removeEventListener("keydown", onKeyDown);
      document.body.style.overflow = previousOverflow;
      for (const element of outside) element.removeAttribute("inert");
      const previousFocus = previouslyFocusedRef.current;
      const trigger = document.querySelector<HTMLElement>('[data-harness-trigger="true"]');
      const restoreTarget =
        previousFocus && previousFocus !== document.body ? previousFocus : trigger;
      if (restoreTarget && typeof restoreTarget.focus === "function") {
        window.setTimeout(() => restoreTarget.focus(), 0);
      }
    };
  }, [isNarrowViewport, harnessDrawerOpen, setHarnessDrawerOpen]);

  const send = async (
    preset?: string,
    options: { retryErrorId?: string; fromQuick?: boolean } = {},
  ) => {
    const text = (preset ?? input).trim();
    if (!text) return;
    if (!contextReady || !scope || !bucketKey || !scopeInput) {
      return;
    }
    if (busyBuckets[bucketKey]) return;
    const capture = {
      bucketKey,
      scope,
      contextKey: contextReady.contextKey,
      scopeInput,
      requestKey,
      mode,
      messages: chatsRef.current[bucketKey] ?? [],
    };
    const retryErrorId = options.retryErrorId;
    let historySource: RailHistorySource[] = capture.messages;
    if (retryErrorId) {
      // 重試：不要把同一則 user 訊息重複塞進歷史，也不新增 user 訊息。
      const reversedIndex = [...capture.messages]
        .reverse()
        .findIndex((msg) => msg.role === "user" && msg.text === text);
      if (reversedIndex >= 0) {
        const index = capture.messages.length - 1 - reversedIndex;
        historySource = capture.messages.filter((_, i) => i !== index);
      }
    }
    const history = buildChatHistory(historySource);

    setBucketErrors((prev) => ({ ...prev, [capture.bucketKey]: null }));
    if (!retryErrorId) {
      const userMsg: ChatMessage = { id: newMessageId("u"), role: "user", text };
      setChats((prev) => ({
        ...prev,
        [capture.bucketKey]: [...(prev[capture.bucketKey] ?? []), userMsg],
      }));
    } else {
      setChats((prev) => ({
        ...prev,
        [capture.bucketKey]: (prev[capture.bucketKey] ?? []).filter((msg) => msg.id !== retryErrorId),
      }));
    }
    setBusyBuckets((prev) => ({ ...prev, [capture.bucketKey]: true }));

    try {
      const response = await api.harnessV2Chat({
        scopeVersion: 2,
        tenant: capture.scopeInput.tenant ?? "",
        ...(capture.scopeInput.brand ? { brand: capture.scopeInput.brand } : {}),
        page: capture.scopeInput.page,
        ...(capture.scopeInput.campaignId ? { campaignId: capture.scopeInput.campaignId } : {}),
        ...(capture.scopeInput.stageId ? { stageId: capture.scopeInput.stageId } : {}),
        ...(capture.scopeInput.roleIntent ? { roleIntent: capture.scopeInput.roleIntent } : {}),
        ...(capture.scopeInput.workflowId ? { workflowId: capture.scopeInput.workflowId } : {}),
        mode: capture.scopeInput.mode,
        message: text,
        history,
        sourceScope: capture.scope,
        contextKey: capture.contextKey,
      });
      if (!response || response.scope?.scopeKey !== capture.scope.scopeKey) {
        throw new Error("回覆的工作範圍與目前工作區不符，已忽略此回覆。");
      }
      const replyText = safeDisplayText(response.reply) || "（沒有回覆文字）";
      const aiMsg: ChatMessage = {
        id: newMessageId("a"),
        role: "ai",
        text: replyText,
        ...(response.proposal && proposalScopeMatches(response.proposal, capture.scope.scopeKey)
          ? { proposal: response.proposal }
          : {}),
        ...(response.guard ? { guard: true } : {}),
        ...(response.error
          ? {
              note: `（${response.responderMode === "offline_rules" ? "已改用離線規則" : "提示"}：${safeDisplayText(
                response.error,
              )}）`,
            }
          : {}),
      };
      setChats((prev) => ({
        ...prev,
        [capture.bucketKey]: [...(prev[capture.bucketKey] ?? []), aiMsg],
      }));
      setCtxState((prev) => {
        if (!prev || prev.requestKey !== capture.requestKey || prev.status !== "ready" || !prev.data) {
          return prev;
        }
        if (prev.data.scope.scopeKey !== response.scope.scopeKey) return prev;
        return {
          ...prev,
          data: {
            ...prev.data,
            scope: response.scope,
            contextKey: response.contextKey,
            responderMode: response.responderMode,
          },
        };
      });
      if (inputValueRef.current.trim() === text) setInput("");
    } catch (error) {
      const message = apiErrorMessage(error);
      const failure: ChatMessage = {
        id: retryErrorId ?? newMessageId("err"),
        role: "ai",
        text: `無法取得回覆：${message}（已保留輸入內容，可重試）`,
        error: true,
        retryText: text,
      };
      setChats((prev) => ({
        ...prev,
        [capture.bucketKey]: [...(prev[capture.bucketKey] ?? []), failure],
      }));
    } finally {
      setBusyBuckets((prev) => ({ ...prev, [capture.bucketKey]: false }));
    }
  };

  const applyProposal = async (
    targetBucketKey: string,
    messageId: string,
    proposal: HarnessProposalV2,
  ) => {
    if (!contextReady || !scope || !bucketKey || !scopeInput || targetBucketKey !== bucketKey) {
      return;
    }
    if (!proposalScopeMatches(proposal, scope.scopeKey)) return;
    const blockReason = applyBlockReason(proposal, scope, { contextReady: true });
    if (blockReason) {
      setChats((prev) => ({
        ...prev,
        [targetBucketKey]: (prev[targetBucketKey] ?? []).map((msg) =>
          msg.id === messageId ? { ...msg, applyError: blockReason } : msg,
        ),
      }));
      return;
    }
    const proposalId = proposal.proposalId;
    if (applyingRef.current.has(proposalId)) return;
    applyingRef.current.add(proposalId);
    setApplyingIds((prev) => ({ ...prev, [proposalId]: true }));
    const capture = {
      bucketKey: targetBucketKey,
      scope,
      contextKey: contextReady.contextKey,
      scopeInput,
      requestKey,
    };
    try {
      const response = await api.harnessV2Apply({
        scopeVersion: 2,
        tenant: capture.scopeInput.tenant ?? "",
        ...(capture.scopeInput.brand ? { brand: capture.scopeInput.brand } : {}),
        page: capture.scopeInput.page,
        ...(capture.scopeInput.campaignId ? { campaignId: capture.scopeInput.campaignId } : {}),
        ...(capture.scopeInput.stageId ? { stageId: capture.scopeInput.stageId } : {}),
        ...(capture.scopeInput.roleIntent ? { roleIntent: capture.scopeInput.roleIntent } : {}),
        ...(capture.scopeInput.workflowId ? { workflowId: capture.scopeInput.workflowId } : {}),
        mode: capture.scopeInput.mode,
        sourceScope: capture.scope,
        contextKey: capture.contextKey,
        proposalId,
        target: proposal.target,
      });
      const alreadyApplied = response.applied === false && response.already_applied === true;
      setChats((prev) => ({
        ...prev,
        [capture.bucketKey]: (prev[capture.bucketKey] ?? []).map((msg) =>
          msg.id === messageId
            ? {
                ...msg,
                applied: true,
                alreadyApplied,
                applyError: undefined,
                applyNote: alreadyApplied
                  ? "此提案先前已套用（未重複寫入）"
                  : "已套用至目標檔案。",
              }
            : msg,
        ),
      }));
      await refreshAll();
      setReloadNonce((value) => value + 1);
    } catch (error) {
      const message = applyErrorMessage(error);
      setChats((prev) => ({
        ...prev,
        [capture.bucketKey]: (prev[capture.bucketKey] ?? []).map((msg) =>
          msg.id === messageId ? { ...msg, applyError: message } : msg,
        ),
      }));
    } finally {
      applyingRef.current.delete(proposalId);
      setApplyingIds((prev) => {
        const next = { ...prev };
        delete next[proposalId];
        return next;
      });
    }
  };

  const clearChat = () => {
    if (!bucketKey) return;
    setChats((prev) => ({ ...prev, [bucketKey]: [] }));
    setBucketErrors((prev) => ({ ...prev, [bucketKey]: null }));
  };

  const onInputKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey)) return;
    const composing = event.nativeEvent.isComposing || event.keyCode === 229;
    if (composing) return;
    event.preventDefault();
    if (!busy && contextReady && input.trim()) void send();
  };

  const isDrawerOpen = isNarrowViewport && harnessDrawerOpen;
  const hardBoundaries =
    snapshot && snapshot.hard_boundaries.length > 0
      ? snapshot.hard_boundaries.join("｜")
      : "未設定";
  const roleModelDisplay = snapshot ? roleExecutionModelDisplay(snapshot) : null;
  const assistantDisplay = snapshot ? assistantModelDisplay(snapshot) : null;

  return (
    <>
      {isDrawerOpen && (
        <div
          className="harness-backdrop"
          onClick={() => setHarnessDrawerOpen(false)}
          aria-hidden="true"
        />
      )}
      <aside
        ref={railRef}
        className={`right-rail ${
          isNarrowViewport ? (harnessDrawerOpen ? "drawer-open" : "drawer-closed") : ""
        }`}
        id="harnessRail"
        data-data-version={dataVersion}
        role={isDrawerOpen ? "dialog" : undefined}
        aria-modal={isDrawerOpen ? true : undefined}
        aria-labelledby={isDrawerOpen ? titleId : undefined}
        aria-hidden={isNarrowViewport && !harnessDrawerOpen ? true : undefined}
      >
        <div className="chat-head">
          <div className="between">
            <strong id={titleId} style={{ fontSize: 13.5 }}>AI 工作區</strong>
            <div className="row" style={{ gap: 4 }}>
              <button
                type="button"
                className="icon-only"
                onClick={clearChat}
                title="清空目前工作區對話"
                aria-label="清空目前工作區對話"
                disabled={!scope || messages.length === 0}
              >
                <ITrash width={13} height={13} />
              </button>
              <button
                type="button"
                className="icon-only"
                onClick={() => {
                  if (isNarrowViewport) setHarnessDrawerOpen(false);
                  else window.dispatchEvent(new CustomEvent("mango-toggle-right"));
                }}
                title={isNarrowViewport ? "關閉 AI 工作區" : "收合 AI 工作區 (⌘J)"}
                aria-label={isNarrowViewport ? "關閉 AI 工作區" : "收合 AI 工作區"}
              >
                <IClose width={13} height={13} />
              </button>
            </div>
          </div>

          {contextLoading && (
            <div className="harness-card harness-loading" data-testid="harness-card-loading" aria-busy="true">
              <div className="harness-scope-head">
                <span className="harness-scope-page">{pageLabel(readiness.pageKey ?? undefined)}</span>
              </div>
              <div className="harness-skeleton" aria-hidden="true" />
              <div className="harness-skeleton short" aria-hidden="true" />
              <div className="tiny">{loadingMessage}</div>
            </div>
          )}

          {prerequisiteBlocked && (
            <div className="harness-card harness-empty" data-testid="harness-card-blocked" role="status">
              <div className="harness-scope-head">
                <span className="harness-scope-page">{pageLabel(readiness.pageKey ?? undefined)}</span>
                <span className="pill pill-amber">待完成前提</span>
              </div>
              <div className="tiny">{blockedMessage}</div>
            </div>
          )}

          {!contextLoading && contextError && (
            <div className="harness-card harness-error" data-testid="harness-card-error" role="alert">
              <div className="harness-scope-head">
                <span>AI 工作區</span>
              </div>
              <div className="banner banner-red" style={{ padding: "7px 9px" }}>
                <span>{contextError}</span>
              </div>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setReloadNonce((value) => value + 1)}
              >
                重試載入工作範圍
              </button>
            </div>
          )}

          {contextReady && scope && snapshot && (
            <div className="harness-card" data-testid="harness-card">
              <div className="harness-scope-head">
                <span className="harness-scope-page">
                  {pageLabel(scope.page)}
                  {scope.stageId ? ` · ${scope.stageId}` : ""}
                </span>
                {snapshot.advisory_only && <span className="pill pill-amber">唯讀建議</span>}
              </div>
              <div className="harness-row">
                <span className="harness-k">身分</span>
                <span className="harness-v" style={{ color: "#fff", fontWeight: 700 }}>
                  {snapshot.role_name}
                  {snapshot.role_id ? `（${snapshot.role_id}）` : `（${snapshot.actor_type}）`}
                </span>
              </div>
              <div className="harness-row">
                <span className="harness-k">頁面</span>
                <span className="harness-v">
                  {pageLabel(scope.page)}
                  {scope.stageId ? ` ｜ 關卡 ${scope.stageId}` : ""}
                </span>
              </div>
              <div className="harness-row">
                <span className="harness-k">角色執行模型</span>
                <span className="harness-v" data-testid="harness-role-model">
                  {roleModelDisplay?.value ?? "—"}
                </span>
              </div>
              {roleModelDisplay && roleModelDisplay.notes.length > 0 && (
                <div
                  className="harness-warn"
                  data-testid="harness-role-model-warnings"
                  role="status"
                >
                  {roleModelDisplay.notes.map((note, index) => (
                    <div key={index}>{note}</div>
                  ))}
                </div>
              )}
              <div className="harness-row">
                <span className="harness-k">AI 助理模型</span>
                <span className="harness-v" data-testid="harness-assistant-model">
                  {assistantDisplay?.value ?? "—"}
                </span>
              </div>
              {assistantDisplay && assistantDisplay.notes.length > 0 && (
                <div
                  className="harness-warn"
                  data-testid="harness-assistant-model-warnings"
                  role="status"
                >
                  {assistantDisplay.notes.map((note, index) => (
                    <div key={index}>{note}</div>
                  ))}
                </div>
              )}
              <div className="harness-row">
                <span className="harness-k">助理設定</span>
                <span className="harness-v">
                  <Link
                    to={ASSISTANT_MODEL_SETUP_HREF}
                    className="harness-link"
                    onClick={() => {
                      if (pathname === "/setup") {
                        window.setTimeout(
                          () => window.dispatchEvent(new Event("mango-setup-focus")),
                          0,
                        );
                      }
                    }}
                  >
                    前往 Setup 設定 AI 工作區助理模型
                  </Link>
                </span>
              </div>
              <div className="harness-row">
                <span className="harness-k">回應模式</span>
                <span className="harness-v">
                  {responderMode === "model" ? "模型（model）" : "離線規則（offline_rules）"}
                </span>
              </div>
              <div className="harness-row">
                <span className="harness-k">可用動作</span>
                <span className="harness-v">
                  {snapshot.allowed_proposal_kinds.length > 0
                    ? snapshot.allowed_proposal_kinds
                        .map((kind) => proposalKindLabel(kind))
                        .join("、")
                    : "唯讀（無可套用動作）"}
                </span>
              </div>
              <div className="harness-row">
                <span className="harness-k">啟用技能</span>
                <span className="harness-v">
                  {snapshot.active_skills.length > 0
                    ? snapshot.active_skills.join("、")
                    : "尚未掛載技能"}
                </span>
              </div>
              <div className="harness-row">
                <span className="harness-k">硬邊界</span>
                <span className="harness-v" style={{ color: "#fde68a" }}>
                  {hardBoundaries}
                </span>
              </div>
              <details className="harness-details">
                <summary>鎖定真相、技能與邊界細節</summary>
                <div className="harness-row">
                  <span className="harness-k">鎖定真相</span>
                  <span className="harness-v">
                    {snapshot.locked_truths.length > 0
                      ? snapshot.locked_truths
                          .map((item) => String(item).replace(/\*\*/g, "").trim())
                          .filter((item) => item && item !== "{}" && item !== "[]")
                          .join(" ｜ ")
                      : "尚無鎖定真相"}
                  </span>
                </div>
                <div className="harness-row">
                  <span className="harness-k">技能</span>
                  <span className="harness-v">
                    {snapshot.active_skills.length > 0 ? snapshot.active_skills.join("、") : "尚未掛載技能"}
                  </span>
                </div>
                <div className="harness-row">
                  <span className="harness-k">邊界</span>
                  <span className="harness-v">{snapshot.hard_boundaries.join(" ｜ ") || "未設定"}</span>
                </div>
              </details>
              <div className="harness-scope-note">此對話只作用於目前工作區；切換頁面、角色或關卡會切換對話範圍。</div>
            </div>
          )}

          <div className="right-tabs" role="group" aria-label="對話模式">
            <button
              type="button"
              className={`right-tab ${mode === "intel" ? "active" : ""}`}
              onClick={() => setMode("intel")}
              aria-pressed={mode === "intel"}
            >
              情報消化回填
            </button>
            <button
              type="button"
              className={`right-tab ${mode === "collab" ? "active" : ""}`}
              onClick={() => setMode("collab")}
              aria-pressed={mode === "collab"}
            >
              協作修訂／建技能
            </button>
          </div>
        </div>

        <div className="chat-messages" ref={boxRef} aria-live="polite" aria-relevant="additions text">
          <div className="sr-only" aria-live="polite">
            {busy ? "AI 正在回覆…" : ""}
          </div>
          {contextLoading && (
            <div className="msg ai" aria-busy="true">
              <div className="msg-label">AI 工作區</div>
              <div>{prerequisiteLoading ? loadingMessage : "正在讀取目前工作範圍與磁碟事證…"}</div>
            </div>
          )}
          {prerequisiteBlocked && (
            <div className="msg ai" role="status">
              <div className="msg-label">AI 工作區</div>
              <div>{blockedMessage}</div>
            </div>
          )}
          {!contextLoading && contextError && (
            <div className="banner banner-red" role="alert">
              <span>{contextError}</span>
            </div>
          )}
          {contextReady && scope && snapshot && messages.length === 0 && (
            <div className="msg ai">
              <div className="msg-label">{snapshot.role_name}</div>
              <div>{contextGreeting(snapshot, scope)}</div>
            </div>
          )}
          {contextReady &&
            messages.map((msg) => (
              <div className={`msg ${msg.role}`} key={msg.id}>
                <div className="msg-label">{msg.role === "user" ? "你" : "AI 工作區"}</div>
                <div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{msg.text}</div>
                {msg.note && <div className="tiny msg-note">{msg.note}</div>}
                {msg.error && msg.retryText && (
                  <div className="row" style={{ marginTop: 6 }}>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() =>
                        void send(msg.retryText!, { retryErrorId: msg.id, fromQuick: true })
                      }
                      disabled={busy || !contextReady}
                    >
                      重試
                    </button>
                  </div>
                )}
                {msg.proposal && (
                  <ProposalCard
                    message={msg}
                    scope={scope}
                    contextReady={Boolean(contextReady)}
                    busyApply={Boolean(applyingIds[msg.proposal.proposalId])}
                    expanded={
                      expanded[msg.id] ??
                      (msg.proposal.kind === "update_s4_copy" ||
                        msg.proposal.kind === "install_skill")
                    }
                    onToggle={() =>
                      setExpanded((prev) => ({
                        ...prev,
                        [msg.id]: !(
                          prev[msg.id] ??
                          (msg.proposal!.kind === "update_s4_copy" ||
                            msg.proposal!.kind === "install_skill")
                        ),
                      }))
                    }
                    onApply={() => {
                      if (bucketKey) void applyProposal(bucketKey, msg.id, msg.proposal!);
                    }}
                  />
                )}
              </div>
            ))}
          {busy && (
            <div className="msg ai" aria-busy="true">
              <div className="msg-label">AI 工作區</div>
              <div>正在檢查邊界並整理回覆…</div>
            </div>
          )}
          {chatError && (
            <div className="banner banner-red" role="alert">
              <span>{chatError}</span>
            </div>
          )}
        </div>

        <div className="chat-quick" aria-label="快捷問題">
          {quickChips.map((chip) => (
            <button
              key={chip.message}
              type="button"
              className="quick-chip"
              onClick={() => void send(chip.message, { fromQuick: true })}
              disabled={busy || !contextReady}
              title={chip.message}
            >
              {chip.label}
            </button>
          ))}
        </div>

        <div className="chat-input-wrap">
          <div className="chat-input-row">
            <textarea
              ref={textareaRef}
              value={input}
              onChange={(event) => setInput(event.target.value)}
              placeholder={
                prerequisiteBlocked
                  ? "請先完成工作範圍的前提條件"
                  : contextLoading
                    ? "正在準備目前工作範圍…"
                    : contextPlaceholder(scope, snapshot)
              }
              aria-label="輸入給 AI 工作區的訊息"
              onKeyDown={onInputKeyDown}
              disabled={!contextReady || contextLoading}
              rows={2}
            />
            <button
              type="button"
              className="btn btn-grad"
              style={{ height: 44 }}
              onClick={() => void send()}
              disabled={busy || !contextReady || contextLoading || !input.trim()}
              aria-busy={busy}
              title="送出 (⌘/Ctrl+Enter)"
              aria-label="送出訊息"
            >
              <ISend width={14} height={14} /> 送出
            </button>
          </div>
        </div>
      </aside>
    </>
  );
}

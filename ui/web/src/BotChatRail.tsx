/**
 * Phase 4 Bot UI 切片：右側 per-bot 對話工作區（server-only history）。
 *
 * - 只用既有 bot conversation API：GET/POST /api/bots/:botId/conversations、
 *   GET .../messages、POST /api/bots/:botId/chat。
 * - 對話的固定 scope 由建立時決定；/chat 不送 history（server 從 DB 讀）。
 * - Bot UI 預設開啟：per-bot roster／conversation／durable proposal；
 *   `?botUi=0` 或 localStorage `mango.botUi=0` 才回退 legacy HarnessChatRail。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import type {
  BotCapabilitiesWarningView,
  BotConversationDto,
  BotProposalDto,
  BotPurposeModelsView,
  BotSnapshotView,
} from "../../../shared/bot-types";
import { resolvePageKeyFromPathname } from "../../../shared/harness-scope";
import { api } from "./api";
import { useWorkspace } from "./WorkspaceContext";
import { usePathname } from "./router";
import { IClose, ISend } from "./icons3";
import { A2AOrchestratorConsole } from "./A2AOrchestratorConsole";
import { safeDisplayText } from "./harnessRail";
import {
  BOT_MESSAGE_PAGE_SIZE,
  botActionErrorMessage,
  botChatReplyNote,
  botConversationLabel,
  botConversationStatusLabel,
  botProposalCanApply,
  botProposalCanConfirm,
  botProposalKindLabel,
  botProposalStatusLabel,
  botProposalSummary,
  buildBotCapabilitiesQuery,
  buildBotChatTurnScope,
  buildBotConversationScope,
  buildBotRosterCard,
  hasOlderBotMessages,
  hasPersistedUserMessage,
  maxBotMessageSeq,
  mergeOlderBotMessages,
  toUiBotMessages,
  type BotChatUiMessage,
} from "./botUi";

function newIdempotencyKey(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return `ui-${crypto.randomUUID()}`;
    }
  } catch {
    // fall through
  }
  return `ui-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

const LOCAL_ACTOR = "local-owner";

export function BotChatRail() {
  const pathname = usePathname();
  const {
    tenants,
    campaigns,
    selectedTenantId,
    selectedBrandId,
    selectedCampaignId,
    selectedRoleRef,
    selectedBotId,
    selectedAssetId,
    selectedAssetTarget,
    scopeIntent,
    bots,
    botsLoading,
    botsError,
    setSelectedBotId,
    refreshBots,
    harnessDrawerOpen,
    setHarnessDrawerOpen,
    isNarrowViewport,
  } = useWorkspace();

  const [conversations, setConversations] = useState<BotConversationDto[]>([]);
  const [convLoading, setConvLoading] = useState(false);
  const [convError, setConvError] = useState<string | null>(null);
  const [selectedConversationId, setSelectedConversationId] = useState<string | null>(null);
  const [messages, setMessages] = useState<BotChatUiMessage[]>([]);
  const [messagesLoading, setMessagesLoading] = useState(false);
  const [messagesError, setMessagesError] = useState<string | null>(null);
  const [hasOlder, setHasOlder] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [confirmAction, setConfirmAction] = useState<"archive" | "delete" | null>(null);
  const [convActionBusy, setConvActionBusy] = useState(false);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [creating, setCreating] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [convQuery, setConvQuery] = useState("");
  const [showJumpLatest, setShowJumpLatest] = useState(false);
  const [proposals, setProposals] = useState<BotProposalDto[]>([]);
  const [proposalsLoading, setProposalsLoading] = useState(false);
  const [proposalsError, setProposalsError] = useState<string | null>(null);
  const [proposalBusyId, setProposalBusyId] = useState<string | null>(null);
  const [proposalNotice, setProposalNotice] = useState<string | null>(null);
  const [finalCapabilities, setFinalCapabilities] = useState<{
    allowed_tools: string[] | null;
    allowed_proposal_kinds: string[] | null;
    warnings: BotCapabilitiesWarningView[];
    models: BotPurposeModelsView | null;
  } | null>(null);
  const [a2aEnabled, setA2aEnabled] = useState<boolean | null>(null);

  const boxRef = useRef<HTMLDivElement | null>(null);
  const asideRef = useRef<HTMLElement | null>(null);
  const selectedConversationRef = useRef<string | null>(null);

  const effectiveBotId = useMemo(() => {
    if (selectedBotId && bots.some((bot) => bot.id === selectedBotId)) return selectedBotId;
    if (selectedRoleRef) {
      const fromRole = `role:${selectedRoleRef}`;
      if (bots.some((bot) => bot.id === fromRole)) return fromRole;
    }
    return bots.find((bot) => bot.id === "workspace-assistant")?.id ?? bots[0]?.id ?? null;
  }, [bots, selectedBotId, selectedRoleRef]);

  const bot: BotSnapshotView | null = useMemo(
    () => (effectiveBotId ? bots.find((item) => item.id === effectiveBotId) ?? null : null),
    [bots, effectiveBotId],
  );
  const card = useMemo(
    () =>
      bot
        ? buildBotRosterCard(bot, {
            finalRoute: finalCapabilities,
            scopedModels: finalCapabilities?.models ?? null,
          })
        : null,
    [bot, finalCapabilities],
  );

  const capabilitiesQuery = useMemo(() => {
    const pageKey = resolvePageKeyFromPathname(pathname || "/");
    const stageId =
      scopeIntent && scopeIntent.pageKey === pageKey ? scopeIntent.stageId : null;
    return buildBotCapabilitiesQuery({
      pathname: pathname || "/",
      tenantId: selectedTenantId,
      brandId: selectedBrandId,
      campaignId: selectedCampaignId,
      stageId,
      selectedAssetId,
      assetWriteTarget: selectedAssetTarget,
    });
  }, [
    pathname,
    selectedTenantId,
    selectedBrandId,
    selectedCampaignId,
    selectedAssetId,
    selectedAssetTarget?.brandId,
    selectedAssetTarget?.campaignId,
    scopeIntent?.pageKey,
    scopeIntent?.stageId,
  ]);

  useEffect(() => {
    if (!selectedTenantId || !bot) {
      setFinalCapabilities(null);
      setA2aEnabled(null);
      return;
    }
    let cancelled = false;
    setFinalCapabilities(null);
    setA2aEnabled(null);
    api
      .getBotCapabilities(bot.id, selectedTenantId, capabilitiesQuery)
      .then((data) => {
        if (cancelled) return;
        setA2aEnabled(typeof data.a2a_enabled === "boolean" ? data.a2a_enabled : null);
        if (data.source === "final_route") {
          setFinalCapabilities({
            allowed_tools: data.allowed_tools,
            allowed_proposal_kinds: data.allowed_proposal_kinds,
            warnings: data.final_route?.warnings ?? [],
            models: data.models ?? null,
          });
        } else {
          setFinalCapabilities(null);
        }
      })
      .catch(() => {
        if (!cancelled) setFinalCapabilities(null);
      });
    return () => {
      cancelled = true;
    };
  }, [bot?.id, selectedTenantId, capabilitiesQuery]);

  useEffect(() => {
    if (effectiveBotId && selectedBotId !== effectiveBotId && bots.length > 0) {
      setSelectedBotId(effectiveBotId);
    }
  }, [effectiveBotId, selectedBotId, bots.length, setSelectedBotId]);

  const conversationNames = useMemo(() => {
    const tenant = tenants.find((item) => item.tenant_id === selectedTenantId) ?? null;
    const brand = tenant?.brands?.find((item) => item.brand_id === selectedBrandId) ?? null;
    const campaign = campaigns.find((item) => item.campaign_id === selectedCampaignId) ?? null;
    return {
      brandName: brand?.display_name || brand?.name || brand?.brand_id || null,
      campaignName: campaign?.name || campaign?.campaign_id || null,
    };
  }, [tenants, campaigns, selectedTenantId, selectedBrandId, selectedCampaignId]);

  const conversationsKey =
    selectedTenantId && effectiveBotId ? `${selectedTenantId}::${effectiveBotId}` : "";
  const reloadProposals = useCallback(async (): Promise<void> => {
    if (!selectedTenantId || !effectiveBotId) {
      setProposals([]);
      return;
    }
    setProposalsLoading(true);
    setProposalsError(null);
    try {
      const list = await api.listBotProposals(effectiveBotId, selectedTenantId);
      setProposals(list);
    } catch (error) {
      setProposalsError(botActionErrorMessage(error));
    } finally {
      setProposalsLoading(false);
    }
  }, [selectedTenantId, effectiveBotId]);

  useEffect(() => {
    setProposalNotice(null);
    void reloadProposals();
  }, [reloadProposals]);

  const actOnProposal = async (
    proposal: BotProposalDto,
    action: "confirm" | "reject" | "apply",
  ): Promise<void> => {
    if (!selectedTenantId || !effectiveBotId || proposalBusyId) return;
    if (action === "reject") {
      const ok = typeof window !== "undefined" ? window.confirm("確定拒絕這個提案？") : true;
      if (!ok) return;
    }
    setProposalBusyId(proposal.proposal_id);
    setProposalsError(null);
    setProposalNotice(null);
    try {
      if (action === "confirm") {
        const next = await api.confirmBotProposal(effectiveBotId, proposal.proposal_id, {
          tenant: selectedTenantId,
          confirmed_by: LOCAL_ACTOR,
        });
        setProposals((prev) => prev.map((item) => (item.proposal_id === next.proposal_id ? next : item)));
        setProposalNotice("提案已確認，請按「套用」執行。");
      } else if (action === "reject") {
        const next = await api.rejectBotProposal(effectiveBotId, proposal.proposal_id, {
          tenant: selectedTenantId,
          rejected_by: LOCAL_ACTOR,
        });
        setProposals((prev) => prev.map((item) => (item.proposal_id === next.proposal_id ? next : item)));
        setProposalNotice("已拒絕這個提案。");
      } else {
        const result = await api.applyBotProposal(effectiveBotId, proposal.proposal_id, {
          tenant: selectedTenantId,
          operator: LOCAL_ACTOR,
        });
        setProposals((prev) =>
          prev.map((item) => (item.proposal_id === result.proposal.proposal_id ? result.proposal : item)),
        );
        setProposalNotice(result.already_applied ? "此提案先前已套用。" : "提案已套用。");
        await refreshBots();
      }
    } catch (error) {
      setProposalsError(botActionErrorMessage(error));
      void reloadProposals();
    } finally {
      setProposalBusyId(null);
    }
  };

  const reloadConversations = useCallback(
    async (preferId?: string | null) => {
      if (!selectedTenantId || !effectiveBotId) return;
      setConvLoading(true);
      setConvError(null);
      try {
        const list = await api.listBotConversations(effectiveBotId, selectedTenantId);
        setConversations(list);
        setSelectedConversationId((prev) => {
          const want = preferId ?? prev;
          if (want && list.some((item) => item.conversation_id === want)) return want;
          const open = list.find((item) => item.status === "open");
          return open?.conversation_id ?? list[0]?.conversation_id ?? null;
        });
      } catch (error) {
        setConvError(botActionErrorMessage(error));
        setConversations([]);
      } finally {
        setConvLoading(false);
      }
    },
    [selectedTenantId, effectiveBotId],
  );

  useEffect(() => {
    setConversations([]);
    setSelectedConversationId(null);
    setMessages([]);
    setConvError(null);
    setMessagesError(null);
    setSendError(null);
    setHasOlder(false);
    setLoadingOlder(false);
    setConfirmAction(null);
    setConvActionBusy(false);
    setDraft("");
    if (!conversationsKey) return;
    void reloadConversations();
  }, [conversationsKey, reloadConversations]);

  const selectedConversation =
    conversations.find(
      (item) =>
        item.conversation_id === selectedConversationId &&
        item.tenant_id === selectedTenantId &&
        item.bot_id === effectiveBotId,
    ) ?? null;
  const activeConversationId = selectedConversation?.conversation_id ?? null;
  const filteredConversations = useMemo(() => {
    const query = convQuery.trim().toLowerCase();
    if (!query) return conversations;
    const matched = conversations.filter((conversation) =>
      botConversationLabel(conversation, conversationNames).toLowerCase().includes(query),
    );
    if (
      activeConversationId &&
      !matched.some((conversation) => conversation.conversation_id === activeConversationId)
    ) {
      const current = conversations.find((item) => item.conversation_id === activeConversationId);
      if (current) matched.unshift(current);
    }
    return matched;
  }, [activeConversationId, conversationNames, conversations, convQuery]);

  useEffect(() => {
    selectedConversationRef.current = activeConversationId;
  }, [activeConversationId]);

  useEffect(() => {
    if (!selectedTenantId || !effectiveBotId || !activeConversationId) {
      setMessages([]);
      setMessagesLoading(false);
      setMessagesError(null);
      return;
    }
    let cancelled = false;
    setMessagesLoading(true);
    setMessagesError(null);
    setHasOlder(false);
    setConfirmAction(null);
    api
      .getBotConversationMessages(effectiveBotId, activeConversationId, selectedTenantId, {
        limit: BOT_MESSAGE_PAGE_SIZE,
      })
      .then((data) => {
        if (cancelled) return;
        const loaded = toUiBotMessages(data.messages ?? []);
        setMessages(loaded);
        setHasOlder(hasOlderBotMessages(loaded));
      })
      .catch((error) => {
        if (cancelled) return;
        setMessagesError(botActionErrorMessage(error));
        setMessages([]);
        setHasOlder(false);
      })
      .finally(() => {
        if (!cancelled) setMessagesLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [conversationsKey, selectedTenantId, effectiveBotId, activeConversationId]);

  const lastMessageId = messages.length > 0 ? messages[messages.length - 1]!.id : null;
  useEffect(() => {
    if (boxRef.current) boxRef.current.scrollTop = boxRef.current.scrollHeight;
  }, [lastMessageId, busy, activeConversationId]);

  useEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    const onScroll = () => {
      const distance = box.scrollHeight - box.scrollTop - box.clientHeight;
      setShowJumpLatest(distance > 80);
    };
    onScroll();
    box.addEventListener("scroll", onScroll, { passive: true });
    return () => box.removeEventListener("scroll", onScroll);
  }, [activeConversationId, messages.length, messagesLoading]);

  const jumpToLatest = () => {
    const box = boxRef.current;
    if (!box) return;
    box.scrollTop = box.scrollHeight;
    setShowJumpLatest(false);
  };

  useEffect(() => {
    if (!isNarrowViewport || !harnessDrawerOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setHarnessDrawerOpen(false);
        return;
      }
      if (event.key !== "Tab") return;
      const root = asideRef.current;
      if (!root) return;
      const focusable = Array.from(
        root.querySelectorAll<HTMLElement>(
          'button:not([disabled]), a[href], input:not([disabled]), textarea:not([disabled]), select:not([disabled]), summary, [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((el) => el.offsetParent !== null || el === document.activeElement);
      if (focusable.length === 0) {
        event.preventDefault();
        return;
      }
      const first = focusable[0]!;
      const last = focusable[focusable.length - 1]!;
      const active = document.activeElement;
      if (!root.contains(active)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
        return;
      }
      if (event.shiftKey && active === first) {
        event.preventDefault();
        last.focus();
        return;
      }
      if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [isNarrowViewport, harnessDrawerOpen, setHarnessDrawerOpen]);

  const createConversation = async () => {
    if (!selectedTenantId || !bot || !card?.available || !card.chat.available) return;
    setCreating(true);
    setConvError(null);
    try {
      const campaignKnown = Boolean(selectedCampaignId) &&
        campaigns.some((item) => item.campaign_id === selectedCampaignId);
      const scope = buildBotConversationScope({
        brandId: selectedBrandId,
        campaignId: selectedCampaignId,
        campaignKnown,
      });
      const created = await api.createBotConversation(bot.id, {
        tenant: selectedTenantId,
        ...scope,
      });
      setConversations((prev) => [
        created,
        ...prev.filter((item) => item.conversation_id !== created.conversation_id),
      ]);
      setSelectedConversationId(created.conversation_id);
      setMessages([]);
      setMessagesError(null);
      setSendError(null);
    } catch (error) {
      setConvError(botActionErrorMessage(error));
    } finally {
      setCreating(false);
    }
  };

  const loadOlderMessages = async () => {
    if (!selectedTenantId || !effectiveBotId || !activeConversationId || loadingOlder) return;
    const oldestSeq = messages.reduce(
      (min, message) => (message.seq < min ? message.seq : min),
      Number.POSITIVE_INFINITY,
    );
    if (!Number.isFinite(oldestSeq) || oldestSeq <= 1) {
      setHasOlder(false);
      return;
    }
    setLoadingOlder(true);
    setMessagesError(null);
    const box = boxRef.current;
    const previousHeight = box?.scrollHeight ?? 0;
    const previousTop = box?.scrollTop ?? 0;
    const conversationId = activeConversationId;
    try {
      const data = await api.getBotConversationMessages(
        effectiveBotId,
        conversationId,
        selectedTenantId,
        { limit: BOT_MESSAGE_PAGE_SIZE, beforeSeq: oldestSeq },
      );
      if (selectedConversationRef.current !== conversationId) return;
      const older = toUiBotMessages(data.messages ?? []);
      const merged = mergeOlderBotMessages(messages, older);
      setMessages(merged);
      setHasOlder(hasOlderBotMessages(merged));
      window.requestAnimationFrame(() => {
        const element = boxRef.current;
        if (element) element.scrollTop = element.scrollHeight - previousHeight + previousTop;
      });
    } catch (error) {
      if (selectedConversationRef.current === conversationId) {
        setMessagesError(botActionErrorMessage(error));
      }
    } finally {
      setLoadingOlder(false);
    }
  };

  const changeConversationStatus = async (status: "open" | "archived") => {
    if (!selectedTenantId || !effectiveBotId || !selectedConversation) return;
    setConvActionBusy(true);
    setConvError(null);
    try {
      const updated = await api.updateBotConversationStatus(
        effectiveBotId,
        selectedConversation.conversation_id,
        { tenant: selectedTenantId, status },
      );
      setConversations((prev) =>
        prev.map((item) =>
          item.conversation_id === updated.conversation_id ? updated : item,
        ),
      );
      setConfirmAction(null);
      setSendError(null);
    } catch (error) {
      setConvError(botActionErrorMessage(error));
    } finally {
      setConvActionBusy(false);
    }
  };

  const deleteSelectedConversation = async () => {
    if (!selectedTenantId || !effectiveBotId || !selectedConversation) return;
    const conversationId = selectedConversation.conversation_id;
    setConvActionBusy(true);
    setConvError(null);
    try {
      await api.deleteBotConversation(effectiveBotId, conversationId, selectedTenantId);
      const next = conversations.filter((item) => item.conversation_id !== conversationId);
      setConversations(next);
      if (selectedConversationId === conversationId) {
        const fallback =
          next.find((item) => item.status === "open")?.conversation_id ?? next[0]?.conversation_id ?? null;
        setSelectedConversationId(fallback);
        setMessages([]);
        setHasOlder(false);
        setMessagesError(null);
        setSendError(null);
      }
      setConfirmAction(null);
    } catch (error) {
      setConvError(botActionErrorMessage(error));
    } finally {
      setConvActionBusy(false);
    }
  };

  const sendDisabledReason = !bot
    ? "尚未選擇 bot"
    : !card?.available
      ? card?.statusLabel ?? "此 bot 目前不可用"
      : !card.chat.available
        ? card.chat.missing[0] ?? "此 bot 目前沒有可用模型"
        : !selectedConversation
          ? "請先建立或選擇一個對話"
          : selectedConversation.status !== "open"
            ? "此對話已封存，只能閱讀；請建立新對話。"
            : null;

  const send = async () => {
    const text = draft.trim();
    if (
      !text ||
      !selectedTenantId ||
      !bot ||
      !card?.available ||
      !selectedConversation ||
      selectedConversation.status !== "open" ||
      !card.chat.available ||
      busy
    ) {
      return;
    }
    const conversationId = selectedConversation.conversation_id;
    const previousMaxSeq = maxBotMessageSeq(messages);
    const tempUserId = `tmp-user-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    setSendError(null);
    setBusy(true);
    setDraft("");
    setMessages((prev) => [
      ...prev,
      { id: tempUserId, seq: previousMaxSeq + 0.01, role: "user", text },
    ]);
    try {
      const response = await api.botChat(bot.id, {
        tenant: selectedTenantId,
        conversation_id: conversationId,
        message: text,
        idempotency_key: newIdempotencyKey(),
        ...buildBotChatTurnScope(selectedConversation),
        page: pathname,
      });
      const replyText = safeDisplayText(response.message?.content_text ?? "") || "（沒有回覆文字）";
      const note = botChatReplyNote(response);
      if (selectedConversationRef.current === conversationId) {
        setMessages((prev) => [
          ...prev,
          {
            id: response.message?.message_id ?? `ai-${Date.now()}`,
            seq: response.message?.seq ?? previousMaxSeq + 1,
            role: "ai",
            text: replyText,
            ...(note ? { note } : {}),
          },
        ]);
      }
      try {
        const reloadLimit = Math.min(
          200,
          Math.max(BOT_MESSAGE_PAGE_SIZE, messages.length + 2),
        );
        const data = await api.getBotConversationMessages(bot.id, conversationId, selectedTenantId, {
          limit: reloadLimit,
        });
        if (selectedConversationRef.current === conversationId) {
          const loaded = toUiBotMessages(data.messages ?? []);
          setMessages(loaded);
          setHasOlder(hasOlderBotMessages(loaded));
        }
      } catch {
        // 回覆本身已成功；歷史重讀失敗時保留剛插入的回覆。
      }
    } catch (error) {
      const failedMessage = botActionErrorMessage(error);
      let serverLoaded: BotChatUiMessage[] | null = null;
      try {
        const reloadLimit = Math.min(
          200,
          Math.max(BOT_MESSAGE_PAGE_SIZE, messages.length + 2),
        );
        const data = await api.getBotConversationMessages(bot.id, conversationId, selectedTenantId, {
          limit: reloadLimit,
        });
        serverLoaded = toUiBotMessages(data.messages ?? []);
      } catch {
        serverLoaded = null;
      }
      if (selectedConversationRef.current === conversationId) {
        if (serverLoaded) {
          const persisted = hasPersistedUserMessage(serverLoaded, previousMaxSeq, text);
          setMessages(serverLoaded);
          setHasOlder(hasOlderBotMessages(serverLoaded));
          if (!persisted) setDraft((current) => (current.trim() ? current : text));
        } else {
          setMessages((prev) => prev.filter((item) => item.id !== tempUserId));
          setDraft((current) => (current.trim() ? current : text));
        }
      }
      setSendError(failedMessage);
    } finally {
      setBusy(false);
    }
  };

  const onInputKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey)) return;
    const composing = event.nativeEvent.isComposing || event.keyCode === 229;
    if (composing) return;
    event.preventDefault();
    if (draft.trim() && !sendDisabledReason && !busy) void send();
  };

  const isDrawerOpen = isNarrowViewport && harnessDrawerOpen;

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
        ref={asideRef}
        className={`right-rail ${
          isNarrowViewport ? (harnessDrawerOpen ? "drawer-open" : "drawer-closed") : ""
        }`}
        id="harnessRail"
        role={isDrawerOpen ? "dialog" : undefined}
        aria-modal={isDrawerOpen ? true : undefined}
        aria-label={isDrawerOpen ? "Bot 對話工作區" : undefined}
        aria-hidden={isNarrowViewport && !harnessDrawerOpen ? true : undefined}
      >
        <div className="chat-head">
          <div className="between">
            <strong style={{ fontSize: 13.5 }}>AI 工作區</strong>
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

          {botsLoading && <div className="harness-card harness-loading">正在載入成員…</div>}
          {botsError && (
            <div className="banner banner-red" role="alert">
              <span>{botsError}</span>
              <button type="button" className="btn btn-sm" onClick={() => void refreshBots()}>重試</button>
            </div>
          )}
          {!botsLoading && !botsError && !selectedTenantId && (
            <div className="harness-card">請先在上方選擇客戶。</div>
          )}
          {!botsLoading && !botsError && selectedTenantId && !bot && (
            <div className="harness-card">找不到可用的 AI 成員。</div>
          )}
          {card && (
            <div className="harness-card bot-roster-card" data-bot-roster="true">
              <div className="between">
                <strong style={{ fontSize: 13.5 }}>{card.name}</strong>
                <span className="pill">{card.kindLabel}</span>
              </div>
              {card.description && <div className="tiny">{card.description}</div>}
              <div className="harness-row">
                <span className="harness-k">狀態</span>
                <span className="harness-v">{card.statusLabel}</span>
              </div>
              <div className="harness-row">
                <span className="harness-k">對話模型</span>
                <span className="harness-v">{card.chat.summary}</span>
              </div>
              {card.execute && (
                <div className="harness-row">
                  <span className="harness-k">執行模型</span>
                  <span className="harness-v">{card.execute.summary}</span>
                </div>
              )}
              {card.review && (
                <div className="harness-row">
                  <span className="harness-k">審查模型</span>
                  <span className="harness-v">{card.review.summary}</span>
                </div>
              )}
              <div className="harness-row">
                <span className="harness-k">能做</span>
                <span className="harness-v">
                  {card.canDo.length > 0 ? card.canDo.join("、") : "尚無可用的提案能力"}
                </span>
              </div>
              <div className="harness-row">
                <span className="harness-k">不能做</span>
                <span className="harness-v">
                  {card.cannotDo.length > 0 ? card.cannotDo.join("、") : "沒有額外限制"}
                </span>
              </div>
              <div className="harness-row">
                <span className="harness-k">缺什麼</span>
                <span className="harness-v">
                  {card.missing.length > 0 ? card.missing.join(" ") : "目前沒有缺少的項目。"}
                </span>
              </div>
              {card.notes.length > 0 && (
                <div className="harness-scope-note">{card.notes.join(" ")}</div>
              )}
              {card.capabilityWarnings.length > 0 && (
                <div
                  className="harness-scope-note"
                  data-bot-capability-warnings="true"
                  style={{ color: "var(--amber)" }}
                >
                  {card.capabilityWarnings.join(" ")}
                </div>
              )}
              <details className="harness-details">
                <summary>進階診斷</summary>
                <div className="tiny">回覆方式：{card.responderLabel}</div>
                {card.advanced.modelLines.map((line) => (
                  <div className="tiny" key={line}>{line}</div>
                ))}
                {card.advanced.reasonCodes.length > 0 && (
                  <div className="tiny">狀態代碼：{card.advanced.reasonCodes.join("、")}</div>
                )}
                {card.advanced.capabilities.length > 0 && (
                  <div className="tiny">能力代碼：{card.advanced.capabilities.join("、")}</div>
                )}
              </details>
            </div>
          )}

          {effectiveBotId === "orchestrator" && a2aEnabled === true && (
            <A2AOrchestratorConsole tenantId={selectedTenantId} />
          )}
          {effectiveBotId === "orchestrator" && a2aEnabled === false && (
            <div className="harness-card stack" data-a2a-disabled="true" style={{ gap: 6 }}>
              <strong style={{ fontSize: 13 }}>多角色協作</strong>
              <div className="tiny">多角色協作目前未啟用；啟用後才能在此查看跨角色任務。</div>
            </div>
          )}

          {selectedTenantId && effectiveBotId && (
            <div className="harness-card stack" data-bot-proposals="true" style={{ gap: 8 }}>
              <div className="between">
                <strong style={{ fontSize: 13 }}>提案</strong>
                <span className="row" style={{ gap: 6 }}>
                  <span className="pill">{proposals.length}</span>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => void reloadProposals()}
                    disabled={proposalsLoading}
                  >
                    {proposalsLoading ? "更新中…" : "重新整理"}
                  </button>
                </span>
              </div>
              {proposalsError && (
                <div className="banner banner-red" role="alert"><span>{proposalsError}</span></div>
              )}
              {proposalNotice && (
                <div className="banner banner-green" role="status"><span>{proposalNotice}</span></div>
              )}
              {proposalsLoading && proposals.length === 0 && (
                <div className="tiny">正在讀取提案…</div>
              )}
              {!proposalsLoading && proposals.length === 0 && !proposalsError && (
                <div className="tiny">目前沒有提案。</div>
              )}
              {proposals.map((proposal) => {
                const busy = proposalBusyId === proposal.proposal_id;
                const hint =
                  proposal.status === "stale"
                    ? "設定已改變，請重新產生提案。"
                    : proposal.status === "expired"
                      ? "提案已過期，請重新產生。"
                      : proposal.status === "needs_reconcile"
                        ? "這筆提案需要人工確認，不會自動重跑。"
                        : proposal.status === "failed"
                          ? "套用失敗，請查看目前設定後再決定是否重新提案。"
                          : null;
                return (
                  <div
                    className="stack"
                    key={proposal.proposal_id}
                    data-bot-proposal={proposal.proposal_id}
                    data-proposal-status={proposal.status}
                    style={{ gap: 5, padding: "8px 0", borderTop: "1px solid var(--border)" }}
                  >
                    <div className="between">
                      <strong style={{ fontSize: 12.5 }}>{botProposalKindLabel(proposal.kind)}</strong>
                      <span className="pill">{botProposalStatusLabel(proposal.status)}</span>
                    </div>
                    <div className="tiny">{botProposalSummary(proposal)}</div>
                    {hint && <div className="tiny" style={{ color: "var(--amber)" }}>{hint}</div>}
                    {(botProposalCanConfirm(proposal) || botProposalCanApply(proposal)) && (
                      <div className="row" style={{ gap: 5 }}>
                        {botProposalCanConfirm(proposal) && (
                          <>
                            <button
                              type="button"
                              className="btn btn-grad btn-sm"
                              data-bot-proposal-action="confirm"
                              disabled={busy}
                              onClick={() => void actOnProposal(proposal, "confirm")}
                            >
                              {busy ? "處理中…" : "確認"}
                            </button>
                            <button
                              type="button"
                              className="btn btn-red btn-sm"
                              data-bot-proposal-action="reject"
                              disabled={busy}
                              onClick={() => void actOnProposal(proposal, "reject")}
                            >
                              拒絕
                            </button>
                          </>
                        )}
                        {botProposalCanApply(proposal) && (
                          <button
                            type="button"
                            className="btn btn-green btn-sm"
                            data-bot-proposal-action="apply"
                            disabled={busy}
                            onClick={() => void actOnProposal(proposal, "apply")}
                          >
                            {busy ? "套用中…" : "套用"}
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          <div className="stack" style={{ gap: 6 }}>
            {conversations.length > 3 && (
              <input
                type="search"
                value={convQuery}
                onChange={(event) => setConvQuery(event.target.value)}
                placeholder="搜尋對話"
                aria-label="搜尋對話"
                style={{
                  width: "100%",
                  padding: "6px 9px",
                  borderRadius: 8,
                  border: "1px solid var(--border)",
                  background: "transparent",
                  color: "inherit",
                  fontSize: 12,
                }}
              />
            )}
            <div className="bot-conv-bar">
              {conversations.length > 0 ? (
                <select
                  aria-label="選擇 bot 對話"
                  value={activeConversationId ?? ""}
                  onChange={(event) => {
                    setSelectedConversationId(event.target.value || null);
                    setConfirmAction(null);
                  }}
                  disabled={convLoading || busy || convActionBusy}
                >
                  {filteredConversations.length === 0 && (
                    <option value="" disabled>找不到符合的對話</option>
                  )}
                  {filteredConversations.map((conversation) => (
                    <option key={conversation.conversation_id} value={conversation.conversation_id}>
                      {botConversationLabel(conversation, conversationNames)}
                      {conversation.status !== "open" ? "（已封存）" : ""}
                    </option>
                  ))}
                </select>
              ) : (
                <span className="tiny">{convLoading ? "正在讀取對話…" : "尚未建立對話"}</span>
              )}
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => void createConversation()}
              disabled={creating || convLoading || !bot || !card?.available || !card.chat.available}
              title={
                !card?.available
                  ? "此 bot 目前不可用，無法建立對話"
                  : !card.chat.available
                    ? card.chat.missing[0] ?? "此 bot 目前沒有可用模型，無法建立新對話"
                    : "以此 bot 與目前範圍建立新對話"
              }
            >
              {creating ? "建立中…" : "新對話"}
            </button>
            </div>
          </div>
          {selectedConversation && (
            <div className="bot-conv-actions">
              <span className="tiny" data-bot-conv-status={selectedConversation.status}>
                {botConversationStatusLabel(selectedConversation.status)}
              </span>
              <span className="row" style={{ gap: 4, marginLeft: "auto" }}>
                {selectedConversation.status === "open" && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    data-bot-conv-action="archive"
                    onClick={() => setConfirmAction("archive")}
                    disabled={convActionBusy || busy}
                  >
                    封存
                  </button>
                )}
                {selectedConversation.status === "archived" && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    data-bot-conv-action="reopen"
                    onClick={() => void changeConversationStatus("open")}
                    disabled={convActionBusy || busy}
                  >
                    重新開啟
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-sm"
                  data-bot-conv-action="delete"
                  onClick={() => setConfirmAction("delete")}
                  disabled={convActionBusy || busy}
                >
                  刪除
                </button>
              </span>
            </div>
          )}
          {confirmAction && selectedConversation && (
            <div
              className="banner banner-amber bot-conv-confirm"
              role="alertdialog"
              aria-label="確認對話操作"
              data-bot-conv-confirm={confirmAction}
            >
              <span>
                {confirmAction === "archive"
                  ? "封存後此對話只供閱讀，可再重新開啟。確定封存？"
                  : "刪除後不再列出清單，歷史仍保留在伺服器。確定刪除？"}
              </span>
              <span className="row" style={{ gap: 4 }}>
                <button
                  type="button"
                  className="btn btn-sm"
                  data-bot-conv-confirm-cancel="true"
                  onClick={() => setConfirmAction(null)}
                  disabled={convActionBusy}
                >
                  取消
                </button>
                <button
                  type="button"
                  className={`btn btn-sm ${confirmAction === "delete" ? "btn-red" : "btn-amber"}`}
                  data-bot-conv-confirm-button={confirmAction}
                  onClick={() => {
                    if (confirmAction === "archive") void changeConversationStatus("archived");
                    else void deleteSelectedConversation();
                  }}
                  disabled={convActionBusy}
                >
                  {convActionBusy
                    ? "處理中…"
                    : confirmAction === "archive"
                      ? "確定封存"
                      : "確定刪除"}
                </button>
              </span>
            </div>
          )}
          {convError && (
            <div className="banner banner-red" role="alert">
              <span>{convError}</span>
            </div>
          )}
        </div>

        {showJumpLatest && (
          <div className="row" style={{ justifyContent: "center", padding: "4px 0" }}>
            <button
              type="button"
              className="btn btn-sm"
              data-bot-jump-latest="true"
              onClick={jumpToLatest}
            >
              跳至最新
            </button>
          </div>
        )}
        <div className="chat-messages" ref={boxRef} aria-live="polite" aria-relevant="additions text">
          <div className="sr-only" aria-live="polite">{busy ? "Bot 正在回覆…" : ""}</div>
          {!messagesLoading && activeConversationId && hasOlder && (
            <div className="row" style={{ justifyContent: "center" }}>
              <button
                type="button"
                className="btn btn-sm"
                data-bot-load-older="true"
                onClick={() => void loadOlderMessages()}
                disabled={loadingOlder}
              >
                {loadingOlder ? "載入更舊訊息…" : "載入更舊訊息"}
              </button>
            </div>
          )}
          {convLoading && messages.length === 0 && (
            <div className="msg ai" aria-busy="true">
              <div className="msg-label">{card?.name ?? "Bot"}</div>
              <div>正在讀取對話列表…</div>
            </div>
          )}
          {messagesLoading && (
            <div className="msg ai" aria-busy="true">
              <div className="msg-label">{card?.name ?? "Bot"}</div>
              <div>正在讀取對話紀錄…</div>
            </div>
          )}
          {messagesError && (
            <div className="banner banner-red" role="alert">
              <span>{messagesError}</span>
            </div>
          )}
          {!convLoading && !messagesLoading && !messagesError && !activeConversationId && card && (
            <div className="msg ai">
              <div className="msg-label">{card.name}</div>
              <div>
                {card.chat.available
                  ? `我是「${card.name}」。按「新對話」開始；對話會保存在伺服器，且固定綁定建立時的範圍。`
                  : `我是「${card.name}」。${card.chat.missing[0] ?? "目前沒有可用模型。"}`}
              </div>
            </div>
          )}
          {messages.map((message) => (
            <div className={`msg ${message.role === "user" ? "user" : "ai"}`} key={message.id}>
              <div className="msg-label">
                {message.role === "user" ? "你" : message.role === "note" ? "系統" : card?.name ?? "Bot"}
              </div>
              <div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{message.text}</div>
              {message.note && <div className="tiny msg-note">{message.note}</div>}
            </div>
          ))}
          {busy && (
            <div className="msg ai" aria-busy="true">
              <div className="msg-label">{card?.name ?? "Bot"}</div>
              <div>正在回覆…</div>
            </div>
          )}
          {sendError && (
            <div className="banner banner-red" role="alert">
              <span>{sendError}</span>
            </div>
          )}
        </div>

        <div className="chat-input-wrap">
          <div className="chat-input-box">
            <textarea
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              placeholder={
                sendDisabledReason ?? `輸入給「${card?.name ?? "Bot"}」的訊息…（⌘/Ctrl+Enter 送出）`
              }
              aria-label={`輸入給 ${card?.name ?? "bot"} 的訊息`}
              onKeyDown={onInputKeyDown}
              disabled={Boolean(sendDisabledReason) || busy}
              rows={2}
            />
            <div className="chat-input-footer">
              <span className="tiny" title={sendDisabledReason ?? undefined}>
                {sendDisabledReason ??
                  (card?.offlineOnly ? "離線規則回覆；不呼叫模型" : "對話由伺服器保存")}
              </span>
              <button
                type="button"
                className="btn btn-grad chat-send-btn"
                onClick={() => void send()}
                disabled={Boolean(sendDisabledReason) || busy || !draft.trim()}
                aria-busy={busy}
                title="送出 (⌘/Ctrl+Enter)"
                aria-label="送出訊息"
              >
                <ISend width={14} height={14} />
              </button>
            </div>
          </div>
        </div>
      </aside>
    </>
  );
}

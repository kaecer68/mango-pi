import { useEffect, useMemo, useRef, useState } from "react";
import type {
  ArtBriefItemDto,
  CampaignDetail,
  DurableCheckpointsResponse,
  RunInfo,
  StageDetail,
} from "../../../shared/types";
import { ApiError, api } from "./api";
import { useWorkspace } from "./WorkspaceContext";
import { useRouter } from "./router";
import { RunProgressBar } from "./RunProgressBar";
import { roleStageId } from "./roleMeta";
import { funnelMetricLabel, humanizeFunnelText, stagePlainLabel } from "./stageMeta";
import { ICheck, IPlay, IRefresh, IStop } from "./icons3";

const CARRIER_LABELS: Record<string, string> = {
  social_post: "社群短貼文",
  comic_4panel: "四格漫畫兼分鏡",
  poster_copy: "海報字案",
  short_video_script: "短影音口播",
  carousel_script: "輪播腳本",
};

const SPICE_LABELS: Record<string, string> = {
  safe: "穩健 Safe",
  bold: "進攻 Bold",
  wild: "破格 Wild",
};

const LENS_LABELS: Record<string, string> = {
  contrarian: "反直覺",
  practitioner: "實戰派",
  futurist: "趨勢派",
  empathy: "共情故事",
  simplifier: "極簡拆解",
};

const TRIGGER_LABELS: Record<string, string> = {
  evergreen_scene: "長青場景",
  newsjack: "時事借勢",
  audience_qa: "受眾提問",
  product_launch: "新品推廣",
};

const ASSET_TYPE_LABELS: Record<string, string> = {
  poster: "海報",
  social_graphic: "社群圖卡",
  blog_illustration: "文章配圖",
  product_mockup: "產品示意",
  comic_4panel: "四格漫畫",
};

const LAYOUT_FAMILY_LABELS: Record<string, string> = {
  full_bleed_scrim: "滿版遮罩",
  editorial_split: "編輯分欄",
  floating_card: "浮動卡片",
  typographic_hero: "字體主視覺",
  comic_4panel_grid: "四格漫畫 2×2",
};

const RENDER_STRATEGY_LABELS: Record<string, string> = {
  direct_image: "直出圖",
  hybrid_bg_plus_layout: "底圖＋排版",
  ai_native_poster: "AI 直出圖文",
};

const VLM_VERDICT_LABELS: Record<string, string> = {
  PASS: "通過",
  REVISE: "建議修改",
  FAIL: "不通過",
};

const AXIS_LABELS: Record<string, string> = {
  product_feature: "產品功能",
  use_case: "應用場景",
  pain_anxiety: "痛點代價",
  ideology: "品牌理念",
};

const TRACK = [
  { code: "S0", short: "盤點", stageId: "S0_CATALOG", label: "網站與商品結構盤點" },
  { code: "S1", short: "方向", stageId: "S1A_PM_MACRO", label: "市場方向與戰場邊界" },
  { code: "S2", short: "企劃", stageId: "S2_STRATEGY", label: "導流、說服架構與分發藍圖" },
  { code: "S3", short: "文案", stageId: "S3_COPY", label: "依載體定稿文案與腳本" },
  { code: "S4", short: "視覺", stageId: "S4_CREATIVE", label: "視覺構想與 Art Brief" },
  { code: "S5", short: "成品", stageId: "S5_PRODUCTION", label: "渲染與視覺品檢" },
  { code: "S6", short: "分發", stageId: "S6_VAULT", label: "授權總檢與草稿推送" },
  { code: "S7", short: "歸因", stageId: "S7", label: "漏斗監測與輿情回灌" },
];

const FUNNEL_FIELDS = [
  { key: "impressions", label: "曝光", placeholder: "例如 42000" },
  { key: "ctr", label: "點擊率 CTR", placeholder: "例如 2.6%" },
  { key: "bounce_3s", label: "3 秒跳出率", placeholder: "例如 41%" },
  { key: "scroll_depth", label: "捲動深度", placeholder: "例如 74%" },
  { key: "add_to_cart", label: "加購率", placeholder: "例如 8.4%" },
  { key: "checkout", label: "結帳率", placeholder: "例如 18%" },
];

const FUNNEL_SCENARIOS: Record<string, { label: string; metrics: Record<string, string> }> = {
  A: {
    label: "情境 A：曝光趨近於零",
    metrics: { impressions: "120", ctr: "", bounce_3s: "", scroll_depth: "", add_to_cart: "", checkout: "" },
  },
  B: {
    label: "情境 B：滑不到一半就離開",
    metrics: { impressions: "42000", ctr: "2.6%", bounce_3s: "41%", scroll_depth: "28%", add_to_cart: "1.1%", checkout: "62%" },
  },
  C: {
    label: "情境 C：加購正常但結帳放棄高",
    metrics: { impressions: "38000", ctr: "2.9%", bounce_3s: "34%", scroll_depth: "74%", add_to_cart: "8.4%", checkout: "18%" },
  },
};

interface FunnelState {
  scenario: string;
  metrics: Record<string, string>;
  report: Record<string, unknown> | null;
  busy: boolean;
  error: string | null;
  dispatched: boolean;
}

function trackForStage(stageId: string) {
  if (stageId === "S7") return TRACK.find((item) => item.code === "S7") ?? TRACK[TRACK.length - 1]!;
  if (stageId === "S0_CATALOG") return TRACK[0]!;
  if (stageId.startsWith("S1")) return TRACK.find((item) => item.code === "S1")!;
  return (
    TRACK.find((item) => item.stageId === stageId) ??
    TRACK.find((item) => item.code === stageId.slice(0, 2)) ??
    TRACK.find((item) => item.code === "S3")!
  );
}

function sortRunsDesc(list: RunInfo[]): RunInfo[] {
  return [...list].sort((a, b) =>
    String(b.started_at ?? "").localeCompare(String(a.started_at ?? "")),
  );
}

export function VerifyPage() {
  const { navigate } = useRouter();
  const {
    selectedTenantId,
    selectedBrandId,
    selectedCampaignId,
    selectedCampaign,
    selectedStageId,
    setSelectedStageId,
    selectedRoleRef,
    setSelectedRoleRef,
    roles,
    dataVersion,
    campaignsLoading,
    refreshAll,
    refreshCampaigns,
  } = useWorkspace();
  const [campaignDetail, setCampaignDetail] = useState<CampaignDetail | null>(null);
  const [stageDetail, setStageDetail] = useState<StageDetail | null>(null);
  const [stageLoading, setStageLoading] = useState(false);
  const [stageError, setStageError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [runs, setRuns] = useState<RunInfo[]>([]);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [rejectOpen, setRejectOpen] = useState(false);
  const [rejectTarget, setRejectTarget] = useState("");
  const [rejectReason, setRejectReason] = useState("");
  const [rejectError, setRejectError] = useState<string | null>(null);
  const [rejecting, setRejecting] = useState(false);
  const [checkpoints, setCheckpoints] = useState<DurableCheckpointsResponse | null>(null);
  const [checkpointBusy, setCheckpointBusy] = useState(false);
  const [checkpointNotice, setCheckpointNotice] = useState<string | null>(null);
  const [checkpointError, setCheckpointError] = useState<string | null>(null);

  // S3 copy editor
  const [draftPath, setDraftPath] = useState("");
  const [draftContent, setDraftContent] = useState("");
  const [draftError, setDraftError] = useState<string | null>(null);
  const [draftNotice, setDraftNotice] = useState<string | null>(null);
  const [draftSaving, setDraftSaving] = useState(false);

  // S4 art brief editor
  const [briefEdits, setBriefEdits] = useState<Record<string, { selling_axis?: string; render_strategy?: string; aspect_ratio?: string }>>({});
  const [briefNotice, setBriefNotice] = useState<string | null>(null);
  const [briefError, setBriefError] = useState<string | null>(null);
  const [briefBusyId, setBriefBusyId] = useState<string | null>(null);
  const [briefNotes, setBriefNotes] = useState<Record<string, string>>({});

  // S7 funnel
  const [funnel, setFunnel] = useState<FunnelState>({
    scenario: "A",
    metrics: { ...FUNNEL_SCENARIOS.A!.metrics },
    report: null,
    busy: false,
    error: null,
    dispatched: false,
  });

  const lastRoleJumpRef = useRef<string | null>(null);
  useEffect(() => {
    if (!selectedRoleRef) {
      lastRoleJumpRef.current = null;
      return;
    }
    if (lastRoleJumpRef.current === selectedRoleRef) return;
    const role = roles.find((r) => (r.ref ?? r.id) === selectedRoleRef);
    if (!role) return;
    lastRoleJumpRef.current = selectedRoleRef;
    const targetStage = roleStageId(role);
    if (targetStage) setSelectedStageId(targetStage);
  }, [selectedRoleRef, roles, setSelectedStageId]);

  const activeTrack = trackForStage(selectedStageId);
  const activeStageId = selectedStageId === "S7" ? "S7" : selectedStageId || activeTrack.stageId;
  const isS7 = activeStageId === "S7";
  const trackIndex = TRACK.findIndex((t) => t.code === activeTrack.code);
  const prevTrack = trackIndex > 0 ? TRACK[trackIndex - 1]! : null;
  const nextTrack = trackIndex >= 0 && trackIndex < TRACK.length - 1 ? TRACK[trackIndex + 1]! : null;
  const autoOpenedRef = useRef<string>("");
  const queryAppliedRef = useRef(false);
  const deepLinkedRef = useRef(false);

  // README / deep-link query support e.g. /verify?stage=S7
  useEffect(() => {
    if (queryAppliedRef.current) return;
    queryAppliedRef.current = true;
    const params = new URLSearchParams(window.location.search);
    const stage = params.get("stage");
    deepLinkedRef.current = Boolean(stage);
    if (stage) setSelectedStageId(stage);
  }, [setSelectedStageId]);

  useEffect(() => {
    if (!selectedTenantId || !selectedBrandId || !selectedCampaign) {
      setCampaignDetail(null);
      return;
    }
    let cancelled = false;
    api
      .getCampaign(selectedTenantId, selectedBrandId, selectedCampaign.campaign_id)
      .then((res) => {
        if (!cancelled) setCampaignDetail(res);
      })
      .catch(() => {
        if (!cancelled) setCampaignDetail(null);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedTenantId, selectedBrandId, selectedCampaignId, selectedCampaign, dataVersion]);

  // Auto open first gap once per campaign unless user deep-linked.
  useEffect(() => {
    if (!selectedCampaign || selectedStageId === "S7") return;
    const key = `${selectedTenantId}/${selectedBrandId}/${selectedCampaignId}`;
    if (autoOpenedRef.current === key) return;
    autoOpenedRef.current = key;
    if (deepLinkedRef.current) return;
    const entries = Object.entries(selectedCampaign.stages ?? {});
    const abnormal = entries
      .filter(([, st]) => ["halted", "interrupted"].includes(String(st.status)))
      .map(([id]) => id);
    const gaps = entries
      .filter(([, st]) => ["waiting_gate", "revised", "stale"].includes(String(st.status)))
      .map(([id]) => id);
    const first = abnormal[0] ?? gaps[0];
    if (first) {
      setSelectedStageId(first);
    }
  }, [selectedCampaign, selectedTenantId, selectedBrandId, selectedCampaignId, selectedStageId, setSelectedStageId]);

  useEffect(() => {
    if (
      activeStageId !== "S5_PRODUCTION" ||
      !selectedTenantId ||
      !selectedBrandId ||
      !selectedCampaign
    ) {
      setCheckpoints(null);
      return;
    }
    let cancelled = false;
    setCheckpointError(null);
    api
      .getCampaignCheckpoints(
        selectedTenantId,
        selectedBrandId,
        selectedCampaign.campaign_id,
      )
      .then((res) => {
        if (!cancelled) setCheckpoints(res);
      })
      .catch((caught) => {
        if (!cancelled) {
          setCheckpoints(null);
          setCheckpointError(caught instanceof Error ? caught.message : String(caught));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [activeStageId, selectedTenantId, selectedBrandId, selectedCampaignId, selectedCampaign, dataVersion]);

  const clearS5Checkpoints = async (): Promise<void> => {
    if (!selectedTenantId || !selectedBrandId || !selectedCampaign || checkpointBusy) return;
    setCheckpointBusy(true);
    setCheckpointError(null);
    setCheckpointNotice(null);
    try {
      const res = await api.clearCampaignCheckpoints(
        selectedTenantId,
        selectedBrandId,
        selectedCampaign.campaign_id,
        "S5_PRODUCTION",
      );
      setCheckpoints({
        campaign_id: selectedCampaign.campaign_id,
        stages: res.stages,
        total_completed: res.total_completed,
      });
      setCheckpointNotice(`已清除 ${res.cleared} 項 S5 斷點快取，下次續跑將重新生成。`);
    } catch (caught) {
      setCheckpointError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setCheckpointBusy(false);
    }
  };

  useEffect(() => {
    if (!selectedTenantId || !selectedBrandId || !selectedCampaign) {
      setRuns([]);
      return;
    }
    let cancelled = false;
    api
      .listRuns({ tenant: selectedTenantId, brand: selectedBrandId, campaign: selectedCampaign.campaign_id, limit: 12 })
      .then((list) => {
        if (!cancelled) setRuns(sortRunsDesc(list));
      })
      .catch(() => {
        if (!cancelled) setRuns([]);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedTenantId, selectedBrandId, selectedCampaignId, selectedCampaign, dataVersion]);

  const activeRun = runs.find((r) => r.status === "running") ?? null;
  const latestRun = runs[0] ?? null;
  const latestFailedRun =
    !activeRun && latestRun?.status === "failed"
      ? (() => {
          const runStage = typeof latestRun.stage_id === "string" ? latestRun.stage_id : "";
          if (runStage && selectedCampaign?.stages?.[runStage]) {
            const status = String(selectedCampaign.stages[runStage]?.status ?? "");
            if (["approved", "waiting_gate", "completed"].includes(status)) return null;
          } else if (activeStageId) {
            const status = String(selectedCampaign?.stages?.[activeStageId]?.status ?? "");
            if (["approved", "waiting_gate", "completed"].includes(status)) return null;
          }
          return latestRun;
        })()
      : null;
  const abnormalStageIds = Object.entries(selectedCampaign?.stages ?? {})
    .filter(([, st]) => ["halted", "interrupted"].includes(String(st.status)))
    .map(([id]) => id);
  const failedStageId =
    (latestFailedRun?.stage_id && latestFailedRun.stage_id !== "null"
      ? latestFailedRun.stage_id
      : abnormalStageIds[0] ?? Object.keys(selectedCampaign?.stages ?? {}).find((id) => {
          const status = selectedCampaign?.stages?.[id]?.status;
          return status === "running";
        })) ?? activeStageId;
  const showFailureBanner = !activeRun && (latestFailedRun !== null || abnormalStageIds.length > 0);
  const failureError =
    latestFailedRun?.error ||
    campaignDetail?.stages?.[failedStageId]?.last_error ||
    selectedCampaign?.stages?.[failedStageId]?.last_error ||
    (failedStageId === activeStageId ? stageDetail?.last_error : undefined) ||
    "階段執行未完成，請檢查設定後重試。";

  useEffect(() => {
    if (showFailureBanner || actionError) {
      setActionNotice(null);
    }
  }, [showFailureBanner, actionError]);

  // Fetch selected stage detail
  useEffect(() => {
    if (!selectedTenantId || !selectedBrandId || !selectedCampaign || isS7) {
      setStageDetail(null);
      return;
    }
    let cancelled = false;
    setStageLoading(true);
    setStageError(null);
    api
      .getStage(selectedTenantId, selectedBrandId, selectedCampaign.campaign_id, activeStageId)
      .then((res) => {
        if (cancelled) return;
        setStageDetail(res);
        const drafts = res.drafts ?? [];
        const firstDraft = drafts[0];
        setDraftPath(firstDraft?.path ?? "");
        setDraftContent(firstDraft?.content ?? "");
        setDraftError(null);
        setDraftNotice(null);
        const artifact = res.artifact as Record<string, unknown> | undefined;
        const items = Array.isArray(artifact?.brief_items)
          ? (artifact.brief_items as ArtBriefItemDto[])
          : [];
        const edits: Record<string, { selling_axis?: string; render_strategy?: string; aspect_ratio?: string }> = {};
        for (const item of items) {
          edits[item.brief_id] = {
            selling_axis: item.selling_axis ?? "",
            render_strategy: item.render_strategy ?? "",
            aspect_ratio: item.aspect_ratio ?? "",
          };
        }
        setBriefEdits(edits);
        setBriefNotice(null);
        setBriefError(null);
      })
      .catch((caught) => {
        if (!cancelled) {
          setStageDetail(null);
          setStageError(caught instanceof Error ? caught.message : String(caught));
        }
      })
      .finally(() => {
        if (!cancelled) setStageLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedTenantId, selectedBrandId, selectedCampaignId, selectedCampaign, activeStageId, isS7, dataVersion]);

  const ten = selectedTenantId;
  const brand = selectedBrandId;
  const campId = selectedCampaignId;
  const canOperate = Boolean(ten && brand && campId);
  const fileUrl = (rel: string) =>
    `/files/${encodeURIComponent(ten ?? "")}/${rel.split("/").map(encodeURIComponent).join("/")}`;

  const refreshEverything = async () => {
    await refreshAll();
    await refreshCampaigns();
  };

  const approve = async (autoResume: boolean) => {
    if (!canOperate || isS7 || busyAction) return;
    setBusyAction(autoResume ? "approve-next" : "approve");
    setActionError(null);
    setActionNotice(null);
    try {
      const res = await api.approveStage(ten, brand, campId, activeStageId, { autoResume });
      setActionNotice(autoResume ? "已核准此關並啟動後續執行" : "已核准此關");
      await refreshEverything();
      if (res.run_id) {
        const freshRuns = await api.listRuns({ tenant: ten, brand, campaign: campId, limit: 12 });
        setRuns(sortRunsDesc(freshRuns));
      }
      if (nextTrack && autoResume) {
        setSelectedStageId(nextTrack.stageId);
      }
    } catch (caught) {
      setActionError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusyAction(null);
    }
  };

  const resume = async () => {
    if (!canOperate || busyAction) return;
    setBusyAction("resume");
    setActionError(null);
    setActionNotice(null);
    try {
      const started = await api.resumeCampaign(ten, brand, campId);
      const runId = typeof (started as { run_id?: unknown })?.run_id === "string" ? (started as { run_id: string }).run_id : "";
      setActionNotice("已啟動續跑");
      const freshRuns = await api.listRuns({ tenant: ten, brand, campaign: campId, limit: 12 });
      setRuns(sortRunsDesc(freshRuns));
      await refreshEverything();
      if (runId) {
        for (let attempt = 0; attempt < 24; attempt += 1) {
          await new Promise<void>((resolve) => setTimeout(resolve, 250));
          const run = await api.getRun(runId).catch(() => null);
          if (!run) continue;
          if (run.status === "running") continue;
          const latest = await api.listRuns({ tenant: ten, brand, campaign: campId, limit: 12 }).catch(() => []);
          setRuns(sortRunsDesc(latest));
          await refreshEverything();
          if (run.status === "failed") {
            setActionNotice(null);
            setActionError(
              `執行失敗：${run.error || "執行未完成，請檢查設定後重試。"}`,
            );
          } else if (run.status === "aborted" || run.status === "interrupted") {
            setActionNotice(null);
            setActionError("執行已中止。");
          } else if (run.status === "completed") {
            const freshCampaign = await api.getCampaign(ten, brand, campId).catch(() => null);
            const halted = freshCampaign
              ? Object.entries(freshCampaign.stages ?? {}).find(
                  ([, st]) => String(st.status) === "halted",
                )
              : undefined;
            if (halted) {
              setActionNotice(null);
              setSelectedStageId(halted[0]);
              setActionError(
                `執行失敗：${stagePlainLabel(halted[0])} 未完成（${
                  String((halted[1] as { last_error?: string }).last_error ?? "") ||
                  "請檢查階段設定後重試。"
                }）`,
              );
              await refreshEverything();
            }
          }
          break;
        }
      }
    } catch (caught) {
      setActionError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusyAction(null);
    }
  };

  const abortRun = async (runId: string) => {
    await api.abortRun(runId);
    setActionNotice("已送出中止請求");
  };

  const openReject = () => {
    const stageIds = Object.keys(selectedCampaign?.stages ?? {});
    const preferred =
      prevTrack && stageIds.includes(prevTrack.stageId)
        ? prevTrack.stageId
        : stageIds.find((id) => id !== activeStageId) ?? "";
    setRejectTarget(preferred);
    setRejectReason("");
    setRejectError(null);
    setRejectOpen(true);
  };

  const confirmReject = async () => {
    if (!canOperate || !rejectTarget || !rejectReason.trim() || rejecting) return;
    setRejecting(true);
    setRejectError(null);
    try {
      await api.rejectUpstream(ten, brand, campId, activeStageId, rejectTarget, rejectReason.trim());
      setRejectOpen(false);
      setActionNotice(`已退件給 ${rejectTarget} 補齊，受影響下游已標記為「受影響需重檢」`);
      await refreshEverything();
    } catch (caught) {
      setRejectError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setRejecting(false);
    }
  };

  const selectDraft = (path: string) => {
    const draft = (stageDetail?.drafts ?? []).find((d) => d.path === path);
    setDraftPath(path);
    setDraftContent(draft?.content ?? "");
    setDraftError(null);
    setDraftNotice(null);
  };

  const saveDraft = async () => {
    if (!canOperate || !draftPath || draftSaving) return;
    setDraftSaving(true);
    setDraftError(null);
    setDraftNotice(null);
    try {
      const current = (stageDetail?.drafts ?? []).find((d) => d.path === draftPath);
      const res = await api.updateCopyDraft(ten, brand, campId, draftPath, draftContent, current?.sha256);
      const verdict = String((res.gate1a as { verdict?: string } | undefined)?.verdict ?? "PASS");
      const artifact = (stageDetail?.artifact ?? {}) as Record<string, unknown>;
      const masters = Array.isArray(artifact.story_masters)
        ? (artifact.story_masters as Array<Record<string, unknown>>)
        : [];
      const items = Array.isArray(artifact.copy_items)
        ? (artifact.copy_items as Array<Record<string, unknown>>)
        : [];
      const selectedMaster = masters.find(
        (master) =>
          String(master.content_path ?? "").replace(/^\.\//, "") === draftPath.replace(/^\.\//, ""),
      );
      if (selectedMaster) {
        const masterId = String(selectedMaster.master_id ?? "");
        const affected = items
          .filter((item) => String(item.derived_from_master_id ?? "") === masterId)
          .map((item) => String(item.item_id ?? ""));
        setDraftNotice(
          verdict === "BLOCK"
            ? "已儲存母本，但 Gate 1A 回報 BLOCK，請立即修正。"
            : `已儲存故事母本；受影響派生項需同步重新檢核：${affected.join("、") || "（尚無派生）"}`,
        );
      } else {
        setDraftNotice(
          verdict === "BLOCK"
            ? "已儲存，但 Gate 1A 回報 BLOCK，請立即修正。"
            : `已儲存並通過 Gate 1A（${verdict}）`,
        );
      }
      await refreshEverything();
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 422) {
        setDraftError(`Gate 1A 紅線攔截（422）：${caught.message}`);
      } else if (caught instanceof ApiError && caught.status === 409) {
        setDraftError("草稿已被其他操作修改（409 樂觀鎖）；請重新載入後再儲存。");
      } else {
        setDraftError(caught instanceof Error ? caught.message : String(caught));
      }
    } finally {
      setDraftSaving(false);
    }
  };

  const artifactObj = (stageDetail?.artifact ?? {}) as Record<string, unknown>;
  const copyItems = Array.isArray(artifactObj.copy_items)
    ? (artifactObj.copy_items as Array<Record<string, unknown>>)
    : [];
  const storyMasters = Array.isArray(artifactObj.story_masters)
    ? (artifactObj.story_masters as Array<Record<string, unknown>>)
    : [];
  const draftByPath = (path: string) =>
    (stageDetail?.drafts ?? []).find((d) => d.path === path)?.content ?? "";
  const briefItems = Array.isArray(artifactObj.brief_items)
    ? (artifactObj.brief_items as ArtBriefItemDto[])
    : [];
  const productionItems = Array.isArray(artifactObj.items)
    ? (artifactObj.items as Array<Record<string, unknown>>)
    : [];
  const reviews = stageDetail?.reviews ?? [];
  const gate1a = (stageDetail?.gate1a ?? null) as Record<string, unknown> | null;

  const saveBrief = async (item: ArtBriefItemDto) => {
    if (!canOperate || briefBusyId) return;
    setBriefBusyId(item.brief_id);
    setBriefError(null);
    setBriefNotice(null);
    try {
      const edit = briefEdits[item.brief_id] ?? {};
      await api.updateArtBriefItem(
        ten,
        brand,
        campId,
        item.brief_id,
        {
          selling_axis: edit.selling_axis || undefined,
          render_strategy: edit.render_strategy || undefined,
          aspect_ratio: edit.aspect_ratio || undefined,
        },
        stageDetail?.output_hashes?.["artifacts/05_art_brief.json"],
      );
      setBriefNotice(`已更新 ${item.brief_id} 視覺卡片`);
      await refreshEverything();
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 409) {
        setBriefError("視覺 Brief 已被其他操作修改（409）；請重新載入。");
      } else {
        setBriefError(caught instanceof Error ? caught.message : String(caught));
      }
    } finally {
      setBriefBusyId(null);
    }
  };

  const reviseBrief = async (item: ArtBriefItemDto) => {
    if (!canOperate || briefBusyId) return;
    const note = (briefNotes[item.brief_id] || "").trim();
    if (!note) {
      setBriefError(`請先填寫 ${item.brief_id} 的局部退回說明`);
      return;
    }
    setBriefBusyId(item.brief_id);
    setBriefError(null);
    setBriefNotice(null);
    try {
      await api.reviseArtBriefItem(ten, brand, campId, item.brief_id, note);
      setBriefNotice(`已僅退回 ${item.brief_id}（其他卡片保留）`);
      setBriefNotes((prev) => ({ ...prev, [item.brief_id]: "" }));
      await refreshEverything();
    } catch (caught) {
      setBriefError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBriefBusyId(null);
    }
  };

  const reviseProductionItem = async (briefId: string) => {
    if (!canOperate || briefBusyId) return;
    const note = (briefNotes[briefId] || "").trim() || `S5 成品退回：請依 VLM 品檢意見重做 ${briefId}。`;
    setBriefBusyId(briefId);
    setBriefError(null);
    setBriefNotice(null);
    try {
      await api.reviseArtBriefItem(ten, brand, campId, briefId, note);
      setBriefNotice(`已將 ${briefId} 退回 S4 重做（其他卡片保留）`);
      setBriefNotes((prev) => ({ ...prev, [briefId]: "" }));
      await refreshEverything();
    } catch (caught) {
      setBriefError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBriefBusyId(null);
    }
  };

  const runFunnelDiagnose = async () => {
    if (!canOperate || funnel.busy) return;
    setFunnel((f) => ({ ...f, busy: true, error: null }));
    try {
      const payload: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(funnel.metrics)) {
        if (value.trim() !== "") payload[key] = value.trim();
      }
      const res = await api.diagnoseFunnel(ten, brand, campId, {
        funnel_metrics: payload as never,
        dispatch_ticket: true,
      });
      setFunnel((f) => ({
        ...f,
        busy: false,
        report: res.report as unknown as Record<string, unknown>,
        dispatched: true,
        error: null,
      }));
      setActionNotice(`已將修正工單回灌至「${stagePlainLabel(res.primary_owner_stage)}」關卡`);
      await refreshEverything();
    } catch (caught) {
      setFunnel((f) => ({
        ...f,
        busy: false,
        error: caught instanceof Error ? caught.message : String(caught),
      }));
    }
  };

  if (!selectedCampaign && campaignsLoading) {
    return (
      <div className="stack">
        <div className="page-bar"><h1>Verify</h1></div>
        <div className="card sub">正在載入專案清單…</div>
      </div>
    );
  }

  if (!selectedCampaignId || !selectedCampaign) {
    return (
      <div className="stack">
        <div className="page-bar">
          <h1>Verify</h1>
        </div>
        <div className="card empty-card">
          <div className="pill pill-amber">
            {selectedCampaignId ? "找不到這個專案" : "尚未選定 Campaign"}
          </div>
          <h2>
            {selectedCampaignId
              ? "找不到指定的專案，可能已刪除或尚未建立。"
              : "先到 Target 建立或選取一個專案，再回來執行與驗收。"}
          </h2>
          <div className="sub">所有關卡的審核、退件與漏斗歸因都會保存在選定的專案容器內。</div>
          <button type="button" className="btn btn-grad" onClick={() => navigate("/target")}>
            前往 Target 建立／切換專案 →
          </button>
        </div>
      </div>
    );
  }

  const trackStatus = (item: (typeof TRACK)[number]) => {
    if (item.stageId === "S7") return funnel.report ? "ok" : "pending";
    const st = selectedCampaign.stages?.[item.stageId]?.status;
    if (!st && item.code === "S1") {
      return (
        selectedCampaign.stages?.["S1B_PM_PRODUCT"]?.status ??
        selectedCampaign.stages?.["S1A_PM_MACRO"]?.status ??
        "pending"
      );
    }
    return st ?? "pending";
  };

  const activeStageState = selectedCampaign.stages?.[activeStageId]?.status;
  const roleLabelMap = new Map(roles.map((r) => [r.ref ?? r.id, r.display_name || r.name || r.id]));
  const stageName = activeTrack.label;
  const stageIds = Object.keys(selectedCampaign.stages ?? {});

  return (
    <div className="stack">
      <div className="page-bar">
        <div className="row">
          <h1>Verify</h1>
          <span className={`pill ${activeRun ? "pill-green" : ""}`}>{activeRun ? "執行中" : "待命"}</span>
          <span className="pill">{selectedCampaign.name || selectedCampaignId}</span>
        </div>
        <div className="row">
          <button type="button" className="btn btn-sm" onClick={() => navigate("/workflow")}>調整流程</button>
          <button type="button" className="btn btn-sm" onClick={() => void refreshEverything()}>
            <IRefresh width={13} height={13} /> 重新整理
          </button>
          <button type="button" className={`btn btn-sm ${activeRun ? "btn-red" : "btn-grad"}`} onClick={() => void resume()} disabled={busyAction === "resume"}>
            {activeRun ? <IStop width={13} height={13} /> : <IPlay width={13} height={13} />}
            {activeRun ? "續跑中" : busyAction === "resume" ? "啟動中…" : "開始／續跑"}
          </button>
        </div>
      </div>

      {activeRun && (
        <RunProgressBar
          run={activeRun}
          onAbort={abortRun}
          onFinished={() => {
            void refreshEverything();
          }}
        />
      )}

      {showFailureBanner && (
        <div className="banner banner-red" data-testid="run-failed-banner" role="alert" style={{ alignItems: "flex-start" }}>
          <div style={{ flex: 1, minWidth: 220 }}>
            <strong>執行失敗：{stagePlainLabel(failedStageId)}</strong>
            <div style={{ fontSize: 13, marginTop: 4 }}>{failureError}</div>
          </div>
          <button
            type="button"
            className="btn btn-red btn-sm"
            onClick={() => void resume()}
            disabled={busyAction === "resume"}
          >
            {busyAction === "resume" ? "重試中…" : "重試執行"}
          </button>
        </div>
      )}

      {actionError && <div className="banner banner-red"><span>{actionError}</span></div>}
      {actionNotice && <div className="banner banner-green"><span>{actionNotice}</span></div>}

      <div className="verify-rail" aria-label="關卡進度軌">
        {TRACK.map((item, index) => {
          const status = trackStatus(item);
          const active = activeTrack.code === item.code;
          const statusCls =
            status === "approved"
              ? "ok"
              : ["waiting_gate", "revised", "stale", "halted", "interrupted"].includes(status)
                ? "warn"
                : "";
          return (
            <span key={item.code} style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
              <button
                type="button"
                className={`v-node ${statusCls} ${active ? "active" : ""}`}
                data-verify-node={item.stageId}
                onClick={() => setSelectedStageId(item.stageId)}
                title={`${item.stageId}・${item.label}`}
              >
                <span>{status === "approved" ? "✓" : statusCls === "warn" ? "!" : "○"}</span>
                <span>{item.code} {item.short}</span>
              </button>
              {index < TRACK.length - 1 && <span style={{ color: "var(--ink-muted)" }}>›</span>}
            </span>
          );
        })}
      </div>

      <div className="card-upstream between">
        <div style={{ flex: 1, minWidth: 220 }}>
          <div className="row" style={{ marginBottom: 3 }}>
            <span className="block-tag">① 上游鎖定交接依據</span>
            <span className="pill">{prevTrack ? `上游 ${prevTrack.code} ${prevTrack.short}` : "起始關卡"}</span>
            {stageDetail?.inputs && stageDetail.inputs.length > 0 && (
              <span className="tiny">{stageDetail.inputs.length} 份鎖定輸入</span>
            )}
          </div>
          <div className="sub">
            {stageDetail?.inputs?.length
              ? stageDetail.inputs
                  .slice(0, 4)
                  .map((inp) => `${String(inp.path ?? "input")}（${String(inp.sha256 ?? "").slice(0, 8)}…）`)
                  .join(" ｜ ")
              : prevTrack
                ? `來自 ${prevTrack.code} ${prevTrack.label} 的已核准契約與快照。`
                : "本關由業主目標與品牌固定規範啟動。"}
          </div>
        </div>
        {!isS7 && prevTrack && (
          <button type="button" className="btn btn-amber btn-sm" onClick={openReject}>
            ↩ 退件給上游補齊
          </button>
        )}
      </div>

      {isS7 ? (
        <div className="card stack">
          <div className="between">
            <span className="block-tag">② 《漏斗斷點歸因與上位修正工單》</span>
            <div className="row">
              {Object.entries(FUNNEL_SCENARIOS).map(([key, sc]) => (
                <button
                  type="button"
                  key={key}
                  className={`btn btn-sm ${funnel.scenario === key ? "btn-amber" : ""}`}
                  onClick={() => setFunnel((f) => ({ ...f, scenario: key, metrics: { ...sc.metrics }, error: null }))}
                  title={sc.label}
                >
                  情境 {key}
                </button>
              ))}
            </div>
          </div>
          <div className="tiny">
            {FUNNEL_SCENARIOS[funnel.scenario]?.label} — 貼入真實漏斗數據或選用實戰異常情境，再按「診斷並回灌工單」。
          </div>
          <div className="grid-3">
            {FUNNEL_FIELDS.map((field) => (
              <div className="field" key={field.key}>
                <label>{field.label}</label>
                <input
                  type="text"
                  value={funnel.metrics[field.key] ?? ""}
                  placeholder={field.placeholder}
                  onChange={(e) =>
                    setFunnel((f) => ({ ...f, metrics: { ...f.metrics, [field.key]: e.target.value } }))
                  }
                />
              </div>
            ))}
          </div>
          {funnel.error && <div className="banner banner-red"><span>{funnel.error}</span></div>}
          <div className="row">
            <button type="button" className="btn btn-grad" onClick={() => void runFunnelDiagnose()} disabled={funnel.busy}>
              {funnel.busy ? "診斷中…" : "診斷並回灌工單"}
            </button>
            {funnel.report && (
              <span className={`pill ${funnel.dispatched ? "pill-green" : "pill-amber"}`}>
                {funnel.dispatched ? "✓ 工單已回灌至負責關卡" : "已產生診斷"}
              </span>
            )}
          </div>
          {funnel.report && (
            <div className="banner banner-red" style={{ alignItems: "flex-start" }}>
              <div style={{ flex: 1, minWidth: 220 }}>
                <strong>
                  精準歸因：{stagePlainLabel(String(funnel.report.primary_owner_stage ?? ""))}
                </strong>
                <div style={{ fontSize: 13, marginTop: 4 }}>
                  {humanizeFunnelText(String(funnel.report.summary ?? ""))}
                </div>
                {Array.isArray(funnel.report.breakpoints) && (
                  <ul style={{ margin: "6px 0 0", paddingLeft: 18, fontSize: 12.5 }}>
                    {(funnel.report.breakpoints as Array<Record<string, unknown>>).map((bp, i) => (
                      <li key={i}>
                        {funnelMetricLabel(String(bp.metric ?? ""))}＝{String(bp.value ?? "")}（
                        {humanizeFunnelText(String(bp.reason ?? ""))}）
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          )}
          <div className="card card-sm stack">
            <div className="block-tag">修正工單</div>
            {funnel.report && Array.isArray(funnel.report.corrective_tickets) ? (
              (funnel.report.corrective_tickets as Array<Record<string, unknown>>).map((ticket, idx) => (
                <div className="check-row" key={idx}>
                  <div>
                    <strong>{humanizeFunnelText(String(ticket.title ?? ticket.ticket_id ?? "修正工單"))}</strong>
                    <div className="tiny">{humanizeFunnelText(String(ticket.reason ?? ""))}</div>
                  </div>
                  <span className="pill pill-amber">
                    {stagePlainLabel(String(ticket.owner_stage ?? ticket.stage_id ?? ""))}
                  </span>
                </div>
              ))
            ) : (
              <div className="sub">尚未診斷；執行後會寫入對應負責關卡並標記需處理狀態。</div>
            )}
          </div>
        </div>
      ) : (
        <div className="card stack">
          <div className="between">
            <span className="block-tag">② {stageName}</span>
            <div className="row">
              <span className="pill">{activeStageId}</span>
              <span className="pill">{stageDetail ? stageDetail.status : stageLoading ? "載入中" : "—"}</span>
              {activeTrack.code === "S1" && (
                <>
                  <button
                    type="button"
                    className={`btn btn-sm ${activeStageId === "S1A_PM_MACRO" ? "btn-green" : ""}`}
                    onClick={() => setSelectedStageId("S1A_PM_MACRO")}
                  >
                    S1A 市場方向
                  </button>
                  <button
                    type="button"
                    className={`btn btn-sm ${activeStageId === "S1B_PM_PRODUCT" ? "btn-green" : ""}`}
                    onClick={() => setSelectedStageId("S1B_PM_PRODUCT")}
                  >
                    S1B 產品定位
                  </button>
                </>
              )}
            </div>
          </div>

          {stageError && <div className="banner banner-red"><span>{stageError}</span></div>}
          {stageLoading && !stageDetail && <div className="sub">正在載入關卡交付物…</div>}

          {activeStageId === "S3_COPY" && stageDetail && (
            <div className="stack">
              <div className="ammo-grid">
                <div className="ammo-box">
                  <strong>正向傳播彈藥（S1）</strong>
                  人群、賣法與抗拒點皆已鎖定，本關專注把利益轉成可發布文案。
                </div>
                <div className="ammo-box">
                  <strong>後置紅線安檢</strong>
                  Gate 1A 會即時檢查禁用詞、渠道字數與 CTA；命中 BLOCK 會拒絕覆寫。
                </div>
              </div>
              {draftNotice && <div className="banner banner-green"><span>{draftNotice}</span></div>}
              {draftError && <div className="banner banner-red"><span>{draftError}</span></div>}
              {storyMasters.length > 0 && (
                <div className="card card-sm stack">
                  <div className="between">
                    <span className="block-tag">故事母本（Safe / Bold / Wild）</span>
                    <span className="tiny">共 {storyMasters.length} 份</span>
                  </div>
                  <div className="grid-3">
                    {storyMasters.map((master) => {
                      const masterId = String(master.master_id ?? "");
                      const path = String(master.content_path ?? "").replace(/^\.\//, "");
                      const spiceTier = String(master.spice_tier ?? "");
                      const selected = draftPath === path;
                      const recommended = Array.isArray(master.recommended_derivatives)
                        ? (master.recommended_derivatives as unknown[]).map(String)
                        : [];
                      const affected = copyItems
                        .filter((item) => String(item.derived_from_master_id ?? "") === masterId)
                        .map((item) => String(item.item_id ?? ""));
                      return (
                        <div
                          className="card card-sm stack"
                          key={masterId}
                          style={{
                            gap: 6,
                            ...(selected ? { borderColor: "var(--accent, #52f0be)" } : {}),
                          }}
                        >
                          <div className="between">
                            <strong>{masterId}</strong>
                            <span className="pill">{SPICE_LABELS[spiceTier] ?? (spiceTier || "母本")}</span>
                          </div>
                          <div className="tiny">
                            賣法軸：{AXIS_LABELS[String(master.selling_axis ?? "")] ?? String(master.selling_axis ?? "—")} ｜ 觸發情境：{String(master.target_scene_id ?? "—")}
                          </div>
                          {recommended.length > 0 && (
                            <div className="row">
                              {recommended.map((kind) => (
                                <span className="pill" key={kind}>{CARRIER_LABELS[kind] ?? kind}</span>
                              ))}
                            </div>
                          )}
                          {Boolean(master.pillar || master.perspective_lens || master.source_trigger || master.topic_fingerprint) && (
                            <div className="row">
                              {Boolean(master.pillar) && (
                                <span className="pill" title={master.topic_fingerprint ? `去重指紋：${String(master.topic_fingerprint)}` : undefined}>
                                  支柱：{String(master.pillar)}
                                </span>
                              )}
                              {Boolean(master.perspective_lens) && (
                                <span className="pill">
                                  視角：{LENS_LABELS[String(master.perspective_lens)] ?? String(master.perspective_lens)}
                                </span>
                              )}
                              {Boolean(master.source_trigger) && (
                                <span className="pill">
                                  來源：{TRIGGER_LABELS[String(master.source_trigger)] ?? String(master.source_trigger)}
                                </span>
                              )}
                            </div>
                          )}
                          {Boolean(master.topic_fingerprint) && (
                            <div className="tiny" style={{ opacity: 0.65 }} title={`去重指紋：${String(master.topic_fingerprint)}`}>
                              指紋：{String(master.topic_fingerprint)}
                            </div>
                          )}
                          <div className="sub" style={{ whiteSpace: "pre-wrap", maxHeight: 110, overflowY: "auto" }}>
                            {draftByPath(path).slice(0, 220) || "（母本內容尚未載入）"}
                          </div>
                          <div className="between">
                            <span className="tiny">派生：{affected.join("、") || "—"}</span>
                            <button type="button" className="btn btn-sm" onClick={() => selectDraft(path)}>
                              {selected ? "編輯中" : "微調母本"}
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
              {copyItems.length > 0 && (
                <div className="card card-sm stack">
                  <div className="between">
                    <span className="block-tag">多載體派生資產</span>
                    <span className="tiny">共 {copyItems.length} 項</span>
                  </div>
                  <div className="grid-2">
                    {copyItems.map((item, idx) => {
                      const path = String(item.content_path ?? "").replace(/^\.\//, "");
                      const carrier = String(item.carrier_type ?? "");
                      const panels = Array.isArray(item.panels)
                        ? (item.panels as Array<Record<string, unknown>>)
                        : [];
                      return (
                        <div className="card card-sm stack" key={`${String(item.item_id ?? idx)}-${path}`} style={{ gap: 6 }}>
                          <div className="between">
                            <strong>{String(item.item_id ?? path)}</strong>
                            <span className="pill">{CARRIER_LABELS[carrier] ?? (carrier || "文案")}</span>
                          </div>
                          <div className="tiny">
                            來源母本：{String(item.derived_from_master_id ?? "—")} ｜ 平台：{String(item.platform ?? item.channel ?? "—")}
                            {item.spice_tier ? ` ｜ 辣度：${SPICE_LABELS[String(item.spice_tier)] ?? String(item.spice_tier)}` : ""}
                          </div>
                          {carrier === "comic_4panel" && panels.length === 4 && (
                            <div className="grid-2">
                              {panels.map((panel, panelIdx) => (
                                <div className="card card-sm stack" key={panelIdx} style={{ gap: 3 }}>
                                  <div className="tiny">
                                    第 {String(panel.panel_no ?? panelIdx + 1)} 格 ｜ {String(panel.beat ?? "")}
                                  </div>
                                  <strong>{String(panel.caption ?? "")}</strong>
                                  <div className="tiny">{String(panel.scene_visual ?? "")}</div>
                                  <div className="sub">{String(panel.dialogue_or_vo ?? "")}</div>
                                </div>
                              ))}
                            </div>
                          )}
                          <div className="between">
                            <span className="tiny inline-code">{path}</span>
                            <button type="button" className="btn btn-sm" onClick={() => selectDraft(path)}>
                              開啟派生草稿
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
              {(stageDetail.drafts ?? []).length > 0 ? (
                <>
                  <div className="tabs">
                    {(stageDetail.drafts ?? []).map((draft) => {
                      const meta = copyItems.find(
                        (item) => String(item.content_path ?? "").replace(/^\.\//, "") === draft.path,
                      );
                      const label =
                        meta && typeof meta.carrier_type === "string"
                          ? `${meta.carrier_type} ｜ ${String(meta.channel ?? "")}`
                          : draft.path.replace(/^drafts\//, "");
                      const spiceTier = typeof meta?.spice_tier === "string" ? meta.spice_tier : "";
                      const spiceLabel =
                        spiceTier === "safe"
                          ? "穩健 Safe"
                          : spiceTier === "bold"
                            ? "進攻 Bold"
                            : spiceTier === "wild"
                              ? "破格 Wild"
                              : "";
                      return (
                        <button
                          type="button"
                          key={draft.path}
                          className={`tab-btn ${draftPath === draft.path ? "active" : ""}`}
                          onClick={() => selectDraft(draft.path)}
                          title={draft.path}
                        >
                          {label}
                          {spiceLabel && (
                            <span
                              className="pill"
                              style={{
                                marginLeft: 4,
                                fontSize: 10,
                                padding: "1px 6px",
                                ...(spiceTier === "bold"
                                  ? { background: "rgba(251,146,60,0.2)", color: "#fdba74" }
                                  : spiceTier === "wild"
                                    ? { background: "rgba(217,70,239,0.22)", color: "#f0abfc" }
                                    : { background: "rgba(148,163,184,0.22)", color: "#cbd5e1" }),
                              }}
                            >
                              {spiceLabel}
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                  <div className="tiny inline-code">{draftPath} ｜ sha256 {(stageDetail.drafts ?? []).find((d) => d.path === draftPath)?.sha256?.slice(0, 12) ?? "—"}</div>
                  <textarea rows={9} value={draftContent} onChange={(e) => setDraftContent(e.target.value)} />
                  <div className="between">
                    <span className="tiny">
                      字數 {draftContent.length} ｜ 儲存前會先驗證樂觀鎖與 Gate 1A
                    </span>
                    <button type="button" className="btn btn-green btn-sm" onClick={() => void saveDraft()} disabled={draftSaving}>
                      {draftSaving ? "儲存安檢中…" : "儲存草稿並跑 Gate 1A"}
                    </button>
                  </div>
                </>
              ) : (
                <div className="sub">此文案關卡尚未產生草稿檔；可先執行流程或由 Harness 產生提案。</div>
              )}
            </div>
          )}

          {activeStageId === "S4_CREATIVE" && stageDetail && (
            <div className="stack">
              {briefNotice && <div className="banner banner-green"><span>{briefNotice}</span></div>}
              {briefError && <div className="banner banner-red"><span>{briefError}</span></div>}
              {briefItems.length === 0 ? (
                <div className="sub">尚未產生 Art Brief 卡片；請先完成 S3 文案並執行視覺構想關卡。</div>
              ) : (
                <div className="grid-3">
                  {briefItems.map((item) => {
                    const edit = briefEdits[item.brief_id] ?? {};
                    return (
                      <div className="card card-sm stack" key={item.brief_id} style={{ gap: 8 }}>
                        <div className="between">
                          <strong>{item.brief_id}</strong>
                          <span className="pill">{ASSET_TYPE_LABELS[item.asset_type ?? ""] ?? item.asset_type ?? "素材"}</span>
                        </div>
                        <div className="tiny">
                          排版：{LAYOUT_FAMILY_LABELS[String(item.layout_grammar?.family ?? "")] ?? String(item.layout_grammar?.family ?? "未指定")}
                        </div>
                        {(item.derived_from_master_id || item.source_item_id) && (
                          <div className="row">
                            {item.derived_from_master_id && <span className="pill">來源母本：{item.derived_from_master_id}</span>}
                            {item.source_item_id && <span className="pill">來源派生：{item.source_item_id}</span>}
                          </div>
                        )}
                        <div className="field">
                          <label>渲染策略</label>
                          <select
                            value={edit.render_strategy ?? item.render_strategy ?? ""}
                            onChange={(e) =>
                              setBriefEdits((prev) => ({
                                ...prev,
                                [item.brief_id]: { ...prev[item.brief_id], render_strategy: e.target.value },
                              }))
                            }
                          >
                            <option value="">未指定</option>
                            <option value="direct_image">direct_image</option>
                            <option value="hybrid_bg_plus_layout">hybrid_bg_plus_layout</option>
                            <option value="ai_native_poster">ai_native_poster</option>
                          </select>
                        </div>
                        <div className="grid-2">
                          <div className="field">
                            <label>比例</label>
                            <input
                              type="text"
                              value={edit.aspect_ratio ?? item.aspect_ratio ?? ""}
                              onChange={(e) =>
                                setBriefEdits((prev) => ({
                                  ...prev,
                                  [item.brief_id]: { ...prev[item.brief_id], aspect_ratio: e.target.value },
                                }))
                              }
                            />
                          </div>
                          <div className="field">
                            <label>賣法軸</label>
                            <input
                              type="text"
                              value={edit.selling_axis ?? item.selling_axis ?? ""}
                              onChange={(e) =>
                                setBriefEdits((prev) => ({
                                  ...prev,
                                  [item.brief_id]: { ...prev[item.brief_id], selling_axis: e.target.value },
                                }))
                              }
                            />
                          </div>
                        </div>
                        <div className="tiny">
                          {item.visual_concept ? JSON.stringify(item.visual_concept).slice(0, 120) : "尚無 visual_concept"}
                        </div>
                        {Array.isArray(item.comic_panels) && item.comic_panels.length > 0 && (
                          <div className="stack" style={{ gap: 6 }}>
                            <div className="tiny">四格分鏡預覽（2×2）</div>
                            <div className="grid-2" style={{ gap: 6 }}>
                              {item.comic_panels.map((panel, idx) => (
                                <div
                                  key={idx}
                                  className="card-sm"
                                  style={{ background: "rgba(0,0,0,0.22)", border: "1px solid var(--border)", borderRadius: 8, padding: 8 }}
                                >
                                  <div className="between">
                                    <strong className="tiny">第 {String(panel.panel_no ?? idx + 1)} 格</strong>
                                    <span className="pill">{String(panel.beat ?? "")}</span>
                                  </div>
                                  <div className="tiny" style={{ marginTop: 4 }}>畫面：{String(panel.scene_visual ?? "")}</div>
                                  <div className="tiny" style={{ marginTop: 4 }}>字幕：{String(panel.caption ?? "")}</div>
                                  <div className="tiny" style={{ marginTop: 4 }}>對話：{String(panel.dialogue_or_vo ?? "")}</div>
                                </div>
                              ))}
                            </div>
                          </div>
                        )}
                        {Boolean(item.storyboard_bridge) && (
                          <div className="tiny">已附影音分鏡銜接摘要</div>
                        )}
                        <div className="row">
                          <button
                            type="button"
                            className="btn btn-green btn-sm"
                            onClick={() => void saveBrief(item)}
                            disabled={briefBusyId === item.brief_id}
                          >
                            儲存微調
                          </button>
                        </div>
                        <div className="field">
                          <label>局部退回此卡</label>
                          <div className="field-row">
                            <input
                              type="text"
                              placeholder="例如：主標太長、主體被遮擋"
                              value={briefNotes[item.brief_id] ?? ""}
                              onChange={(e) =>
                                setBriefNotes((prev) => ({ ...prev, [item.brief_id]: e.target.value }))
                              }
                            />
                            <button
                              type="button"
                              className="btn btn-amber btn-sm"
                              onClick={() => void reviseBrief(item)}
                              disabled={briefBusyId === item.brief_id}
                            >
                              局部退回
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {activeStageId === "S5_PRODUCTION" && stageDetail && (
            <div className="stack">
              <div className="block-tag">成品預覽與 VLM 品檢</div>
              {checkpointNotice && <div className="banner banner-green"><span>{checkpointNotice}</span></div>}
              {checkpointError && <div className="banner banner-red"><span>{checkpointError}</span></div>}
              {(() => {
                const s5 = checkpoints?.stages?.find((stage) => stage.stage_id === "S5_PRODUCTION");
                const count = s5?.completed_count ?? 0;
                if (count <= 0) return null;
                return (
                  <div className="banner banner-amber">
                    <span>
                      斷點快取：已保存 {count} 項完成品（續跑自動跳過不重費）
                    </span>
                    <button
                      type="button"
                      className="btn btn-amber btn-sm"
                      onClick={() => void clearS5Checkpoints()}
                      disabled={checkpointBusy}
                    >
                      {checkpointBusy ? "清除中…" : "清除快取重跑"}
                    </button>
                  </div>
                );
              })()}
              {briefNotice && <div className="banner banner-green"><span>{briefNotice}</span></div>}
              {briefError && <div className="banner banner-red"><span>{briefError}</span></div>}
              {productionItems.length === 0 ? (
                <div className="sub">尚未產生渲染成品；請先完成 S4 視覺構想並執行 S5 渲染關卡。</div>
              ) : (
                <div className="grid-2">
                  {productionItems.map((item) => {
                    const briefId = String(item.brief_id ?? "");
                    const assetType = String(item.asset_type ?? "");
                    const finalRel = typeof item.final_path === "string" ? item.final_path : "";
                    const backgroundRel = typeof item.background_path === "string" ? item.background_path : "";
                    const finalUrl = finalRel
                      ? fileUrl(`campaigns/${brand ?? ""}/${campId ?? ""}/${finalRel}`)
                      : "";
                    const backgroundUrl = backgroundRel
                      ? fileUrl(`campaigns/${brand ?? ""}/${campId ?? ""}/${backgroundRel}`)
                      : "";
                    const verdict = String(item.vlm_verdict ?? "");
                    const verdictClass =
                      verdict === "PASS" ? "pill-green" : verdict === "REVISE" ? "pill-amber" : verdict === "FAIL" ? "pill-red" : "";
                    const issues = Array.isArray(item.vlm_issues)
                      ? (item.vlm_issues as Array<Record<string, unknown>>)
                      : [];
                    const flags = (item.vlm_flags ?? {}) as Record<string, unknown>;
                    const masterId =
                      typeof item.master_id === "string"
                        ? item.master_id
                        : typeof item.derived_from_master_id === "string"
                          ? item.derived_from_master_id
                          : "";
                    const sourceItemId =
                      typeof item.item_id === "string"
                        ? item.item_id
                        : typeof item.source_item_id === "string"
                          ? item.source_item_id
                          : "";
                    const strategy = String(item.final_strategy ?? "");
                    const generatorAdapter = String(item.generator_adapter ?? "");
                    const isMockPlaceholder =
                      item.is_mock_placeholder === true || generatorAdapter.includes("image-mock");
                    const realImageLabel = generatorAdapter.includes("image-minimax")
                      ? "真實生圖（MiniMax）"
                      : generatorAdapter.includes("image-nanobanana")
                        ? "真實生圖（Gemini）"
                        : generatorAdapter.includes("image-comfyui")
                          ? "真實生圖（ComfyUI）"
                          : "真實生圖";
                    const realBadgeText = generatorAdapter.includes("layout")
                      ? `${realImageLabel}＋排版`
                      : realImageLabel;
                    const panelPaths = Array.isArray(item.panel_paths)
                      ? (item.panel_paths as unknown[]).filter((rel): rel is string => typeof rel === "string" && rel.length > 0)
                      : [];
                    return (
                      <div className="card card-sm stack" key={briefId} style={{ gap: 8 }}>
                        <div className="between">
                          <strong>{briefId}</strong>
                          <div className="row">
                            <span className="pill">{ASSET_TYPE_LABELS[assetType] ?? (assetType || "素材")}</span>
                            {isMockPlaceholder ? (
                              <span
                                className="pill"
                                style={{
                                  background: "rgba(249,115,22,0.18)",
                                  color: "#fdba74",
                                  border: "1px solid #f97316",
                                }}
                              >
                                測試佔位底圖（非真實生圖）
                              </span>
                            ) : (
                              <span className="pill pill-green">{realBadgeText}</span>
                            )}
                            <span className={`pill ${verdictClass}`}>
                              VLM {VLM_VERDICT_LABELS[verdict] ?? (verdict || "待品檢")}
                            </span>
                          </div>
                        </div>
                        {finalUrl ? (
                          <img
                            src={finalUrl}
                            alt={`${briefId} 成品預覽`}
                            style={{
                              width: "100%",
                              maxHeight: 420,
                              objectFit: "contain",
                              borderRadius: 10,
                              border: "1px solid var(--border)",
                              background: "rgba(0,0,0,0.22)",
                            }}
                          />
                        ) : (
                          <div className="sub">找不到最終成品圖</div>
                        )}
                        <div className="tiny">
                          渲染策略：{RENDER_STRATEGY_LABELS[strategy] ?? (strategy || "—")}
                          {item.fallback_triggered ? "（已降級）" : ""}
                          {item.fallback_reason ? ` ｜ ${String(item.fallback_reason)}` : ""}
                        </div>
                        <div className="tiny">
                          尺寸：{String(item.width ?? "—")}×{String(item.height ?? "—")} ｜ 比例：{String(item.aspect_ratio ?? "—")}
                        </div>
                        {(masterId || sourceItemId) && (
                          <div className="row">
                            {masterId && <span className="pill">來源母本：{masterId}</span>}
                            {sourceItemId && <span className="pill">來源派生：{sourceItemId}</span>}
                          </div>
                        )}
                        {backgroundUrl && (
                          <div className="tiny">
                            底圖：<a href={backgroundUrl} target="_blank" rel="noreferrer">查看底圖</a>
                          </div>
                        )}
                        {panelPaths.length > 0 && (
                          <div className="row">
                            <span className="tiny">原始插圖：</span>
                            {panelPaths.map((rel, idx) => (
                              <a
                                key={`${rel}-${idx}`}
                                className="tiny"
                                href={fileUrl(`campaigns/${brand ?? ""}/${campId ?? ""}/${rel}`)}
                                target="_blank"
                                rel="noreferrer"
                              >
                                第 {idx + 1} 格
                              </a>
                            ))}
                          </div>
                        )}
                        <div className="tiny">
                          VLM 分數：{String(item.vlm_score ?? "—")} ｜ 意見：{String(item.vlm_summary ?? "（無摘要）")}
                        </div>
                        {(Boolean(flags.text_artifact_detected) || Boolean(flags.contrast_ok === false) || Boolean(flags.subject_occluded)) && (
                          <div className="tiny">
                            品檢燈號：
                            {flags.text_artifact_detected ? "字體畸形 " : ""}
                            {flags.contrast_ok === false ? "對比不足 " : ""}
                            {flags.subject_occluded ? "主體遮擋" : ""}
                          </div>
                        )}
                        {issues.length > 0 && (
                          <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12.5, color: "var(--ink-secondary)" }}>
                            {issues.slice(0, 4).map((issue, idx) => (
                              <li key={idx}>
                                {String(issue.message ?? "")}
                                {issue.suggestion ? `（建議：${String(issue.suggestion)}）` : ""}
                              </li>
                            ))}
                          </ul>
                        )}
                        {Array.isArray(item.vlm_tags) && item.vlm_tags.length > 0 && (
                          <div className="tiny">VLM 標籤：{(item.vlm_tags as unknown[]).map(String).join("、")}</div>
                        )}
                        <div className="field">
                          <label>單張退回 S4 重做</label>
                          <div className="field-row">
                            <input
                              type="text"
                              placeholder="退回原因（可留空）"
                              value={briefNotes[briefId] ?? ""}
                              onChange={(e) =>
                                setBriefNotes((prev) => ({ ...prev, [briefId]: e.target.value }))
                              }
                            />
                            <button
                              type="button"
                              className="btn btn-amber btn-sm"
                              onClick={() => void reviseProductionItem(briefId)}
                              disabled={briefBusyId === briefId}
                            >
                              退回 S4 重做
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {activeStageId !== "S3_COPY" && activeStageId !== "S4_CREATIVE" && activeStageId !== "S5_PRODUCTION" && stageDetail && (
            <div className="stack">
              {Object.keys(artifactObj).length > 0 ? (
                <>
                  <div className="tiny">交付物摘要</div>
                  <pre style={{ margin: 0, maxHeight: 330, overflow: "auto", background: "rgba(0,0,0,0.22)", border: "1px solid var(--border)", borderRadius: 10, padding: 11, fontSize: 12, color: "var(--ink-secondary)", whiteSpace: "pre-wrap" }}>
                    {JSON.stringify(artifactObj, null, 2)}
                  </pre>
                </>
              ) : (
                <div className="sub">此關尚無產出 artifact；可先執行關卡或透過上方續跑按鈕啟動。</div>
              )}
              {(stageDetail.drafts ?? []).length > 0 && (
                <div className="tiny">
                  草稿：{(stageDetail.drafts ?? []).map((d) => d.path).join("、")}
                </div>
              )}
              {stageDetail.last_error && <div className="banner banner-red"><span>{stageDetail.last_error}</span></div>}
            </div>
          )}
        </div>
      )}

      {!isS7 && stageDetail && (
        <div className="card card-sm stack" style={{ gap: 7 }}>
          <div className="between">
            <span className="block-tag">③ 本關事前驗收清單與審查官裁決</span>
            <span className="tiny">
              審查官：{roleLabelMap.get(activeStageId === "S3_COPY" ? "reviewers/copy-auditor" : activeStageId === "S4_CREATIVE" ? "reviewers/brief-auditor" : "") || "依流程契約"}
            </span>
          </div>
          <div className="grid-3">
            <div className="check-row" style={{ padding: "7px 10px" }}>
              <span>交付物已存在且可讀</span>
              <span className={`pill ${Object.keys(artifactObj).length > 0 || (stageDetail.drafts ?? []).length > 0 ? "pill-green" : "pill-amber"}`}>
                {Object.keys(artifactObj).length > 0 || (stageDetail.drafts ?? []).length > 0 ? "✓" : "待補"}
              </span>
            </div>
            <div className="check-row" style={{ padding: "7px 10px" }}>
              <span>Gate 1A 紅線安檢</span>
              <span className={`pill ${gate1a?.verdict === "BLOCK" ? "pill-red" : gate1a?.verdict ? "pill-green" : ""}`}>
                {stageDetail.gate1a?.verdict ? String(stageDetail.gate1a.verdict) : "未執行"}
              </span>
            </div>
            <div className="check-row" style={{ padding: "7px 10px" }}>
              <span>審查官裁決</span>
              <span className={`pill ${reviews.length ? "pill-green" : ""}`}>
                {reviews.length ? reviews[reviews.length - 1]?.verdict : "尚無"}
              </span>
            </div>
          </div>
          {reviews.length > 0 && (
            <div className="stack-sm">
              {reviews.slice(-2).reverse().map((review, idx) => (
                <div className="card-sm" key={idx} style={{ background: "rgba(255,255,255,0.03)", border: "1px solid var(--border)", borderRadius: 10, padding: "8px 10px" }}>
                  <div className="between">
                    <strong>審查裁決 {review.verdict}</strong>
                    <span className="tiny">{review.attempt ? `第 ${review.attempt} 次` : ""}</span>
                  </div>
                  <div className="sub">{review.summary}</div>
                  {Array.isArray(review.issues) && review.issues.length > 0 && (
                    <ul style={{ margin: "4px 0 0", paddingLeft: 18, fontSize: 12.5, color: "var(--ink-secondary)" }}>
                      {review.issues.slice(0, 3).map((issue, i) => (
                        <li key={i}>{issue.message}</li>
                      ))}
                    </ul>
                  )}
                </div>
              ))}
            </div>
          )}
          {stageDetail.forced_keep && (
            <div className="banner banner-amber">
              <span>人工 force-keep：{stageDetail.forced_keep_reason}</span>
            </div>
          )}
        </div>
      )}

      {isS7 && (
        <div className="card card-sm stack" style={{ gap: 7 }}>
          <div className="between">
            <span className="block-tag">③ 歸因品質檢核</span>
            <span className="tiny">依核心歸因準則（確定性斷點規則）</span>
          </div>
          <div className="grid-3">
            <div className="check-row" style={{ padding: "7px 10px" }}>
              <span>唯一負責關卡</span>
              <span className={`pill ${funnel.report ? "pill-green" : ""}`}>
                {funnel.report ? stagePlainLabel(String(funnel.report.primary_owner_stage ?? "")) : "待診斷"}
              </span>
            </div>
            <div className="check-row" style={{ padding: "7px 10px" }}>
              <span>未錯怪無關下游</span>
              <span className={`pill ${funnel.report ? "pill-green" : ""}`}>{funnel.report ? "✓" : "待診斷"}</span>
            </div>
            <div className="check-row" style={{ padding: "7px 10px" }}>
              <span>工單已回灌負責關卡</span>
              <span className={`pill ${funnel.dispatched ? "pill-green" : ""}`}>{funnel.dispatched ? "✓" : "待回灌"}</span>
            </div>
          </div>
        </div>
      )}

      <div className="stage-footer-nav">
        <div className="row">
          {prevTrack && (
            <button type="button" className="btn btn-sm" onClick={() => setSelectedStageId(prevTrack.stageId)}>
              ← {prevTrack.code} {prevTrack.short}
            </button>
          )}
          {activeTrack.code === "S1" && (
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setActiveRoleForStage()}>
              返回角色視角
            </button>
          )}
        </div>
        <div className="row">
          {!isS7 ? (
            <>
              <button
                type="button"
                className="btn btn-green btn-sm"
                onClick={() => void approve(false)}
                disabled={busyAction !== null}
              >
                <ICheck width={14} height={14} /> 通過此關 ✓
              </button>
              <button
                type="button"
                className="btn btn-grad btn-sm"
                onClick={() => void approve(true)}
                disabled={busyAction !== null}
              >
                {busyAction === "approve-next" ? "核准中…" : "通過並交棒 →"}
              </button>
            </>
          ) : (
            <button type="button" className="btn btn-grad btn-sm" onClick={() => navigate("/assets")}>
              前往 Assets →
            </button>
          )}
        </div>
      </div>

      {rejectOpen && (
        <div className="backdrop center-modal" onClick={(e) => e.target === e.currentTarget && setRejectOpen(false)}>
          <div className="modal stack modal-stack">
            <div>
              <h2>退件給上游補齊</h2>
              <p className="sub">行使下游驗收退件權：將目標關卡標記 revised，並把受影響下游標記為「受影響需重檢」。</p>
            </div>
            <div className="field">
              <label>退回目標關卡</label>
              <select value={rejectTarget} onChange={(e) => setRejectTarget(e.target.value)}>
                {stageIds.filter((id) => id !== activeStageId).map((id) => (
                  <option key={id} value={id}>{id}</option>
                ))}
              </select>
            </div>
            <div className="field">
              <label>退件缺口說明</label>
              <textarea rows={3} value={rejectReason} onChange={(e) => setRejectReason(e.target.value)} placeholder="例如：上游未提供可驗證證據鏈，文案無法承諾效果。" />
            </div>
            {rejectError && <div className="banner banner-red"><span>{rejectError}</span></div>}
            <div className="row" style={{ justifyContent: "flex-end" }}>
              <button type="button" className="btn" onClick={() => setRejectOpen(false)}>取消</button>
              <button type="button" className="btn btn-amber" onClick={() => void confirmReject()} disabled={rejecting || !rejectTarget || !rejectReason.trim()}>
                {rejecting ? "退件中…" : `確認退件給 ${rejectTarget || "上游"}`}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );

  function setActiveRoleForStage() {
    if (activeStageId.startsWith("S1A")) setSelectedRoleRef("pm-macro");
    else if (activeStageId.startsWith("S1B")) setSelectedRoleRef("pm-product");
  }
}

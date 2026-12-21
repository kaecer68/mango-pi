import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  CampaignDetail,
  GateSummaryDto,
  ReviewVerdictDto,
  RunInfo,
  StageDetail,
  WorkflowStageDto,
  WorkflowSummary,
  BrandDetail,
  StageStatus,
} from "../../../shared/types";
import { api } from "./api";
import { Link, matchCampaignRoute, usePathname, useRouter } from "./router";
import { RunProgressBar } from "./RunProgressBar";
import { StageStepper } from "./StageStepper";
import { StalePreviewModal } from "./StalePreviewModal";
import { S3CopyEditor } from "./S3CopyEditor";
import { S4CreativeView } from "./S4CreativeView";
import {
  GenericStageView,
  ProductionSummaryView,
  S0CatalogView,
  S1AMacroView,
  S1BProductView,
  S2StrategyView,
} from "./StageViews";
import {
  AXIS_LABELS,
  channelLabel,
  formatDate,
  formatNumber,
  formatTime,
  formatUsd,
  runStatusLabel,
  stageMeta,
  stageOrderFor,
} from "./stageMeta";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  ErrorState,
  Field,
  InfoBanner,
  Input,
  LoadingState,
  MarkdownPreview,
  Modal,
  StatusBadge,
  Textarea,
  VerdictBadge,
  cn,
} from "./ui";
import {
  IconAlert,
  IconArrowLeft,
  IconCheck,
  IconClock,
  IconLock,
  IconPlay,
  IconRefresh,
  IconShield,
  IconSpark,
  IconTerminal,
} from "./icons";

function campaignStatusTone(status?: string): "ok" | "warn" | "danger" | "info" | "violet" | "neutral" {
  switch (status) {
    case "completed":
      return "ok";
    case "waiting_gate":
      return "warn";
    case "halted":
      return "danger";
    case "stale":
      return "danger";
    case "interrupted":
      return "violet";
    case "in_progress":
      return "info";
    default:
      return "neutral";
  }
}

function reviewIssues(review: ReviewVerdictDto | null | undefined) {
  return Array.isArray(review?.issues) ? review!.issues : [];
}

function gateChecks(gate: unknown): Array<{ severity?: string; message?: string; evidence?: string }> {
  if (!gate || typeof gate !== "object") return [];
  const checks = (gate as { checks?: unknown }).checks;
  if (!Array.isArray(checks)) return [];
  return checks.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object")) as Array<Record<string, unknown>>;
}

export function CampaignWorkspacePage() {
  const pathname = usePathname();
  const route = matchCampaignRoute(pathname);
  const { navigate } = useRouter();
  const tenant = route?.tenant ?? "";
  const brand = route?.brand ?? "";
  const campId = route?.campId ?? "";

  const [campaign, setCampaign] = useState<CampaignDetail | null>(null);
  const [stageDetail, setStageDetail] = useState<StageDetail | null>(null);
  const [selectedStageId, setSelectedStageId] = useState<string>("");
  const [workflows, setWorkflows] = useState<WorkflowSummary[]>([]);
  const [brandDetail, setBrandDetail] = useState<BrandDetail | null>(null);
  const [runs, setRuns] = useState<RunInfo[]>([]);
  const [trackedRunId, setTrackedRunId] = useState<string | null>(null);
  const [selectedProductId, setSelectedProductId] = useState<string>("");

  const [loading, setLoading] = useState(true);
  const [stageLoading, setStageLoading] = useState(false);
  const [pageError, setPageError] = useState<string | null>(null);
  const [stageError, setStageError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionMessage, setActionMessage] = useState<string | null>(null);

  const [approving, setApproving] = useState(false);
  const [resuming, setResuming] = useState(false);
  const [autoResume, setAutoResume] = useState(false);

  const [staleModalOpen, setStaleModalOpen] = useState(false);
  const [staleTarget, setStaleTarget] = useState<string | null>(null);
  const [staleAffected, setStaleAffected] = useState<string[]>([]);
  const [staleLoading, setStaleLoading] = useState(false);
  const [staleError, setStaleError] = useState<string | null>(null);
  const [reviseError, setReviseError] = useState<string | null>(null);
  const [revising, setRevising] = useState(false);

  const [forceModalOpen, setForceModalOpen] = useState(false);
  const [forceReason, setForceReason] = useState("");
  const [forceError, setForceError] = useState<string | null>(null);
  const [forcing, setForcing] = useState(false);

  const loadRuns = useCallback(async () => {
    if (!tenant || !brand || !campId) return;
    try {
      const list = await api.listRuns({ tenant, brand, campaign: campId, limit: 30 });
      setRuns(list);
    } catch {
      // runs 失敗不阻塞主畫面
    }
  }, [tenant, brand, campId]);

  const loadCampaign = useCallback(async () => {
    if (!tenant || !brand || !campId) return null;
    const detail = await api.getCampaign(tenant, brand, campId);
    setCampaign(detail);
    return detail;
  }, [tenant, brand, campId]);

  const loadStage = useCallback(
    async (stageId: string) => {
      if (!tenant || !brand || !campId || !stageId) return null;
      setStageLoading(true);
      setStageError(null);
      setStageDetail((prev) => (prev && prev.stage_id === stageId ? prev : null));
      try {
        const detail = await api.getStage(tenant, brand, campId, stageId);
        setStageDetail(detail);
        if (stageId === "S0_CATALOG") {
          const artifact = (detail.artifact ?? {}) as Record<string, unknown>;
          const artSelected =
            typeof artifact.selected_product_id === "string" ? artifact.selected_product_id : "";
          setSelectedProductId((prev) => prev || artSelected);
        }
        return detail;
      } catch (caught) {
        setStageError(caught instanceof Error ? caught.message : String(caught));
        return null;
      } finally {
        setStageLoading(false);
      }
    },
    [tenant, brand, campId],
  );

  const reloadAll = useCallback(async () => {
    try {
      setPageError(null);
      const [detail] = await Promise.all([
        api.getCampaign(tenant, brand, campId),
        api.listRuns({ tenant, brand, campaign: campId, limit: 30 }),
      ]);
      setCampaign(detail);
      if (detail) {
        const order = stageOrderFor(detail);
        setSelectedStageId((prev) => {
          if (prev && detail.stages[prev]) return prev;
          const waiting = order.find((id) => detail.stages[id]?.status === "waiting_gate");
          return waiting ?? detail.current_stage ?? order[0] ?? "";
        });
      }
    } catch (caught) {
      setPageError(caught instanceof Error ? caught.message : String(caught));
    }
  }, [tenant, brand, campId]);

  useEffect(() => {
    if (!route) return;
    setLoading(true);
    setPageError(null);
    setCampaign(null);
    setStageDetail(null);
    setSelectedStageId("");
    setSelectedProductId("");
    setTrackedRunId(null);
    let cancelled = false;
    (async () => {
      try {
        const [detail, runList] = await Promise.all([
          api.getCampaign(tenant, brand, campId),
          api.listRuns({ tenant, brand, campaign: campId, limit: 30 }).catch(() => []),
        ]);
        if (cancelled) return;
        setCampaign(detail);
        setRuns(runList);
        const order = stageOrderFor(detail);
        const waiting = order.find((id) => detail.stages[id]?.status === "waiting_gate");
        const initial = waiting ?? detail.current_stage ?? order[0] ?? "";
        setSelectedStageId(initial);
        if (detail.product_id && detail.product_id.startsWith("prod_")) {
          setSelectedProductId(detail.product_id);
        }
      } catch (caught) {
        if (!cancelled) setPageError(caught instanceof Error ? caught.message : String(caught));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [tenant, brand, campId]);

  useEffect(() => {
    if (!selectedStageId || !campaign) return;
    void loadStage(selectedStageId);
  }, [selectedStageId, campaign?.campaign_id, loadStage]);

  useEffect(() => {
    if (!tenant) return;
    let cancelled = false;
    api
      .getWorkflows(tenant)
      .then((data) => {
        if (!cancelled) setWorkflows(data.workflows ?? []);
      })
      .catch(() => {});
    api
      .getBrand(tenant, brand)
      .then((detail) => {
        if (!cancelled) setBrandDetail(detail);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [tenant, brand]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      void loadRuns();
    }, 8000);
    return () => window.clearInterval(timer);
  }, [loadRuns]);

  const pipeline = useMemo(
    () => workflows.find((workflow) => workflow.id === campaign?.pipeline_id) ?? null,
    [workflows, campaign?.pipeline_id],
  );
  const stageDef: WorkflowStageDto | undefined = useMemo(
    () => pipeline?.stages.find((stage) => stage.id === selectedStageId),
    [pipeline, selectedStageId],
  );
  const blockedChannels = useMemo(() => {
    const rules = (brandDetail?.gate_rules ?? {}) as Record<string, unknown>;
    return Array.isArray(rules.blocked_channels)
      ? rules.blocked_channels.filter((value): value is string => typeof value === "string")
      : [];
  }, [brandDetail]);

  const displayRun = useMemo(() => {
    if (runs.length === 0) return null;
    if (trackedRunId) {
      const tracked = runs.find((run) => run.run_id === trackedRunId);
      if (tracked) return tracked;
    }
    return runs.find((run) => run.status === "running") ?? runs[0] ?? null;
  }, [runs, trackedRunId]);

  const refreshAfterMutation = useCallback(async () => {
    await Promise.all([loadCampaign(), loadRuns(), selectedStageId ? loadStage(selectedStageId) : Promise.resolve(null)]);
  }, [loadCampaign, loadRuns, loadStage, selectedStageId]);

  const startTrackingRun = useCallback(
    async (runId: string) => {
      setTrackedRunId(runId);
      try {
        const run = await api.getRun(runId);
        setRuns((prev) => [run, ...prev.filter((item) => item.run_id !== runId)]);
      } catch {
        void loadRuns();
      }
    },
    [loadRuns],
  );

  const handleRunFinished = useCallback(
    (runId: string) => {
      setTrackedRunId(runId);
      void loadRuns();
      void loadCampaign();
      if (selectedStageId) void loadStage(selectedStageId);
    },
    [loadRuns, loadCampaign, loadStage, selectedStageId],
  );

  const handleApprove = async () => {
    if (!selectedStageId) return;
    setApproving(true);
    setActionError(null);
    setActionMessage(null);
    try {
      const result = await api.approveStage(tenant, brand, campId, selectedStageId, {
        ...(selectedStageId === "S0_CATALOG" && selectedProductId
          ? { selected_product_id: selectedProductId }
          : {}),
        ...(autoResume ? { autoResume: true } : {}),
      });
      setActionMessage(`${stageMeta(selectedStageId).code} 已核准。`);
      if (result.run_id) {
        await startTrackingRun(result.run_id);
        setActionMessage(`${stageMeta(selectedStageId).code} 已核准，已啟動續跑 Run。`);
      }
      await Promise.all([loadCampaign(), loadRuns()]);
      await loadStage(selectedStageId);
    } catch (caught) {
      setActionError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setApproving(false);
    }
  };

  const handleResume = async () => {
    setResuming(true);
    setActionError(null);
    setActionMessage(null);
    try {
      const result = await api.resumeCampaign(tenant, brand, campId);
      await startTrackingRun(result.run_id);
      setActionMessage("已啟動續跑 Run，正在透過 SSE 追蹤進度。");
      await Promise.all([loadCampaign(), loadRuns()]);
    } catch (caught) {
      setActionError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setResuming(false);
    }
  };

  const fetchStalePreview = async (target: string) => {
    setStaleLoading(true);
    setStaleError(null);
    try {
      const preview = await api.stalePreview(tenant, brand, campId, target);
      setStaleAffected(preview.affected ?? []);
    } catch (caught) {
      setStaleAffected([]);
      setStaleError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setStaleLoading(false);
    }
  };

  const openStaleModal = async () => {
    if (!selectedStageId) return;
    setStaleTarget(selectedStageId);
    setStaleAffected([]);
    setStaleError(null);
    setReviseError(null);
    setStaleModalOpen(true);
    await fetchStalePreview(selectedStageId);
  };

  const confirmRevise = async (note: string) => {
    if (!selectedStageId) return;
    setRevising(true);
    setReviseError(null);
    try {
      await api.reviseStage(tenant, brand, campId, selectedStageId, note);
      setStaleModalOpen(false);
      setActionMessage(`${stageMeta(selectedStageId).code} 已退回修訂，下游已重新檢查 stale。`);
      await refreshAfterMutation();
    } catch (caught) {
      setReviseError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setRevising(false);
    }
  };

  const confirmForceKeep = async () => {
    if (!selectedStageId || !forceReason.trim()) return;
    setForcing(true);
    setForceError(null);
    try {
      await api.forceKeepStage(tenant, brand, campId, selectedStageId, forceReason.trim());
      setForceModalOpen(false);
      setForceReason("");
      setActionMessage(`${stageMeta(selectedStageId).code} 已人工強制保留。`);
      await refreshAfterMutation();
    } catch (caught) {
      setForceError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setForcing(false);
    }
  };

  const handleS4RunStarted = useCallback(
    async (runId: string) => {
      setActionMessage(`已建立 Art Brief 局部修訂 Run：${runId}`);
      await startTrackingRun(runId);
      void loadCampaign();
    },
    [startTrackingRun, loadCampaign],
  );

  if (!route) {
    return (
      <ErrorState
        message="找不到 Campaign 路由。請回到總覽重新選擇。"
        className="mx-auto max-w-2xl"
      />
    );
  }

  if (loading && !campaign) {
    return <LoadingState label={`正在載入 Campaign ${campId}…`} />;
  }

  if (pageError && !campaign) {
    return (
      <div className="space-y-3">
        <Button variant="secondary" onClick={() => navigate("/")}>
          <IconArrowLeft className="h-4 w-4" /> 回總覽
        </Button>
        <ErrorState message={pageError} onRetry={() => void reloadAll()} />
      </div>
    );
  }

  if (!campaign) return null;

  const order = stageOrderFor(campaign);
  const stageList = order.map((id) => ({
    id,
    status: (campaign.stages?.[id]?.status ?? "pending") as StageStatus,
    meta: stageMeta(id),
  }));
  const currentStageStatus = (stageDetail?.status ?? campaign.stages?.[selectedStageId]?.status ?? "pending") as StageStatus;
  const latestReview =
    stageDetail?.reviews && stageDetail.reviews.length > 0
      ? stageDetail.reviews[stageDetail.reviews.length - 1]
      : null;
  const gate1a = (stageDetail?.gate1a ?? null) as GateSummaryDto | Record<string, unknown> | null;
  const gateVerdict = gate1a && typeof gate1a.verdict === "string" ? gate1a.verdict : undefined;
  const checks = gateChecks(gate1a);
  const canResume =
    campaign.status === "halted" ||
    campaign.status === "interrupted" ||
    currentStageStatus === "halted" ||
    currentStageStatus === "interrupted";
  const canApprove = currentStageStatus === "waiting_gate" && !(selectedStageId === "S0_CATALOG" && !selectedProductId);
  const canForce = ["stale", "waiting_gate", "halted", "interrupted", "revised"].includes(currentStageStatus);
  const canRevise = ["waiting_gate", "approved", "stale", "halted", "revised"].includes(currentStageStatus);

  return (
    <div className="space-y-4">
      <div className="-mx-4 -mt-6 border-b border-[#17212e] bg-[#080c12]/85 px-4 py-4 backdrop-blur sm:-mx-6 sm:px-6 sm:py-5">
        <div className="mx-auto flex max-w-[1560px] flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2 text-[11px] text-[#718096]">
              <Link to="/" className="inline-flex items-center gap-1 text-[#8bc9ff] no-underline hover:text-[#b7ddff]">
                <IconArrowLeft className="h-3 w-3" /> 總覽
              </Link>
              <span>/</span>
              <span>{tenant}</span>
              <span>/</span>
              <span>{brand}</span>
              <span>/</span>
              <span className="font-mono text-[#9fb0c1]">{campId}</span>
            </div>
            <div className="mt-1.5 flex flex-wrap items-center gap-2">
              <h1 className="truncate text-xl font-extrabold tracking-tight text-slate-50">{campId}</h1>
              <Badge tone={campaign.mode === "pro" ? "info" : "violet"}>
                {campaign.mode === "pro" ? "Pro" : "Lite"}
              </Badge>
              <Badge tone={campaignStatusTone(campaign.status)}>{campaign.status ?? "in_progress"}</Badge>
              {pipeline && <Badge tone="outline">{pipeline.name ?? pipeline.id}</Badge>}
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-[#7f8fa4]">
              {campaign.product_id && <span>產品 {campaign.product_id}</span>}
              {campaign.url && (
                <a
                  href={campaign.url}
                  target="_blank"
                  rel="noreferrer"
                  className="truncate text-[#7fb7dd] no-underline hover:text-[#b7ddff]"
                >
                  {campaign.url}
                </a>
              )}
              <span>更新 {formatDate(campaign.updated_at)}</span>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                void reloadAll();
                if (selectedStageId) void loadStage(selectedStageId);
              }}
            >
              <IconRefresh className="h-3.5 w-3.5" /> 重新整理
            </Button>
            {canResume && (
              <Button size="sm" variant="warn" onClick={() => void handleResume()} loading={resuming}>
                <IconPlay className="h-3.5 w-3.5" /> 續跑（Resume）
              </Button>
            )}
          </div>
        </div>
      </div>

      <StageStepper
        campaign={campaign}
        selectedStageId={selectedStageId}
        onSelect={(id) => {
          setSelectedStageId(id);
          setActionError(null);
          setActionMessage(null);
        }}
      />

      {pageError && <ErrorState message={pageError} onRetry={() => void reloadAll()} />}
      {actionError && <ErrorState message={actionError} />}
      {actionMessage && (
        <InfoBanner tone="ok" icon={<IconCheck className="h-4 w-4" />}>
          {actionMessage}
        </InfoBanner>
      )}

      {displayRun && (
        <RunProgressBar
          run={displayRun}
          onFinished={handleRunFinished}
          onAbort={async (runId) => {
            await api.abortRun(runId);
            await loadRuns();
          }}
        />
      )}

      <div className="grid gap-4 xl:grid-cols-[270px_minmax(0,1fr)_310px]">
        {/* 左欄：輸入依據、角色 / Skills / 模型 / trace */}
        <aside className="space-y-3">
          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="flex items-center gap-2 text-sm">
                <IconTerminal className="h-4 w-4 text-[#45e6b4]" /> 本關設定
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-2.5 text-xs">
              <div className="rounded-xl border border-[#1d2837] bg-[#0a0f16] p-3">
                <div className="text-[10px] font-bold uppercase tracking-wider text-[#64748b]">Maker</div>
                <div className="mt-1 flex items-center justify-between gap-2">
                  <span className="font-semibold text-[#9fe9d8]">
                    {stageDef?.role ?? stageDetail?.role ?? "—"}
                  </span>
                  {stageDef?.executor && <Badge tone="violet">{stageDef.executor}</Badge>}
                </div>
                <div className="mt-1 text-[11px] text-[#7f8fa4]">
                  模型別名：{stageDef?.model_alias ?? pipeline?.default_model_alias ?? "reasoning-high"}
                </div>
              </div>
              <div className="rounded-xl border border-[#1d2837] bg-[#0a0f16] p-3">
                <div className="text-[10px] font-bold uppercase tracking-wider text-[#64748b]">生效 Skills</div>
                <div className="mt-1.5 flex flex-wrap gap-1">
                  {(stageDef?.skills ?? []).length > 0 ? (
                    stageDef?.skills?.map((skill) => (
                      <span
                        key={skill}
                        className="rounded-md border border-[#2a3a4e] bg-[#111a26] px-1.5 py-0.5 text-[10px] text-[#a8b8ca]"
                      >
                        {skill}
                      </span>
                    ))
                  ) : (
                    <span className="text-[11px] text-[#718096]">（無）</span>
                  )}
                </div>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div className="rounded-xl border border-[#1d2837] bg-[#0a0f16] p-2.5">
                  <div className="text-[10px] text-[#64748b]">Gate 1A</div>
                  <div className={cn("mt-1 text-[11px] font-bold", stageDef?.deterministic_gate ? "text-[#7df0cd]" : "text-[#718096]")}>
                    {stageDef?.deterministic_gate ? "啟用" : "未啟用"}
                  </div>
                </div>
                <div className="rounded-xl border border-[#1d2837] bg-[#0a0f16] p-2.5">
                  <div className="text-[10px] text-[#64748b]">人類關卡</div>
                  <div className={cn("mt-1 text-[11px] font-bold", stageDef?.human_gate === false ? "text-[#8d9aad]" : "text-[#f5c45e]")}>
                    {stageDef?.human_gate === false ? "自動核准" : "需核准"}
                  </div>
                </div>
              </div>
              <div className="rounded-xl border border-[#1d2837] bg-[#0a0f16] p-3 text-[11px] leading-relaxed text-[#8d9aad]">
                <div>
                  <span className="text-[#64748b]">schema：</span>
                  {stageDetail?.schema ?? stageDef?.schema ?? "—"}
                </div>
                <div>
                  <span className="text-[#64748b]">provides：</span>
                  {stageDetail?.provides ?? stageDef?.provides ?? "—"}
                </div>
                <div>
                  <span className="text-[#64748b]">requires：</span>
                  {(stageDetail?.requires_contracts ?? stageDef?.requires_contracts ?? []).join("、") || "—"}
                </div>
                {stageDef?.checker_role && (
                  <div>
                    <span className="text-[#64748b]">checker：</span>
                    {stageDef.checker_role}
                  </div>
                )}
              </div>
              {stageDef?.instructions && (
                <details className="rounded-xl border border-[#1d2837] bg-[#0a0f16] p-3 text-[11px] text-[#8d9aad]">
                  <summary className="cursor-pointer select-none font-semibold text-[#9eacbd]">
                    關卡指示
                  </summary>
                  <pre className="mt-2 whitespace-pre-wrap font-sans text-[11px] leading-relaxed text-[#a8b8ca]">
                    {stageDef.instructions}
                  </pre>
                </details>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="flex items-center gap-2 text-sm">
                <IconLock className="h-4 w-4 text-[#62b6ff]" /> 輸入依據快照
              </CardTitle>
            </CardHeader>
            <CardContent>
              {stageLoading ? (
                <div className="text-xs text-[#718096]">載入中…</div>
              ) : (stageDetail?.inputs ?? []).length === 0 ? (
                <div className="text-xs text-[#718096]">此階段沒有輸入快照紀錄。</div>
              ) : (
                <div className="space-y-1.5">
                  {(stageDetail?.inputs ?? []).map((input, index) => {
                    const path = String(input.path ?? "");
                    const sha = String(input.sha256 ?? "");
                    return (
                      <div key={index} className="rounded-lg border border-[#1d2837] bg-[#0a0f16] px-2.5 py-2 text-[10px]">
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate font-mono text-[#9fb0c1]">{path}</span>
                          <span
                            className={cn(
                              "h-1.5 w-1.5 shrink-0 rounded-full",
                              input.exists === false ? "bg-[#ff7b72]" : "bg-[#45e6b4]",
                            )}
                          />
                        </div>
                        <div className="mt-0.5 truncate font-mono text-[#5f7186]">
                          {sha ? sha.slice(0, 16) + "…" : "—"}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="flex items-center gap-2 text-sm">
                <IconClock className="h-4 w-4 text-[#b795ff]" /> Trace
              </CardTitle>
            </CardHeader>
            <CardContent>
              {(stageDetail?.trace ?? []).length === 0 ? (
                <div className="text-xs text-[#718096]">尚無 trace 紀錄。</div>
              ) : (
                <div className="max-h-[280px] space-y-1.5 overflow-y-auto pr-1">
                  {[...(stageDetail?.trace ?? [])]
                    .slice(-18)
                    .reverse()
                    .map((entry, index) => (
                      <div key={index} className="rounded-lg border border-[#1d2837] bg-[#0a0f16] px-2.5 py-2 text-[10px]">
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate font-semibold text-[#a8b8ca]">
                            {String(entry.role_id ?? "trace")}
                          </span>
                          <span className="shrink-0 font-mono text-[9px] text-[#63748a]">
                            {formatTime(entry.timestamp as string | undefined)}
                          </span>
                        </div>
                        <div className="mt-0.5 flex flex-wrap gap-x-2 text-[#718096]">
                          <span className="text-[#9fb0c1]">{String(entry.status ?? "—")}</span>
                          <span>{String(entry.model ?? "—")}</span>
                          {typeof entry.turns === "number" && <span>{entry.turns} turns</span>}
                          {typeof entry.estimated_usd === "number" && (
                            <span>{formatUsd(entry.estimated_usd)}</span>
                          )}
                        </div>
                      </div>
                    ))}
                </div>
              )}
            </CardContent>
          </Card>
        </aside>

        {/* 中欄：專屬階段檢視 / 編輯 */}
        <section className="min-w-0 space-y-3">
          <Card className="overflow-hidden">
            <CardHeader className="border-b border-[#1a2432] bg-[#0b1119]">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-xs font-bold text-[#45e6b4]">
                      {stageMeta(selectedStageId).code}
                    </span>
                    <CardTitle className="text-base">{stageMeta(selectedStageId).label}</CardTitle>
                    <StatusBadge status={currentStageStatus} />
                    {stageDetail?.forced_keep && <Badge tone="violet">人工 Force Keep</Badge>}
                  </div>
                  <p className="mt-1 text-xs text-[#8d9aad]">
                    {stageMeta(selectedStageId).description}
                  </p>
                </div>
                <div className="text-right text-[10px] text-[#718096]">
                  <div className="font-mono">{selectedStageId}</div>
                  {stageDetail?.attempts !== undefined && <div>attempts {stageDetail.attempts}</div>}
                  {stageDetail?.revision_count !== undefined && (
                    <div>revisions {stageDetail.revision_count}</div>
                  )}
                </div>
              </div>
              {stageDetail?.last_error && (
                <div className="mt-3">
                  <InfoBanner tone="danger" title="最近錯誤 / 停止原因" icon={<IconAlert className="h-4 w-4" />}>
                    {stageDetail.last_error}
                  </InfoBanner>
                </div>
              )}
              {stageDetail?.forced_keep_reason && (
                <div className="mt-2 text-[11px] text-[#cbb5ff]">
                  強制保留原因：{stageDetail.forced_keep_reason}
                </div>
              )}
            </CardHeader>
            <CardContent className="p-4">
              {stageLoading && (!stageDetail || stageDetail.stage_id !== selectedStageId) ? (
                <LoadingState label="載入階段詳情…" className="py-10" />
              ) : stageError ? (
                <ErrorState message={stageError} onRetry={() => void loadStage(selectedStageId)} />
              ) : stageDetail ? (
                selectedStageId === "S3_COPY" ? (
                  <S3CopyEditor
                    tenant={tenant}
                    brand={brand}
                    campId={campId}
                    stage={stageDetail}
                    onRefresh={async () => {
                      await refreshAfterMutation();
                    }}
                  />
                ) : selectedStageId === "S4_CREATIVE" ? (
                  <S4CreativeView
                    tenant={tenant}
                    brand={brand}
                    campId={campId}
                    stage={stageDetail}
                    onRefresh={async () => {
                      await refreshAfterMutation();
                    }}
                    onRunStarted={(runId) => void handleS4RunStarted(runId)}
                  />
                ) : selectedStageId === "S0_CATALOG" ? (
                  <S0CatalogView
                    stage={stageDetail}
                    selectedProductId={selectedProductId}
                    onSelectProduct={setSelectedProductId}
                  />
                ) : selectedStageId === "S1A_PM_MACRO" ? (
                  <S1AMacroView stage={stageDetail} />
                ) : selectedStageId === "S1B_PM_PRODUCT" ? (
                  <S1BProductView stage={stageDetail} />
                ) : selectedStageId === "S2_STRATEGY" ? (
                  <S2StrategyView stage={stageDetail} blockedChannels={blockedChannels} />
                ) : selectedStageId === "S5_PRODUCTION" || selectedStageId === "S6_VAULT" ? (
                  <ProductionSummaryView
                    stage={stageDetail}
                    tenant={tenant}
                    brand={brand}
                    campId={campId}
                    kind={selectedStageId}
                  />
                ) : (
                  <GenericStageView stage={stageDetail} />
                )
              ) : (
                <div className="text-sm text-[#8d9aad]">請選擇一個階段。</div>
              )}
            </CardContent>
          </Card>
        </section>

        {/* 右欄：Checker 審查意見 + Gate 1A + 核准 / 退回 / 強制保留 */}
        <aside className="space-y-3">
          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="flex items-center gap-2 text-sm">
                <IconShield className="h-4 w-4 text-[#45e6b4]" /> Checker 審查意見
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              {latestReview ? (
                <div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <VerdictBadge verdict={latestReview.verdict} />
                    {latestReview.artifact_path && (
                      <span className="truncate font-mono text-[9px] text-[#64748b]">
                        {latestReview.artifact_path}
                      </span>
                    )}
                  </div>
                  <p className="mt-2 whitespace-pre-wrap text-xs leading-relaxed text-[#cbd7e2]">
                    {latestReview.summary || "（無摘要）"}
                  </p>
                  {reviewIssues(latestReview).length > 0 && (
                    <ul className="mt-2 space-y-1.5">
                      {reviewIssues(latestReview).map((issue, index) => (
                        <li
                          key={index}
                          className={cn(
                            "rounded-lg border px-2.5 py-1.5 text-[11px] leading-relaxed",
                            issue.severity === "blocker"
                              ? "border-[#7c3330] bg-[#2a1212] text-[#ffb0aa]"
                              : issue.severity === "warn"
                                ? "border-[#71551e] bg-[#2b210d] text-[#f5c45e]"
                                : "border-[#263345] bg-[#0e1621] text-[#9fb0c1]",
                          )}
                        >
                          <span className="font-bold uppercase">{issue.severity}</span>{" "}
                          {issue.location ? `${issue.location}：` : ""}
                          {issue.message}
                          {issue.suggestion && (
                            <div className="mt-1 text-[10px] opacity-80">建議：{issue.suggestion}</div>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              ) : (
                <div className="rounded-xl border border-dashed border-[#263345] px-3 py-4 text-xs text-[#718096]">
                  {stageDef?.checker_role
                    ? "此關尚無 Checker 審查紀錄（尚未執行或等待 Maker 完成）。"
                    : "此階段沒有獨立 Checker 角色。"}
                </div>
              )}
              {(stageDetail?.reviews ?? []).length > 1 && (
                <details className="text-[11px] text-[#8d9aad]">
                  <summary className="cursor-pointer font-semibold">
                    歷次審查（{(stageDetail?.reviews ?? []).length}）
                  </summary>
                  <div className="mt-2 space-y-2">
                    {(stageDetail?.reviews ?? []).slice(0, -1).reverse().map((review, index) => (
                      <div key={index} className="rounded-lg border border-[#1d2837] bg-[#0a0f16] p-2">
                        <div className="flex items-center gap-2">
                          <VerdictBadge verdict={review.verdict} />
                          <span className="text-[10px] text-[#718096]">
                            {review.attempt ? `attempt ${review.attempt}` : ""}
                          </span>
                        </div>
                        <div className="mt-1 text-[11px] text-[#a8b8ca]">{review.summary}</div>
                      </div>
                    ))}
                  </div>
                </details>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-3">
              <div className="flex items-center justify-between gap-2">
                <CardTitle className="flex items-center gap-2 text-sm">
                  <IconSpark className="h-4 w-4 text-[#f5c45e]" /> Gate 1A
                </CardTitle>
                {gateVerdict && <VerdictBadge verdict={gateVerdict} />}
              </div>
            </CardHeader>
            <CardContent className="space-y-2.5">
              {gate1a ? (
                <>
                  <div className="grid grid-cols-2 gap-2 text-[11px]">
                    <div className="rounded-lg border border-[#1d2837] bg-[#0a0f16] px-2.5 py-2">
                      <div className="text-[#64748b]">blocking</div>
                      <div className="mt-0.5 font-mono font-bold text-[#ff9a93]">
                        {String((gate1a as Record<string, unknown>).blockingCount ?? 0)}
                      </div>
                    </div>
                    <div className="rounded-lg border border-[#1d2837] bg-[#0a0f16] px-2.5 py-2">
                      <div className="text-[#64748b]">warnings</div>
                      <div className="mt-0.5 font-mono font-bold text-[#f5c45e]">
                        {String((gate1a as Record<string, unknown>).warnCount ?? 0)}
                      </div>
                    </div>
                  </div>
                  {checks.length > 0 && (
                    <div className="max-h-[220px] space-y-1.5 overflow-y-auto pr-1">
                      {checks.map((check, index) => (
                        <div
                          key={index}
                          className={cn(
                            "rounded-lg border px-2.5 py-1.5 text-[10px] leading-relaxed",
                            check.severity === "BLOCK"
                              ? "border-[#7c3330] bg-[#2a1212] text-[#ffb0aa]"
                              : check.severity === "WARN"
                                ? "border-[#71551e] bg-[#2b210d] text-[#f5c45e]"
                                : "border-[#263345] bg-[#0e1621] text-[#9fb0c1]",
                          )}
                        >
                          <span className="font-bold">{check.severity}</span> {String(check.message ?? "")}
                        </div>
                      ))}
                    </div>
                  )}
                </>
              ) : (
                <div className="text-xs text-[#718096]">
                  {stageDef?.deterministic_gate
                    ? "尚未產生 Gate 1A 結果。"
                    : "此階段未啟用 Gate 1A。"}
                </div>
              )}
            </CardContent>
          </Card>

          <Card className="sticky top-[128px]">
            <CardHeader className="pb-3">
              <CardTitle className="flex items-center gap-2 text-sm">
                <IconPlay className="h-4 w-4 text-[#45e6b4]" /> 人工決策
              </CardTitle>
              <p className="mt-1 text-[11px] text-[#718096]">
                目前階段：{stageMeta(selectedStageId).code} · {stageMeta(selectedStageId).short}
              </p>
            </CardHeader>
            <CardContent className="space-y-3">
              {selectedStageId === "S0_CATALOG" && (
                <div className="rounded-xl border border-[#223040] bg-[#0a0f16] p-3 text-xs">
                  <div className="text-[10px] font-bold uppercase tracking-wider text-[#64748b]">
                    本次目標產品
                  </div>
                  <div className="mt-1 flex items-center justify-between gap-2">
                    <span className="font-mono text-[#9fe9d8]">
                      {selectedProductId || "（尚未選擇）"}
                    </span>
                    {selectedProductId && <Badge tone="ok">已選擇</Badge>}
                  </div>
                </div>
              )}

              {currentStageStatus === "stale" && (
                <InfoBanner tone="warn" title="此階段已 stale">
                  上游或輸入檔已變動；請重新執行（Resume）或使用「強制保留」留下目前產出。
                </InfoBanner>
              )}
              {currentStageStatus === "pending" && (
                <InfoBanner tone="info">此階段尚未執行。</InfoBanner>
              )}
              {canResume && (
                <Button
                  variant="warn"
                  className="w-full"
                  onClick={() => void handleResume()}
                  loading={resuming}
                >
                  <IconPlay className="h-4 w-4" /> 一鍵續跑（Resume）
                </Button>
              )}

              <div className="space-y-2">
                <Button
                  className="w-full"
                  onClick={() => void handleApprove()}
                  loading={approving}
                  disabled={!canApprove}
                >
                  <IconCheck className="h-4 w-4" /> 核准此階段
                </Button>
                {currentStageStatus === "waiting_gate" && (
                  <label className="flex cursor-pointer items-center gap-2 text-[11px] text-[#93a1b4]">
                    <input
                      type="checkbox"
                      checked={autoResume}
                      onChange={(event) => setAutoResume(event.target.checked)}
                      className="h-3.5 w-3.5 accent-[#45e6b4]"
                    />
                    核准後自動續跑（autoResume）
                  </label>
                )}
              </div>

              <div className="grid grid-cols-2 gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => void openStaleModal()}
                  disabled={!canRevise}
                >
                  退回修訂
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    setForceReason("");
                    setForceError(null);
                    setForceModalOpen(true);
                  }}
                  disabled={!canForce}
                >
                  強制保留
                </Button>
              </div>
              <div className="text-[10px] leading-relaxed text-[#64748b]">
                「退回修訂」會先呼叫 stale-preview 列出將失效的下游；「強制保留」會把階段設為 approved 並保留
                force_keep 原因。
              </div>
            </CardContent>
          </Card>
        </aside>
      </div>

      <StalePreviewModal
        open={staleModalOpen}
        target={staleTarget}
        affected={staleAffected}
        loading={staleLoading}
        previewError={staleError}
        submitting={revising}
        error={reviseError}
        onClose={() => {
          if (!revising) setStaleModalOpen(false);
        }}
        onConfirm={(note) => void confirmRevise(note)}
        onRetryPreview={() => {
          if (staleTarget) void fetchStalePreview(staleTarget);
        }}
      />

      <Modal
        open={forceModalOpen}
        title="人工強制保留此階段"
        description={
          selectedStageId
            ? `${stageMeta(selectedStageId).code} · ${stageMeta(selectedStageId).label}`
            : undefined
        }
        onClose={() => {
          if (!forcing) setForceModalOpen(false);
        }}
        footer={
          <>
            <Button variant="secondary" onClick={() => setForceModalOpen(false)} disabled={forcing}>
              取消
            </Button>
            <Button
              variant="warn"
              onClick={() => void confirmForceKeep()}
              loading={forcing}
              disabled={!forceReason.trim()}
            >
              確認強制保留
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <InfoBanner tone="warn" title="Force Keep 會繞過 stale 檢查">
            階段將被標記為 approved、forced_keep=true，並寫入 gate_history；請填寫可稽核的原因。
          </InfoBanner>
          <Field label="強制保留原因（必填）">
            <Textarea
              value={forceReason}
              onChange={(event) => setForceReason(event.target.value)}
              rows={4}
              placeholder="例如：已由人工核對新數據，確認舊產出仍可用，無須重跑。"
            />
          </Field>
          {forceError && <ErrorState message={forceError} />}
        </div>
      </Modal>
    </div>
  );
}

export default CampaignWorkspacePage;

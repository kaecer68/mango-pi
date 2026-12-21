import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  CampaignSummary,
  RunInfo,
  StageStatus,
  TenantSummary,
} from "../../../shared/types";
import { api } from "./api";
import { Link } from "./router";
import {
  campaignHasActiveRun,
  formatDate,
  formatNumber,
  formatUsd,
  runStatusLabel,
  stageMeta,
  stageOrderFor,
  stageStatusOf,
} from "./stageMeta";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  EmptyState,
  ErrorState,
  LoadingState,
  StatusBadge,
  cn,
  stageStatusMeta,
} from "./ui";
import {
  IconActivity,
  IconArrowRight,
  IconClock,
  IconPlay,
  IconRefresh,
  IconSpark,
  IconTerminal,
} from "./icons";

function summarizeCampaigns(tenants: TenantSummary[], campaigns: CampaignSummary[]): CampaignSummary[] {
  if (campaigns.length > 0) return campaigns;
  const fromTenants: CampaignSummary[] = [];
  for (const tenant of tenants) {
    for (const brand of tenant.brands ?? []) {
      for (const campaign of brand.campaigns ?? []) fromTenants.push(campaign);
    }
    for (const campaign of tenant.campaigns ?? []) {
      if (!fromTenants.some((item) => item.campaign_id === campaign.campaign_id)) {
        fromTenants.push(campaign);
      }
    }
  }
  return fromTenants;
}

function MiniStageStrip({ campaign }: { campaign: CampaignSummary }) {
  const order = stageOrderFor(campaign);
  return (
    <div className="flex items-center gap-1 overflow-hidden">
      {order.map((stageId, index) => {
        const status = stageStatusOf(campaign, stageId);
        const meta = stageStatusMeta[status] ?? stageStatusMeta.pending;
        const label = stageMeta(stageId).code;
        return (
          <div key={stageId} className="flex items-center gap-1" title={`${stageId}：${meta.label}`}>
            <span
              className={cn(
                "inline-flex h-5 min-w-8 items-center justify-center rounded-md border px-1 text-[9px] font-bold",
                meta.border,
                meta.text,
                status === "pending" && "opacity-60",
              )}
            >
              {label}
            </span>
            {index < order.length - 1 && <span className="h-px w-1.5 bg-[#2a3647]" />}
          </div>
        );
      })}
    </div>
  );
}

function campaignStatusBadge(status?: string) {
  switch (status) {
    case "completed":
      return <Badge tone="ok">已完成</Badge>;
    case "waiting_gate":
      return <Badge tone="warn">等待審核</Badge>;
    case "halted":
      return <Badge tone="danger">已停止</Badge>;
    case "stale":
      return <Badge tone="danger">Stale</Badge>;
    case "interrupted":
      return <Badge tone="violet">已中斷</Badge>;
    case "revised":
      return <Badge tone="warn">待修訂</Badge>;
    case "in_progress":
      return <Badge tone="info">進行中</Badge>;
    default:
      return <Badge>{status ?? "未知"}</Badge>;
  }
}

function CampaignCard({
  campaign,
  run,
}: {
  campaign: CampaignSummary;
  run: RunInfo | null;
}) {
  const order = stageOrderFor(campaign);
  const approvedCount = order.filter((id) => stageStatusOf(campaign, id) === "approved").length;
  const waiting = campaign.waiting_stages ?? [];
  return (
    <Link
      to={`/campaigns/${encodeURIComponent(campaign.tenant_id)}/${encodeURIComponent(campaign.brand_id)}/${encodeURIComponent(campaign.campaign_id)}`}
      className="block no-underline transition-transform duration-150 hover:-translate-y-0.5"
    >
      <Card className="h-full border-[#222c3a] transition-colors hover:border-[#36506a]">
        <CardContent className="p-4">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="truncate text-sm font-bold text-slate-50">{campaign.campaign_id}</span>
                <Badge tone={campaign.mode === "pro" ? "info" : "violet"}>
                  {campaign.mode === "pro" ? "Pro" : "Lite"}
                </Badge>
                {campaignStatusBadge(campaign.status)}
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-[#7f8fa4]">
                <span>{campaign.brand_id}</span>
                <span>·</span>
                <span>{approvedCount}/{order.length} 關核准</span>
                {campaign.current_stage && (
                  <>
                    <span>·</span>
                    <span>目前：{stageMeta(campaign.current_stage).short}</span>
                  </>
                )}
              </div>
            </div>
            <span className="mt-1 text-[#60748b]">
              <IconArrowRight className="h-4 w-4" />
            </span>
          </div>

          {run && run.status === "running" && (
            <div className="mt-3 inline-flex items-center gap-1.5 rounded-full border border-[#2a5575] bg-[#102536] px-2.5 py-1 text-[10px] font-bold text-[#8bc9ff]">
              <span className="h-1.5 w-1.5 rounded-full bg-[#62b6ff] pulse-dot" />
              活躍 Run · {run.action ?? "run"} {run.stage_id ? `／${run.stage_id}` : ""}
            </div>
          )}

          <div className="mt-3">
            <MiniStageStrip campaign={campaign} />
          </div>

          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#718096]">
            <div className="flex flex-wrap items-center gap-1.5">
              {waiting.map((stageId) => (
                <span
                  key={stageId}
                  className="rounded-md border border-[#71551e] bg-[#2b210d] px-1.5 py-0.5 text-[10px] font-semibold text-[#f5c45e]"
                >
                  待審 {stageMeta(stageId).code}
                </span>
              ))}
              {waiting.length === 0 && <span>無等待關卡</span>}
            </div>
            <span className="inline-flex items-center gap-1">
              <IconClock className="h-3 w-3" />
              {formatDate(campaign.updated_at ?? campaign.created_at)}
            </span>
          </div>
        </CardContent>
      </Card>
    </Link>
  );
}

export function DashboardPage() {
  const [tenants, setTenants] = useState<TenantSummary[]>([]);
  const [campaigns, setCampaigns] = useState<CampaignSummary[]>([]);
  const [runs, setRuns] = useState<RunInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [tenantList, campaignList, runList] = await Promise.all([
        api.getTenants(),
        api.listCampaigns(),
        api.listRuns({ limit: 200 }),
      ]);
      setTenants(tenantList);
      setCampaigns(summarizeCampaigns(tenantList, campaignList));
      setRuns(runList);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => {
      void api
        .listRuns({ limit: 200 })
        .then(setRuns)
        .catch(() => {});
    }, 8000);
    return () => window.clearInterval(timer);
  }, [load]);

  const activeRuns = useMemo(() => runs.filter((run) => run.status === "running"), [runs]);
  const stats = useMemo(() => {
    const brandCount = tenants.reduce((sum, tenant) => sum + (tenant.brands?.length ?? 0), 0);
    const usage = tenants.reduce(
      (acc, tenant) => {
        acc.usd += Number(tenant.usage?.estimated_usd ?? 0);
        acc.input += Number(tenant.usage?.input_tokens ?? 0);
        acc.output += Number(tenant.usage?.output_tokens ?? 0);
        acc.media += Number(tenant.usage?.media_units ?? 0);
        return acc;
      },
      { usd: 0, input: 0, output: 0, media: 0 },
    );
    const activeCampaigns = campaigns.filter(
      (campaign) =>
        campaign.status !== "completed" ||
        activeRuns.some(
          (run) =>
            run.tenant_id === campaign.tenant_id &&
            run.brand_id === campaign.brand_id &&
            run.campaign_id === campaign.campaign_id,
        ),
    );
    return { brandCount, usage, activeCampaigns };
  }, [tenants, campaigns, activeRuns]);

  if (loading && tenants.length === 0) {
    return <LoadingState label="正在讀取租戶、Campaign 與執行紀錄…" />;
  }

  return (
    <div className="space-y-6">
      <section className="flex flex-col justify-between gap-4 rounded-3xl border border-[#223040] bg-[radial-gradient(900px_400px_at_0%_0%,rgba(69,230,180,0.12),transparent_55%),linear-gradient(135deg,#0c121b,#0a0f16)] p-6 sm:flex-row sm:items-center sm:p-7">
        <div>
          <div className="flex items-center gap-2 text-[11px] font-bold uppercase tracking-[0.22em] text-[#45e6b4]">
            <IconSpark className="h-3.5 w-3.5" />
            Marketing OS Control Center
          </div>
          <h1 className="mt-2 text-2xl font-extrabold tracking-tight text-slate-50 sm:text-3xl">
            多租戶營運總覽
          </h1>
          <p className="mt-2 max-w-2xl text-sm leading-relaxed text-[#93a1b4]">
            所有品牌 Campaign、核准關卡、執行中的 Run 與 usage ledger 花費，都從本機真實資料即時讀取。
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Button variant="secondary" onClick={() => void load()} loading={loading}>
            <IconRefresh className="h-4 w-4" /> 重新整理
          </Button>
          <Link
            to="/launch"
            className="inline-flex h-10 items-center justify-center gap-2 rounded-xl bg-[#45e6b4] px-4 text-sm font-bold text-[#04241b] no-underline shadow-[0_8px_24px_rgba(69,230,180,0.18)] transition-colors hover:bg-[#76f2cd]"
          >
            <IconPlay className="h-4 w-4" /> 啟動新項目
          </Link>
        </div>
      </section>

      {error && <ErrorState message={error} onRetry={() => void load()} />}

      <section className="grid grid-cols-2 gap-3 lg:grid-cols-5">
        {[
          { label: "租戶", value: formatNumber(tenants.length), hint: `${stats.brandCount} 個品牌` },
          {
            label: "Campaign",
            value: formatNumber(campaigns.length),
            hint: `${stats.activeCampaigns.length} 個進行中`,
          },
          {
            label: "活躍 Run",
            value: formatNumber(activeRuns.length),
            hint: activeRuns.length > 0 ? "SSE 即時追蹤中" : "目前無執行中的 Run",
          },
          {
            label: "累計花費",
            value: formatUsd(stats.usage.usd),
            hint: `input ${formatNumber(stats.usage.input)} / output ${formatNumber(stats.usage.output)}`,
          },
          {
            label: "Usage ledger",
            value: `${formatNumber(stats.usage.input + stats.usage.output)}`,
            hint: `tokens · media ${formatNumber(stats.usage.media)}`,
          },
        ].map((item) => (
          <Card key={item.label} className="p-4">
            <div className="text-[11px] font-semibold uppercase tracking-wider text-[#718096]">{item.label}</div>
            <div className="mt-1.5 text-2xl font-extrabold tracking-tight text-slate-50">{item.value}</div>
            <div className="mt-1 truncate text-[11px] text-[#7f8fa4]">{item.hint}</div>
          </Card>
        ))}
      </section>

      {tenants.length === 0 ? (
        <EmptyState
          title="尚未建立任何租戶"
          description="請先以 CLI 初始化租戶與品牌，之後即可在這裡啟動第一個 Campaign。"
          action={
            <Link to="/launch">
              <Button>
                <IconPlay className="h-4 w-4" /> 前往啟動精靈
              </Button>
            </Link>
          }
        />
      ) : (
        <div className="space-y-6">
          {tenants.map((tenant) => {
            const tenantCampaigns = campaigns
              .filter((campaign) => campaign.tenant_id === tenant.tenant_id)
              .sort((a, b) =>
                String(b.updated_at ?? b.created_at ?? "").localeCompare(
                  String(a.updated_at ?? a.created_at ?? ""),
                ),
              );
            const activeList = tenantCampaigns.filter(
              (campaign) =>
                campaign.status !== "completed" ||
                Boolean(campaignHasActiveRun(campaign, runs)),
            );
            const historyList = tenantCampaigns.filter(
              (campaign) =>
                campaign.status === "completed" && !campaignHasActiveRun(campaign, runs),
            );
            return (
              <Card key={tenant.tenant_id} className="overflow-hidden">
                <CardHeader className="border-b border-[#1a2432] bg-[#0b1017]/50">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <div className="flex flex-wrap items-center gap-2">
                        <CardTitle className="text-base">{tenant.name ?? tenant.tenant_id}</CardTitle>
                        <Badge tone="outline">{tenant.tenant_id}</Badge>
                        <Badge tone={tenant.loops_enabled ? "ok" : "neutral"}>
                          loops {tenant.loops_enabled ? "on" : "off"}
                        </Badge>
                        {tenant.compliance_level && (
                          <Badge tone="info">compliance {tenant.compliance_level}</Badge>
                        )}
                      </div>
                      <div className="mt-1 text-[11px] text-[#718096]">
                        credential_namespace：{tenant.credential_namespace ?? "—"}
                      </div>
                    </div>
                    <div className="min-w-[260px] rounded-xl border border-[#223040] bg-[#0a0f16] px-3 py-2.5 text-xs">
                      <div className="flex items-center gap-1.5 font-bold text-[#9fe9d8]">
                        <IconTerminal className="h-3.5 w-3.5" /> usage_ledger 花費摘要
                      </div>
                      {tenant.usage ? (
                        <>
                          <div className="mt-1.5 flex items-baseline gap-2">
                            <span className="text-lg font-extrabold text-slate-50">
                              {formatUsd(tenant.usage.estimated_usd)}
                            </span>
                            <span className="text-[11px] text-[#7f8fa4]">
                              input {formatNumber(tenant.usage.input_tokens)} · output{" "}
                              {formatNumber(tenant.usage.output_tokens)}
                            </span>
                          </div>
                          <div className="mt-0.5 text-[11px] text-[#718096]">
                            cached {formatNumber(tenant.usage.cached_tokens ?? 0)} · media{" "}
                            {formatNumber(tenant.usage.media_units)}
                            {tenant.usage.entries_count
                              ? ` · ${formatNumber(tenant.usage.entries_count)} 筆`
                              : ""}
                          </div>
                        </>
                      ) : (
                        <div className="mt-1.5 text-[11px] text-[#718096]">
                          尚無 catalog.db / usage 資料
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="mt-4 flex flex-wrap gap-2">
                    {(tenant.brands ?? []).map((brand) => (
                      <div
                        key={brand.brand_id}
                        className="inline-flex items-center gap-2 rounded-xl border border-[#243143] bg-[#0f1620] px-3 py-2 text-xs"
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-[#45e6b4]" />
                        <span className="font-semibold text-slate-200">
                          {brand.display_name ?? brand.name}
                        </span>
                        <span className="text-[#65758a]">{brand.brand_id}</span>
                        {brand.domain && <span className="text-[#65758a]">· {brand.domain}</span>}
                        <span className="rounded-full bg-[#16202e] px-1.5 py-0.5 text-[10px] text-[#8d9aad]">
                          {brand.product_count ?? 0} 產品
                        </span>
                      </div>
                    ))}
                    {(tenant.brands ?? []).length === 0 && (
                      <span className="text-xs text-[#718096]">此租戶尚未建立品牌。</span>
                    )}
                  </div>
                </CardHeader>

                <CardContent className="space-y-5 pt-5">
                  <div>
                    <div className="mb-2.5 flex items-center gap-2 text-xs font-bold text-slate-300">
                      <span className="h-1.5 w-1.5 rounded-full bg-[#f5c45e]" />
                      進行中 Campaign（{activeList.length}）
                    </div>
                    {activeList.length === 0 ? (
                      <div className="rounded-xl border border-dashed border-[#243143] px-4 py-5 text-xs text-[#718096]">
                        目前沒有進行中的 Campaign。
                      </div>
                    ) : (
                      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
                        {activeList.map((campaign) => (
                          <CampaignCard
                            key={campaign.campaign_id}
                            campaign={campaign}
                            run={campaignHasActiveRun(campaign, runs)}
                          />
                        ))}
                      </div>
                    )}
                  </div>

                  <div>
                    <div className="mb-2.5 flex items-center gap-2 text-xs font-bold text-slate-300">
                      <span className="h-1.5 w-1.5 rounded-full bg-[#45e6b4]" />
                      歷史 Campaign（{historyList.length}）
                    </div>
                    {historyList.length === 0 ? (
                      <div className="rounded-xl border border-dashed border-[#243143] px-4 py-5 text-xs text-[#718096]">
                        尚無已完成的歷史 Campaign。
                      </div>
                    ) : (
                      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
                        {historyList.map((campaign) => (
                          <CampaignCard
                            key={campaign.campaign_id}
                            campaign={campaign}
                            run={campaignHasActiveRun(campaign, runs)}
                          />
                        ))}
                      </div>
                    )}
                  </div>
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}

      {activeRuns.length > 0 && (
        <section>
          <div className="mb-2.5 flex items-center gap-2 text-xs font-bold text-[#8bc9ff]">
            <span className="h-1.5 w-1.5 rounded-full bg-[#62b6ff] pulse-dot" />
            活躍 Run（{activeRuns.length}）
          </div>
          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
            {activeRuns.map((run) => (
              <Card key={run.run_id} className="border-[#244560] bg-[#0b1620] p-4">
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="truncate text-xs font-bold text-slate-100">{run.run_id}</div>
                    <div className="mt-0.5 text-[11px] text-[#7f8fa4]">
                      {run.tenant_id}/{run.brand_id}/{run.campaign_id}
                    </div>
                  </div>
                  <Badge tone="info">{runStatusLabel(run.status)}</Badge>
                </div>
                <div className="mt-2 flex items-center justify-between text-[11px] text-[#7f8fa4]">
                  <span>
                    {run.action ?? "run"}
                    {run.stage_id ? ` · ${run.stage_id}` : ""}
                  </span>
                  <Link
                    to={`/campaigns/${encodeURIComponent(run.tenant_id ?? "")}/${encodeURIComponent(run.brand_id ?? "")}/${encodeURIComponent(run.campaign_id ?? "")}`}
                    className="inline-flex items-center gap-1 font-semibold text-[#8bc9ff] no-underline hover:text-[#b7ddff]"
                  >
                    前往工作台 <IconArrowRight className="h-3 w-3" />
                  </Link>
                </div>
              </Card>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

export default DashboardPage;

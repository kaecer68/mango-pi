import { useCallback, useEffect, useMemo, useState } from "react";
import type { EvolutionProposal, RoleMetricsEntry } from "../../../shared/types";
import { api } from "./api";
import { useWorkspace } from "./WorkspaceContext";
import { useRouter } from "./router";
import { MangoMark } from "./MangoMark";
import { roleKind, roleLabel, roleStageNumber } from "./roleMeta";
import { formatUsd } from "./stageMeta";
import { ICheck, IAlert } from "./icons3";

const STAGE_NAMES: Record<string, string> = {
  S0_CATALOG: "網站盤點與產品分類",
  S1A_PM_MACRO: "市場方向與戰場邊界",
  S1B_PM_PRODUCT: "產品價值與賣法定義",
  S2_STRATEGY: "導流、說服架構與分發藍圖",
  S3_COPY: "依載體定稿文案與腳本",
  S4_CREATIVE: "視覺構想與 Art Brief",
  S5_PRODUCTION: "渲染與視覺品檢",
  S6_VAULT: "授權總檢與草稿推送",
};

function friendlyStageName(stageId: string): string {
  return STAGE_NAMES[stageId] ?? "待處理關卡";
}

export function HomePage() {
  const { navigate } = useRouter();
  const {
    tenants,
    selectedTenantId,
    selectedBrandId,
    selectedCampaign,
    campaigns,
    selectedRole,
    selectedRoleRef,
    setSelectedRoleRef,
    setHarnessRoleIntent,
    setSelectedStageId,
    dataVersion,
    refreshAll,
  } = useWorkspace();
  useEffect(() => {
    setHarnessRoleIntent(selectedRoleRef);
  }, [selectedRoleRef, setHarnessRoleIntent]);

  const [evolutions, setEvolutions] = useState<EvolutionProposal[]>([]);
  const [evoLoading, setEvoLoading] = useState(false);
  const [evoError, setEvoError] = useState<string | null>(null);
  const [adoptingId, setAdoptingId] = useState<string | null>(null);
  const [metric, setMetric] = useState<RoleMetricsEntry | null>(null);
  const [metricError, setMetricError] = useState<string | null>(null);

  useEffect(() => {
    if (!selectedTenantId) {
      setEvolutions([]);
      return;
    }
    let cancelled = false;
    setEvoLoading(true);
    setEvoError(null);
    api
      .getEvolutions(selectedTenantId)
      .then((res) => {
        if (!cancelled) setEvolutions(res.evolutions ?? []);
      })
      .catch((caught) => {
        if (!cancelled) setEvoError(caught instanceof Error ? caught.message : String(caught));
      })
      .finally(() => {
        if (!cancelled) setEvoLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedTenantId, dataVersion]);

  useEffect(() => {
    if (!selectedRole || !selectedTenantId) {
      setMetric(null);
      setMetricError(null);
      return;
    }
    let cancelled = false;
    api
      .getRoleMetrics(selectedTenantId)
      .then((res) => {
        if (cancelled) return;
        const key = selectedRole.ref ?? selectedRole.id;
        setMetric(res.roles?.[key] ?? res.entries?.find((e) => e.role_id === key) ?? null);
        setMetricError(null);
      })
      .catch((caught) => {
        if (!cancelled) setMetricError(caught instanceof Error ? caught.message : String(caught));
      });
    return () => {
      cancelled = true;
    };
  }, [selectedRole, selectedTenantId, dataVersion]);

  const pendingStages = useMemo(() => {
    if (!selectedCampaign?.stages) return [];
    return Object.entries(selectedCampaign.stages)
      .filter(([, st]) => ["waiting_gate", "revised", "stale"].includes(st.status))
      .map(([stageId, st]) => ({ stageId, status: st.status }));
  }, [selectedCampaign]);

  const pendingEvolutions = evolutions.filter((e) => e.status !== "adopted");
  const tenant = tenants.find((t) => t.tenant_id === selectedTenantId);
  const totalCost = tenants.reduce((sum, t) => sum + Number(t.usage?.estimated_usd ?? 0), 0);
  const activeProjects = campaigns.filter((c) => c.status !== "completed").length;

  const adopt = async (proposal: EvolutionProposal) => {
    if (!selectedTenantId || adoptingId) return;
    setAdoptingId(proposal.id);
    setEvoError(null);
    try {
      const res = await api.adoptEvolution(selectedTenantId, proposal.id);
      setEvolutions((list) =>
        list.map((item) =>
          item.id === proposal.id
            ? { ...item, ...res.evolution, status: "adopted" }
            : item,
        ),
      );
      await refreshAll();
    } catch (caught) {
      setEvoError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setAdoptingId(null);
    }
  };

  if (selectedRole) {
    const kind = roleKind(selectedRole);
    return (
      <div className="stack">
        <div className="page-bar">
          <div className="row" style={{ gap: 10 }}>
            <span className={`bot-avatar ${kind}`} style={{ width: 38, height: 38 }}>
              {roleLabel(selectedRole).slice(0, 1)}
            </span>
            <div>
              <h1>{roleLabel(selectedRole)}・績效與任務</h1>
              <div className="sub">{selectedRole.description || "角色績效與待辦"}</div>
            </div>
          </div>
          <div className="row">
            <button type="button" className="btn btn-sm" onClick={() => navigate("/team")}>
              設定身分與技能
            </button>
            <button type="button" className="btn btn-grad btn-sm" onClick={() => setSelectedRoleRef(null)}>
              返回總覽
            </button>
          </div>
        </div>
        {metricError && <div className="banner banner-red"><span>{metricError}</span></div>}
        <div className="grid-4">
          <div className="kpi">
            <span className="kpi-label">當前待辦</span>
            <span className="kpi-val">{metric?.active_count ?? 0}</span>
            <span className="kpi-sub">主場關卡 {roleStageNumber(selectedRole)}</span>
          </div>
          <div className="kpi">
            <span className="kpi-label">{kind === "review" ? "攔截率" : "一次通過率"}</span>
            <span className="kpi-val" style={{ color: kind === "exec" ? "var(--green)" : "var(--review)" }}>
              {Math.round(((kind === "review" ? metric?.intercept_rate : metric?.pass_rate) ?? 0) * 100)}%
            </span>
            <span className="kpi-sub">累計 {metric?.total_count ?? 0} 件</span>
          </div>
          <div className="kpi">
            <span className="kpi-label">累計花費</span>
            <span className="kpi-val">{formatUsd(metric?.total_cost_usd ?? 0)}</span>
            <span className="kpi-sub">平均 {formatUsd(metric?.avg_cost_usd ?? 0)}</span>
          </div>
          <div className="kpi">
            <span className="kpi-label">已掛載技能</span>
            <span className="kpi-val">{selectedRole.skills?.length ?? 0}</span>
            <span className="kpi-sub">{selectedRole.default_model_alias || "balanced"}</span>
          </div>
        </div>
        <div className="grid-2">
          <div className="card stack">
            <h2>關聯關卡</h2>
            <div className="check-row">
              <div className="row">
                <span className={`pill ${kind === "exec" ? "pill-exec" : "pill-review"}`}>
                  {kind === "exec" ? "負責" : "審查"}
                </span>
                <strong>
                  {roleStageNumber(selectedRole)}・
                  {friendlyStageName(selectedRole.stage || "")}
                </strong>
              </div>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  setSelectedStageId(selectedRole.stage || "S3_COPY");
                  navigate("/verify");
                }}
              >
                開啟 →
              </button>
            </div>
            {selectedRole.role_meta?.handoff && (
              <div className="ammo-box">
                <strong>必須交接物</strong>
                {(selectedRole.role_meta.handoff as string[] | undefined)?.join("、")}
              </div>
            )}
          </div>
          <div className="card stack">
            <h2>常見退回／攔截原因 Top 3</h2>
            {(metric?.top_rejection_reasons ?? []).length === 0 ? (
              <div className="sub">尚無退回紀錄，維持穩定表現。</div>
            ) : (
              metric?.top_rejection_reasons.map((item) => {
                const pct = metric.total_count
                  ? Math.round((item.count / Math.max(1, metric.total_count)) * 100)
                  : 0;
                return (
                  <div className="stack" style={{ gap: 4 }} key={item.reason}>
                    <div className="between" style={{ fontSize: 13.5 }}>
                      <span>{item.reason}</span>
                      <span className="tiny">{item.count} 次</span>
                    </div>
                    <div className="bar-track">
                      <div
                        className="bar-fill"
                        style={{
                          width: `${Math.max(8, pct)}%`,
                          background: kind === "exec" ? "var(--exec)" : "var(--review)",
                        }}
                      />
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      </div>
    );
  }

  const firstPending = pendingStages[0];
  return (
    <div className="stack">
      <div className="home-hero">
        <MangoMark size={58} />
        <h1>MANGO-PI</h1>
        <p className="home-tagline">Marketing Agent Network for Growth &amp; Operations</p>
        <div className="row" style={{ justifyContent: "center", marginTop: 5 }}>
          <button type="button" className="btn btn-grad btn-lg" onClick={() => navigate("/target")}>
            ＋ 建立標的／開始新專案
          </button>
          {firstPending && (
            <button
              type="button"
              className="btn btn-amber btn-lg"
              onClick={() => {
                setSelectedStageId(firstPending.stageId);
                navigate("/verify");
              }}
            >
              處理最急待審缺口 →
            </button>
          )}
          <button
            type="button"
            className="btn btn-lg"
            onClick={() => {
              setSelectedStageId("S7");
              navigate("/verify");
            }}
          >
            查看漏斗歸因診斷 →
          </button>
        </div>
      </div>

      <div className="grid-4">
        <button type="button" className="kpi" onClick={() => navigate("/target")}>
          <span className="kpi-label">進行中專案</span>
          <span className="kpi-val">{activeProjects}</span>
          <span className="kpi-sub">{selectedCampaign?.name || selectedCampaign?.campaign_id || "尚未建立專案"}</span>
        </button>
        <button
          type="button"
          className="kpi"
          onClick={() => {
            if (firstPending) setSelectedStageId(firstPending.stageId);
            navigate("/verify");
          }}
        >
          <span className="kpi-label">待拍板關卡</span>
          <span className="kpi-val" style={{ color: pendingStages.length ? "var(--amber)" : "var(--green)" }}>
            {pendingStages.length}
          </span>
          <span className="kpi-sub">
            {firstPending ? `最急：${friendlyStageName(firstPending.stageId)}` : "全部已通過"}
          </span>
        </button>
        <div className="kpi" style={{ cursor: "pointer" }} onClick={() => document.getElementById("evoCard")?.scrollIntoView({ behavior: "smooth" })}>
          <span className="kpi-label">待採納進化提案</span>
          <span className="kpi-val" style={{ color: "var(--purple)" }}>{pendingEvolutions.length}</span>
          <span className="kpi-sub">規則・技能・策略</span>
        </div>
        <button type="button" className="kpi" onClick={() => navigate("/setup")}>
          <span className="kpi-label">本月模型花費</span>
          <span className="kpi-val">{formatUsd(totalCost)}</span>
          <span className="kpi-sub">{tenant?.name || selectedTenantId || "尚未載入租戶"}</span>
        </button>
      </div>

      <div className="grid-2">
        <div className="card stack">
          <div className="between">
            <h2>待你拍板與退件通知</h2>
            <span className="pill pill-amber">{pendingStages.length}</span>
          </div>
          {pendingStages.length === 0 ? (
            <div className="banner banner-green">
              <span>目前沒有卡關項目。</span>
            </div>
          ) : (
            pendingStages.map((item) => (
              <div
                className="between"
                key={item.stageId}
                style={{
                  padding: "10px 12px",
                  background: "var(--amber-bg)",
                  border: "1px solid var(--amber-border)",
                  borderRadius: 10,
                }}
              >
                <div>
                  <strong>{friendlyStageName(item.stageId)}</strong>
                  <div className="tiny">狀態：{item.status === "waiting_gate" ? "待你審核" : item.status === "revised" ? "待修訂" : "受影響需重檢"}</div>
                </div>
                <button
                  type="button"
                  className="btn btn-amber btn-sm"
                  onClick={() => {
                    setSelectedStageId(item.stageId);
                    navigate("/verify");
                  }}
                >
                  處理 →
                </button>
              </div>
            ))
          )}
        </div>

        <div className="card stack" id="evoCard">
          <div className="between">
            <h2>持續進化提案（三層飛輪）</h2>
            <span className="pill pill-purple">{pendingEvolutions.length} 待採納</span>
          </div>
          {evoError && <div className="banner banner-red"><span>{evoError}</span></div>}
          {evoLoading && evolutions.length === 0 && <div className="sub">正在讀取進化提案…</div>}
          {evolutions.map((ev) => {
            const applied = ev.status === "adopted";
            const layerLabel =
              ev.layer === "rule" ? "規則進化" : ev.layer === "skill" ? "技能進化" : ev.layer === "strategy_weight" ? "策略權重進化" : ev.layer;
            return (
              <div className="card-evolution between" style={{ padding: "10px 12px" }} key={ev.id}>
                <div style={{ flex: 1, minWidth: 180 }}>
                  <span className="pill pill-purple" style={{ marginBottom: 4 }}>{layerLabel}</span>
                  <div style={{ fontSize: 13.5, fontWeight: 700 }}>{ev.title || ev.id}</div>
                  <div className="tiny">{ev.description || ""}</div>
                </div>
                <button
                  type="button"
                  className={`btn btn-sm ${applied ? "btn-green" : "btn-purple"}`}
                  disabled={applied || adoptingId === ev.id}
                  onClick={() => void adopt(ev)}
                >
                  {applied ? "✓ 已進化" : adoptingId === ev.id ? "採納中…" : "✓ 採納進化"}
                </button>
              </div>
            );
          })}
          {!evoLoading && evolutions.length === 0 && !evoError && (
            <div className="sub">目前沒有進化提案。</div>
          )}
        </div>
      </div>
      {selectedBrandId && (
        <div className="tiny">
          目前客戶：{tenant?.name || selectedTenantId} ｜ 目前專案：{selectedCampaign?.name || selectedCampaign?.campaign_id || "尚未選取"} ｜ 選取左側角色可查看個人績效。
        </div>
      )}
    </div>
  );
}

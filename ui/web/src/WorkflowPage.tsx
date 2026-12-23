import { useEffect, useMemo, useState } from "react";
import type { WorkflowsResponse } from "../../../shared/types";
import { api } from "./api";
import { useWorkspace } from "./WorkspaceContext";
import { useRouter } from "./router";
import { roleKind, roleLabel, roleStageId } from "./roleMeta";
import { formatDate } from "./stageMeta";

const PRESETS = [
  { id: "full", label: "完整", note: "完整走完商業轉譯 → 發行 → 漏斗歸因閉環。", stages: null as string[] | null },
  { id: "lite", label: "快閃", note: "繼承已定案 S1/S2 基準，精簡執行後段關卡。", stages: ["S2_STRATEGY", "S3_COPY", "S4_CREATIVE", "S5_PRODUCTION", "S6_VAULT"] },
  { id: "adhoc", label: "單點文案", note: "鎖定上游彈藥快照，快速產出單批文案並推送草稿。", stages: ["S3_COPY", "S6_VAULT"] },
  { id: "visual", label: "純視覺補圖", note: "直接引用既有核准文案出圖與授權入庫。", stages: ["S4_CREATIVE", "S5_PRODUCTION", "S6_VAULT"] },
  { id: "video", label: "影音專案", note: "啟用影音執行鏈（V1 腳本＋V2 分鏡關鍵幀）。", stages: ["S2_STRATEGY", "S3_COPY", "S4_CREATIVE", "S5_PRODUCTION", "S6_VAULT"] },
];

export function WorkflowPage() {
  const { navigate } = useRouter();
  const {
    selectedTenantId,
    selectedCampaign,
    selectedRoleRef,
    selectedStageId,
    roles,
    setSelectedStageId,
    setSelectedRoleRef,
    dataVersion,
  } = useWorkspace();
  const [data, setData] = useState<WorkflowsResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<"pipeline" | "loops">("pipeline");
  const [preset, setPreset] = useState("full");
  const [workflowId, setWorkflowId] = useState("");

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    api
      .getWorkflows(selectedTenantId || undefined)
      .then((res) => {
        if (cancelled) return;
        setData(res);
        if (!workflowId && res.workflows?.length) {
          const full = res.workflows.find((w) => w.id === "full-launch") ?? res.workflows[0];
          setWorkflowId(full?.id ?? "");
        }
      })
      .catch((caught) => {
        if (!cancelled) setError(caught instanceof Error ? caught.message : String(caught));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedTenantId, dataVersion]);

  const workflows = data?.workflows ?? [];
  const activeWorkflow = workflows.find((w) => w.id === workflowId) ?? workflows[0] ?? null;
  const currentPreset = PRESETS.find((p) => p.id === preset) ?? PRESETS[0]!;

  const roleByRef = useMemo(() => {
    const map = new Map<string, (typeof roles)[number]>();
    for (const r of roles) {
      if (r.ref) map.set(r.ref, r);
      if (r.id) map.set(r.id, r);
    }
    return map;
  }, [roles]);

  const stages = useMemo(() => {
    if (!activeWorkflow) return [];
    if (!currentPreset.stages) return activeWorkflow.stages;
    const filtered = activeWorkflow.stages.filter((s) => currentPreset.stages!.includes(s.id));
    return filtered.length > 0 ? filtered : activeWorkflow.stages;
  }, [activeWorkflow, currentPreset]);

  const stageCountForPreset = (preset: (typeof PRESETS)[number]): number => {
    const workflow =
      preset.id === "full"
        ? workflows.find((w) => w.id === "full-launch") ?? activeWorkflow
        : preset.id === "lite"
          ? workflows.find((w) => w.id === "quick-campaign") ?? activeWorkflow
          : activeWorkflow;
    if (!workflow) return 0;
    if (!preset.stages) return workflow.stages.length;
    const filtered = workflow.stages.filter((s) => preset.stages!.includes(s.id));
    return filtered.length > 0 ? filtered.length : workflow.stages.length;
  };

  const roleHighlight = (roleRef: string | null | undefined): "exec" | "review" | null => {
    if (!roleRef) return null;
    if (!selectedRoleRef) return null;
    if (selectedRoleRef === roleRef) return roleKind(roleByRef.get(roleRef) ?? null);
    return null;
  };

  const selectNode = (stage: { id: string; role: string; checker_role?: string | null }) => {
    setSelectedStageId(stage.id);
    if (selectedRoleRef && (selectedRoleRef === stage.role || selectedRoleRef === stage.checker_role)) return;
    if (stage.role && roleByRef.has(stage.role)) {
      setSelectedRoleRef(stage.role);
    } else if (stage.checker_role && roleByRef.has(stage.checker_role)) {
      setSelectedRoleRef(stage.checker_role);
    }
  };

  const presetAction = (id: string) => {
    setPreset(id);
    if (id === "lite" && workflows.some((w) => w.id === "quick-campaign")) {
      setWorkflowId("quick-campaign");
    } else if (id === "full" && workflows.some((w) => w.id === "full-launch")) {
      setWorkflowId("full-launch");
    }
  };

  return (
    <div className="stack">
      <div className="page-bar">
        <h1>Workflow（商業價值轉譯 {stages.length} 關）</h1>
        <div className="row">
          <button type="button" className="btn btn-grad btn-sm" onClick={() => navigate("/verify")}>
            前往執行與驗收 →
          </button>
        </div>
      </div>

      <div className="tabs">
        <button type="button" className={`tab-btn ${tab === "pipeline" ? "active" : ""}`} onClick={() => setTab("pipeline")}>
          接棒流程
        </button>
        <button type="button" className={`tab-btn ${tab === "loops" ? "active" : ""}`} onClick={() => setTab("loops")}>
          例行排程（{data?.loops?.length ?? 0}）
        </button>
      </div>

      {error && <div className="banner banner-red"><span>{error}</span></div>}
      {loading && !data && <div className="card sub">正在載入流程定義…</div>}

      {tab === "pipeline" ? (
        <>
          <div className="preset-strip">
            {PRESETS.map((item) => (
              <button
                type="button"
                key={item.id}
                className={`preset-btn ${preset === item.id ? "active" : ""}`}
                onClick={() => presetAction(item.id)}
              >
                {item.label} {stageCountForPreset(item)} 關
              </button>
            ))}
          </div>
          <div className="banner banner-exec" style={{ marginBottom: 11 }}>
            <span>
              <strong>{currentPreset.label}：</strong>
              {currentPreset.note}
            </span>
            {workflows.length > 1 && (
              <select
                value={activeWorkflow?.id ?? ""}
                onChange={(e) => setWorkflowId(e.target.value)}
                style={{ width: "auto", maxWidth: 220, padding: "4px 8px", fontSize: 12.5 }}
                aria-label="選擇流程"
              >
                {workflows.map((w) => (
                  <option key={w.id} value={w.id}>{w.name || w.id}</option>
                ))}
              </select>
            )}
          </div>

          <div className="wf-grid">
            {stages.map((stage) => {
              const maker = roleByRef.get(stage.role);
              const checker = stage.checker_role ? roleByRef.get(stage.checker_role) : null;
              const isSelected = selectedStageId === stage.id;
              const hlExec = roleHighlight(stage.role) === "exec" || (selectedRoleRef && selectedRoleRef === stage.role);
              const hlReview = Boolean(checker && selectedRoleRef === stage.checker_role);
              const campaignStatus = selectedCampaign?.stages?.[stage.id]?.status;
              const statusText =
                campaignStatus === "approved"
                  ? "✓"
                  : campaignStatus === "waiting_gate" || campaignStatus === "revised"
                    ? "!"
                    : campaignStatus
                      ? "○"
                      : "·";
              return (
                <button
                  type="button"
                  key={stage.id}
                  className={`wf-node ${isSelected ? "selected" : ""} ${hlExec ? "hl-exec" : ""} ${hlReview ? "hl-review" : ""}`}
                  data-node-id={stage.id}
                  onClick={() => selectNode(stage)}
                  style={{ textAlign: "left" }}
                >
                  <div className="between" style={{ width: "100%" }}>
                    <span className="pill">{stage.id}</span>
                    <span className={`pill ${campaignStatus === "approved" ? "pill-green" : campaignStatus === "waiting_gate" || campaignStatus === "revised" ? "pill-amber" : ""}`}>
                      {statusText}
                    </span>
                  </div>
                  <h3>{stage.name || stage.id}</h3>
                  <div className="tiny">交接：{stage.provides || stage.artifact || "依契約"}</div>
                  <div className="chip-wrap" style={{ marginTop: "auto" }}>
                    <span className="chip exec">{maker ? roleLabel(maker) : stage.role}</span>
                    {checker && <span className="chip review">{roleLabel(checker)}</span>}
                    {stage.model_alias && <span className="chip">{stage.model_alias}</span>}
                  </div>
                </button>
              );
            })}
            {stages.length === 0 && !loading && (
              <div className="card sub">目前找不到流程節點。</div>
            )}
          </div>

          {activeWorkflow && (
            <div className="card stack" style={{ marginTop: 12 }}>
              <div className="between">
                <h3>{activeWorkflow.name || activeWorkflow.id}</h3>
                <span className="pill">{activeWorkflow.mode ?? "pipeline"}</span>
              </div>
              <div className="sub">{activeWorkflow.description || "依上方節點由左至右接棒執行。"}</div>
              {data?.tasks && data.tasks.length > 0 && (
                <div className="stack-sm">
                  <div className="block-tag">單點任務</div>
                  <div className="row">
                    {data.tasks.map((task) => (
                      <span className="chip" key={task.id}>
                        {task.name || task.id}・{roleLabel(roleByRef.get(task.role)) || task.role}
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          <div className="stage-footer-nav">
            <button type="button" className="btn btn-sm" onClick={() => navigate("/target")}>← 返回 Target</button>
            <button type="button" className="btn btn-grad" onClick={() => navigate("/verify")}>
              確認並前往執行與驗收 →
            </button>
          </div>
        </>
      ) : (
        <div className="stack">
          {(data?.loops ?? []).map((loop) => (
            <div className="card card-sm between" key={loop.id}>
              <div>
                <strong>{loop.name || loop.id}</strong>
                <div className="sub">
                  {String(loop.purpose ?? loop.description ?? "例行巡檢流程")}
                </div>
                <div className="tiny">
                  節奏：{loop.check_cadence || "依排程"} ｜ 觸發：{loop.acts_when || "依條件"} ｜ 處理：{loop.handler || loop.probe || "既有流程"}
                </div>
              </div>
              <span className="pill pill-green">已定義</span>
            </div>
          ))}
          {(data?.loops ?? []).length === 0 && <div className="card sub">目前沒有例行排程定義。</div>}
          <div className="stage-footer-nav">
            <button type="button" className="btn btn-sm" onClick={() => navigate("/target")}>← 返回 Target</button>
            <button type="button" className="btn btn-grad" onClick={() => navigate("/verify")}>
              確認並前往執行與驗收 →
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

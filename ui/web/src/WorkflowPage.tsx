import { useEffect, useMemo, useState } from "react";
import type {
  AntiFatigueResponse,
  EditorialPlanDto,
  EditorialPlanResponse,
  NewsjackEvaluateResponse,
  WorkflowsResponse,
  HarnessAssemblySnapshot,
} from "../../../shared/types";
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

const DAY_LABELS: Record<string, string> = {
  mon: "週一",
  tue: "週二",
  wed: "週三",
  thu: "週四",
  fri: "週五",
  sat: "週六",
  sun: "週日",
};

const TIER_LABELS: Record<string, string> = {
  hero: "Hero 大檔期",
  hub: "Hub 固定欄目",
  hygiene: "Hygiene 長青痛點",
};

const LENS_LABELS: Record<string, string> = {
  contrarian: "反直覺觀點",
  practitioner: "實戰一步解法",
  futurist: "趨勢預判",
  empathy: "人性共情故事",
  simplifier: "極簡圖解",
};

const TRIGGER_LABELS: Record<string, string> = {
  evergreen_scene: "長青場景",
  newsjack: "時事借勢",
  audience_qa: "受眾提問",
  product_launch: "新品推廣",
};

const CARRIER_LABELS: Record<string, string> = {
  social_post: "社群短貼文",
  comic_4panel: "四格漫畫兼分鏡",
  poster_copy: "海報字案",
  short_video_script: "短影音口播",
  carousel_script: "輪播腳本",
};

const SELLING_AXIS_LABELS: Record<string, string> = {
  product_feature: "產品功能",
  use_case: "應用場景",
  pain_anxiety: "痛點代價",
  ideology: "品牌理念",
};

function carriersToText(carriers: string[]): string {
  return carriers.map((carrier) => CARRIER_LABELS[carrier] ?? carrier).join("、");
}

function textToCarriers(text: string): string[] {
  return splitList(text).map((label) => {
    const match = Object.entries(CARRIER_LABELS).find(([, value]) => value === label);
    return match?.[0] ?? label;
  });
}

const NEWSJACK_STATUS_LABELS: Record<string, string> = {
  approved_brief: "通過，可產借勢母本草稿",
  rejected_crisis: "危機／悲劇禁蹭攔截",
  rejected_low_relevance: "低相關攔截",
  rejected_cooldown: "冷卻去重攔截",
};

const NEWSJACK_STATUS_CLASS: Record<string, string> = {
  approved_brief: "pill-green",
  rejected_crisis: "pill-red",
  rejected_low_relevance: "pill-amber",
  rejected_cooldown: "pill-amber",
};

function clonePlan(plan: EditorialPlanDto): EditorialPlanDto {
  return JSON.parse(JSON.stringify(plan)) as EditorialPlanDto;
}

function splitList(text: string): string[] {
  return text
    .split(/[,，、\n]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

export function WorkflowPage() {
  const { navigate } = useRouter();
  const {
    selectedTenantId,
    selectedBrandId,
    selectedCampaign,
    selectedRoleRef,
    selectedStageId,
    roles,
    setSelectedStageId,
    setSelectedRoleRef,
    setHarnessWorkflowIntent,
    dataVersion,
  } = useWorkspace();
  const [data, setData] = useState<WorkflowsResponse | null>(null);
  const [harnessInfo, setHarnessInfo] = useState<HarnessAssemblySnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<"pipeline" | "loops">("pipeline");
  const [preset, setPreset] = useState("full");
  const [workflowId, setWorkflowId] = useState("");

  useEffect(() => {
    setHarnessWorkflowIntent(workflowId || null, selectedStageId || null);
  }, [workflowId, selectedStageId, setHarnessWorkflowIntent]);
  const [planResp, setPlanResp] = useState<EditorialPlanResponse | null>(null);
  const [planDraft, setPlanDraft] = useState<EditorialPlanDto | null>(null);
  const [planLoading, setPlanLoading] = useState(false);
  const [planSaving, setPlanSaving] = useState(false);
  const [planNotice, setPlanNotice] = useState<string | null>(null);
  const [planError, setPlanError] = useState<string | null>(null);
  const [anti, setAnti] = useState<AntiFatigueResponse | null>(null);
  const [antiError, setAntiError] = useState<string | null>(null);
  const [newsjackTitle, setNewsjackTitle] = useState("");
  const [newsjackSummary, setNewsjackSummary] = useState("");
  const [newsjackBusy, setNewsjackBusy] = useState(false);
  const [newsjackError, setNewsjackError] = useState<string | null>(null);
  const [newsjackResult, setNewsjackResult] = useState<NewsjackEvaluateResponse | null>(null);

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

  useEffect(() => {
    if (!selectedTenantId) {
      setHarnessInfo(null);
      return;
    }
    let cancelled = false;
    api
      .getHarnessAssembly(selectedTenantId, selectedBrandId || undefined)
      .then((res) => {
        if (!cancelled) setHarnessInfo(res);
      })
      .catch(() => {
        if (!cancelled) setHarnessInfo(null);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedTenantId, selectedBrandId, dataVersion]);

  useEffect(() => {
    if (tab !== "loops" || !selectedTenantId || !selectedBrandId) return;
    let cancelled = false;
    setPlanLoading(true);
    setPlanError(null);
    setAntiError(null);
    api
      .getEditorialPlan(selectedTenantId, selectedBrandId)
      .then((res) => {
        if (cancelled) return;
        setPlanResp(res);
        setPlanDraft(clonePlan(res.plan));
      })
      .catch((caught) => {
        if (!cancelled) setPlanError(caught instanceof Error ? caught.message : String(caught));
      })
      .finally(() => {
        if (!cancelled) setPlanLoading(false);
      });
    api
      .getAntiFatigue(selectedTenantId, selectedBrandId)
      .then((res) => {
        if (!cancelled) setAnti(res);
      })
      .catch((caught) => {
        if (!cancelled) setAntiError(caught instanceof Error ? caught.message : String(caught));
      });
    return () => {
      cancelled = true;
    };
  }, [tab, selectedTenantId, selectedBrandId, dataVersion]);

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

  const reloadAnti = async (): Promise<void> => {
    if (!selectedTenantId || !selectedBrandId) return;
    try {
      const res = await api.getAntiFatigue(selectedTenantId, selectedBrandId);
      setAnti(res);
      setAntiError(null);
    } catch (caught) {
      setAntiError(caught instanceof Error ? caught.message : String(caught));
    }
  };

  const savePlan = async (): Promise<void> => {
    if (!selectedTenantId || !selectedBrandId || !planDraft || planSaving) return;
    setPlanSaving(true);
    setPlanError(null);
    setPlanNotice(null);
    try {
      const res = await api.saveEditorialPlan(
        selectedTenantId,
        selectedBrandId,
        planDraft,
        planResp?.sha256,
      );
      setPlanResp(res);
      setPlanDraft(clonePlan(res.plan));
      setPlanNotice("已儲存品牌編輯日曆（註解保留、樂觀鎖通過）");
      await reloadAnti();
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught);
      if (message.includes("409") || message.includes("已被其他操作修改") || message.includes("sha256")) {
        setPlanError("編輯日曆已被其他操作修改（409 樂觀鎖衝突）；請重新整理後再儲存。");
      } else {
        setPlanError(message);
      }
    } finally {
      setPlanSaving(false);
    }
  };

  const updatePlanDraft = (updater: (draft: EditorialPlanDto) => EditorialPlanDto): void => {
    setPlanDraft((prev) => (prev ? updater(clonePlan(prev)) : prev));
  };

  const runNewsjackEvaluate = async (): Promise<void> => {
    if (!selectedTenantId || !selectedBrandId || newsjackBusy) return;
    const title = newsjackTitle.trim();
    if (!title) {
      setNewsjackError("請先輸入今日熱點標題");
      return;
    }
    setNewsjackBusy(true);
    setNewsjackError(null);
    try {
      const res = await api.evaluateNewsjack(selectedTenantId, selectedBrandId, [
        { title, ...(newsjackSummary.trim() ? { summary: newsjackSummary.trim() } : {}) },
      ]);
      setNewsjackResult(res);
    } catch (caught) {
      setNewsjackError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setNewsjackBusy(false);
    }
  };

  return (
    <div className="stack">
      <div className="page-bar">
        <h1>Workflow（商業價值轉譯 {stages.length} 關）</h1>
        <div className="row">
          {harnessInfo && (
            <span className="pill">
              {`Pi 底座：${harnessInfo.effective.preset_name}（${
                harnessInfo.effective.source_scope === "brand"
                  ? "品牌覆寫"
                  : harnessInfo.effective.source_scope === "tenant"
                    ? "客戶覆寫"
                    : "引擎預設"
              }）`}
            </span>
          )}
          <button type="button" className="btn btn-sm" onClick={() => navigate("/setup?tab=harness")}>
            調整底座
          </button>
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
          <div className="card stack">
            <div className="between">
              <div className="block-tag">品牌編輯日曆與內容支柱</div>
              <div className="row">
                <span className="pill">{planResp?.is_default ? "使用安全預設" : "自訂設定"}</span>
                {planResp?.sha256 && <span className="tiny">樂觀鎖 {planResp.sha256.slice(0, 12)}…</span>}
              </div>
            </div>
            {planError && <div className="banner banner-red"><span>{planError}</span></div>}
            {planNotice && <div className="banner banner-green"><span>{planNotice}</span></div>}
            {planLoading && !planDraft && <div className="sub">正在載入編輯日曆…</div>}
            {planDraft && (
              <>
                <div className="grid-2">
                  <div className="field">
                    <label>實用價值與情緒共鳴（%）</label>
                    <input
                      type="number"
                      min={0}
                      max={100}
                      value={planDraft.mix_ratio.value_empathy_pct}
                      onChange={(e) =>
                        updatePlanDraft((d) => ({
                          ...d,
                          mix_ratio: { ...d.mix_ratio, value_empathy_pct: Number(e.target.value) },
                        }))
                      }
                    />
                  </div>
                  <div className="field">
                    <label>時事觀點與互動（%）</label>
                    <input
                      type="number"
                      min={0}
                      max={100}
                      value={planDraft.mix_ratio.trend_interact_pct}
                      onChange={(e) =>
                        updatePlanDraft((d) => ({
                          ...d,
                          mix_ratio: { ...d.mix_ratio, trend_interact_pct: Number(e.target.value) },
                        }))
                      }
                    />
                  </div>
                  <div className="field">
                    <label>直接導購 CTA（%）</label>
                    <input
                      type="number"
                      min={0}
                      max={100}
                      value={planDraft.mix_ratio.direct_offer_pct}
                      onChange={(e) =>
                        updatePlanDraft((d) => ({
                          ...d,
                          mix_ratio: { ...d.mix_ratio, direct_offer_pct: Number(e.target.value) },
                        }))
                      }
                    />
                  </div>
                  <div className="field">
                    <label>反重複冷卻天數</label>
                    <input
                      type="number"
                      min={1}
                      max={365}
                      value={planDraft.cooldown_days}
                      onChange={(e) =>
                        updatePlanDraft((d) => ({ ...d, cooldown_days: Number(e.target.value) }))
                      }
                    />
                  </div>
                </div>

                <div className="stack-sm">
                  <div className="between">
                    <strong>內容支柱（3–5 個）</strong>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={planDraft.pillars.length >= 5}
                      onClick={() =>
                        updatePlanDraft((d) => ({
                          ...d,
                          pillars: [
                            ...d.pillars,
                            {
                              id: `pillar_${d.pillars.length + 1}`,
                              name: "新內容支柱",
                              description: "請填寫此支柱的內容方向",
                              target_ratio_pct: 0,
                            },
                          ],
                        }))
                      }
                    >
                      新增支柱
                    </button>
                  </div>
                  {planDraft.pillars.map((pillar, idx) => (
                    <div className="card card-sm stack" key={`${pillar.id}-${idx}`} style={{ gap: 6 }}>
                      <div className="grid-2">
                        <div className="field">
                          <label>支柱代號</label>
                          <input
                            type="text"
                            value={pillar.id}
                            onChange={(e) =>
                              updatePlanDraft((d) => {
                                const pillars = [...d.pillars];
                                pillars[idx] = { ...pillars[idx]!, id: e.target.value };
                                return { ...d, pillars };
                              })
                            }
                          />
                        </div>
                        <div className="field">
                          <label>支柱名稱</label>
                          <input
                            type="text"
                            value={pillar.name}
                            onChange={(e) =>
                              updatePlanDraft((d) => {
                                const pillars = [...d.pillars];
                                pillars[idx] = { ...pillars[idx]!, name: e.target.value };
                                return { ...d, pillars };
                              })
                            }
                          />
                        </div>
                      </div>
                      <div className="field">
                        <label>支柱說明</label>
                        <input
                          type="text"
                          value={pillar.description}
                          onChange={(e) =>
                            updatePlanDraft((d) => {
                              const pillars = [...d.pillars];
                              pillars[idx] = { ...pillars[idx]!, description: e.target.value };
                              return { ...d, pillars };
                            })
                          }
                        />
                      </div>
                      <div className="between">
                        <div className="field" style={{ flex: 1 }}>
                          <label>目標佔比（%）</label>
                          <input
                            type="number"
                            min={0}
                            max={100}
                            value={pillar.target_ratio_pct}
                            onChange={(e) =>
                              updatePlanDraft((d) => {
                                const pillars = [...d.pillars];
                                pillars[idx] = { ...pillars[idx]!, target_ratio_pct: Number(e.target.value) };
                                return { ...d, pillars };
                              })
                            }
                          />
                        </div>
                        <button
                          type="button"
                          className="btn btn-amber btn-sm"
                          disabled={planDraft.pillars.length <= 3}
                          onClick={() =>
                            updatePlanDraft((d) => {
                              const removed = d.pillars[idx]!;
                              const pillars = d.pillars.filter((_, i) => i !== idx);
                              const fallback = pillars[0]?.id ?? removed.id;
                              return {
                                ...d,
                                pillars,
                                weekly_slots: d.weekly_slots.map((slot) =>
                                  slot.pillar_id === removed.id ? { ...slot, pillar_id: fallback } : slot,
                                ),
                              };
                            })
                          }
                        >
                          移除支柱
                        </button>
                      </div>
                    </div>
                  ))}
                </div>

                <div className="stack-sm">
                  <strong>週一至週日 3H 排班表</strong>
                  {planDraft.weekly_slots.map((slot, idx) => (
                    <div className="card card-sm stack" key={slot.day} style={{ gap: 6 }}>
                      <div className="between">
                        <strong>{DAY_LABELS[slot.day] ?? slot.day}</strong>
                        <span className="pill">{TIER_LABELS[slot.tier] ?? slot.tier}</span>
                      </div>
                      <div className="grid-2">
                        <div className="field">
                          <label>內容層級</label>
                          <select
                            value={slot.tier}
                            onChange={(e) =>
                              updatePlanDraft((d) => {
                                const weekly_slots = [...d.weekly_slots];
                                weekly_slots[idx] = { ...weekly_slots[idx]!, tier: e.target.value as never };
                                return { ...d, weekly_slots };
                              })
                            }
                          >
                            {Object.entries(TIER_LABELS).map(([value, label]) => (
                              <option key={value} value={value}>{label}</option>
                            ))}
                          </select>
                        </div>
                        <div className="field">
                          <label>對應內容支柱</label>
                          <select
                            value={slot.pillar_id}
                            onChange={(e) =>
                              updatePlanDraft((d) => {
                                const weekly_slots = [...d.weekly_slots];
                                weekly_slots[idx] = { ...weekly_slots[idx]!, pillar_id: e.target.value };
                                return { ...d, weekly_slots };
                              })
                            }
                          >
                            {planDraft.pillars.map((pillar) => (
                              <option key={pillar.id} value={pillar.id}>{pillar.name}</option>
                            ))}
                          </select>
                        </div>
                        <div className="field">
                          <label>首選敘事視角</label>
                          <select
                            value={slot.preferred_lens}
                            onChange={(e) =>
                              updatePlanDraft((d) => {
                                const weekly_slots = [...d.weekly_slots];
                                weekly_slots[idx] = { ...weekly_slots[idx]!, preferred_lens: e.target.value as never };
                                return { ...d, weekly_slots };
                              })
                            }
                          >
                            {Object.entries(LENS_LABELS).map(([value, label]) => (
                              <option key={value} value={value}>{label}</option>
                            ))}
                          </select>
                        </div>
                        <div className="field">
                          <label>來源觸發</label>
                          <select
                            value={slot.source_trigger}
                            onChange={(e) =>
                              updatePlanDraft((d) => {
                                const weekly_slots = [...d.weekly_slots];
                                weekly_slots[idx] = { ...weekly_slots[idx]!, source_trigger: e.target.value as never };
                                return { ...d, weekly_slots };
                              })
                            }
                          >
                            {Object.entries(TRIGGER_LABELS).map(([value, label]) => (
                              <option key={value} value={value}>{label}</option>
                            ))}
                          </select>
                        </div>
                      </div>
                      <div className="field">
                        <label>偏好載體（逗號分隔）</label>
                        <input
                          type="text"
                          value={carriersToText(slot.preferred_carriers)}
                          onChange={(e) =>
                            updatePlanDraft((d) => {
                              const weekly_slots = [...d.weekly_slots];
                              weekly_slots[idx] = {
                                ...weekly_slots[idx]!,
                                preferred_carriers: textToCarriers(e.target.value),
                              };
                              return { ...d, weekly_slots };
                            })
                          }
                        />
                      </div>
                    </div>
                  ))}
                </div>

                <div className="grid-2">
                  <div className="field">
                    <label>時事關注關鍵字（逗號分隔）</label>
                    <input
                      type="text"
                      value={planDraft.newsjack_keywords.join("、")}
                      onChange={(e) =>
                        updatePlanDraft((d) => ({ ...d, newsjack_keywords: splitList(e.target.value) }))
                      }
                    />
                  </div>
                  <div className="field">
                    <label>品牌禁蹭主題（逗號分隔）</label>
                    <input
                      type="text"
                      value={planDraft.newsjack_forbidden_topics.join("、")}
                      onChange={(e) =>
                        updatePlanDraft((d) => ({ ...d, newsjack_forbidden_topics: splitList(e.target.value) }))
                      }
                    />
                  </div>
                </div>
                <div className="row">
                  <button type="button" className="btn btn-green" onClick={() => void savePlan()} disabled={planSaving}>
                    {planSaving ? "儲存中…" : "儲存編輯日曆（樂觀鎖）"}
                  </button>
                  {planResp?.is_default && <span className="tiny">目前尚未建立 editorial-plan.yaml；儲存後才會寫入品牌目錄。</span>}
                </div>
              </>
            )}
          </div>

          <div className="card stack">
            <div className="between">
              <div className="block-tag">近 14 天反重複記憶庫</div>
              <button type="button" className="btn btn-sm" onClick={() => void reloadAnti()}>重新整理</button>
            </div>
            {antiError && <div className="banner banner-red"><span>{antiError}</span></div>}
            {anti && (
              <>
                <div className="grid-3">
                  <div className="card card-sm"><div className="tiny">掃描近期專案</div><strong>{anti.scanned_campaigns}</strong></div>
                  <div className="card card-sm"><div className="tiny">冷卻中指紋</div><strong>{anti.blocked_fingerprints.length}</strong></div>
                  <div className="card card-sm"><div className="tiny">過熱視角</div><strong>{anti.overused_lenses.length ? anti.overused_lenses.map((lens) => LENS_LABELS[lens] ?? lens).join("、") : "無"}</strong></div>
                </div>
                <div>
                  <div className="tiny">冷卻中指紋清單</div>
                  <div className="row">
                    {anti.blocked_fingerprints.length === 0 && <span className="tiny">目前沒有冷卻中指紋</span>}
                    {anti.blocked_fingerprints.map((fp) => <span className="pill" key={fp}>{fp}</span>)}
                  </div>
                </div>
                <div>
                  <div className="tiny">5 視角使用次數分布</div>
                  <div className="grid-3">
                    {Object.entries(LENS_LABELS).map(([lens, label]) => (
                      <div className="card card-sm between" key={lens}>
                        <span>{label}</span>
                        <span className={`pill ${anti.overused_lenses.includes(lens) ? "pill-amber" : ""}`}>
                          {anti.lens_counts[lens] ?? 0} 次
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
                <div className="card card-sm stack" style={{ gap: 4 }}>
                  <strong>今日建議輪換組合</strong>
                  <div className="tiny">
                    星期：{DAY_LABELS[anti.recommended_next_slot.day] ?? anti.recommended_next_slot.day}
                    ｜ 層級：{TIER_LABELS[anti.recommended_next_slot.tier ?? ""] ?? "—"}
                    ｜ 支柱：{anti.recommended_next_slot.pillar_name ?? anti.recommended_next_slot.pillar_id ?? "—"}
                    ｜ 視角：{LENS_LABELS[anti.recommended_next_slot.perspective_lens] ?? anti.recommended_next_slot.perspective_lens}
                  </div>
                  <div className="tiny">
                    建議載體：{(anti.recommended_next_slot.preferred_carriers ?? []).map((carrier) => CARRIER_LABELS[carrier] ?? carrier).join("、") || "—"}
                    ｜ 觸發：{TRIGGER_LABELS[anti.recommended_next_slot.source_trigger ?? ""] ?? "—"}
                  </div>
                  {anti.recommended_next_slot.reason && <div className="tiny">{anti.recommended_next_slot.reason}</div>}
                </div>
                <div>
                  <div className="tiny">近期已產出題材（{anti.recent_items.length}）</div>
                  <div className="stack-sm">
                    {anti.recent_items.slice(0, 6).map((item, idx) => (
                      <div className="card card-sm" key={`${item.campaign_id ?? "loop"}-${item.master_id ?? idx}`}>
                        <div className="between">
                          <strong>{item.topic_fingerprint ?? item.master_id ?? "未命名題材"}</strong>
                          <span className="pill">{item.perspective_lens ? (LENS_LABELS[item.perspective_lens] ?? item.perspective_lens) : "未標視角"}</span>
                        </div>
                        <div className="tiny">
                          支柱：{item.pillar ?? "—"} ｜ 場景：{item.target_scene_id ?? "—"} ｜ 賣法：{item.selling_axis ? (SELLING_AXIS_LABELS[item.selling_axis] ?? item.selling_axis) : "—"} ｜ 日期：{item.date ? formatDate(item.date) : "—"}
                        </div>
                      </div>
                    ))}
                    {anti.recent_items.length === 0 && <span className="tiny">冷卻窗內尚無已產出題材</span>}
                  </div>
                </div>
              </>
            )}
          </div>

          <div className="card stack">
            <div className="between">
              <div className="block-tag">時事借勢雷達工作匣</div>
              <span className="pill pill-green">{data?.loops?.length ?? 0} 個排程</span>
            </div>
            <div className="stack-sm">
              {(data?.loops ?? []).map((loop) => (
                <div className="card card-sm between" key={loop.id}>
                  <div>
                    <strong>{loop.name || loop.id}</strong>
                    <div className="sub">{String(loop.purpose ?? loop.description ?? "例行巡檢流程")}</div>
                    <div className="tiny">
                      節奏：{loop.check_cadence === "daily" ? "每日" : loop.check_cadence === "weekly" ? "每週" : (loop.check_cadence || "依排程")}
                      ｜ 觸發：{loop.acts_when || "依條件"}
                      ｜ 處理：自動排程（不自動發文）
                    </div>
                  </div>
                  <span className="pill pill-green">已定義</span>
                </div>
              ))}
              {(data?.loops ?? []).length === 0 && <div className="card sub">目前沒有例行排程定義。</div>}
            </div>
            <div className="card card-sm stack">
              <strong>輸入今日熱點試算借勢切角</strong>
              <div className="field">
                <label>熱點標題</label>
                <input
                  type="text"
                  aria-label="熱點標題"
                  placeholder="例如：產業年度趨勢報告出爐"
                  value={newsjackTitle}
                  onChange={(e) => setNewsjackTitle(e.target.value)}
                />
              </div>
              <div className="field">
                <label>熱點摘要（可留空）</label>
                <textarea
                  rows={3}
                  aria-label="熱點摘要"
                  placeholder="輸入一兩句熱點內容，系統會先跑危機禁蹭與冷卻去重濾網"
                  value={newsjackSummary}
                  onChange={(e) => setNewsjackSummary(e.target.value)}
                />
              </div>
              <div className="row">
                <button type="button" className="btn btn-grad" onClick={() => void runNewsjackEvaluate()} disabled={newsjackBusy}>
                  {newsjackBusy ? "試算中…" : "試算借勢切角"}
                </button>
              </div>
              {newsjackError && <div className="banner banner-red"><span>{newsjackError}</span></div>}
              {newsjackResult && (
                <div className="stack-sm">
                  <div className="row">
                    <span className="pill pill-green">通過 {newsjackResult.counts.approved_brief ?? 0}</span>
                    <span className="pill pill-red">危機攔截 {newsjackResult.counts.rejected_crisis ?? 0}</span>
                    <span className="pill pill-amber">冷卻去重 {newsjackResult.counts.rejected_cooldown ?? 0}</span>
                    <span className="pill pill-amber">低相關 {newsjackResult.counts.rejected_low_relevance ?? 0}</span>
                  </div>
                  {(newsjackResult.results ?? []).map((result, idx) => (
                    <div className="card card-sm stack" key={idx} style={{ gap: 4 }}>
                      <div className="between">
                        <strong>{result.candidate.title}</strong>
                        <span className={`pill ${NEWSJACK_STATUS_CLASS[result.status] ?? ""}`}>
                          {NEWSJACK_STATUS_LABELS[result.status] ?? result.status}
                        </span>
                      </div>
                      <div className="tiny">判定原因：{result.reason}</div>
                      {result.newsjack_brief && (
                        <>
                          <div className="tiny">建議切角：{result.newsjack_brief.angle}</div>
                          <div className="tiny">
                            配對：視角 {LENS_LABELS[result.newsjack_brief.perspective_lens] ?? result.newsjack_brief.perspective_lens}
                            ｜ 支柱 {result.newsjack_brief.pillar_name}
                            ｜ 來源 {TRIGGER_LABELS[result.newsjack_brief.source_trigger] ?? result.newsjack_brief.source_trigger}
                            ｜ 指紋 {result.newsjack_brief.topic_fingerprint}
                          </div>
                          <div className="tiny">建議載體：{(result.newsjack_brief.suggested_carriers ?? []).map((carrier) => CARRIER_LABELS[carrier] ?? carrier).join("、")}</div>
                          <div className="tiny">{result.newsjack_brief.safety_note}</div>
                        </>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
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

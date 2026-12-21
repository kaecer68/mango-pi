import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import type {
  LoopFlowItem,
  TaskFlowItem,
  TenantSummary,
  WorkflowStageDto,
  WorkflowSummary,
} from "../../../shared/types";
import { api } from "./api";
import { stageMeta } from "./stageMeta";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  EmptyState,
  ErrorState,
  Field,
  LoadingState,
  Select,
  TabsBar,
  cn,
} from "./ui";
import {
  IconArrowRight,
  IconCheck,
  IconLayers,
  IconRefresh,
  IconShield,
  IconSpark,
} from "./icons";

type TabId = "pipelines" | "tasks" | "loops";

export function WorkflowsReadOnlyPage() {
  const [tenants, setTenants] = useState<TenantSummary[]>([]);
  const [tenant, setTenant] = useState("");
  const [tab, setTab] = useState<TabId>("pipelines");
  const [workflows, setWorkflows] = useState<WorkflowSummary[]>([]);
  const [tasks, setTasks] = useState<TaskFlowItem[]>([]);
  const [loops, setLoops] = useState<LoopFlowItem[]>([]);
  const [selectedWorkflowId, setSelectedWorkflowId] = useState("");
  const [selectedStageId, setSelectedStageId] = useState("");
  const [selectedTaskId, setSelectedTaskId] = useState("");
  const [selectedLoopId, setSelectedLoopId] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .getTenants()
      .then((list) => {
        if (!cancelled) setTenants(list);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await api.getWorkflows(tenant || undefined);
      const list = data.workflows ?? [];
      setWorkflows(list);
      setTasks(data.tasks ?? []);
      setLoops(data.loops ?? []);
      setSelectedWorkflowId((prev) =>
        prev && list.some((w) => w.id === prev) ? prev : list[0]?.id ?? "",
      );
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setLoading(false);
    }
  }, [tenant]);

  useEffect(() => {
    void load();
  }, [load]);

  const selectedWorkflow = workflows.find((workflow) => workflow.id === selectedWorkflowId) ?? null;
  useEffect(() => {
    if (!selectedWorkflow) {
      setSelectedStageId("");
      return;
    }
    setSelectedStageId((prev) =>
      prev && selectedWorkflow.stages.some((stage) => stage.id === prev)
        ? prev
        : selectedWorkflow.stages[0]?.id ?? "",
    );
  }, [selectedWorkflow]);

  useEffect(() => {
    if (tab === "tasks") {
      setSelectedTaskId((prev) => (prev && tasks.some((t) => t.id === prev) ? prev : tasks[0]?.id ?? ""));
    }
    if (tab === "loops") {
      setSelectedLoopId((prev) => (prev && loops.some((l) => l.id === prev) ? prev : loops[0]?.id ?? ""));
    }
  }, [tab, tasks, loops]);

  const selectedStage = selectedWorkflow?.stages.find((stage) => stage.id === selectedStageId) ?? null;
  const selectedTask = tasks.find((task) => task.id === selectedTaskId) ?? null;
  const selectedLoop = loops.find((loop) => loop.id === selectedLoopId) ?? null;

  const detailNode = useMemo(() => {
    if (tab === "pipelines" && selectedStage) {
      return {
        title: `${stageMeta(selectedStage.id).code} · ${selectedStage.name ?? selectedStage.id}`,
        stage: selectedStage,
      };
    }
    return null;
  }, [tab, selectedStage]);

  return (
    <div className="space-y-5">
      <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-end">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-2 text-[11px] font-bold uppercase tracking-[0.22em] text-[#45e6b4]">
              <IconLayers className="h-3.5 w-3.5" /> Workflows
            </div>
            <Badge tone="info">唯讀透明檢視</Badge>
          </div>
          <h1 className="mt-2 text-3xl font-extrabold tracking-tight text-slate-50">工作流</h1>
          <p className="mt-2 max-w-2xl text-sm text-[#93a1b4]">
            切換 Pipelines / Tasks / Loops，以結構化節點流程圖檢視每關 Maker、Skills、Gate 1A、Checker、Human Gate、
            Model Alias 與 Schema。
          </p>
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <Field label="租戶視角（pipeline override）" className="min-w-[230px]">
            <Select value={tenant} onChange={(event) => setTenant(event.target.value)}>
              <option value="">引擎預設（無租戶覆寫）</option>
              {tenants.map((item) => (
                <option key={item.tenant_id} value={item.tenant_id}>
                  {item.name ?? item.tenant_id}（{item.tenant_id}）
                </option>
              ))}
            </Select>
          </Field>
          <Button variant="secondary" onClick={() => void load()} loading={loading}>
            <IconRefresh className="h-4 w-4" /> 重新整理
          </Button>
        </div>
      </div>

      <TabsBar
        items={[
          { id: "pipelines", label: "Pipelines", count: workflows.length },
          { id: "tasks", label: "Tasks", count: tasks.length },
          { id: "loops", label: "Loops", count: loops.length },
        ]}
        active={tab}
        onChange={(id) => setTab(id as TabId)}
      />

      {error && <ErrorState message={error} onRetry={() => void load()} />}

      {loading && workflows.length === 0 && tasks.length === 0 && loops.length === 0 ? (
        <LoadingState label="正在載入工作流定義…" />
      ) : (
        <>
          {tab === "pipelines" && (
            <div className="space-y-4">
              <div className="flex flex-wrap gap-2">
                {workflows.map((workflow) => {
                  const active = workflow.id === selectedWorkflowId;
                  return (
                    <button
                      key={workflow.id}
                      type="button"
                      onClick={() => {
                        setSelectedWorkflowId(workflow.id);
                        setSelectedStageId(workflow.stages[0]?.id ?? "");
                      }}
                      className={cn(
                        "rounded-xl border px-3 py-2 text-left transition-colors",
                        active
                          ? "border-[#45e6b4] bg-[#102a24]"
                          : "border-[#223040] bg-[#0a0f16] hover:border-[#354a61]",
                      )}
                    >
                      <div className="flex items-center gap-2">
                        <span className={cn("text-xs font-bold", active ? "text-[#9fe9d8]" : "text-slate-200")}>
                          {workflow.name ?? workflow.id}
                        </span>
                        <Badge tone={workflow.mode === "pro" ? "info" : "violet"}>
                          {workflow.mode === "pro" ? "Pro" : "Lite"}
                        </Badge>
                      </div>
                      <div className="mt-0.5 text-[10px] text-[#718096]">
                        {workflow.id} · {workflow.stage_count} 關
                      </div>
                    </button>
                  );
                })}
              </div>

              {!selectedWorkflow ? (
                <EmptyState title="沒有 pipeline 定義" />
              ) : (
                <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_360px]">
                  <Card className="overflow-hidden">
                    <CardHeader className="border-b border-[#1a2432]">
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div>
                          <CardTitle>{selectedWorkflow.name ?? selectedWorkflow.id}</CardTitle>
                          <p className="mt-1 text-xs text-[#8d9aad]">
                            {selectedWorkflow.description ?? "（無描述）"}
                          </p>
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          <Badge tone="outline">{selectedWorkflow.id}</Badge>
                          <Badge tone="info">
                            預設模型 {selectedWorkflow.default_model_alias ?? "reasoning-high"}
                          </Badge>
                          <Badge tone="outline">
                            max revisions {selectedWorkflow.max_auto_revisions ?? "—"}
                          </Badge>
                        </div>
                      </div>
                    </CardHeader>
                    <CardContent className="p-4">
                      <div className="space-y-0">
                        {selectedWorkflow.stages.map((stage, index) => (
                          <div key={stage.id}>
                            <WorkflowStageNode
                              stage={stage}
                              active={stage.id === selectedStageId}
                              onClick={() => setSelectedStageId(stage.id)}
                            />
                            {index < selectedWorkflow.stages.length - 1 && (
                              <div className="flex justify-center py-1 text-[#3f5268]">
                                <IconArrowRight className="h-4 w-4 rotate-90" />
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    </CardContent>
                  </Card>

                  <Card className="sticky top-[80px] h-fit">
                    <CardHeader className="border-b border-[#1a2432]">
                      <CardTitle className="text-sm">節點明細</CardTitle>
                    </CardHeader>
                    <CardContent className="p-4">
                      {detailNode && selectedStage ? (
                        <StageDetailPanel stage={selectedStage} />
                      ) : (
                        <EmptyState title="點選左側節點查看明細" className="border-0 py-6" />
                      )}
                    </CardContent>
                  </Card>
                </div>
              )}
            </div>
          )}

          {tab === "tasks" && (
            <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_360px]">
              <div className="space-y-3">
                {tasks.length === 0 ? (
                  <EmptyState title="沒有 task 定義" />
                ) : (
                  tasks.map((task) => (
                    <button
                      key={task.id}
                      type="button"
                      onClick={() => setSelectedTaskId(task.id)}
                      className={cn(
                        "w-full rounded-2xl border p-4 text-left transition-colors",
                        selectedTaskId === task.id
                          ? "border-[#45e6b4] bg-[#0f2620]"
                          : "border-[#223040] bg-[#0d121a] hover:border-[#354a61]",
                      )}
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div>
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-sm font-bold text-slate-50">
                              {task.name ?? task.id}
                            </span>
                            <Badge tone="outline">{task.id}</Badge>
                            <Badge tone="violet">Task</Badge>
                          </div>
                          {task.description && (
                            <p className="mt-1 text-xs leading-relaxed text-[#93a1b4]">
                              {task.description}
                            </p>
                          )}
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          <Badge tone="ok">Maker {task.role}</Badge>
                          {task.deterministic_gate && <Badge tone="ok">Gate 1A</Badge>}
                          {task.checker_role ? (
                            <Badge tone="info">Checker {task.checker_role}</Badge>
                          ) : (
                            <Badge>無 Checker</Badge>
                          )}
                        </div>
                      </div>
                      <div className="mt-3 grid gap-2 text-[11px] sm:grid-cols-2 lg:grid-cols-4">
                        <NodeField label="Skills" value={task.skills.join("、") || "—"} />
                        <NodeField label="Model Alias" value={task.model_alias ?? "reasoning-high"} />
                        <NodeField label="Schema" value={task.schema} />
                        <NodeField label="Artifact" value={task.artifact} />
                      </div>
                    </button>
                  ))
                )}
              </div>
              <Card className="sticky top-[80px] h-fit">
                <CardHeader className="border-b border-[#1a2432]">
                  <CardTitle className="text-sm">Task 明細</CardTitle>
                </CardHeader>
                <CardContent className="p-4">
                  {selectedTask ? (
                    <TaskDetailPanel task={selectedTask} />
                  ) : (
                    <EmptyState title="點選 task 查看明細" className="border-0 py-6" />
                  )}
                </CardContent>
              </Card>
            </div>
          )}

          {tab === "loops" && (
            <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_360px]">
              <div className="space-y-3">
                {loops.length === 0 ? (
                  <EmptyState title="沒有 loop 定義" />
                ) : (
                  loops.map((loop) => (
                    <button
                      key={loop.id}
                      type="button"
                      onClick={() => setSelectedLoopId(loop.id)}
                      className={cn(
                        "w-full rounded-2xl border p-4 text-left transition-colors",
                        selectedLoopId === loop.id
                          ? "border-[#45e6b4] bg-[#0f2620]"
                          : "border-[#223040] bg-[#0d121a] hover:border-[#354a61]",
                      )}
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div>
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-sm font-bold text-slate-50">{loop.name ?? loop.id}</span>
                            <Badge tone="outline">{loop.id}</Badge>
                            <Badge tone="info">Loop</Badge>
                            {loop.check_cadence && <Badge tone="warn">{loop.check_cadence}</Badge>}
                          </div>
                          <p className="mt-1 text-xs leading-relaxed text-[#93a1b4]">
                            {loop.purpose ?? "—"}
                          </p>
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {(loop.skills ?? []).slice(0, 3).map((skill) => (
                            <Badge key={skill} tone="outline">
                              {skill}
                            </Badge>
                          ))}
                        </div>
                      </div>
                      {Array.isArray(loop.steps) && loop.steps.length > 0 && (
                        <div className="mt-3 flex flex-wrap items-center gap-1.5">
                          {loop.steps.map((step, index) => (
                            <div key={index} className="flex items-center gap-1.5">
                              <span className="rounded-lg border border-[#2a3a4e] bg-[#111a26] px-2 py-1 text-[10px] text-[#a8b8ca]">
                                {index + 1}. {step}
                              </span>
                              {index < loop.steps!.length - 1 && (
                                <IconArrowRight className="h-3 w-3 text-[#425469]" />
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </button>
                  ))
                )}
              </div>
              <Card className="sticky top-[80px] h-fit">
                <CardHeader className="border-b border-[#1a2432]">
                  <CardTitle className="text-sm">Loop 明細</CardTitle>
                </CardHeader>
                <CardContent className="p-4">
                  {selectedLoop ? (
                    <LoopDetailPanel loop={selectedLoop} />
                  ) : (
                    <EmptyState title="點選 loop 查看明細" className="border-0 py-6" />
                  )}
                </CardContent>
              </Card>
            </div>
          )}
        </>
      )}
    </div>
  );
}

function NodeField({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="rounded-lg border border-[#1d2837] bg-[#0a0f16] px-2.5 py-1.5">
      <div className="text-[9px] font-bold uppercase tracking-wider text-[#64748b]">{label}</div>
      <div className="mt-0.5 text-[11px] text-[#cbd7e2]">{value}</div>
    </div>
  );
}

function WorkflowStageNode({
  stage,
  active,
  onClick,
}: {
  stage: WorkflowStageDto;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "w-full rounded-2xl border p-4 text-left transition-all",
        active
          ? "border-[#45e6b4] bg-[#0f2620] shadow-[0_0_0_1px_rgba(69,230,180,0.2)]"
          : "border-[#263345] bg-[#0b1119] hover:border-[#3a4f66]",
      )}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex items-start gap-3">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-[#2b3d52] bg-[#0e1824] text-sm font-black text-[#9fe9d8]">
            {stageMeta(stage.id).icon}
          </span>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono text-[11px] font-bold text-[#45e6b4]">
                {stageMeta(stage.id).code}
              </span>
              <span className="text-sm font-bold text-slate-50">{stage.name ?? stage.id}</span>
              <span className="font-mono text-[10px] text-[#718096]">{stage.id}</span>
              {stage.executor && <Badge tone="violet">executor {stage.executor}</Badge>}
            </div>
            <div className="mt-1 text-[11px] text-[#7f8fa4]">{stageMeta(stage.id).description}</div>
          </div>
        </div>
        <div className="flex flex-wrap gap-1.5">
          <Badge tone={stage.human_gate === false ? "neutral" : "warn"}>
            {stage.human_gate === false ? "自動核准" : "Human Gate"}
          </Badge>
          <Badge tone={stage.deterministic_gate ? "ok" : "neutral"}>
            Gate 1A {stage.deterministic_gate ? "ON" : "OFF"}
          </Badge>
        </div>
      </div>
      <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
        <NodeField label="Maker" value={stage.role} />
        <NodeField label="Skills" value={stage.skills.join("、") || "—"} />
        <NodeField
          label="Checker"
          value={stage.checker_role ? `${stage.checker_role}（${(stage.checker_skills ?? []).join("、") || "無 skills"}）` : "無"}
        />
        <NodeField label="Model Alias" value={stage.model_alias ?? "reasoning-high"} />
      </div>
      <div className="mt-2 grid gap-2 sm:grid-cols-3">
        <NodeField label="Schema" value={stage.schema ?? "—"} />
        <NodeField label="Artifact" value={stage.artifact ?? "—"} />
        <NodeField
          label="Contracts"
          value={`requires ${(stage.requires_contracts ?? []).join("、") || "∅"} → provides ${stage.provides ?? "—"}`}
        />
      </div>
    </button>
  );
}

function StageDetailPanel({ stage }: { stage: WorkflowStageDto }) {
  return (
    <div className="space-y-3 text-xs">
      <div>
        <div className="font-mono text-[11px] text-[#45e6b4]">{stage.id}</div>
        <div className="mt-0.5 text-base font-bold text-slate-50">{stage.name ?? stage.id}</div>
        <div className="mt-1 text-[11px] text-[#7f8fa4]">{stageMeta(stage.id).description}</div>
      </div>
      <div className="grid grid-cols-2 gap-2">
        <NodeField label="Maker Role" value={stage.role} />
        <NodeField label="Model Alias" value={stage.model_alias ?? "reasoning-high"} />
        <NodeField label="Gate 1A" value={stage.deterministic_gate ? "啟用" : "未啟用"} />
        <NodeField label="Human Gate" value={stage.human_gate === false ? "自動核准" : "需人工核准"} />
        <NodeField
          label="Checker"
          value={stage.checker_role ? stage.checker_role : "無"}
        />
        <NodeField label="Checker Skills" value={(stage.checker_skills ?? []).join("、") || "—"} />
        <NodeField label="Schema" value={stage.schema ?? "—"} />
        <NodeField label="Artifact" value={stage.artifact ?? "—"} />
        <NodeField label="Max Revisions" value={String(stage.max_auto_revisions ?? "—")} />
        <NodeField
          label="Turns"
          value={`Maker ${stage.max_turns ?? "預設"} / Checker ${stage.checker_max_turns ?? "預設"}`}
        />
      </div>
      <div>
        <div className="mb-1.5 text-[10px] font-bold uppercase tracking-wider text-[#64748b]">Skills</div>
        <div className="flex flex-wrap gap-1.5">
          {stage.skills.length > 0 ? (
            stage.skills.map((skill) => (
              <Badge key={skill} tone="outline">
                {skill}
              </Badge>
            ))
          ) : (
            <span className="text-[11px] text-[#718096]">（無）</span>
          )}
        </div>
      </div>
      <NodeField
        label="Contracts"
        value={`requires：${(stage.requires_contracts ?? []).join("、") || "∅"}；provides：${stage.provides ?? "—"}`}
      />
      {stage.instructions && (
        <div>
          <div className="mb-1.5 text-[10px] font-bold uppercase tracking-wider text-[#64748b]">
            Instructions
          </div>
          <pre className="max-h-[280px] overflow-y-auto whitespace-pre-wrap rounded-xl border border-[#223040] bg-[#0a0f16] p-3 font-sans text-[11px] leading-relaxed text-[#b7c7d8]">
            {stage.instructions}
          </pre>
        </div>
      )}
    </div>
  );
}

function TaskDetailPanel({ task }: { task: TaskFlowItem }) {
  return (
    <div className="space-y-3 text-xs">
      <div>
        <div className="font-mono text-[11px] text-[#45e6b4]">{task.id}</div>
        <div className="mt-0.5 text-base font-bold text-slate-50">{task.name ?? task.id}</div>
        {task.description && (
          <div className="mt-1 text-[11px] leading-relaxed text-[#93a1b4]">{task.description}</div>
        )}
      </div>
      <div className="grid grid-cols-2 gap-2">
        <NodeField label="Maker Role" value={task.role} />
        <NodeField label="Model Alias" value={task.model_alias ?? "reasoning-high"} />
        <NodeField label="Gate 1A" value={task.deterministic_gate ? "啟用" : "未啟用"} />
        <NodeField label="Checker" value={task.checker_role ?? "無"} />
        <NodeField label="Schema" value={task.schema} />
        <NodeField label="Artifact" value={task.artifact} />
      </div>
      <div>
        <div className="mb-1.5 text-[10px] font-bold uppercase tracking-wider text-[#64748b]">Skills</div>
        <div className="flex flex-wrap gap-1.5">
          {task.skills.map((skill) => (
            <Badge key={skill} tone="outline">
              {skill}
            </Badge>
          ))}
        </div>
      </div>
      {task.instructions && (
        <div>
          <div className="mb-1.5 text-[10px] font-bold uppercase tracking-wider text-[#64748b]">Instructions</div>
          <pre className="max-h-[320px] overflow-y-auto whitespace-pre-wrap rounded-xl border border-[#223040] bg-[#0a0f16] p-3 font-sans text-[11px] leading-relaxed text-[#b7c7d8]">
            {task.instructions}
          </pre>
        </div>
      )}
    </div>
  );
}

function LoopDetailPanel({ loop }: { loop: LoopFlowItem }) {
  const entries: Array<[string, ReactNode]> = [
    ["check_cadence", loop.check_cadence ?? "—"],
    ["acts_when", loop.acts_when ?? "—"],
    ["cooldown_sec", loop.cooldown_sec ?? "—"],
    ["handler", loop.handler ?? "—"],
    ["probe", loop.probe ?? "—"],
    ["self_check", loop.self_check ?? "—"],
    ["state_idempotency", loop.state_idempotency ?? "—"],
    ["stop_bailout", loop.stop_bailout ?? "—"],
    ["output", loop.output ?? "—"],
  ];
  return (
    <div className="space-y-3 text-xs">
      <div>
        <div className="font-mono text-[11px] text-[#45e6b4]">{loop.id}</div>
        <div className="mt-0.5 text-base font-bold text-slate-50">{loop.name ?? loop.id}</div>
        <div className="mt-1 text-[11px] leading-relaxed text-[#93a1b4]">{loop.purpose ?? "—"}</div>
      </div>
      <div>
        <div className="mb-1.5 text-[10px] font-bold uppercase tracking-wider text-[#64748b]">Skills</div>
        <div className="flex flex-wrap gap-1.5">
          {(loop.skills ?? []).map((skill) => (
            <Badge key={skill} tone="outline">
              {skill}
            </Badge>
          ))}
        </div>
      </div>
      {Array.isArray(loop.steps) && loop.steps.length > 0 && (
        <div>
          <div className="mb-1.5 text-[10px] font-bold uppercase tracking-wider text-[#64748b]">Steps</div>
          <ol className="space-y-1.5">
            {loop.steps.map((step, index) => (
              <li key={index} className="flex gap-2 rounded-lg border border-[#1d2837] bg-[#0a0f16] px-2.5 py-2">
                <span className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-[#162433] text-[9px] font-bold text-[#9fe9d8]">
                  {index + 1}
                </span>
                <span className="text-[11px] leading-relaxed text-[#cbd7e2]">{step}</span>
              </li>
            ))}
          </ol>
        </div>
      )}
      <div className="space-y-2">
        {entries.map(([key, value]) => (
          <div key={key} className="rounded-lg border border-[#1d2837] bg-[#0a0f16] px-2.5 py-2">
            <div className="font-mono text-[9px] font-bold uppercase tracking-wider text-[#64748b]">{key}</div>
            <div className="mt-0.5 break-words text-[11px] leading-relaxed text-[#cbd7e2]">{value}</div>
          </div>
        ))}
      </div>
    </div>
  );
}

export default WorkflowsReadOnlyPage;

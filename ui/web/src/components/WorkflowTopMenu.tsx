import { useEffect, useState } from "react";
import type { WorkflowSummary } from "../../../../shared/types";
import { api } from "../api";
import { useWorkspace } from "../WorkspaceContext";
import { usePathname, useRouter } from "../router";
import { IWorkflow } from "../icons3";

export function WorkflowTopMenu() {
  const pathname = usePathname();
  const { navigate } = useRouter();
  const {
    selectedTenantId,
    selectedWorkflowId,
    setSelectedWorkflowId,
    dataVersion,
  } = useWorkspace();
  const [workflows, setWorkflows] = useState<WorkflowSummary[]>([]);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    api
      .getWorkflows(selectedTenantId || undefined)
      .then((res) => {
        if (cancelled) return;
        const list = res.workflows ?? [];
        setWorkflows(list);
        if (!selectedWorkflowId && list.length > 0) {
          const preferred = list.find((item) => item.id === "full-launch") ?? list[0]!;
          setSelectedWorkflowId(preferred.id);
        }
      })
      .catch(() => {
        if (!cancelled) setWorkflows([]);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedTenantId, dataVersion, selectedWorkflowId, setSelectedWorkflowId]);

  const current = workflows.find((item) => item.id === selectedWorkflowId) ?? workflows[0] ?? null;
  const onWorkflowPage = pathname === "/workflow" || pathname === "/workflows";

  return (
    <div className="center-workflow-bar" aria-label="工作流選擇">
      <span className="center-workflow-icon" aria-hidden="true">
        <IWorkflow width={15} height={15} />
      </span>
      <label className="center-workflow-label" htmlFor="topWorkflowSel">工作流</label>
      <select
        id="topWorkflowSel"
        aria-label="選擇工作流"
        value={current?.id ?? ""}
        disabled={loading || workflows.length === 0}
        onChange={(event) => {
          setSelectedWorkflowId(event.target.value);
          if (!onWorkflowPage) navigate("/workflow");
        }}
      >
        {workflows.length === 0 && <option value="">{loading ? "載入中…" : "尚無可用工作流"}</option>}
        {workflows.map((workflow) => (
          <option key={workflow.id} value={workflow.id}>
            {workflow.name || workflow.id}
          </option>
        ))}
      </select>
      {current && <span className="tiny center-workflow-meta">{current.stage_count} 關</span>}
      {!onWorkflowPage && (
        <button type="button" className="btn btn-sm center-workflow-open" onClick={() => navigate("/workflow")}>
          查看流程
        </button>
      )}
    </div>
  );
}

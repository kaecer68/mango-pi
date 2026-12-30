/**
 * Phase 4 Orchestrator console：唯讀 A2A task 視圖（GET /api/a2a/tasks）。
 *
 * 只在使用者開啟 bot UI（botUi=1）並選到 orchestrator 時顯示；A2A flag 關閉時 API 回錯，
 * 這裡只顯示白話錯誤，不顯示內部代碼。
 */
import { useCallback, useEffect, useState } from "react";
import type {
  A2AArtifactView,
  A2AMessageView,
  A2ATaskDetailResponse,
  A2ATaskView,
} from "../../../shared/a2a-types";
import { api } from "./api";
import { safeDisplayText } from "./harnessRail";

function statusLabel(status: string): string {
  switch (status) {
    case "awaiting_confirmation":
      return "等待確認";
    case "queued":
      return "排隊中";
    case "running":
      return "執行中";
    case "waiting_approval":
      return "等待提案核准";
    case "waiting_job":
      return "等待背景工作";
    case "needs_reconcile":
      return "需要人工確認";
    case "completed":
      return "已完成";
    case "failed":
      return "失敗";
    case "cancelled":
      return "已取消";
    case "rejected":
      return "已拒絕";
    case "expired":
      return "已過期";
    case "stale":
      return "內容已變更";
    default:
      return status || "未知";
  }
}

function botLabel(botId: string): string {
  if (botId === "orchestrator") return "總控 Orchestrator";
  if (botId === "workspace-assistant") return "AI 工作區助理";
  if (botId.startsWith("role:")) return `角色：${botId.slice(5)}`;
  return botId;
}

function purposeLabel(purpose: string): string {
  switch (purpose) {
    case "a2a_summary":
      return "任務彙整";
    case "execute":
      return "執行";
    case "review":
      return "審查";
    default:
      return "任務";
  }
}

function messageKindLabel(kind: string): string {
  switch (kind) {
    case "brief":
      return "任務簡報";
    case "reply":
      return "回覆";
    case "evidence":
      return "證據";
    case "rejection":
      return "拒絕";
    case "reconcile_note":
      return "對帳備註";
    default:
      return "訊息";
  }
}

function artifactKindLabel(kind: string): string {
  switch (kind) {
    case "asset_version":
      return "資產版本";
    case "campaign_artifact":
      return "專案成果";
    case "brief":
      return "簡報";
    case "verdict":
      return "審查結論";
    default:
      return "附件";
  }
}

function errorLabel(errorCode: string | null): string {
  if (!errorCode) return "";
  switch (errorCode) {
    case "A2A_TASK_EXPIRED":
      return "任務已超過有效期限。";
    case "A2A_TASK_STALE":
    case "RECIPIENT_PROPOSAL_STALE":
      return "設定已變更，請重新建立分派。";
    case "RECIPIENT_PROPOSAL_EXPIRED":
      return "提案已過期，請重新產生。";
    case "RECIPIENT_PROPOSAL_REJECTED":
      return "提案已被拒絕。";
    case "A2A_TASK_CANCELLED":
      return "任務已取消。";
    case "JOB_FAILED":
    case "JOB_CANCELLED":
    case "JOB_QA_BLOCKED":
      return "背景工作未完成。";
    case "A2A_ARTIFACT_NOT_GRANTED":
    case "A2A_ARTIFACT_INTEGRITY_FAILED":
      return "附件目前無法驗證或讀取。";
    default:
      return "任務未完成，請查看技術資訊。";
  }
}

function messageRows(message: A2AMessageView): string {
  if (message.content_text && message.content_text.trim()) return message.content_text;
  if (message.content_json) {
    try {
      return JSON.stringify(message.content_json);
    } catch {
      return "";
    }
  }
  return "";
}

function artifactRows(artifact: A2AArtifactView): string {
  const direction = artifact.direction === "input" ? "輸入" : "產出";
  const scope = [artifact.brand_id, artifact.campaign_id].filter(Boolean).join("／");
  return `${direction}／${artifactKindLabel(artifact.kind)}／${artifact.ref_id}（${artifact.version_id}${scope ? `，${scope}` : ""}）`;
}

function TaskDetail(props: {
  detail: A2ATaskDetailResponse;
  loading: boolean;
  onRefresh: () => void;
}) {
  const { detail, loading, onRefresh } = props;
  const task = detail.task;
  return (
    <div className="stack" data-a2a-task-detail={task.task_id} style={{ gap: 6 }}>
      <div className="between">
        <strong style={{ fontSize: 12.5 }}>
          {botLabel(task.from_bot_id)} → {botLabel(task.to_bot_id)}
        </strong>
        <span className="row" style={{ gap: 5 }}>
          <span className="pill">{statusLabel(task.status)}</span>
          <button type="button" className="btn btn-sm" onClick={onRefresh} disabled={loading}>
            {loading ? "更新中…" : "更新"}
          </button>
        </span>
      </div>
      <div className="tiny">{safeDisplayText(task.handoff_brief)}</div>
      {task.pending_proposal_id && (
        <div className="tiny">已送出提案，等待人工核准。</div>
      )}
      {task.pending_job_id && <div className="tiny">已啟動背景工作，等待完成。</div>}
      {task.error_code && (
        <div className="tiny" style={{ color: "var(--amber)" }}>
          {errorLabel(task.error_code)}
        </div>
      )}
      <div className="tiny">訊息（{detail.messages.length}）</div>
      {detail.messages.length === 0 && <div className="tiny">目前沒有訊息。</div>}
      {detail.messages.map((message) => (
        <div
          key={message.message_id}
          className="stack"
          data-a2a-message-kind={message.kind}
          style={{ gap: 2, paddingTop: 4, borderTop: "1px solid var(--border)" }}
        >
          <div className="tiny">
            #{message.seq} · {botLabel(message.sender_bot_id)} · {messageKindLabel(message.kind)}
          </div>
          <div className="tiny">{safeDisplayText(messageRows(message))}</div>
        </div>
      ))}
      <div className="tiny">附件（{detail.artifacts.length}）</div>
      {detail.artifacts.length === 0 && <div className="tiny">目前沒有可讀附件。</div>}
      {detail.artifacts.map((artifact) => (
        <div
          key={artifact.artifact_id}
          className="tiny"
          data-a2a-artifact-id={artifact.artifact_id}
        >
          {artifactRows(artifact)}
        </div>
      ))}
      {(detail.artifact_errors?.length ?? 0) > 0 && (
        <div className="tiny" style={{ color: "var(--amber)" }}>
          {detail.artifact_errors!.length} 筆附件目前無法驗證或讀取。
        </div>
      )}
    </div>
  );
}

export function A2AOrchestratorConsole(props: { tenantId: string | null }) {
  const { tenantId } = props;
  const [tasks, setTasks] = useState<A2ATaskView[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [detail, setDetail] = useState<A2ATaskDetailResponse | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);

  const loadTasks = useCallback(async (): Promise<void> => {
    if (!tenantId) {
      setTasks([]);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const response = await api.listA2ATasks(tenantId, { limit: 50 });
      setTasks(response.tasks ?? []);
    } catch (err) {
      setError(safeDisplayText(err instanceof Error ? err.message : String(err)));
      setTasks([]);
    } finally {
      setLoading(false);
    }
  }, [tenantId]);

  const loadDetail = useCallback(
    async (taskId: string): Promise<void> => {
      if (!tenantId) return;
      setDetailLoading(true);
      setDetailError(null);
      try {
        const response = await api.getA2ATask(tenantId, taskId);
        setDetail(response);
      } catch (err) {
        setDetailError(safeDisplayText(err instanceof Error ? err.message : String(err)));
        setDetail(null);
      } finally {
        setDetailLoading(false);
      }
    },
    [tenantId],
  );

  useEffect(() => {
    setSelectedTaskId(null);
    setDetail(null);
    void loadTasks();
  }, [loadTasks]);

  return (
    <div className="harness-card stack" data-a2a-orchestrator-console="true" style={{ gap: 8 }}>
      <div className="between">
        <strong style={{ fontSize: 13 }}>A2A 分派任務</strong>
        <span className="row" style={{ gap: 6 }}>
          <span className="pill">{tasks.length}</span>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => void loadTasks()}
            disabled={loading || !tenantId}
          >
            {loading ? "更新中…" : "重新整理"}
          </button>
        </span>
      </div>
      {!tenantId && <div className="tiny">請先選擇客戶。</div>}
      {error && (
        <div className="banner banner-red" role="alert">
          <span>{error}</span>
        </div>
      )}
      {!loading && !error && tenantId && tasks.length === 0 && (
        <div className="tiny">目前沒有 A2A 任務。</div>
      )}
      {tasks.map((task) => (
        <button
          key={task.task_id}
          type="button"
          className="stack"
          data-a2a-task-row={task.task_id}
          data-a2a-task-status={task.status}
          onClick={() => {
            setSelectedTaskId(task.task_id);
            void loadDetail(task.task_id);
          }}
          style={{
            gap: 2,
            textAlign: "left",
            padding: "7px 0",
            border: "none",
            borderTop: "1px solid var(--border)",
            background: "transparent",
            color: "inherit",
            cursor: "pointer",
          }}
        >
          <div className="between">
            <span className="tiny">
              {botLabel(task.to_bot_id)} · {purposeLabel(task.purpose)}
            </span>
            <span className="pill">{statusLabel(task.status)}</span>
          </div>
          <div className="tiny">{safeDisplayText(task.handoff_brief.slice(0, 120))}</div>
        </button>
      ))}
      {selectedTaskId && (
        <>
          {detailError && (
            <div className="banner banner-red" role="alert">
              <span>{detailError}</span>
            </div>
          )}
          {detail && (
            <TaskDetail
              detail={detail}
              loading={detailLoading}
              onRefresh={() => void loadDetail(selectedTaskId)}
            />
          )}
        </>
      )}
    </div>
  );
}

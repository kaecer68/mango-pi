import { useId, useState } from "react";
import type {
  AssistantProfileSummaryView,
  AssistantRouteView,
} from "../../../../shared/types";
import { proposalKindLabel } from "../harnessRail";

const MODE_LABELS: Record<string, string> = {
  intel: "整理資訊",
  collab: "協作修訂",
};

export function AssistantRouteBar(props: {
  route: AssistantRouteView | null;
  profiles: AssistantProfileSummaryView[];
  selectedProfileId: string | null;
  onSelectProfile: (profileId: string | null) => void;
  roleName: string;
  mode: string;
  disabled?: boolean;
}) {
  const { route, profiles, selectedProfileId, onSelectProfile, roleName, mode, disabled } = props;
  const [detailsOpen, setDetailsOpen] = useState(false);
  const labelId = useId();
  const warnings = route?.warnings ?? [];
  const denied = route?.denied ?? [];
  const profileId = route?.profile_id ?? "";
  const source = route?.source ?? "";
  const selectedValue = selectedProfileId ?? "";

  return (
    <section
      className="assistant-route-bar"
      data-testid="assistant-route-bar"
      data-route-profile-id={profileId}
      data-route-source={source}
      data-route-fingerprint={route?.fingerprint ?? ""}
      aria-label="AI 工作模式與路由"
    >
      <div className="assistant-route-head">
        <span className="assistant-route-kicker" id={labelId}>
          AI 工作模式
        </span>
        <span className="assistant-route-name" data-testid="assistant-route-name">
          {route ? route.profile_name : "正在確認"}
        </span>
        {route && (
          <span
            className={`pill assistant-route-source ${route.source === "user_selected" ? "pill-purple" : ""}`}
            data-route-source-label
          >
            {route.source === "user_selected" ? "已指定" : "自動"}
          </span>
        )}
        <button
          type="button"
          className="assistant-route-detail-toggle"
          aria-expanded={detailsOpen}
          aria-controls={`${labelId}-details`}
          onClick={() => setDetailsOpen((open) => !open)}
          disabled={!route}
        >
          {detailsOpen ? "收起" : warnings.length > 0 ? `明細 · ${warnings.length} 提醒` : "明細"}
        </button>
      </div>

      <select
        className="assistant-route-select"
        aria-label="選擇 AI 工作模式"
        value={selectedValue}
        disabled={disabled || !route}
        onChange={(event) => onSelectProfile(event.target.value || null)}
      >
        <option value="">
          {route ? `自動選擇（目前：${route.profile_name}）` : "自動選擇"}
        </option>
        {profiles.map((profile) => (
          <option key={profile.id} value={profile.id}>
            {profile.name} — {profile.description}
          </option>
        ))}
      </select>

      {route && (
        <>
          <div className="assistant-route-meta">
            <span>角色：{roleName || "未指定"}</span>
            <span>模式：{MODE_LABELS[mode] ?? mode}</span>
          </div>
          {warnings.length > 0 && (
            <div className="assistant-route-warnings" role="status">
              {warnings.map((warning, index) => (
                <div
                  key={`${warning.code}-${index}`}
                  className={`assistant-route-warning ${warning.severity === "block" ? "block" : warning.severity === "info" ? "info" : ""}`}
                >
                  {warning.message}
                </div>
              ))}
            </div>
          )}
          {detailsOpen && (
            <div className="assistant-route-details" id={`${labelId}-details`}>
              <div>
                <span className="assistant-route-label">可做的修改</span>
                <span className="assistant-route-values">
                  {route.proposal_kinds.length === 0
                    ? "只能查看，不會直接修改"
                    : route.proposal_kinds.map((kind) => proposalKindLabel(kind)).join("、")}
                </span>
              </div>
              <div>
                <span className="assistant-route-label">技能</span>
                <span className="assistant-route-values">
                  {route.skills.length === 0 ? "無" : route.skills.join("、")}
                </span>
              </div>
              {denied.length > 0 && (
                <div>
                  <span className="assistant-route-label">不允許</span>
                  <span className="assistant-route-values">
                    {denied.map((item) => `${item.capability}（${item.reason}）`).join("、")}
                  </span>
                </div>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}

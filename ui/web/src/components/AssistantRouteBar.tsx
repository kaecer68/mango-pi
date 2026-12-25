import { useId, useState } from "react";
import type {
  AssistantProfileSummaryView,
  AssistantRouteView,
} from "../../../../shared/types";
import { proposalKindLabel } from "../harnessRail";

const MODULE_LABELS: Record<string, string> = {
  "model-settings": "模型設定",
  "role-config": "角色設定",
  "existing-proposals": "既有提案",
  "harness-context": "工作區脈絡",
  "safe-advisory": "安全顧問",
  "asset-context": "資產脈絡",
  "image-generation": "影像生成",
  "visual-qa": "視覺品檢",
  "version-history": "版本歷史",
  lineage: "版本血緣",
};

const TOOL_LABELS: Record<string, string> = {
  inspect_asset: "檢視資產",
  compare_asset: "比較資產",
  analyze_visual: "視覺分析",
};

const MODE_LABELS: Record<string, string> = {
  intel: "情報消化回填",
  collab: "協作修訂",
};

function labelList(
  values: string[],
  labels: Record<string, string>,
  empty = "無",
): string {
  if (values.length === 0) return empty;
  return values.map((value) => labels[value] ?? value).join("、");
}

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
          {route ? route.profile_name : "尚未解析"}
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
          <div className="assistant-route-line">
            <span className="assistant-route-label">模組</span>
            <span className="assistant-route-values">{labelList(route.modules, MODULE_LABELS)}</span>
          </div>
          <div className="assistant-route-line">
            <span className="assistant-route-label">工具</span>
            <span className="assistant-route-values">{labelList(route.tools, TOOL_LABELS)}</span>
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
                <span className="assistant-route-label">提案</span>
                <span className="assistant-route-values">
                  {route.proposal_kinds.length === 0
                    ? "唯讀（不產生 mutation）"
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
                  <span className="assistant-route-label">已限制</span>
                  <span className="assistant-route-values">
                    {denied.map((item) => `${item.capability}（${item.reason}）`).join("、")}
                  </span>
                </div>
              )}
              <div className="tiny">
                版本 rev {route.profile_revision} ｜ 路由 {route.route_id}
              </div>
            </div>
          )}
        </>
      )}
    </section>
  );
}

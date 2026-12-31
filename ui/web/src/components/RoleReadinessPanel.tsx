import { useCallback, useEffect, useState } from "react";
import { api } from "../api";

type RoleReadiness = Awaited<ReturnType<typeof api.getRoleReadiness>>;
type RoleItem = RoleReadiness["roles"][number];

const STATUS_LABELS: Record<string, string> = {
  ready: "已就緒",
  bot_unavailable: "角色設定不可用",
  missing_model_binding: "尚未設定模型",
  model_disabled: "模型尚未啟用",
  credential_missing: "供應商金鑰未就緒",
  capability_gap: "模型能力不足",
};

function statusLabel(status: string): string {
  return STATUS_LABELS[status] ?? "需要檢查";
}

function RoleRow({ role }: { role: RoleItem }) {
  const ok = role.status === "ready";
  return (
    <div
      className="row"
      style={{ alignItems: "flex-start", justifyContent: "space-between", gap: 10 }}
      data-role-readiness={role.role_ref}
    >
      <div style={{ minWidth: 0 }}>
        <div>
          <strong>{role.display_name || role.role_ref}</strong>{" "}
          <span className={`pill ${ok ? "pill-green" : "pill-amber"}`}>{statusLabel(role.status)}</span>
        </div>
        {role.model_binding && (
          <div className="tiny">
            模型：{role.model_binding.provider}/{role.model_binding.model}
            {role.vision_required ? "（需要看圖能力）" : ""}
          </div>
        )}
        {!ok && <div className="tiny">下一步：{role.next_step}</div>}
        {role.warnings.length > 0 && <div className="tiny">{role.warnings.join(" ")}</div>}
      </div>
    </div>
  );
}

export function RoleReadinessPanel({ tenantId }: { tenantId: string | null }) {
  const [report, setReport] = useState<RoleReadiness | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!tenantId) {
      setReport(null);
      setError(null);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      setReport(await api.getRoleReadiness(tenantId));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setLoading(false);
    }
  }, [tenantId]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className="card stack" data-testid="role-readiness-panel">
      <div className="between">
        <div>
          <h2>角色模型就緒</h2>
          <div className="tiny">
            檢查 12 位正式角色的模型綁定、供應商金鑰、模型啟用與看圖能力；不顯示金鑰內容。
          </div>
        </div>
        <button type="button" className="btn btn-sm" onClick={() => void load()} disabled={!tenantId || loading}>
          {loading ? "檢查中…" : "重新檢查"}
        </button>
      </div>
      {!tenantId && <div className="sub">請先選擇客戶後再檢查角色模型就緒狀態。</div>}
      {error && <div className="banner banner-red"><span>{error}</span></div>}
      {report && (
        <>
          <div className="row">
            <span className="pill pill-green">就緒 {report.summary.ready}</span>
            <span className={`pill ${report.summary.blocked > 0 ? "pill-amber" : "pill-green"}`}>
              待處理 {report.summary.blocked}
            </span>
            <span className="tiny">共 {report.summary.total} 位角色</span>
          </div>
          <div className="stack" style={{ gap: 8 }}>
            {report.roles.map((role) => (
              <RoleRow key={role.role_ref} role={role} />
            ))}
          </div>
        </>
      )}
    </div>
  );
}

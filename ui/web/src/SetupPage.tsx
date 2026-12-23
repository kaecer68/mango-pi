import { useEffect, useMemo, useState } from "react";
import type { BackupSnapshotMeta } from "../../../shared/types";
import { api } from "./api";
import { useWorkspace } from "./WorkspaceContext";
import { formatDate, formatUsd, formatNumber } from "./stageMeta";
import { roleLabel } from "./roleMeta";
import { IRefresh } from "./icons3";

type SetupTab = "storage" | "models" | "isolation" | "ledger";

const TABS: Array<{ id: SetupTab; label: string }> = [
  { id: "storage", label: "儲存與備份" },
  { id: "models", label: "全域模型金鑰" },
  { id: "isolation", label: "客戶隔離與熔斷" },
  { id: "ledger", label: "費用帳本" },
];

export function SetupPage() {
  const { tenants, roles, selectedTenantId, refreshAll } = useWorkspace();
  const [tab, setTab] = useState<SetupTab>("storage");
  const [storageRoot, setStorageRoot] = useState("");
  const [storageExists, setStorageExists] = useState(false);
  const [storageError, setStorageError] = useState<string | null>(null);
  const [storageNotice, setStorageNotice] = useState<string | null>(null);
  const [backups, setBackups] = useState<BackupSnapshotMeta[]>([]);
  const [backupNote, setBackupNote] = useState("");
  const [backupBusy, setBackupBusy] = useState(false);
  const [restoringId, setRestoringId] = useState<string | null>(null);

  const loadStorage = async () => {
    try {
      const info = await api.getSetupStorage();
      setStorageRoot(info.tenantsRoot);
      setStorageExists(info.exists);
      setStorageError(null);
    } catch (caught) {
      setStorageError(caught instanceof Error ? caught.message : String(caught));
    }
  };

  const loadBackups = async () => {
    try {
      const res = await api.listBackups();
      setBackups(res.backups ?? []);
    } catch (caught) {
      setStorageError(caught instanceof Error ? caught.message : String(caught));
    }
  };

  useEffect(() => {
    void loadStorage();
    void loadBackups();
  }, []);

  const saveStorage = async () => {
    setStorageError(null);
    setStorageNotice(null);
    try {
      const info = await api.updateSetupStorage(storageRoot.trim());
      setStorageRoot(info.tenantsRoot);
      setStorageExists(info.exists);
      setStorageNotice("已更新執行期客戶資料儲存目錄");
      await loadBackups();
      await refreshAll();
    } catch (caught) {
      setStorageError(caught instanceof Error ? caught.message : String(caught));
    }
  };

  const createBackup = async () => {
    if (backupBusy) return;
    setBackupBusy(true);
    setStorageError(null);
    setStorageNotice(null);
    try {
      const res = await api.createBackup({
        ...(selectedTenantId ? { tenant: selectedTenantId } : {}),
        note: backupNote.trim() || "手動快照備份",
      });
      setBackupNote("");
      setStorageNotice(`已建立備份：${res.backup.id}`);
      await loadBackups();
    } catch (caught) {
      setStorageError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBackupBusy(false);
    }
  };

  const restore = async (id: string) => {
    if (restoringId) return;
    setRestoringId(id);
    setStorageError(null);
    setStorageNotice(null);
    try {
      const res = await api.restoreBackup(id);
      setStorageNotice(`已還原 ${res.restored_files} 個檔案（${res.restored_tenants.join("、")}）`);
      await loadStorage();
      await refreshAll();
    } catch (caught) {
      setStorageError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setRestoringId(null);
    }
  };

  const totalUsage = useMemo(
    () =>
      tenants.reduce(
        (acc, t) => ({
          input: acc.input + Number(t.usage?.input_tokens ?? 0),
          output: acc.output + Number(t.usage?.output_tokens ?? 0),
          media: acc.media + Number(t.usage?.media_units ?? 0),
          cost: acc.cost + Number(t.usage?.estimated_usd ?? 0),
        }),
        { input: 0, output: 0, media: 0, cost: 0 },
      ),
    [tenants],
  );

  const modelAliases = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const role of roles) {
      const alias = role.default_model_alias || "balanced";
      const list = map.get(alias) ?? [];
      list.push(roleLabel(role));
      map.set(alias, list);
    }
    return [...map.entries()].sort(([a], [b]) => a.localeCompare(b));
  }, [roles]);

  return (
    <div className="stack">
      <div className="page-bar">
        <h1>Setup（全域與客戶系統設定）</h1>
        <button type="button" className="btn btn-sm" onClick={() => { void loadStorage(); void loadBackups(); }}>
          <IRefresh width={13} height={13} /> 重新整理
        </button>
      </div>

      <div className="tabs">
        {TABS.map((item) => (
          <button
            type="button"
            key={item.id}
            className={`tab-btn ${tab === item.id ? "active" : ""}`}
            onClick={() => setTab(item.id)}
          >
            {item.label}
          </button>
        ))}
      </div>

      {tab === "storage" && (
        <div className="card stack">
          <div className="between">
            <h2>客戶資料儲存與快照備份</h2>
            <span className={`pill ${storageExists ? "pill-green" : "pill-amber"}`}>
              {storageExists ? "目錄存在" : "目錄尚未存在"}
            </span>
          </div>
          <div className="field">
            <label>客戶資料儲存目錄（tenantsRoot）</label>
            <div className="field-row">
              <input type="text" value={storageRoot} onChange={(e) => setStorageRoot(e.target.value)} aria-label="客戶資料儲存目錄" />
              <button type="button" className="btn btn-grad btn-sm" onClick={() => void saveStorage()}>儲存路徑</button>
            </div>
            <span className="tiny">禁止包含 .. 路徑穿越或指向 symlink；儲存後即時套用於 API 與執行器。</span>
          </div>
          {storageError && <div className="banner banner-red"><span>{storageError}</span></div>}
          {storageNotice && <div className="banner banner-green"><span>{storageNotice}</span></div>}

          <div className="field">
            <label>備份備註</label>
            <div className="field-row">
              <input type="text" value={backupNote} onChange={(e) => setBackupNote(e.target.value)} placeholder="例如：上線前快照" aria-label="備份備註" />
              <button type="button" className="btn btn-grad btn-sm" onClick={() => void createBackup()} disabled={backupBusy}>
                {backupBusy ? "備份中…" : "立即建立備份"}
              </button>
            </div>
          </div>

          <div className="stack-sm">
            <div className="block-tag">可用快照（{backups.length}）</div>
            {backups.map((bk) => (
              <div className="check-row" key={bk.id}>
                <div>
                  <strong>{bk.note || bk.id}</strong>
                  <div className="tiny">
                    {bk.id} ｜ {formatDate(bk.created_at)} ｜ {(bk.size_bytes / 1024).toFixed(1)} KB ｜ {bk.tenant_count} 個客戶
                  </div>
                </div>
                <button type="button" className="btn btn-sm" onClick={() => void restore(bk.id)} disabled={restoringId !== null}>
                  {restoringId === bk.id ? "還原中…" : "還原"}
                </button>
              </div>
            ))}
            {backups.length === 0 && <div className="sub">尚未建立任何快照。</div>}
          </div>
        </div>
      )}

      {tab === "models" && (
        <div className="stack">
          <div className="card stack">
            <h2>全域模型槽位與金鑰邊界</h2>
            <div className="banner banner-amber">
              <span>模型金鑰與 provider 憑證只從伺服器環境變數或客戶獨立憑證命名空間讀取；本頁不顯示任何 secret。</span>
            </div>
            <div className="grid-2">
              {modelAliases.map(([alias, roleNames]) => (
                <div className="card card-sm stack" key={alias}>
                  <div className="between">
                    <strong>{alias}</strong>
                    <span className="pill pill-exec">{roleNames.length} 位角色</span>
                  </div>
                  <div className="chip-wrap">
                    {roleNames.map((name) => (
                      <span className="chip" key={name}>{name}</span>
                    ))}
                  </div>
                </div>
              ))}
              {modelAliases.length === 0 && <div className="sub">尚未載入角色模型槽位。</div>}
            </div>
          </div>
          <div className="card stack">
            <h3>客戶獨立憑證命名空間</h3>
            <table className="hist-table">
              <thead>
                <tr>
                  <th>客戶</th>
                  <th>憑證命名空間</th>
                  <th>合規等級</th>
                </tr>
              </thead>
              <tbody>
                {tenants.map((tenant) => (
                  <tr key={tenant.tenant_id}>
                    <td><strong>{tenant.name || tenant.tenant_id}</strong></td>
                    <td className="inline-code">{tenant.credential_namespace || "—"}</td>
                    <td>{tenant.compliance_level || "standard"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === "isolation" && (
        <div className="stack">
          {tenants.map((tenant) => (
            <div className="card stack" key={tenant.tenant_id}>
              <div className="between">
                <h2>{tenant.name || tenant.tenant_id}</h2>
                <span className={`pill ${tenant.loops_enabled ? "pill-green" : ""}`}>
                  {tenant.loops_enabled ? "例行排程啟用" : "例行排程停用"}
                </span>
              </div>
              <div className="grid-3">
                <div className="ammo-box">
                  <strong>客戶獨立憑證</strong>
                  {tenant.credential_namespace || "—"}
                </div>
                <div className="ammo-box">
                  <strong>合規等級</strong>
                  {tenant.compliance_level || "standard"}
                </div>
                <div className="ammo-box">
                  <strong>預算熔斷</strong>
                  {tenant.default_budget
                    ? `max_turns ${String(tenant.default_budget.max_turns ?? "—")} ｜ max_cost ${String(tenant.default_budget.max_cost_usd ?? "—")} USD`
                    : "使用系統預設"}
                </div>
              </div>
              <div className="tiny">
                客戶品牌：{(tenant.brands ?? []).map((b) => b.brand_id).join("、") || "—"}
              </div>
            </div>
          ))}
          {tenants.length === 0 && <div className="card sub">尚未載入客戶設定。</div>}
        </div>
      )}

      {tab === "ledger" && (
        <div className="stack">
          <div className="grid-4">
            <div className="kpi">
              <span className="kpi-label">總花費</span>
              <span className="kpi-val">{formatUsd(totalUsage.cost)}</span>
            </div>
            <div className="kpi">
              <span className="kpi-label">Input tokens</span>
              <span className="kpi-val">{formatNumber(totalUsage.input)}</span>
            </div>
            <div className="kpi">
              <span className="kpi-label">Output tokens</span>
              <span className="kpi-val">{formatNumber(totalUsage.output)}</span>
            </div>
            <div className="kpi">
              <span className="kpi-label">Media units</span>
              <span className="kpi-val">{formatNumber(totalUsage.media)}</span>
            </div>
          </div>
          {tenants.map((tenant) => {
            const usage = tenant.usage;
            const byRole = usage?.by_role ?? {};
            const roleEntries = Object.entries(byRole);
            return (
              <div className="card stack" key={tenant.tenant_id}>
                <div className="between">
                  <h2>{tenant.name || tenant.tenant_id}・費用帳本</h2>
                  <span className="pill">{formatUsd(usage?.estimated_usd ?? 0)}</span>
                </div>
                {roleEntries.length === 0 ? (
                  <div className="sub">尚無 usage_ledger 明細。</div>
                ) : (
                  <table className="hist-table">
                    <thead>
                      <tr>
                        <th>角色</th>
                        <th>Calls</th>
                        <th>Input</th>
                        <th>Output</th>
                        <th>Media</th>
                        <th>估算花費</th>
                      </tr>
                    </thead>
                    <tbody>
                      {roleEntries.map(([roleId, data]) => (
                        <tr key={roleId}>
                          <td><strong>{roleId}</strong></td>
                          <td>{formatNumber(data.calls ?? 0)}</td>
                          <td>{formatNumber(data.input_tokens ?? 0)}</td>
                          <td>{formatNumber(data.output_tokens ?? 0)}</td>
                          <td>{formatNumber(data.media_units ?? 0)}</td>
                          <td>{formatUsd(data.estimated_usd ?? 0)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

import { useMemo, useState } from "react";
import { api } from "./api";
import { useWorkspace } from "./WorkspaceContext";
import { usePathname, useRouter } from "./router";
import { roleKind, roleLabel, roleStageId, sortRolesForRail } from "./roleMeta";
import { IPlus, IPersonExec, IPersonReview, IClose } from "./icons3";

export function BotRail() {
  const pathname = usePathname();
  const { navigate } = useRouter();
  const {
    roles,
    selectedRoleRef,
    selectedCampaign,
    selectedStageId,
    selectedTenantId,
    setSelectedRoleRef,
    refreshRoles,
    refreshAll,
  } = useWorkspace();
  const [addOpen, setAddOpen] = useState(false);
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [kind, setKind] = useState<"exec" | "review">("exec");
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const isSetup = pathname === "/setup";
  const isTeam = pathname === "/team" || pathname === "/roles";
  const isWorkflow = pathname === "/workflow" || pathname === "/workflows";

  const groups = useMemo(
    () => ({
      exec: sortRolesForRail(roles.filter((r) => roleKind(r) === "exec")),
      review: sortRolesForRail(roles.filter((r) => roleKind(r) === "review")),
    }),
    [roles],
  );

  const badgeFor = (role: (typeof roles)[number]) => {
    const stageId = roleStageId(role);
    if (isWorkflow && selectedRoleRef === (role.ref ?? role.id)) {
      return { cls: roleKind(role), txt: "●" };
    }
    if ((isWorkflow || pathname === "/verify" || pathname.startsWith("/campaigns/")) && stageId && selectedStageId === stageId) {
      return { cls: roleKind(role), txt: "●" };
    }
    if (selectedCampaign && stageId) {
      const st = selectedCampaign.stages?.[stageId]?.status;
      if (st === "waiting_gate" || st === "revised" || st === "stale") {
        return { cls: "warn", txt: "!" };
      }
    }
    return null;
  };

  const onSelect = (ref: string) => {
    if (pathname === "/setup") {
      setSelectedRoleRef(ref);
      navigate("/team");
      return;
    }
    if (isTeam) {
      setSelectedRoleRef(ref);
      return;
    }
    setSelectedRoleRef(selectedRoleRef === ref ? null : ref);
  };

  const removeRole = async (ref: string) => {
    if (!selectedTenantId) return;
    try {
      await api.deleteRole(ref, selectedTenantId);
      if (selectedRoleRef === ref) setSelectedRoleRef(null);
      await refreshAll();
    } catch {
      // 錯誤由右側/頁面訊息呈現；保持列表穩定
      await refreshRoles();
    }
  };

  const openAdd = () => {
    setFormError(null);
    setName("");
    setSlug("");
    setKind("exec");
    setDescription("");
    setAddOpen(true);
  };

  const submitAdd = async () => {
    if (!selectedTenantId) {
      setFormError("尚未載入租戶");
      return;
    }
    const finalName = name.trim();
    const finalSlug = (slug.trim() || finalName)
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "");
    if (!finalName) {
      setFormError("請輸入角色名稱");
      return;
    }
    if (!finalSlug) {
      setFormError("請輸入英文 slug（只允許英數字、-、_）");
      return;
    }
    setBusy(true);
    setFormError(null);
    try {
      const res = await api.createRole({
        tenant: selectedTenantId,
        slug: finalSlug,
        display_name: finalName,
        name: finalName,
        description: description.trim(),
        kind,
        schema: kind === "review" ? "review_verdict.schema.json" : "copy_bundle.schema.json",
        skills: [],
      });
      setAddOpen(false);
      await refreshAll();
      setSelectedRoleRef(res.role.ref);
      if (!isTeam) navigate("/team");
    } catch (caught) {
      setFormError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  };

  return (
    <aside className={`left-rail ${isSetup ? "rail-dimmed" : ""}`} id="leftRail">
      <div className="rail-head">
        <span className="rail-title">AI 團隊</span>
        <button
          type="button"
          className={`rail-all-link ${!selectedRoleRef ? "active" : ""}`}
          onClick={() => setSelectedRoleRef(null)}
          title="取消選取角色"
        >
          全部
        </button>
      </div>
      {isSetup && (
        <div className="rail-dim-note" id="railDimNote">
          系統設定為全域範圍；點角色會切至 Team
        </div>
      )}
      <div className="bot-list">
        {(["exec", "review"] as const).map((group) => {
          const list = groups[group];
          const label = group === "exec" ? "執行專家" : "把關審查官";
          return (
            <div key={group}>
              <div className={`bot-group-label ${group}`}>
                <span>{label}</span>
                <span>{list.length}</span>
              </div>
              {list.map((role) => {
                const ref = role.ref ?? role.id;
                const kind = roleKind(role);
                const selected = selectedRoleRef === ref;
                const badge = badgeFor(role);
                return (
                  <div className="bot-row" key={ref}>
                    <button
                      type="button"
                      className={`bot-item ${selected ? "selected" : ""}`}
                      data-bot-id={ref}
                      onClick={() => onSelect(ref)}
                      title={`${roleLabel(role)} — ${role.description ?? role.stage ?? ""}`}
                    >
                      <span className={`bot-avatar ${kind}`}>
                        {kind === "exec" ? (
                          <IPersonExec width={18} height={18} />
                        ) : (
                          <IPersonReview width={18} height={18} />
                        )}
                        <span className={`bot-dot ${selected ? "ok" : ""}`} />
                      </span>
                      <span className="bot-name">{roleLabel(role)}</span>
                      {badge && <span className={`bot-badge ${badge.cls}`}>{badge.txt}</span>}
                    </button>
                    <button
                      type="button"
                      className="bot-del-mini"
                      title={`刪除角色 ${roleLabel(role)}`}
                      onClick={(event) => {
                        event.stopPropagation();
                        void removeRole(ref);
                      }}
                    >
                      <IClose width={12} height={12} />
                    </button>
                  </div>
                );
              })}
            </div>
          );
        })}
      </div>
      <div className="rail-foot">
        <button type="button" className="add-bot-btn" onClick={openAdd} title="新增角色">
          <IPlus width={15} height={15} />
          <span className="add-bot-text">新增角色</span>
        </button>
      </div>
      {addOpen && (
        <div className="backdrop center-modal" onClick={(e) => e.target === e.currentTarget && setAddOpen(false)}>
          <div className="modal stack">
            <div>
              <h2>新增自訂角色</h2>
              <p className="sub">審查官會自動硬鎖禁止改稿，並綁定裁決 Schema。</p>
            </div>
            <div className="field">
              <label>角色名稱</label>
              <input type="text" value={name} onChange={(e) => setName(e.target.value)} placeholder="例如：法規合規官" />
            </div>
            <div className="field">
              <label>英文 slug</label>
              <input type="text" value={slug} onChange={(e) => setSlug(e.target.value)} placeholder="例如 compliance-officer" />
            </div>
            <div className="field">
              <label>分類</label>
              <select value={kind} onChange={(e) => setKind(e.target.value as "exec" | "review")}>
                <option value="exec">執行專家</option>
                <option value="review">把關審查官</option>
              </select>
            </div>
            <div className="field">
              <label>一句話定位</label>
              <input type="text" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="這個角色負責把關什麼？" />
            </div>
            {formError && <div className="banner banner-red"><span>{formError}</span></div>}
            <div className="row" style={{ justifyContent: "flex-end" }}>
              <button type="button" className="btn" onClick={() => setAddOpen(false)}>取消</button>
              <button type="button" className="btn btn-grad" onClick={() => void submitAdd()} disabled={busy}>
                {busy ? "新增中…" : "新增角色"}
              </button>
            </div>
          </div>
        </div>
      )}
    </aside>
  );
}

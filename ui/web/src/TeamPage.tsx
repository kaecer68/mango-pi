import { useEffect, useMemo, useState } from "react";
import type { ModelBinding, ProviderCenterSnapshot, RoleDetail } from "../../../shared/types";
import { normalizeModelBinding } from "../../../shared/model-binding";
import { suggestionForRole } from "../../../shared/model-capabilities";
import { ApiError, api } from "./api";
import { useWorkspace } from "./WorkspaceContext";
import { useRouter } from "./router";
import { roleKind, roleLabel, skillLabel } from "./roleMeta";
import { ModelBindingPicker } from "./components/ModelBindingPicker";
import {
  cleanModelBinding,
  credentialReadyModelOptions,
  validateModelBindingForSave,
} from "./modelBindingUi";
import { stagePlainLabel } from "./stageMeta";
import { ICheck, ILock, IPersonExec, IPersonReview, IPlus, ITrash } from "./icons3";

interface SkillDraftState {
  skills: string[];
}

export function TeamPage() {
  const { navigate } = useRouter();
  const {
    roles,
    skills,
    selectedTenantId,
    selectedRoleRef,
    setSelectedRoleRef,
    setHarnessRoleIntent,
    dataVersion,
    refreshAll,
    refreshSkills,
  } = useWorkspace();
  const roleSummary = roles.find((r) => r.ref === selectedRoleRef) ?? null;
  const [detail, setDetail] = useState<RoleDetail | null>(null);
  const [providerSnapshot, setProviderSnapshot] = useState<ProviderCenterSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const [displayName, setDisplayName] = useState("");
  const [description, setDescription] = useState("");
  const [modelBinding, setModelBinding] = useState<ModelBinding | undefined>(undefined);
  const [skillDraft, setSkillDraft] = useState<SkillDraftState>({ skills: [] });
  const [maxTurns, setMaxTurns] = useState(10);
  const [maxCost, setMaxCost] = useState("0.08");
  const [allowSearch, setAllowSearch] = useState(false);
  const [retryCap, setRetryCap] = useState(2);
  const [vlmMin, setVlmMin] = useState(0);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerTab, setDrawerTab] = useState<"mounted" | "catalog">("catalog");
  const [restoring, setRestoring] = useState(false);

  const applyRoleDetail = (res: RoleDetail): void => {
    setDetail(res);
    const profile = res.profile ?? {};
    setDisplayName(String(res.display_name || res.name || res.id || ""));
    setDescription(String(profile.description || res.description || ""));
    setModelBinding(
      normalizeModelBinding(
        res.model_binding_source === "bot_store"
          ? res.model_binding
          : (res.model_binding ?? profile.model_binding),
      ),
    );
    setSkillDraft({ skills: [...(res.skills ?? [])] });
    setMaxTurns(Number(profile.default_max_turns ?? res.default_max_turns ?? 10));
    const meta = (res.role_meta ?? {}) as Record<string, unknown>;
    setMaxCost(String(profile.max_cost_usd ?? meta.max_cost_usd ?? "0.08"));
    setAllowSearch(Boolean(profile.allow_web_search ?? meta.allow_web_search));
    setRetryCap(Number(profile.max_retries ?? meta.max_retries ?? 2));
    setVlmMin(Number(profile.vlm_min_score ?? meta.vlm_min_score ?? 0));
    setDrawerOpen(false);
  };

  useEffect(() => {
    let cancelled = false;
    api
      .getSetupProviders()
      .then((snapshot) => {
        if (!cancelled) setProviderSnapshot(snapshot);
      })
      .catch(() => {
        // provider center 載入失敗不阻擋角色設定
      });
    return () => {
      cancelled = true;
    };
  }, [dataVersion]);

  useEffect(() => {
    if (!selectedRoleRef && roles.length > 0) {
      setSelectedRoleRef(roles[0]!.ref ?? roles[0]!.id);
    }
  }, [roles, selectedRoleRef, setSelectedRoleRef]);

  useEffect(() => {
    setHarnessRoleIntent(selectedRoleRef);
  }, [selectedRoleRef, setHarnessRoleIntent]);

  useEffect(() => {
    if (!selectedRoleRef || !selectedTenantId) {
      setDetail(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    api
      .getRoleDetail(selectedRoleRef, selectedTenantId)
      .then((res) => {
        if (cancelled) return;
        applyRoleDetail(res);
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
  }, [selectedRoleRef, selectedTenantId, dataVersion]);

  const kind: "exec" | "review" = roleSummary
    ? roleKind(roleSummary)
    : detail
      ? (detail.ref ?? "").startsWith("reviewers/") || /^CHECKER/.test(detail.stage ?? "") || (detail.id ?? "").includes("auditor")
        ? "review"
        : "exec"
      : "exec";
  const roleSuggestion = suggestionForRole(detail?.ref ?? selectedRoleRef ?? "");
  const roleModelValidation = validateModelBindingForSave(
    modelBinding,
    credentialReadyModelOptions(providerSnapshot),
    roleSuggestion.required,
  );
  const lockedTools = detail?.forbidden_tools_locked ?? [];
  const mountedSkills = skillDraft.skills;
  const availableSkills = useMemo(() => {
    const map = new Map<string, { name: string; source: string; description?: string }>();
    for (const s of skills) map.set(s.name, { name: s.name, source: s.source, description: s.description });
    for (const name of mountedSkills) {
      if (!map.has(name)) map.set(name, { name, source: "自訂", description: "已掛載於角色設定" });
    }
    return [...map.values()].sort((a, b) => a.name.localeCompare(b.name));
  }, [skills, mountedSkills]);

  const toggleSkill = (name: string) => {
    setSkillDraft((prev) => ({
      skills: prev.skills.includes(name)
        ? prev.skills.filter((x) => x !== name)
        : [...prev.skills, name],
    }));
  };

  const save = async () => {
    if (!selectedRoleRef || !selectedTenantId || !detail || saving) return;
    const suggestion = suggestionForRole(detail.ref ?? selectedRoleRef);
    // 2026-12-26 UX 決策：角色未綁定模型時允許先儲存其他欄位；只有已選 binding 才驗證能力。
    if (modelBinding) {
      const validationError = validateModelBindingForSave(
        modelBinding,
        credentialReadyModelOptions(providerSnapshot),
        suggestion.required,
      );
      if (validationError) {
        setNotice(null);
        setError(validationError);
        return;
      }
    }
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const original = detail.skills ?? [];
      const added = mountedSkills.filter((s) => !original.includes(s));
      const removed = original.filter((s) => !mountedSkills.includes(s));
      const baseMeta = (detail.role_meta ?? {}) as Record<string, unknown>;
      const binding = modelBinding ? cleanModelBinding(modelBinding) : undefined;
      const res = await api.updateRole(
        selectedRoleRef,
        selectedTenantId,
        {
          display_name: displayName.trim(),
          description: description.trim(),
          ...(binding ? { model_binding: binding } : {}),
          default_max_turns: Number(maxTurns) || 10,
          ...(added.length > 0 ? { skills_add: added } : {}),
          ...(removed.length > 0 ? { skills_remove: removed } : {}),
          role_meta: {
            ...baseMeta,
            max_cost_usd: Number(maxCost) || 0,
            allow_web_search: allowSearch,
            max_retries: Number(retryCap) || 1,
            vlm_min_score: Number(vlmMin) || 0,
          },
        },
        { expectedSha256: detail.sha256 },
      );
      setNotice("角色設定已儲存");
      await refreshAll();
      await refreshSkills();
      const fresh = await api.getRoleDetail(selectedRoleRef, selectedTenantId);
      applyRoleDetail(fresh);
      if (res.role?.display_name) setDisplayName(res.role.display_name);
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 409) {
        setError("此角色已在其他頁面被修改；已重新載入最新版本，請確認後再儲存。");
        if (selectedTenantId) {
          try {
            const fresh = await api.getRoleDetail(selectedRoleRef, selectedTenantId);
            applyRoleDetail(fresh);
          } catch {
            // ignore reload error
          }
        }
      } else if (caught instanceof ApiError && caught.status === 400) {
        setError(caught.message);
      } else {
        setError(caught instanceof Error ? caught.message : String(caught));
      }
    } finally {
      setSaving(false);
    }
  };

  const removeRole = async () => {
    if (!selectedRoleRef || !selectedTenantId) return;
    try {
      await api.deleteRole(selectedRoleRef, selectedTenantId);
      setSelectedRoleRef(null);
      await refreshAll();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  };

  const restoreDefaults = async () => {
    if (!selectedTenantId || restoring) return;
    setRestoring(true);
    setError(null);
    try {
      await api.restoreRoleDefaults(selectedTenantId);
      setNotice("已還原租戶角色預設值");
      await refreshAll();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setRestoring(false);
    }
  };

  const roleMeta = (detail?.role_meta ?? {}) as Record<string, unknown>;
  const handoff = Array.isArray(roleMeta.handoff) ? (roleMeta.handoff as string[]) : [];
  const owns = Array.isArray(roleMeta.owns) ? (roleMeta.owns as string[]) : [];
  const intelType = typeof roleMeta.intel_type === "string" ? roleMeta.intel_type : "";

  return (
    <div className="stack">
      <div className="page-bar">
        <div className="row" style={{ gap: 10 }}>
          <span className={`bot-avatar ${kind}`} style={{ width: 38, height: 38 }}>
            {kind === "exec" ? <IPersonExec width={18} height={18} /> : <IPersonReview width={18} height={18} />}
          </span>
          <div>
            <div className="row" style={{ gap: 8 }}>
              <h1>{detail?.display_name || displayName || roleLabel(roleSummary) || "Team"}</h1>
              <span className={`pill ${kind === "exec" ? "pill-exec" : "pill-review"}`}>
                {kind === "exec" ? "執行專家" : "把關審查官"}
              </span>
              {detail?.stage && <span className="pill">主場：{stagePlainLabel(detail.stage)}</span>}
            </div>
          </div>
        </div>
        <div className="row">
          <button type="button" className="btn btn-sm" onClick={() => navigate("/")}>績效</button>
          <button type="button" className="btn btn-sm" onClick={() => void restoreDefaults()} disabled={restoring}>
            {restoring ? "還原中…" : "還原預設"}
          </button>
          <button type="button" className="btn btn-red btn-sm" onClick={() => void removeRole()}>
            <ITrash width={13} height={13} /> 刪除角色
          </button>
        </div>
      </div>

      {error && <div className="banner banner-red"><span>{error}</span></div>}
      {notice && <div className="banner banner-green"><span>{notice}</span></div>}
      {loading && !detail && <div className="card sub">正在載入角色設定…</div>}
      {!selectedRoleRef && !loading && (
        <div className="card empty-card">
          <div>尚未選擇角色。</div>
          <button type="button" className="btn btn-grad" onClick={() => roles[0] && setSelectedRoleRef(roles[0].ref ?? roles[0].id)}>
            選取第一位角色
          </button>
        </div>
      )}

      {detail && (
        <div className="stack">
          <div className="card stack">
            <h3>角色定位</h3>
            <div className="grid-2">
              <div className="field">
                <label>顯示名稱</label>
                <input type="text" value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
              </div>
              <div className="field">
                <label>一句話定位</label>
                <input type="text" value={description} onChange={(e) => setDescription(e.target.value)} />
              </div>
            </div>
            <div className="grid-3">
              <div className="ammo-box">
                <strong>主要職責</strong>
                {owns.length ? owns.join("；") : detail.description || "依角色職責執行"}
              </div>
              <div className="ammo-box">
                <strong>交給下一關</strong>
                {handoff.length ? handoff.join("；") : "依流程交給下一關"}
              </div>
              <div className="ammo-box">
                <strong>關注的資訊</strong>
                {intelType || "依上游鎖定事實與品牌紅線"}
              </div>
            </div>
            <details className="tiny">
              <summary>技術資訊</summary>
              <div className="inline-code">ref: {detail.ref} ｜ 版本: {detail.sha256?.slice(0, 12) ?? "—"}</div>
            </details>
          </div>

          <div className="card stack">
            <div className="between">
              <h3>模型</h3>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => navigate("/setup?tab=models")}
              >
                前往模型設定
              </button>
            </div>
            {!modelBinding && (
              <div className="banner banner-amber" style={{ margin: 0 }} role="status">
                <span>
                  此角色尚未設定模型；請從已啟用的模型清單選擇要使用的供應商與模型。
                </span>
              </div>
            )}
            <ModelBindingPicker
              id="team-role-model-picker"
              label="角色模型（供應商 / 模型）"
              options={credentialReadyModelOptions(providerSnapshot)}
              value={modelBinding}
              onChange={(next) => {
                setModelBinding(next);
                if (notice) setNotice(null);
              }}
              requiredCapabilities={roleSuggestion.required}
              suggestedCapabilities={roleSuggestion.suggested}
              hint={roleSuggestion.hint}
            />
            {modelBinding && roleModelValidation && providerSnapshot && (
              <div className="banner banner-red" style={{ margin: 0 }} role="alert">
                <span>{roleModelValidation}</span>
              </div>
            )}
          </div>

          <div className="card stack">
            <div className="between">
              <h3>技能（{mountedSkills.length}）</h3>
              <button type="button" className="btn btn-grad btn-sm" onClick={() => { setDrawerOpen(true); setDrawerTab("catalog"); void refreshSkills(); }}>
                <IPlus width={13} height={13} /> 掛載技能
              </button>
            </div>
            <div className="chip-wrap">
              {mountedSkills.length === 0 && <span className="sub">尚未掛載技能</span>}
              {mountedSkills.map((skill) => (
                <span className="chip" key={skill}>
                  {skillLabel(skill)}
                  <button type="button" title="卸載" onClick={() => toggleSkill(skill)}>×</button>
                </span>
              ))}
            </div>
            <span className="tiny">可從右側 AI 工作區新增技能；儲存後套用到這個角色。</span>
          </div>

          <div className="card stack">
            <h3>進階設定</h3>
            <div className="grid-3">
              <div className="field">
                <label>最多執行回合</label>
                <input type="number" min={1} value={maxTurns} onChange={(e) => setMaxTurns(Number(e.target.value))} />
              </div>
              <div className="field">
                <label>單次費用上限（USD）</label>
                <input type="number" step="0.01" min={0} value={maxCost} onChange={(e) => setMaxCost(e.target.value)} />
              </div>
              <div className="field">
                <label>聯網搜尋</label>
                <button type="button" className={`btn btn-sm ${allowSearch ? "btn-green" : ""}`} style={{ height: 36 }} onClick={() => setAllowSearch((v) => !v)}>
                  {allowSearch ? "允許聯網" : "停用聯網"}
                </button>
              </div>
              <div className="field">
                <label>自動重試上限（次）</label>
                <input type="number" min={0} value={retryCap} onChange={(e) => setRetryCap(Number(e.target.value))} />
              </div>
              <div className="field">
                <label>視覺品檢最低分數</label>
                <input type="number" min={0} max={100} value={vlmMin} onChange={(e) => setVlmMin(Number(e.target.value))} />
              </div>
            </div>
            {kind === "review" ? (
              <div className="banner banner-amber" style={{ margin: 0 }}>
                <span>
                  <ILock width={14} height={14} style={{ display: "inline", marginRight: 6 }} />
                  審查官只能審查與提供意見，不會直接修改草稿。
                  {lockedTools.length > 0 && (
                    <details className="tiny" style={{ marginTop: 4 }}>
                      <summary>技術資訊</summary>
                      <span>{lockedTools.join("、")}</span>
                    </details>
                  )}
                </span>
              </div>
            ) : (
              <div className="banner banner-exec" style={{ margin: 0 }}>
                <span>角色產出只會寫入目前客戶的專案資料。</span>
              </div>
            )}
            <div className="row" style={{ justifyContent: "flex-end" }}>
              <button type="button" className="btn btn-grad" onClick={() => void save()} disabled={saving}>
                <ICheck width={14} height={14} /> {saving ? "儲存中…" : "儲存角色設定"}
              </button>
            </div>
          </div>
        </div>
      )}

      {drawerOpen && (
        <div className="backdrop" onClick={(e) => e.target === e.currentTarget && setDrawerOpen(false)}>
          <div className="drawer">
            <div className="drawer-head">
              <h2>選擇技能</h2>
              <button type="button" className="icon-only" style={{ width: 28, height: 28 }} onClick={() => setDrawerOpen(false)}>×</button>
            </div>
            <div className="drawer-body">
              <div className="tabs" style={{ marginBottom: 4 }}>
                <button type="button" className={`tab-btn ${drawerTab === "catalog" ? "active" : ""}`} onClick={() => setDrawerTab("catalog")}>
                  技能庫（{availableSkills.length}）
                </button>
                <button type="button" className={`tab-btn ${drawerTab === "mounted" ? "active" : ""}`} onClick={() => setDrawerTab("mounted")}>
                  已掛載（{mountedSkills.length}）
                </button>
              </div>
              {drawerTab === "catalog" ? (
                availableSkills.map((skill) => {
                  const on = mountedSkills.includes(skill.name);
                  return (
                    <label className={`opt-card ${on ? "checked" : ""}`} key={skill.name}>
                      <input type="checkbox" checked={on} onChange={() => toggleSkill(skill.name)} />
                      <div>
                        <strong>{skillLabel(skill.name)}</strong>
                        <div className="tiny">{skill.source === "registry" ? "內建技能" : "自訂技能"} ｜ {skill.description || "可用技能"}</div>
                      </div>
                    </label>
                  );
                })
              ) : mountedSkills.length === 0 ? (
                <div className="sub">尚未掛載技能，請從技能庫勾選。</div>
              ) : (
                mountedSkills.map((name) => (
                  <div className="check-row" key={name}>
                    <span>{skillLabel(name)}</span>
                    <button type="button" className="btn btn-sm" onClick={() => toggleSkill(name)}>卸載</button>
                  </div>
                ))
              )}
            </div>
            <div className="drawer-foot">
              <button type="button" className="btn btn-grad" onClick={() => setDrawerOpen(false)}>完成</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

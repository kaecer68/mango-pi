import { useCallback, useEffect, useMemo, useState } from "react";
import type { RoleDetail, RoleSummary, TenantSummary } from "../../../shared/types";
import { api } from "./api";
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
  LockedRule,
  LoadingState,
  MarkdownPreview,
  Select,
  cn,
} from "./ui";
import { IconAlert, IconLock, IconRefresh, IconShield } from "./icons";

const APPEND_MARKER = "<!-- TENANT OVERRIDE APPEND -->";

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function RolesReadOnlyPage() {
  const [tenants, setTenants] = useState<TenantSummary[]>([]);
  const [tenant, setTenant] = useState("");
  const [roles, setRoles] = useState<RoleSummary[]>([]);
  const [selectedRef, setSelectedRef] = useState("");
  const [detail, setDetail] = useState<RoleDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [detailLoading, setDetailLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);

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

  const loadRoles = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await api.getRoles(tenant || undefined);
      setRoles(list);
      setSelectedRef((prev) => (prev && list.some((r) => r.ref === prev) ? prev : list[0]?.ref ?? ""));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setLoading(false);
    }
  }, [tenant]);

  useEffect(() => {
    void loadRoles();
  }, [loadRoles]);

  useEffect(() => {
    if (!selectedRef) {
      setDetail(null);
      return;
    }
    let cancelled = false;
    setDetailLoading(true);
    setDetailError(null);
    api
      .getRoleDetail(selectedRef, tenant || undefined)
      .then((data) => {
        if (!cancelled) setDetail(data);
      })
      .catch((caught) => {
        if (!cancelled) {
          setDetail(null);
          setDetailError(caught instanceof Error ? caught.message : String(caught));
        }
      })
      .finally(() => {
        if (!cancelled) setDetailLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedRef, tenant]);

  const makers = useMemo(() => roles.filter((role) => !role.ref.startsWith("reviewers/")), [roles]);
  const reviewers = useMemo(() => roles.filter((role) => role.ref.startsWith("reviewers/")), [roles]);

  const effective = detail ? asRecord(detail.profile) : {};
  const base = detail ? asRecord(detail.base_profile) : {};
  const effectiveRules = asRecord(effective.output_rules);
  const baseRules = asRecord(base.output_rules);
  const effectiveSkills = detail?.skills ?? [];
  const baseSkills = Array.isArray(base.skills) ? (base.skills as unknown[]).map(String) : [];
  const overlayParts = detail?.overlay.split(APPEND_MARKER) ?? [];
  const hasAppend = Boolean(detail?.append_override_path) || overlayParts.length > 1;
  const appendContent = overlayParts.length > 1 ? overlayParts.slice(1).join(APPEND_MARKER).trim() : "";
  const effectiveOverlayBase = overlayParts[0]?.trim() ?? "";

  return (
    <div className="space-y-5">
      <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-end">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-2 text-[11px] font-bold uppercase tracking-[0.22em] text-[#45e6b4]">
              <IconShield className="h-3.5 w-3.5" /> Roles
            </div>
            <Badge tone="violet">唯讀檢視（M4B 開放線上編輯）</Badge>
          </div>
          <h1 className="mt-2 text-3xl font-extrabold tracking-tight text-slate-50">角色管理</h1>
          <p className="mt-2 max-w-2xl text-sm text-[#93a1b4]">
            檢視引擎預設角色與租戶 override 後的最終生效值、Skills patch、overlay 追加段，以及不可覆寫的
            forbidden_tools 紅線。
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Field label="租戶視角" className="min-w-[240px]">
            <Select value={tenant} onChange={(event) => setTenant(event.target.value)}>
              <option value="">引擎預設（無租戶覆寫）</option>
              {tenants.map((item) => (
                <option key={item.tenant_id} value={item.tenant_id}>
                  {item.name ?? item.tenant_id}（{item.tenant_id}）
                </option>
              ))}
            </Select>
          </Field>
          <Button variant="secondary" onClick={() => void loadRoles()} loading={loading}>
            <IconRefresh className="h-4 w-4" /> 重新整理
          </Button>
        </div>
      </div>

      {error && <ErrorState message={error} onRetry={() => void loadRoles()} />}

      {loading && roles.length === 0 ? (
        <LoadingState label="正在載入角色清單…" />
      ) : roles.length === 0 ? (
        <EmptyState title="找不到角色" description="registry/roles 底下沒有 profile.yaml。" />
      ) : (
        <div className="grid gap-4 xl:grid-cols-[320px_minmax(0,1fr)]">
          <div className="space-y-3">
            {[
              { label: "Maker 角色", list: makers, tone: "ok" as const },
              { label: "Reviewer 角色", list: reviewers, tone: "info" as const },
            ].map((group) => (
              <Card key={group.label}>
                <CardHeader className="flex flex-row items-center justify-between py-3">
                  <CardTitle className="text-sm">{group.label}</CardTitle>
                  <Badge tone={group.tone}>{group.list.length}</Badge>
                </CardHeader>
                <CardContent className="space-y-1.5 p-3 pt-0">
                  {group.list.map((role) => {
                    const active = role.ref === selectedRef;
                    return (
                      <button
                        key={role.ref}
                        type="button"
                        onClick={() => setSelectedRef(role.ref)}
                        className={cn(
                          "w-full rounded-xl border px-3 py-2.5 text-left transition-colors",
                          active
                            ? "border-[#45e6b4] bg-[#102a24]"
                            : "border-[#223040] bg-[#0a0f16] hover:border-[#354a61] hover:bg-[#0e1620]",
                        )}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className={cn("truncate text-xs font-bold", active ? "text-[#9fe9d8]" : "text-slate-200")}>
                            {role.name ?? role.id}
                          </span>
                          {role.has_override ? (
                            <Badge tone="warn">租戶覆寫</Badge>
                          ) : (
                            <Badge tone="outline">預設</Badge>
                          )}
                        </div>
                        <div className="mt-0.5 truncate font-mono text-[10px] text-[#718096]">
                          {role.ref}
                        </div>
                        <div className="mt-1 flex flex-wrap gap-1">
                          {role.skills.slice(0, 4).map((skill) => (
                            <span
                              key={skill}
                              className="rounded-md bg-[#111a26] px-1.5 py-0.5 text-[9px] text-[#8d9aad]"
                            >
                              {skill}
                            </span>
                          ))}
                          {role.skills.length > 4 && (
                            <span className="text-[9px] text-[#64748b]">+{role.skills.length - 4}</span>
                          )}
                        </div>
                      </button>
                    );
                  })}
                </CardContent>
              </Card>
            ))}
          </div>

          <div className="min-w-0 space-y-3">
            {detailLoading && !detail ? (
              <LoadingState label="正在載入角色詳情…" />
            ) : detailError ? (
              <ErrorState message={detailError} onRetry={() => setSelectedRef((prev) => prev)} />
            ) : detail ? (
              <>
                <Card>
                  <CardHeader>
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div>
                        <div className="flex flex-wrap items-center gap-2">
                          <CardTitle className="text-lg">{detail.name ?? detail.id}</CardTitle>
                          <Badge tone="outline">{detail.ref}</Badge>
                          {detail.stage && <Badge tone="info">{detail.stage}</Badge>}
                          {detail.has_override ? (
                            <Badge tone="warn">已套用租戶覆寫</Badge>
                          ) : (
                            <Badge>引擎預設</Badge>
                          )}
                        </div>
                        <p className="mt-1.5 text-xs leading-relaxed text-[#9fb0c1]">
                          {String(effective.description ?? detail.description ?? "（無描述）")}
                        </p>
                      </div>
                    </div>
                  </CardHeader>
                  <CardContent className="space-y-4">
                    <div className="grid gap-3 md:grid-cols-2">
                      <div className="rounded-xl border border-[#1d2837] bg-[#0a0f16] p-3">
                        <div className="text-[10px] font-bold uppercase tracking-wider text-[#64748b]">
                          生效值（Effective）
                        </div>
                        <div className="mt-2 space-y-1.5 text-xs">
                          <div>
                            <span className="text-[#64748b]">name：</span>
                            {String(effective.name ?? "—")}
                          </div>
                          <div>
                            <span className="text-[#64748b]">model_alias：</span>
                            {String(effective.model_alias ?? "（依 pipeline/stage 決定）")}
                          </div>
                          <div>
                            <span className="text-[#64748b]">output language：</span>
                            {String(effectiveRules.language ?? "—")}
                          </div>
                        </div>
                      </div>
                      <div className="rounded-xl border border-[#1d2837] bg-[#0a0f16] p-3">
                        <div className="text-[10px] font-bold uppercase tracking-wider text-[#64748b]">
                          引擎預設（Base）
                        </div>
                        <div className="mt-2 space-y-1.5 text-xs">
                          <div>
                            <span className="text-[#64748b]">name：</span>
                            {String(base.name ?? "—")}
                          </div>
                          <div>
                            <span className="text-[#64748b]">model_alias：</span>
                            {String(base.model_alias ?? "（未指定）")}
                          </div>
                          <div>
                            <span className="text-[#64748b]">output language：</span>
                            {String(baseRules.language ?? "—")}
                          </div>
                        </div>
                      </div>
                    </div>

                    <div>
                      <div className="mb-2 flex flex-wrap items-center gap-2 text-xs font-semibold text-slate-300">
                        生效 Skills
                        {detail.has_override && <Badge tone="warn">已套用 patch</Badge>}
                      </div>
                      <div className="grid gap-3 md:grid-cols-2">
                        <div className="rounded-xl border border-[#1d2837] bg-[#0a0f16] p-3">
                          <div className="text-[10px] uppercase tracking-wider text-[#64748b]">Base skills</div>
                          <div className="mt-1.5 flex flex-wrap gap-1.5">
                            {baseSkills.length > 0 ? (
                              baseSkills.map((skill) => (
                                <Badge key={skill} tone={effectiveSkills.includes(skill) ? "neutral" : "danger"}>
                                  {effectiveSkills.includes(skill) ? skill : `${skill}（移除）`}
                                </Badge>
                              ))
                            ) : (
                              <span className="text-xs text-[#718096]">（無）</span>
                            )}
                          </div>
                        </div>
                        <div className="rounded-xl border border-[#1f3b35] bg-[#0a1714] p-3">
                          <div className="text-[10px] uppercase tracking-wider text-[#7df0cd]">Effective skills</div>
                          <div className="mt-1.5 flex flex-wrap gap-1.5">
                            {effectiveSkills.length > 0 ? (
                              effectiveSkills.map((skill) => (
                                <Badge key={skill} tone={baseSkills.includes(skill) ? "ok" : "warn"}>
                                  {baseSkills.includes(skill) ? skill : `${skill}（新增）`}
                                </Badge>
                              ))
                            ) : (
                              <span className="text-xs text-[#718096]">（無）</span>
                            )}
                          </div>
                        </div>
                      </div>
                    </div>

                    <div className="grid gap-3 md:grid-cols-2">
                      <LockedRule tools={detail.forbidden_tools_locked} />
                      <div className="rounded-xl border border-[#1d2837] bg-[#0a0f16] p-3">
                        <div className="flex items-center gap-2 text-xs font-bold text-slate-300">
                          工具白名單（最終）
                        </div>
                        <div className="mt-2 space-y-1.5 text-[11px] text-[#9fb0c1]">
                          <div>
                            <span className="text-[#64748b]">must_use_tools：</span>
                            {Array.isArray(effectiveRules.must_use_tools)
                              ? (effectiveRules.must_use_tools as unknown[]).join("、")
                              : "—"}
                          </div>
                          <div>
                            <span className="text-[#64748b]">allowed_tools：</span>
                            {Array.isArray(effectiveRules.allowed_tools)
                              ? (effectiveRules.allowed_tools as unknown[]).join("、")
                              : "—"}
                          </div>
                        </div>
                        {detail.overridden_fields.length > 0 && (
                          <div className="mt-3 flex flex-wrap items-center gap-1.5 text-[10px] text-[#8d9aad]">
                            <span>已覆寫欄位：</span>
                            {detail.overridden_fields.map((field) => (
                              <Badge key={field} tone="warn">
                                {field}
                              </Badge>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>

                    {detail.has_override && (
                      <div className="rounded-xl border border-[#4a3c1d] bg-[#1c1609] p-3 text-[11px] text-[#ebc878]">
                        <div className="flex flex-wrap items-center gap-2 font-bold">
                          <IconAlert className="h-3.5 w-3.5" /> 租戶覆寫來源
                        </div>
                        <div className="mt-1 break-all font-mono text-[10px]">
                          profile：{detail.override_path ?? "—"}
                        </div>
                        <div className="break-all font-mono text-[10px]">
                          overlay：{detail.append_override_path ?? "—"}
                        </div>
                      </div>
                    )}
                  </CardContent>
                </Card>

                <Card>
                  <CardHeader>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <CardTitle className="text-sm">Overlay（Layer 3 角色指示）</CardTitle>
                      {hasAppend && <Badge tone="warn">含租戶追加段 overlay.append.md</Badge>}
                    </div>
                  </CardHeader>
                  <CardContent className="space-y-3">
                    <div className="rounded-xl border border-[#223040] bg-[#0a0f16] p-3">
                      <div className="mb-2 text-[10px] font-bold uppercase tracking-wider text-[#64748b]">
                        引擎 overlay.md
                      </div>
                      <MarkdownPreview content={detail.base_overlay || effectiveOverlayBase} />
                    </div>
                    {hasAppend && (
                      <div className="rounded-xl border border-[#71551e] bg-[#241d0c] p-3">
                        <div className="mb-2 flex items-center gap-2 text-[10px] font-bold uppercase tracking-wider text-[#f5c45e]">
                          <IconLock className="h-3 w-3" /> 租戶追加段（尾部追加，不覆寫前段）
                        </div>
                        <MarkdownPreview content={appendContent || detail.overlay} />
                      </div>
                    )}
                  </CardContent>
                </Card>

                <Card>
                  <CardHeader className="pb-3">
                    <CardTitle className="text-sm">引用反查</CardTitle>
                  </CardHeader>
                  <CardContent>
                    {(detail.referenced_by ?? []).length === 0 ? (
                      <div className="text-xs text-[#718096]">目前沒有 workflow 或 task 引用此角色。</div>
                    ) : (
                      <div className="flex flex-wrap gap-1.5">
                        {(detail.referenced_by ?? []).map((ref) => (
                          <span
                            key={ref}
                            className="rounded-lg border border-[#2a3a4e] bg-[#111a26] px-2 py-1 font-mono text-[10px] text-[#a8b8ca]"
                          >
                            {ref}
                          </span>
                        ))}
                      </div>
                    )}
                  </CardContent>
                </Card>
              </>
            ) : (
              <EmptyState title="請選擇角色" />
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export default RolesReadOnlyPage;

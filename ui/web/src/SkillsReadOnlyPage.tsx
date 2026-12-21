import { useEffect, useMemo, useState } from "react";
import type { SkillDetail, SkillSummary } from "../../../shared/types";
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
  InfoBanner,
  Input,
  LoadingState,
  MarkdownPreview,
  Select,
  cn,
} from "./ui";
import { IconAlert, IconBook, IconRefresh, IconSearch, IconShield } from "./icons";

export function SkillsReadOnlyPage() {
  const [skills, setSkills] = useState<SkillSummary[]>([]);
  const [selectedName, setSelectedName] = useState("");
  const [detail, setDetail] = useState<SkillDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [detailLoading, setDetailLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [source, setSource] = useState<"all" | "home" | "registry">("all");
  const [mountedOnly, setMountedOnly] = useState(false);
  const [viewMode, setViewMode] = useState<"markdown" | "raw">("markdown");

  const load = async () => {
    setLoading(true);
    setListError(null);
    try {
      const list = await api.getSkills();
      setSkills(list);
      setSelectedName((prev) => (prev && list.some((s) => s.name === prev) ? prev : list[0]?.name ?? ""));
    } catch (caught) {
      setListError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  useEffect(() => {
    if (!selectedName) {
      setDetail(null);
      return;
    }
    let cancelled = false;
    setDetailLoading(true);
    setDetailError(null);
    api
      .getSkill(selectedName)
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
  }, [selectedName]);

  const filtered = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    return skills.filter((skill) => {
      if (source !== "all" && skill.source !== source) return false;
      if (mountedOnly && skill.mounted_roles.length === 0) return false;
      if (!keyword) return true;
      return (
        skill.name.toLowerCase().includes(keyword) ||
        (skill.description ?? "").toLowerCase().includes(keyword) ||
        skill.mounted_roles.some((role) => role.toLowerCase().includes(keyword)) ||
        skill.interaction_conflicts.some((line) => line.toLowerCase().includes(keyword))
      );
    });
  }, [skills, query, source, mountedOnly]);

  const counts = useMemo(
    () => ({
      all: skills.length,
      home: skills.filter((skill) => skill.source === "home").length,
      registry: skills.filter((skill) => skill.source === "registry").length,
      mounted: skills.filter((skill) => skill.mounted_roles.length > 0).length,
      conflicts: skills.filter((skill) => skill.interaction_conflicts.length > 0).length,
    }),
    [skills],
  );

  return (
    <div className="space-y-5">
      <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-end">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-2 text-[11px] font-bold uppercase tracking-[0.22em] text-[#45e6b4]">
              <IconBook className="h-3.5 w-3.5" /> Skills
            </div>
            <Badge tone="info">唯讀技能庫</Badge>
          </div>
          <h1 className="mt-2 text-3xl font-extrabold tracking-tight text-slate-50">技能庫</h1>
          <p className="mt-2 max-w-2xl text-sm text-[#93a1b4]">
            掃描 homeSkillsDir 與 registry/skills，檢視完整 SKILL.md、已掛載角色反查，以及互動衝突語句提示（已由 Layer 1
            runtime contract 優先級壓制）。
          </p>
        </div>
        <Button variant="secondary" onClick={() => void load()} loading={loading}>
          <IconRefresh className="h-4 w-4" /> 重新整理
        </Button>
      </div>

      <Card>
        <CardContent className="grid gap-3 p-4 md:grid-cols-[1fr_160px_auto] md:items-end">
          <Field label="關鍵字篩選">
            <div className="relative">
              <IconSearch className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#64748b]" />
              <Input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="搜尋技能名稱、描述、已掛載角色或衝突語句…"
                className="pl-9"
              />
            </div>
          </Field>
          <Field label="來源">
            <Select value={source} onChange={(event) => setSource(event.target.value as typeof source)}>
              <option value="all">全部（{counts.all}）</option>
              <option value="home">homeSkillsDir（{counts.home}）</option>
              <option value="registry">registry/skills（{counts.registry}）</option>
            </Select>
          </Field>
          <label className="flex h-10 cursor-pointer items-center gap-2 rounded-xl border border-[#2a3647] bg-[#0a0f16] px-3 text-xs font-semibold text-[#9eacbd]">
            <input
              type="checkbox"
              checked={mountedOnly}
              onChange={(event) => setMountedOnly(event.target.checked)}
              className="h-3.5 w-3.5 accent-[#45e6b4]"
            />
            僅看已掛載（{counts.mounted}）
          </label>
        </CardContent>
      </Card>

      {listError && <ErrorState message={listError} onRetry={() => void load()} />}

      {loading && skills.length === 0 ? (
        <LoadingState label="正在掃描技能庫…" />
      ) : (
        <div className="grid gap-4 xl:grid-cols-[340px_minmax(0,1fr)]">
          <Card className="overflow-hidden">
            <CardHeader className="flex flex-row items-center justify-between border-b border-[#1a2432] py-3">
              <CardTitle className="text-sm">技能清單</CardTitle>
              <Badge tone="outline">{filtered.length} / {skills.length}</Badge>
            </CardHeader>
            <div className="max-h-[70vh] space-y-1 overflow-y-auto p-2">
              {filtered.length === 0 ? (
                <EmptyState title="沒有符合條件的技能" className="m-2 border-0 py-8" />
              ) : (
                filtered.map((skill) => {
                  const active = skill.name === selectedName;
                  const hasConflict = skill.interaction_conflicts.length > 0;
                  return (
                    <button
                      key={`${skill.source}:${skill.name}`}
                      type="button"
                      onClick={() => setSelectedName(skill.name)}
                      className={cn(
                        "w-full rounded-xl border px-3 py-2.5 text-left transition-colors",
                        active
                          ? "border-[#45e6b4] bg-[#102a24]"
                          : "border-transparent hover:border-[#2a3a4e] hover:bg-[#101823]",
                      )}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className={cn("truncate text-xs font-bold", active ? "text-[#9fe9d8]" : "text-slate-200")}>
                          {skill.name}
                        </span>
                        <div className="flex shrink-0 items-center gap-1">
                          {hasConflict && (
                            <span title="偵測到互動衝突語句" className="text-[#62b6ff]">
                              <IconAlert className="h-3.5 w-3.5" />
                            </span>
                          )}
                          <Badge tone={skill.source === "home" ? "info" : "violet"}>
                            {skill.source}
                          </Badge>
                        </div>
                      </div>
                      {skill.description && (
                        <div className="mt-1 line-clamp-2 text-[11px] leading-relaxed text-[#7f8fa4]">
                          {skill.description}
                        </div>
                      )}
                      <div className="mt-1.5 flex flex-wrap items-center gap-1 text-[10px] text-[#64748b]">
                        <span>掛載 {skill.mounted_roles.length} 個角色</span>
                        {skill.mounted_roles.slice(0, 2).map((role) => (
                          <span key={role} className="rounded bg-[#111a26] px-1.5 py-0.5 text-[#8d9aad]">
                            {role}
                          </span>
                        ))}
                        {skill.mounted_roles.length > 2 && <span>+{skill.mounted_roles.length - 2}</span>}
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          </Card>

          <div className="min-w-0 space-y-3">
            {detailLoading && !detail ? (
              <LoadingState label="正在讀取 SKILL.md…" />
            ) : detailError ? (
              <ErrorState message={detailError} />
            ) : detail ? (
              <>
                <Card>
                  <CardHeader>
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div>
                        <div className="flex flex-wrap items-center gap-2">
                          <CardTitle className="text-lg">{detail.name}</CardTitle>
                          <Badge tone={detail.source === "home" ? "info" : "violet"}>{detail.source}</Badge>
                          {detail.mounted_roles.length > 0 ? (
                            <Badge tone="ok">已掛載 {detail.mounted_roles.length} 角色</Badge>
                          ) : (
                            <Badge>未掛載</Badge>
                          )}
                        </div>
                        {detail.description && (
                          <p className="mt-1.5 max-w-3xl text-xs leading-relaxed text-[#9fb0c1]">
                            {detail.description}
                          </p>
                        )}
                        {detail.path && (
                          <div className="mt-1 break-all font-mono text-[10px] text-[#64748b]">{detail.path}</div>
                        )}
                      </div>
                      <div className="inline-flex rounded-xl border border-[#223040] bg-[#0a0f16] p-1">
                        {(
                          [
                            { id: "markdown", label: "Markdown 預覽" },
                            { id: "raw", label: "原始全文" },
                          ] as const
                        ).map((item) => (
                          <button
                            key={item.id}
                            type="button"
                            onClick={() => setViewMode(item.id)}
                            className={cn(
                              "rounded-lg px-2.5 py-1 text-[11px] font-semibold",
                              viewMode === item.id
                                ? "bg-[#182433] text-[#8ef0d4]"
                                : "text-[#8d9aad] hover:text-slate-200",
                            )}
                          >
                            {item.label}
                          </button>
                        ))}
                      </div>
                    </div>
                  </CardHeader>
                  <CardContent className="space-y-4">
                    {detail.interaction_conflicts.length > 0 && (
                      <InfoBanner
                        tone="info"
                        title="互動衝突語句提示（已由 Layer 1 優先級壓制）"
                        icon={<IconShield className="h-4 w-4" />}
                      >
                        <p className="mb-2">
                          此技能文件含要求向使用者提問或等待互動的段落；在 headless agent 執行環境中，Layer 1 runtime
                          contract 的「禁止向用戶發問、禁止停止等待確認」優先級較高，這些指示不生效。
                        </p>
                        <ul className="space-y-1">
                          {detail.interaction_conflicts.map((line, index) => (
                            <li
                              key={index}
                              className="rounded-lg border border-[#2a5575] bg-[#0d2131] px-2.5 py-1.5 font-mono text-[10px] text-[#b7ddff]"
                            >
                              {line}
                            </li>
                          ))}
                        </ul>
                      </InfoBanner>
                    )}

                    <div className="grid gap-3 md:grid-cols-2">
                      <div className="rounded-xl border border-[#1d2837] bg-[#0a0f16] p-3">
                        <div className="text-[10px] font-bold uppercase tracking-wider text-[#64748b]">
                          已掛載角色反查
                        </div>
                        <div className="mt-2 flex flex-wrap gap-1.5">
                          {detail.mounted_roles.length > 0 ? (
                            detail.mounted_roles.map((role) => (
                              <Badge key={role} tone="ok">
                                {role}
                              </Badge>
                            ))
                          ) : (
                            <span className="text-xs text-[#718096]">（尚無角色掛載此技能）</span>
                          )}
                        </div>
                      </div>
                      <div className="rounded-xl border border-[#1d2837] bg-[#0a0f16] p-3">
                        <div className="text-[10px] font-bold uppercase tracking-wider text-[#64748b]">
                          References
                        </div>
                        <div className="mt-2 flex flex-wrap gap-1.5">
                          {detail.references.length > 0 ? (
                            detail.references.map((ref) => (
                              <span
                                key={ref}
                                className="rounded-md border border-[#2a3a4e] bg-[#111a26] px-1.5 py-0.5 font-mono text-[10px] text-[#a8b8ca]"
                              >
                                {ref}
                              </span>
                            ))
                          ) : (
                            <span className="text-xs text-[#718096]">（無 references/ 檔案）</span>
                          )}
                        </div>
                      </div>
                    </div>
                  </CardContent>
                </Card>

                <Card>
                  <CardHeader className="flex flex-row items-center justify-between border-b border-[#1a2432] py-3">
                    <CardTitle className="text-sm">SKILL.md 全文</CardTitle>
                    <span className="text-[10px] text-[#64748b]">
                      {detail.content.length.toLocaleString()} chars
                    </span>
                  </CardHeader>
                  <CardContent className="max-h-[65vh] overflow-y-auto p-4">
                    {viewMode === "markdown" ? (
                      <MarkdownPreview content={detail.content} />
                    ) : (
                      <pre className="whitespace-pre-wrap rounded-xl border border-[#223040] bg-[#0a0f16] p-4 font-mono text-[11px] leading-relaxed text-[#c3d1df]">
                        {detail.content}
                      </pre>
                    )}
                  </CardContent>
                </Card>
              </>
            ) : (
              <EmptyState title="請選擇左側技能" />
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export default SkillsReadOnlyPage;

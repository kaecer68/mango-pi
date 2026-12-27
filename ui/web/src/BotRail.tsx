import { useCallback, useEffect, useMemo, useState } from "react";
import type { BotProposalDto, BotSnapshotView } from "../../../shared/bot-types";
import { api } from "./api";
import { useWorkspace } from "./WorkspaceContext";
import { usePathname, useRouter } from "./router";
import { roleKind, roleLabel, roleStageId, sortRolesForRail } from "./roleMeta";
import { IPlus, IPersonExec, IPersonReview, IClose } from "./icons3";
import {
  botActionErrorMessage,
  botProposalCanApply,
  botProposalCanConfirm,
  botProposalKindLabel,
  botProposalStatusLabel,
  botProposalSummary,
  buildBotRosterGroups,
} from "./botUi";

export function BotRail() {
  const { botUiEnabled } = useWorkspace();
  return botUiEnabled ? <BotRosterRail /> : <RoleBotRail />;
}

function RoleBotRail() {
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
          系統設定適用全部客戶；點角色可設定角色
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
        <button type="button" className="add-bot-btn" onClick={() => setAddOpen(true)} title="新增角色">
          <IPlus width={15} height={15} />
          <span className="add-bot-text">新增角色</span>
        </button>
      </div>
      {addOpen && <AddRoleModal isTeam={isTeam} onClose={() => setAddOpen(false)} />}
    </aside>
  );
}



function ApprovalQueueModal({
  tenant,
  bots,
  onOpenBot,
  onChanged,
  onClose,
}: {
  tenant: string;
  bots: BotSnapshotView[];
  onOpenBot: (botId: string) => void;
  onChanged: () => void;
  onClose: () => void;
}) {
  const [proposals, setProposals] = useState<BotProposalDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await api.listTenantBotProposals(tenant);
      setProposals(
        list.filter((item) =>
          ["pending", "confirmed", "applying", "needs_reconcile"].includes(item.status),
        ),
      );
    } catch (caught) {
      setError(botActionErrorMessage(caught));
    } finally {
      setLoading(false);
    }
  }, [tenant]);

  useEffect(() => {
    void load();
  }, [load]);

  const act = async (proposal: BotProposalDto, action: "confirm" | "reject" | "apply") => {
    setBusyId(proposal.proposal_id);
    setError(null);
    try {
      if (action === "confirm") {
        await api.confirmBotProposal(proposal.bot_id, proposal.proposal_id, {
          tenant,
          confirmed_by: "user:web",
        });
      } else if (action === "reject") {
        await api.rejectBotProposal(proposal.bot_id, proposal.proposal_id, {
          tenant,
          rejected_by: "user:web",
        });
      } else {
        await api.applyBotProposal(proposal.bot_id, proposal.proposal_id, {
          tenant,
          operator: "user:web",
        });
        onChanged();
      }
      await load();
    } catch (caught) {
      setError(botActionErrorMessage(caught));
    } finally {
      setBusyId(null);
    }
  };

  const botName = (botId: string) =>
    bots.find((item) => item.id === botId)?.display_name ?? "AI 成員";

  return (
    <div className="backdrop center-modal" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal stack" data-bot-approval-modal="true" style={{ maxWidth: 720 }}>
        <div className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
          <div>
            <h2>待審批提案</h2>
            <p className="sub">所有 AI 成員需要你確認或套用的變更。</p>
          </div>
          <div className="row">
            <button type="button" className="btn btn-sm" onClick={() => void load()} disabled={loading}>
              重新整理
            </button>
            <button type="button" className="btn btn-sm" onClick={onClose}>關閉</button>
          </div>
        </div>
        {error && <div className="banner banner-red" role="alert"><span>{error}</span></div>}
        {loading && <div className="tiny">正在讀取提案…</div>}
        {!loading && proposals.length === 0 && (
          <div className="tiny">目前沒有待處理的提案。</div>
        )}
        <div className="stack" style={{ gap: 8, maxHeight: "60vh", overflowY: "auto" }}>
          {proposals.map((proposal) => (
            <div
              key={proposal.proposal_id}
              className="card stack"
              data-bot-approval-proposal={proposal.proposal_id}
              style={{ padding: 12, gap: 6 }}
            >
              <div className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
                <strong>{botProposalSummary(proposal)}</strong>
                <span className="tiny">{botProposalStatusLabel(proposal.status)}</span>
              </div>
              <div className="tiny">
                {botName(proposal.bot_id)} · {botProposalKindLabel(proposal.kind)}
              </div>
              <div className="row" style={{ justifyContent: "flex-end" }}>
                <button
                  type="button"
                  className="btn btn-sm"
                  data-bot-approval-action="open"
                  onClick={() => onOpenBot(proposal.bot_id)}
                >
                  開啟
                </button>
                {botProposalCanConfirm(proposal) && (
                  <>
                    <button
                      type="button"
                      className="btn btn-sm btn-grad"
                      data-bot-approval-action="confirm"
                      disabled={busyId === proposal.proposal_id}
                      onClick={() => void act(proposal, "confirm")}
                    >
                      確認
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      data-bot-approval-action="reject"
                      disabled={busyId === proposal.proposal_id}
                      onClick={() => void act(proposal, "reject")}
                    >
                      拒絕
                    </button>
                  </>
                )}
                {botProposalCanApply(proposal) && (
                  <button
                    type="button"
                    className="btn btn-sm btn-grad"
                    data-bot-approval-action="apply"
                    disabled={busyId === proposal.proposal_id}
                    onClick={() => void act(proposal, "apply")}
                  >
                    套用
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function AddRoleModal({ isTeam, onClose }: { isTeam: boolean; onClose: () => void }) {
  const { selectedTenantId, refreshAll, setSelectedRoleRef } = useWorkspace();
  const { navigate } = useRouter();
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [kind, setKind] = useState<"exec" | "review">("exec");
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const submit = async () => {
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
      onClose();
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
    <div className="backdrop center-modal" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal stack">
        <div>
          <h2>新增自訂角色</h2>
          <p className="sub">審查官只能審查與提供意見，不能直接修改草稿。</p>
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
          <button type="button" className="btn" onClick={onClose}>取消</button>
          <button type="button" className="btn btn-grad" onClick={() => void submit()} disabled={busy}>
            {busy ? "新增中…" : "新增角色"}
          </button>
        </div>
      </div>
    </div>
  );
}

function BotRosterRail() {
  const pathname = usePathname();
  const { navigate } = useRouter();
  const {
    bots,
    botsLoading,
    botsError,
    selectedBotId,
    selectedRoleRef,
    selectedTenantId,
    setSelectedBotId,
    setSelectedRoleRef,
    refreshAll,
    refreshBots,
  } = useWorkspace();
  const [addOpen, setAddOpen] = useState(false);
  const [queueOpen, setQueueOpen] = useState(false);
  const isSetup = pathname === "/setup";
  const isTeam = pathname === "/team" || pathname === "/roles";

  const groups = useMemo(() => buildBotRosterGroups(bots), [bots]);
  const activeBotId = useMemo(() => {
    if (selectedBotId && bots.some((bot) => bot.id === selectedBotId)) return selectedBotId;
    if (selectedRoleRef) {
      const fromRole = `role:${selectedRoleRef}`;
      if (bots.some((bot) => bot.id === fromRole)) return fromRole;
    }
    return bots.find((bot) => bot.id === "workspace-assistant")?.id ?? bots[0]?.id ?? null;
  }, [bots, selectedBotId, selectedRoleRef]);

  const onSelect = (bot: BotSnapshotView) => {
    if (pathname === "/setup") {
      if (bot.kind === "role" && bot.role_ref) setSelectedRoleRef(bot.role_ref);
      else {
        setSelectedRoleRef(null);
        setSelectedBotId(bot.id);
      }
      navigate("/team");
      return;
    }
    if (bot.kind === "role" && bot.role_ref) {
      setSelectedRoleRef(bot.role_ref);
      setSelectedBotId(bot.id);
      return;
    }
    setSelectedRoleRef(null);
    setSelectedBotId(bot.id);
  };

  const removeRole = async (ref: string) => {
    if (!selectedTenantId) return;
    try {
      await api.deleteRole(ref, selectedTenantId);
      if (selectedRoleRef === ref) setSelectedRoleRef(null);
      await refreshAll();
    } catch {
      await refreshBots();
    }
  };

  return (
    <aside className={`left-rail ${isSetup ? "rail-dimmed" : ""}`} id="leftRail">
      <div className="rail-head">
        <span className="rail-title">AI 成員</span>
        <button
          type="button"
          className={`rail-all-link ${!activeBotId ? "active" : ""}`}
          onClick={() => {
            setSelectedRoleRef(null);
            setSelectedBotId("workspace-assistant");
          }}
          title="回到工作區助理"
        >
          全部
        </button>
      </div>
      {isSetup && (
        <div className="rail-dim-note" id="railDimNote">
          系統設定適用全部客戶；點角色可設定角色
        </div>
      )}
      <div className="bot-list">
        {botsLoading && <div className="tiny" style={{ padding: "8px" }}>正在載入成員…</div>}
        {botsError && (
          <div className="banner banner-red" role="alert" style={{ margin: "6px" }}>
            <span>{botsError}</span>
            <button type="button" className="btn btn-sm" onClick={() => void refreshBots()}>重試</button>
          </div>
        )}
        {!botsLoading && !botsError && groups.length === 0 && (
          <div className="tiny" style={{ padding: "8px" }}>此客戶尚無可用的 AI 成員。</div>
        )}
        {groups.map((group) => (
          <div key={group.key}>
            <div className={`bot-group-label ${group.key === "core" ? "core" : group.key}`}>
              <span>{group.label}</span>
              <span>{group.bots.length}</span>
            </div>
            {group.bots.map((bot, index) => {
              const card = group.cards[index]!;
              const selected = activeBotId === bot.id;
              const roleRef = bot.role_ref ?? null;
              const note = card.statusLabel !== "可用" ? card.statusLabel : card.missing[0] ?? null;
              return (
                <div className="bot-row" key={bot.id}>
                  <button
                    type="button"
                    className={`bot-item bot-roster-item ${selected ? "selected" : ""}`}
                    {...(roleRef ? { "data-bot-id": roleRef } : {})}
                    onClick={() => onSelect(bot)}
                    title={`${card.name} — ${card.chat.summary}`}
                  >
                    <span className={`bot-avatar ${group.key === "review" ? "review" : "exec"}`}>
                      {group.key === "review" ? (
                        <IPersonReview width={18} height={18} />
                      ) : (
                        <IPersonExec width={18} height={18} />
                      )}
                      <span className={`bot-dot ${card.statusTone}`} />
                    </span>
                    <span className="bot-item-body">
                      <span className="bot-name">{card.name}</span>
                      <span className="bot-sub">{card.kindLabel} · {card.chat.summary}</span>
                      {note && <span className="bot-missing">{note}</span>}
                    </span>
                  </button>
                  {bot.kind === "role" && roleRef && (
                    <button
                      type="button"
                      className="bot-del-mini"
                      title={`刪除角色 ${card.name}`}
                      onClick={(event) => {
                        event.stopPropagation();
                        void removeRole(roleRef);
                      }}
                    >
                      <IClose width={12} height={12} />
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        ))}
      </div>
      <div className="rail-foot">
        <button
          type="button"
          className="add-bot-btn"
          data-bot-approval-queue="true"
          onClick={() => setQueueOpen(true)}
          title="查看待審批提案"
        >
          <span className="add-bot-text">待審批</span>
        </button>
        <button type="button" className="add-bot-btn" onClick={() => setAddOpen(true)} title="新增角色">
          <IPlus width={15} height={15} />
          <span className="add-bot-text">新增角色</span>
        </button>
      </div>
      {addOpen && <AddRoleModal isTeam={isTeam} onClose={() => setAddOpen(false)} />}
      {queueOpen && selectedTenantId && (
        <ApprovalQueueModal
          tenant={selectedTenantId}
          bots={bots}
          onOpenBot={(botId) => {
            const bot = bots.find((item) => item.id === botId);
            setQueueOpen(false);
            if (bot?.kind === "role" && bot.role_ref) setSelectedRoleRef(bot.role_ref);
            else setSelectedRoleRef(null);
            setSelectedBotId(botId);
          }}
          onChanged={() => void refreshBots()}
          onClose={() => setQueueOpen(false)}
        />
      )}
    </aside>
  );
}

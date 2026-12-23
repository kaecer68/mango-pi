import { Link, usePathname, useRouter } from "./router";
import { useWorkspace } from "./WorkspaceContext";
import { MangoMark } from "./MangoMark";
import { IHome, ITeam, ITarget, IWorkflow, IVerify, IAssets, IMenu, ISettings, IChat } from "./icons3";

const NAV_ITEMS = [
  { to: "/", label: "Home", icon: IHome, match: (p: string) => p === "/" },
  { to: "/team", label: "Team", icon: ITeam, match: (p: string) => p === "/team" || p === "/roles" },
  { to: "/target", label: "Target", icon: ITarget, match: (p: string) => p === "/target" || p === "/launch" },
  { to: "/workflow", label: "Workflow", icon: IWorkflow, match: (p: string) => p === "/workflow" || p === "/workflows" },
  { to: "/verify", label: "Verify", icon: IVerify, match: (p: string) => p === "/verify" || p.startsWith("/campaigns/") },
  { to: "/assets", label: "Assets", icon: IAssets, match: (p: string) => p === "/assets" },
];

export function TopBar() {
  const pathname = usePathname();
  const { navigate } = useRouter();
  const {
    tenants,
    campaigns,
    selectedTenantId,
    selectedBrandId,
    selectedCampaignId,
    setSelectedTenantId,
    setSelectedBrandId,
    setSelectedCampaignId,
    leftCollapsed,
    setLeftCollapsed,
    rightCollapsed,
    setRightCollapsed,
    harnessDrawerOpen,
    setHarnessDrawerOpen,
    isNarrowViewport,
  } = useWorkspace();

  const currentTenant = tenants.find((t) => t.tenant_id === selectedTenantId) ?? null;
  const brands = currentTenant?.brands ?? [];

  return (
    <header className="topbar">
      <div className="brand-left">
        <Link to="/" className="brand-logo-btn" title="MANGO-PI 首頁" aria-label="MANGO-PI 首頁">
          <MangoMark size={30} />
        </Link>
        <button
          type="button"
          className="icon-only"
          onClick={() => setLeftCollapsed(!leftCollapsed)}
          title="收合／展開 AI 團隊"
          aria-label="切換團隊欄"
        >
          <IMenu width={17} height={17} />
        </button>
      </div>

      <div className="context-pill" aria-label="客戶與專案切換">
        <select
          id="clientSel"
          aria-label="選擇客戶"
          value={selectedTenantId}
          onChange={(e) => setSelectedTenantId(e.target.value)}
        >
          {tenants.length === 0 && <option value="">尚無客戶</option>}
          {tenants.map((t) => (
            <option key={t.tenant_id} value={t.tenant_id}>
              {t.name || t.tenant_id}
            </option>
          ))}
        </select>
        <span className="context-sep">›</span>
        <select
          id="brandSel"
          aria-label="選擇品牌"
          value={selectedBrandId}
          onChange={(e) => setSelectedBrandId(e.target.value)}
        >
          {brands.length === 0 && <option value="">尚無品牌</option>}
          {brands.map((b) => (
            <option key={b.brand_id} value={b.brand_id}>
              {b.display_name || b.name || b.brand_id}
            </option>
          ))}
        </select>
        <span className="context-sep">›</span>
        <select
          id="projectSel"
          aria-label="選擇專案"
          value={selectedCampaignId}
          onChange={(e) => setSelectedCampaignId(e.target.value)}
        >
          {campaigns.length === 0 && <option value="">尚無專案</option>}
          {campaigns.map((c) => (
            <option key={c.campaign_id} value={c.campaign_id}>
              {c.name || c.campaign_id}
            </option>
          ))}
        </select>
      </div>

      <nav className="topnav" aria-label="核心導覽">
        {NAV_ITEMS.map((item) => {
          const Icon = item.icon;
          const active = item.match(pathname);
          return (
            <Link
              key={item.to}
              to={item.to}
              className={`nav-btn ${active ? "active" : ""}`}
              aria-current={active ? "page" : undefined}
            >
              <Icon width={15} height={15} />
              {item.label}
            </Link>
          );
        })}
      </nav>

      <div className="topbar-right">
        <button
          type="button"
          className="icon-only"
          onClick={() => navigate("/setup")}
          title="系統設定與備份"
          aria-label="系統設定與備份"
        >
          <ISettings width={17} height={17} />
        </button>
        <button
          type="button"
          className={`icon-only ${(isNarrowViewport ? harnessDrawerOpen : !rightCollapsed) ? "active" : ""}`}
          onClick={() => {
            if (isNarrowViewport) setHarnessDrawerOpen(!harnessDrawerOpen);
            else setRightCollapsed(!rightCollapsed);
          }}
          title={isNarrowViewport ? "開啟／關閉 AI 工作區" : "AI 工作區與情報回填 (⌘J)"}
          aria-label="AI 工作區"
          aria-expanded={isNarrowViewport ? harnessDrawerOpen : !rightCollapsed}
          aria-controls="harnessRail"
          data-harness-trigger="true"
        >
          <IChat width={17} height={17} />
        </button>
      </div>
    </header>
  );
}

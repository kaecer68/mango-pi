import { Link, usePathname, useRouter } from "./router";
import { useWorkspace } from "./WorkspaceContext";
import { MangoMark } from "./MangoMark";
import {
  IHome,
  ITeam,
  ITarget,
  IVerify,
  IAssets,
  ISidebar,
  ISettings,
  IChat,
  IPlus,
} from "./icons3";

const NAV_ITEMS = [
  { to: "/", label: "Home", icon: IHome, match: (p: string) => p === "/" },
  { to: "/team", label: "Team", icon: ITeam, match: (p: string) => p === "/team" || p === "/roles" },
  { to: "/target", label: "Target", icon: ITarget, match: (p: string) => p === "/target" || p === "/launch" },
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
    setSelectedCampaignId,
    setSelectedTarget,
    leftCollapsed,
    setLeftCollapsed,
    rightCollapsed,
    setRightCollapsed,
    harnessDrawerOpen,
    setHarnessDrawerOpen,
    isNarrowViewport,
  } = useWorkspace();

  const targetOptions = tenants.flatMap((tenant) =>
    (tenant.brands ?? []).map((brand) => ({
      tenantId: tenant.tenant_id,
      brandId: brand.brand_id,
      label: brand.display_name || brand.name || brand.domain || brand.brand_id,
    })),
  );
  const targetValue =
    selectedTenantId && selectedBrandId ? `${selectedTenantId}::${selectedBrandId}` : "";

  return (
    <header className="topbar">
      <div className="brand-left">
        <Link to="/" className="brand-logo-btn" title="MANGO-PI 首頁" aria-label="MANGO-PI 首頁">
          <MangoMark size={30} />
          <span className="brand-wordmark">MANGO-PI</span>
        </Link>
        <button
          type="button"
          className="icon-only sidebar-toggle"
          onClick={() => setLeftCollapsed(!leftCollapsed)}
          title="收合／展開左側欄"
          aria-label="切換左側欄"
          aria-pressed={leftCollapsed}
        >
          <ISidebar width={17} height={17} />
        </button>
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

      <div className="context-pill target-context" aria-label="行銷目標與專案名稱">
        <label className="context-select">
          <span>行銷目標</span>
          <select
            id="targetSel"
            aria-label="選擇行銷目標"
            value={targetValue}
            onChange={(event) => {
              const value = event.target.value;
              const split = value.indexOf("::");
              if (split <= 0) return;
              setSelectedTarget(value.slice(0, split), value.slice(split + 2));
            }}
          >
            {targetOptions.length === 0 && <option value="">尚未建立行銷目標</option>}
            {targetOptions.map((target) => (
              <option
                key={`${target.tenantId}::${target.brandId}`}
                value={`${target.tenantId}::${target.brandId}`}
              >
                {target.label}
              </option>
            ))}
          </select>
        </label>
        <span className="context-sep">›</span>
        <label className="context-select">
          <span>專案名稱</span>
          <select
            id="projectSel"
            aria-label="選擇專案名稱"
            value={selectedCampaignId}
            onChange={(event) => setSelectedCampaignId(event.target.value)}
          >
            {campaigns.length === 0 && <option value="">尚未建立專案</option>}
            {campaigns.map((campaign) => (
              <option key={campaign.campaign_id} value={campaign.campaign_id}>
                {campaign.name || campaign.campaign_id}
              </option>
            ))}
          </select>
        </label>
        <Link to="/new" className="new-flow-btn" title="新建行銷目標或專案" aria-label="新建">
          <IPlus width={13} height={13} /> 新建
        </Link>
      </div>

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

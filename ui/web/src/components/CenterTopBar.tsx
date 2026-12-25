import { Link, usePathname } from "../router";
import { IHome, ITeam, ITarget, IVerify, IAssets } from "../icons3";
import { WorkflowTopMenu } from "./WorkflowTopMenu";

const NAV_ITEMS = [
  { to: "/", label: "Home", icon: IHome, match: (p: string) => p === "/" },
  { to: "/team", label: "Team", icon: ITeam, match: (p: string) => p === "/team" || p === "/roles" },
  { to: "/target", label: "Target", icon: ITarget, match: (p: string) => p === "/target" || p === "/launch" },
  { to: "/verify", label: "Verify", icon: IVerify, match: (p: string) => p === "/verify" || p.startsWith("/campaigns/") },
  { to: "/assets", label: "Assets", icon: IAssets, match: (p: string) => p === "/assets" },
];

export function CenterTopBar() {
  const pathname = usePathname();
  return (
    <div className="center-topbar" data-testid="center-topbar">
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
      <WorkflowTopMenu />
    </div>
  );
}

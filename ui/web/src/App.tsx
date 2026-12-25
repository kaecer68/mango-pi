import type { ReactNode } from "react";
import { matchCampaignRoute, usePathname, Link } from "./router";
import { WorkspaceProvider } from "./WorkspaceContext";
import { AppShell } from "./layout";
import { HomePage } from "./HomePage";
import { TeamPage } from "./TeamPage";
import { TargetPage } from "./TargetPage";
import { WorkflowPage } from "./WorkflowPage";
import { VerifyPage } from "./VerifyPage";
import { AssetsPage } from "./AssetsPage";
import { SetupPage } from "./SetupPage";
import { NewPage } from "./NewPage";

function NotFoundPage() {
  return (
    <div className="stack">
      <div className="page-bar">
        <h1>找不到這個頁面</h1>
      </div>
      <div className="card empty-card">
        <div style={{ fontSize: 34, fontWeight: 800, color: "var(--purple)" }}>404</div>
        <div>請確認網址，或回到 Home 重新選擇客戶與專案。</div>
        <Link to="/" className="btn btn-grad">回到 Home</Link>
      </div>
    </div>
  );
}

function AppRoutes() {
  const pathname = usePathname();
  let page: ReactNode;
  if (pathname === "/" || pathname === "") page = <HomePage />;
  else if (pathname === "/team" || pathname === "/roles" || pathname === "/skills") page = <TeamPage />;
  else if (pathname === "/target" || pathname === "/launch") page = <TargetPage />;
  else if (pathname === "/workflow" || pathname === "/workflows") page = <WorkflowPage />;
  else if (pathname === "/verify" || matchCampaignRoute(pathname)) page = <VerifyPage />;
  else if (pathname === "/assets") page = <AssetsPage />;
  else if (pathname === "/new") page = <NewPage />;
  else if (pathname === "/setup") page = <SetupPage />;
  else page = <NotFoundPage />;
  return <AppShell>{page}</AppShell>;
}

export default function App() {
  return (
    <WorkspaceProvider>
      <AppRoutes />
    </WorkspaceProvider>
  );
}

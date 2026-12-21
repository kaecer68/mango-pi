import type { ReactNode } from "react";
import { matchCampaignRoute, usePathname, Link } from "./router";
import { AppShell } from "./layout";
import { DashboardPage } from "./DashboardPage";
import { LaunchWizardPage } from "./LaunchWizardPage";
import { CampaignWorkspacePage } from "./CampaignWorkspacePage";
import { RolesReadOnlyPage } from "./RolesReadOnlyPage";
import { SkillsReadOnlyPage } from "./SkillsReadOnlyPage";
import { WorkflowsReadOnlyPage } from "./WorkflowsReadOnlyPage";
import { Button, Card, CardContent } from "./ui";

function NotFoundPage() {
  return (
    <Card className="mx-auto max-w-xl">
      <CardContent className="flex flex-col items-center gap-4 px-6 py-12 text-center">
        <div className="text-4xl font-black text-[#45e6b4]">404</div>
        <div>
          <h1 className="text-lg font-bold text-slate-50">找不到這個控制中心頁面</h1>
          <p className="mt-1 text-sm text-[#8d9aad]">
            請確認網址，或回到總覽重新選擇租戶與 Campaign。
          </p>
        </div>
        <Link to="/">
          <Button>回到總覽</Button>
        </Link>
      </CardContent>
    </Card>
  );
}

export default function App() {
  const pathname = usePathname();
  let page: ReactNode;
  if (pathname === "/" || pathname === "") page = <DashboardPage />;
  else if (pathname === "/launch") page = <LaunchWizardPage />;
  else if (pathname === "/roles") page = <RolesReadOnlyPage />;
  else if (pathname === "/skills") page = <SkillsReadOnlyPage />;
  else if (pathname === "/workflows") page = <WorkflowsReadOnlyPage />;
  else if (matchCampaignRoute(pathname)) page = <CampaignWorkspacePage />;
  else page = <NotFoundPage />;
  return <AppShell>{page}</AppShell>;
}

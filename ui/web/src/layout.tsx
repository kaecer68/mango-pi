import { useEffect, type ReactNode } from "react";
import { usePathname } from "./router";
import { useWorkspace } from "./WorkspaceContext";
import { TopBar } from "./TopBar";
import { BotRail } from "./BotRail";
import { HarnessChatRail } from "./HarnessChatRail";
import { BotChatRail } from "./BotChatRail";
import { CenterTopBar } from "./components/CenterTopBar";

export function AppShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const {
    leftCollapsed,
    rightCollapsed,
    setRightCollapsed,
    harnessDrawerOpen,
    setHarnessDrawerOpen,
    isNarrowViewport,
    botUiEnabled,
  } = useWorkspace();

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "j") {
        event.preventDefault();
        if (isNarrowViewport) setHarnessDrawerOpen(!harnessDrawerOpen);
        else setRightCollapsed(!rightCollapsed);
      }
    };
    const onToggle = () => {
      if (isNarrowViewport) setHarnessDrawerOpen(!harnessDrawerOpen);
      else setRightCollapsed(!rightCollapsed);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("mango-toggle-right", onToggle as EventListener);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mango-toggle-right", onToggle as EventListener);
    };
  }, [
    setRightCollapsed,
    rightCollapsed,
    isNarrowViewport,
    harnessDrawerOpen,
    setHarnessDrawerOpen,
  ]);

  // 導覽換頁時關閉 mobile drawer，避免殘留開放狀態。
  useEffect(() => {
    setHarnessDrawerOpen(false);
  }, [pathname, setHarnessDrawerOpen]);

  return (
    <div className="shell">
      <TopBar />
      <div
        className={`workspace-body ${leftCollapsed ? "left-collapsed" : ""} ${
          rightCollapsed && !isNarrowViewport ? "right-collapsed" : ""
        }`}
      >
        <BotRail />
        <main className={`center ${pathname === "/" ? "home-glow" : ""}`} id="centerCanvas">
          <CenterTopBar />
          {children}
        </main>
        {botUiEnabled ? <BotChatRail /> : <HarnessChatRail />}
      </div>
    </div>
  );
}

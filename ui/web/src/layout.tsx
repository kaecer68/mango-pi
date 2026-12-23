import { useEffect, type ReactNode } from "react";
import { usePathname } from "./router";
import { useWorkspace } from "./WorkspaceContext";
import { TopBar } from "./TopBar";
import { BotRail } from "./BotRail";
import { HarnessChatRail } from "./HarnessChatRail";

export function AppShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const { leftCollapsed, rightCollapsed, setRightCollapsed } = useWorkspace();

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "j") {
        event.preventDefault();
        setRightCollapsed(!rightCollapsed);
      }
    };
    const onToggle = () => setRightCollapsed(!rightCollapsed);
    window.addEventListener("keydown", onKey);
    window.addEventListener("mango-toggle-right", onToggle as EventListener);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mango-toggle-right", onToggle as EventListener);
    };
  }, [setRightCollapsed, rightCollapsed]);

  return (
    <div className="shell">
      <TopBar />
      <div
        className={`workspace-body ${leftCollapsed ? "left-collapsed" : ""} ${rightCollapsed ? "right-collapsed" : ""}`}
      >
        <BotRail />
        <main className={`center ${pathname === "/" ? "home-glow" : ""}`} id="centerCanvas">
          {children}
        </main>
        <HarnessChatRail />
      </div>
    </div>
  );
}

import type { ReactNode } from "react";
import { Link, usePathname } from "./router";
import { IconActivity, IconBook, IconLayers, IconPlay, IconShield } from "./icons";
import { cn } from "./ui";

const NAV = [
  { to: "/", label: "總覽", icon: IconActivity },
  { to: "/launch", label: "啟動新項目", icon: IconPlay },
  { to: "/roles", label: "角色管理", icon: IconShield },
  { to: "/skills", label: "技能庫", icon: IconBook },
  { to: "/workflows", label: "工作流", icon: IconLayers },
];

export function AppShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const isActive = (to: string) =>
    to === "/" ? pathname === "/" : pathname === to || pathname.startsWith(`${to}/`);

  return (
    <div className="min-h-screen">
      <header className="sticky top-0 z-40 border-b border-[#1c2634] bg-[#080c12]/88 backdrop-blur-xl">
        <div className="mx-auto flex max-w-[1560px] flex-wrap items-center gap-x-5 gap-y-2 px-4 py-3 sm:px-6">
          <Link to="/" className="group flex items-center gap-3 no-underline">
            <span className="flex h-9 w-9 items-center justify-center rounded-xl border border-[#2b6b5c] bg-[linear-gradient(145deg,#12372f,#0b1d1a)] text-[#7df0cd] shadow-[0_0_22px_rgba(69,230,180,0.14)]">
              <IconActivity className="h-5 w-5" />
            </span>
            <span className="leading-tight">
              <span className="block text-sm font-extrabold tracking-wide text-slate-50">
                Marketing OS
              </span>
              <span className="block text-[10px] font-medium uppercase tracking-[0.18em] text-[#6f8196]">
                Control Center
              </span>
            </span>
          </Link>

          <nav className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto pb-0.5 sm:justify-center">
            {NAV.map((item) => {
              const Icon = item.icon;
              const active = isActive(item.to);
              return (
                <Link
                  key={item.to}
                  to={item.to}
                  className={cn(
                    "inline-flex shrink-0 items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-semibold no-underline transition-colors",
                    active
                      ? "bg-[#13251f] text-[#8ef0d4] shadow-[inset_0_0_0_1px_rgba(69,230,180,0.24)]"
                      : "text-[#92a0b3] hover:bg-[#121a25] hover:text-slate-100",
                  )}
                >
                  <Icon className="h-3.5 w-3.5" />
                  {item.label}
                </Link>
              );
            })}
          </nav>

          <div className="hidden items-center gap-2 text-[11px] text-[#6f8196] sm:flex">
            <span className="h-1.5 w-1.5 rounded-full bg-[#45e6b4]" />
            local control plane
          </div>
        </div>
      </header>
      <main className="mx-auto w-full max-w-[1560px] px-4 py-6 sm:px-6 sm:py-8">{children}</main>
    </div>
  );
}

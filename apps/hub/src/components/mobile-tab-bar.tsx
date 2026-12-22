"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { ThemeToggle } from "@/components/theme-toggle";

const PRIMARY_TABS = [
  { label: "Fleet", href: "/dashboard", icon: "⬡" },
  { label: "Alarms", href: "/dashboard/alerts", icon: "⚑" },
  { label: "Security", href: "/dashboard/security", icon: "⊛" },
  { label: "Logs", href: "/dashboard/logs", icon: "≡" },
] as const;

const MORE_NAV_LINKS = [
  { label: "Servers", href: "/dashboard#servers", match: ["/dashboard/hosts"] },
  { label: "Kubernetes", href: "/dashboard/k8s", match: ["/dashboard/k8s", "/dashboard/clusters"] },
  { label: "Containers", href: "/dashboard/containers" },
  { label: "Network", href: "/dashboard/network" },
  { label: "Services", href: "/dashboard/services" },
  { label: "Uptime", href: "/dashboard/uptime" },
  { label: "Forecast", href: "/dashboard/forecast" },
  { label: "Remotes", href: "/dashboard/remotes" },
  { label: "Traces", href: "/dashboard/traces" },
  { label: "Settings", href: "/dashboard/settings" },
  { label: "Admin", href: "/dashboard/admin" },
];

function isPrimaryActive(pathname: string, href: string): boolean {
  if (href === "/dashboard") return pathname === "/dashboard";
  return pathname === href || pathname.startsWith(`${href}/`);
}

function isMoreActive(pathname: string, item: (typeof MORE_NAV_LINKS)[0]): boolean {
  if (pathname === item.href || pathname.startsWith(`${item.href}/`)) return true;
  return (item.match ?? []).some(
    (p) => pathname === p || pathname.startsWith(`${p}/`),
  );
}

export function MobileTabBar({
  openAlarmsCount = 0,
  logoutAction,
}: {
  openAlarmsCount?: number;
  logoutAction?: () => Promise<void>;
}) {
  const pathname = usePathname() ?? "/dashboard";
  const [moreOpen, setMoreOpen] = useState(false);
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    if (moreOpen) {
      dialogRef.current?.showModal();
    } else {
      dialogRef.current?.close();
    }
  }, [moreOpen]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    function onClose() {
      setMoreOpen(false);
    }
    dialog.addEventListener("close", onClose);
    return () => dialog.removeEventListener("close", onClose);
  }, []);

  function closeMore() {
    setMoreOpen(false);
  }

  const anyPrimaryActive = PRIMARY_TABS.some((t) => isPrimaryActive(pathname, t.href));
  const moreIsActive = !anyPrimaryActive;

  return (
    <>
      <nav
        className="fixed bottom-0 inset-x-0 md:hidden z-40 border-t border-border bg-surface/95 backdrop-blur-xs"
        style={{ paddingBottom: "env(safe-area-inset-bottom, 0px)" }}
        aria-label="Mobile navigation"
      >
        <div className="flex">
          {PRIMARY_TABS.map((tab) => {
            const active = isPrimaryActive(pathname, tab.href);
            const badge = tab.label === "Alarms" && openAlarmsCount > 0
              ? openAlarmsCount
              : null;
            return (
              <Link
                key={tab.label}
                href={tab.href}
                aria-current={active ? "page" : undefined}
                className={`relative flex flex-1 flex-col items-center justify-center gap-0.5 py-3 text-[10px] font-mono uppercase tracking-wide transition-colors min-h-[44px] ${
                  active ? "text-signal" : "text-muted hover:text-foreground"
                }`}
              >
                <span className="text-base leading-none" aria-hidden>{tab.icon}</span>
                <span>{tab.label}</span>
                {badge != null ? (
                  <span className="badge absolute right-[calc(50%-16px)] top-1.5 min-w-[18px] rounded-full bg-warn px-1 py-0.5 text-center font-mono text-[9px] leading-none text-background">
                    {badge > 99 ? "99+" : badge}
                  </span>
                ) : null}
              </Link>
            );
          })}
          <button
            type="button"
            aria-current={moreIsActive ? "page" : undefined}
            onClick={() => setMoreOpen(true)}
            className={`relative flex flex-1 flex-col items-center justify-center gap-0.5 py-3 text-[10px] font-mono uppercase tracking-wide transition-colors min-h-[44px] ${
              moreIsActive ? "text-signal" : "text-muted hover:text-foreground"
            }`}
          >
            <span className="text-base leading-none" aria-hidden>⋯</span>
            <span>More</span>
          </button>
        </div>
      </nav>

      <dialog
        ref={dialogRef}
        className="m-0 mt-auto w-full max-w-full border-0 bg-surface p-0 shadow-lg backdrop:bg-black/40 open:flex open:flex-col"
        onKeyDown={(e) => { if (e.key === "Escape") closeMore(); }}
        aria-label="More navigation"
      >
        <div className="flex items-center justify-between border-b border-border px-4 py-3">
          <p className="font-mono text-xs uppercase tracking-wide text-muted">
            Navigation
          </p>
          <button
            type="button"
            onClick={closeMore}
            className="flex h-11 w-11 items-center justify-center text-muted hover:text-foreground"
            aria-label="Close navigation"
          >
            ✕
          </button>
        </div>
        <nav className="flex flex-col divide-y divide-border overflow-y-auto" aria-label="All pages">
          {MORE_NAV_LINKS.map((item) => {
            const active = isMoreActive(pathname, item);
            return (
              <Link
                key={item.label}
                href={item.href}
                aria-current={active ? "page" : undefined}
                onClick={closeMore}
                className={`flex min-h-[44px] items-center px-4 py-3 text-sm ${
                  active ? "text-signal underline" : "text-foreground hover:text-signal"
                }`}
              >
                {item.label}
              </Link>
            );
          })}
        </nav>
        <div className="flex items-center justify-between border-t border-border px-4 py-3">
          <ThemeToggle />
          {logoutAction ? (
            <form action={logoutAction}>
              <button
                type="submit"
                className="flex min-h-[44px] items-center border border-border px-4 py-2 text-sm text-muted hover:border-signal hover:text-signal"
              >
                Sign out
              </button>
            </form>
          ) : null}
        </div>
      </dialog>
    </>
  );
}

import type { ReactNode } from "react";
import { BrandMark } from "@/components/brand-mark";
import { DashboardNav } from "@/components/dashboard-nav";
import { MobileTabBar } from "@/components/mobile-tab-bar";
import { ThemeToggle } from "@/components/theme-toggle";

export function DashboardShell({
  children,
  orgName,
  userLabel,
  openAlarmsCount,
  logoutAction,
}: {
  children: ReactNode;
  orgName?: string | null;
  userLabel?: string | null;
  openAlarmsCount?: number;
  logoutAction?: () => Promise<void>;
}) {
  return (
    <div className="min-h-dvh pb-20 md:pb-safe">
      <header className="border-b border-border bg-surface/90 backdrop-blur-xs">
        <div className="mx-auto flex w-full max-w-6xl flex-col gap-3 px-safe py-4">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div className="flex items-center gap-3">
              <BrandMark size={40} variant="light" />
              <div>
                <p className="font-mono text-xs uppercase tracking-[0.2em] text-signal">
                  Heimdall
                </p>
                <p className="mt-1 text-sm text-muted">
                  {orgName ? `${orgName} · operator console` : "Operator console"}
                  {userLabel ? ` · ${userLabel}` : ""}
                </p>
              </div>
            </div>
            <div className="hidden md:flex items-center gap-2">
              <ThemeToggle />
              {logoutAction ? (
                <form action={logoutAction}>
                  <button
                    type="submit"
                    className="flex min-h-11 items-center border border-border px-3 py-1.5 text-sm text-muted hover:border-signal hover:text-signal sm:min-h-0"
                  >
                    Sign out
                  </button>
                </form>
              ) : null}
            </div>
          </div>
          <div className="hidden md:flex">
            <DashboardNav openAlarmsCount={openAlarmsCount ?? 0} />
          </div>
        </div>
      </header>
      {children}
      <MobileTabBar
        openAlarmsCount={openAlarmsCount ?? 0}
        logoutAction={logoutAction}
      />
    </div>
  );
}

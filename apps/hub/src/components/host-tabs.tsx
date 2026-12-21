import Link from "next/link";

export type HostTab = "overview" | "containers" | "kubernetes" | "filesystems" | "security" | "details";

type TabDef = { id: HostTab; label: string };

export function HostTabs({
  agentId,
  activeTab,
  hasKubernetes,
}: {
  agentId: string;
  activeTab: HostTab;
  hasKubernetes: boolean;
}) {
  const tabs: TabDef[] = [
    { id: "overview", label: "Overview" },
    { id: "containers", label: "Containers" },
    ...(hasKubernetes ? [{ id: "kubernetes" as HostTab, label: "Kubernetes" }] : []),
    { id: "filesystems", label: "Filesystems" },
    { id: "security", label: "Security" },
    { id: "details", label: "Details" },
  ];

  return (
    <nav
      className="mb-6 flex gap-0 overflow-x-auto whitespace-nowrap border-b border-border"
      aria-label="Host page tabs"
      role="tablist"
    >
      {tabs.map((tab) => {
        const href = tab.id === "overview"
          ? `/dashboard/hosts/${agentId}`
          : `/dashboard/hosts/${agentId}?tab=${tab.id}`;
        const active = tab.id === activeTab;
        return (
          <Link
            key={tab.id}
            href={href}
            role="tab"
            aria-selected={active}
            className={`px-4 py-2 font-mono text-xs uppercase tracking-wide transition ${
              active
                ? "border-b-2 border-signal text-signal"
                : "text-muted hover:text-signal"
            }`}
          >
            {tab.label}
          </Link>
        );
      })}
    </nav>
  );
}

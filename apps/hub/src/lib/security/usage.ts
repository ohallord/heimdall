/** Labels a host finding by what the host was doing at scan time. It never changes severity. */

export const FINDING_USAGES = ["running", "on_demand", "not_in_use", "not_checked"] as const;

export type FindingUsage = (typeof FINDING_USAGES)[number];

export const USAGE_LABELS: Record<FindingUsage, string> = {
  running: "Running",
  on_demand: "On demand",
  not_in_use: "Not in use",
  not_checked: "Not checked",
};

export type HostRuntime = {
  kernelRelease?: string;
  /** argv[0] and comm of each process. Absent means unknown, not none. */
  processes?: string[];
};

const MAX_RELEASE_LENGTH = 128;
const MAX_PROCESSES = 4000;
const MAX_PROCESS_LENGTH = 512;
// The kernel cuts comm to this many characters.
const COMM_LENGTH = 15;

/** A stored or requested value as a label; anything else is Not checked. */
export function toFindingUsage(value: unknown): FindingUsage {
  return FINDING_USAGES.find((u) => u === value) ?? "not_checked";
}

/** `hostRuntime` comes from an agent, so its shape and sizes are checked here. */
export function parseHostRuntime(raw: unknown): HostRuntime | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const { kernelRelease, processes } = raw as Record<string, unknown>;
  const runtime: HostRuntime = {};
  if (
    typeof kernelRelease === "string" &&
    kernelRelease &&
    kernelRelease.length <= MAX_RELEASE_LENGTH
  ) {
    runtime.kernelRelease = kernelRelease;
  }
  // A cut list would label running binaries as idle, so an oversized one is not used.
  if (Array.isArray(processes) && processes.length <= MAX_PROCESSES) {
    const names = processes.filter(
      (p): p is string => typeof p === "string" && p !== "" && p.length <= MAX_PROCESS_LENGTH,
    );
    if (names.length > 0) runtime.processes = names;
  }
  return runtime;
}

export function findingUsage(
  finding: { packageName?: string; packageVersion?: string; resource: string },
  trivyType: string | undefined,
  runtime: HostRuntime | undefined,
): FindingUsage {
  if (trivyType === "gobinary") {
    if (!runtime?.processes) return "not_checked";
    return isRunning(finding.resource, runtime.processes) ? "running" : "on_demand";
  }
  if (trivyType !== "ubuntu" && trivyType !== "debian") return "not_checked";
  const booted = runtime?.kernelRelease;
  const release = packageKernelRelease(finding.packageName ?? "", finding.packageVersion ?? "");
  if (!booted || !release) return "not_checked";
  // Headers shared by all flavours are named without one.
  return booted === release || booted.startsWith(`${release}-`) ? "running" : "not_in_use";
}

/** The kernel release a package belongs to, when that can be told. */
function packageKernelRelease(name: string, version: string): string | undefined {
  // linux-perf is named without a release. An Ubuntu version (7.0.0-48.48) starts with one;
  // a Debian version (6.1.76-1) does not.
  if (name === "linux-perf") return /^(\d+\.\d+\.\d+-\d+)\.\d+/.exec(version)?.[1];
  const named = /^linux-(?:[a-z0-9.]+-)*?(\d+\.\d+\.\d+-\d+(?:-[a-z0-9]+)*)$/.exec(name)?.[1];
  return named?.replace(/-(common|unsigned|dbg|dbgsym)$/, "");
}

function baseName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

function isRunning(resource: string, processes: string[]): boolean {
  if (processes.includes(`/${resource}`)) return true;
  const binary = baseName(resource);
  const names = new Set([binary, binary.slice(0, COMM_LENGTH)]);
  // k3s renames its own process.
  if (binary === "k3s") names.add("k3s-server").add("k3s-agent");
  return processes.some((p) => names.has(baseName(p)));
}

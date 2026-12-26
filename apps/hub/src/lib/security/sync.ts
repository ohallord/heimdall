import { syncGitHubAccount } from "./github";
import { syncGitLabPath } from "./gitlab";
import { resolveFindingAlarms } from "./findings-alarms";
import { parseOsvScannerReport } from "./osv";
import {
  listSecurityConnections,
  resolveUnseenFindings,
  resolveUnseenHostFindings,
  upsertFindings,
} from "./store";
import { parseTrivyReport } from "./trivy";
import type { NormalizedFinding } from "./types";
import { findingUsage, parseHostRuntime, type FindingUsage } from "./usage";

export type ScanKind = "image" | "host_posture";

export type ScanIngestInput = {
  orgId: string;
  trivyReport?: unknown;
  osvReport?: unknown;
  syncRemotes?: boolean;
  /** When host_posture, Trivy findings are tagged host_posture + agentId. */
  scanKind?: ScanKind;
  agentId?: string;
  /**
   * Severities the agent trimmed from a host posture report ([] for none). Without it the report
   * is not known to be complete, and no finding is resolved as absent from it.
   */
  droppedSeverities?: unknown;
  /** Paths that scan could not read; also required before anything is resolved. */
  unreadablePaths?: unknown;
  /** What the host was running at scan time, used to label host posture findings. */
  hostRuntime?: unknown;
};

export type ScanIngestResult = {
  written: number;
  /** Host posture findings resolved because the scan no longer reports them. */
  resolved: number;
  bySource: Record<string, number>;
  errors: string[];
};

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === "string");
}

function countBySource(findings: NormalizedFinding[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const f of findings) {
    out[f.source] = (out[f.source] ?? 0) + 1;
  }
  return out;
}

// An unchecked package may be in use, so it ranks above one known not to be.
const USE_RANK: Record<FindingUsage, number> = {
  not_in_use: 0,
  not_checked: 1,
  on_demand: 2,
  running: 3,
};

/**
 * Label host findings. Packages of one OS share a resource, so one CVE in several of them is
 * stored as one row and the last write wins: the most in use goes last.
 */
function labelUsage(findings: NormalizedFinding[], hostRuntime: unknown): NormalizedFinding[] {
  const runtime = parseHostRuntime(hostRuntime);
  return findings
    .map((f) => ({ ...f, usage: findingUsage(f, f.trivyType, runtime) }))
    .sort((a, b) => USE_RANK[a.usage] - USE_RANK[b.usage]);
}

export async function ingestSecurityScan(
  input: ScanIngestInput,
): Promise<ScanIngestResult> {
  const collected: NormalizedFinding[] = [];
  const errors: string[] = [];
  // Informational notices (e.g. disabled-repos) are surfaced to the user but do NOT
  // mark a kind dirty, so stale-finding resolution is never blocked by them.
  const notices: string[] = [];
  // Remote kinds whose every enabled connection synced cleanly; only those are reconciled.
  const cleanKinds = new Set<"github" | "gitlab">();
  const dirtyKinds = new Set<string>();
  const scanKind = input.scanKind ?? "image";
  const agentId = input.agentId?.trim() || undefined;

  if (input.trivyReport != null) {
    if (scanKind === "host_posture") {
      const parsed = parseTrivyReport(input.trivyReport, {
        source: "host_posture",
        fallbackResource: "host-rootfs",
        agentId,
      });
      collected.push(...labelUsage(parsed, input.hostRuntime));
    } else {
      collected.push(
        ...parseTrivyReport(input.trivyReport, {
          source: "trivy",
          agentId,
        }),
      );
    }
  }
  if (input.osvReport != null) {
    collected.push(...parseOsvScannerReport(input.osvReport));
  }

  if (input.syncRemotes) {
    const connections = await listSecurityConnections(input.orgId);
    for (const conn of connections) {
      if (!conn.enabled) continue;
      const before = errors.length;
      const config = JSON.parse(conn.config_json) as Record<string, unknown>;
      const token = typeof config.token === "string" ? config.token : "";
      if (!token) {
        errors.push(`${conn.kind}:${conn.name} missing token`);
        dirtyKinds.add(conn.kind);
        continue;
      }
      try {
        const apiBaseUrl =
          typeof config.apiBaseUrl === "string" ? config.apiBaseUrl : undefined;
        if (conn.kind === "github") {
          const name = (typeof config.org === "string" && config.org) || conn.name;
          const r = await syncGitHubAccount({ token, name, apiBaseUrl });
          collected.push(...r.findings);
          errors.push(...r.warnings.map((w) => `${conn.kind}:${conn.name}: ${w}`));
          // Notices do not mark the kind dirty.
          notices.push(...r.notices);
        } else if (conn.kind === "gitlab") {
          const path =
            (typeof config.projectPath === "string" && config.projectPath) || conn.name;
          const r = await syncGitLabPath({ token, path, apiBaseUrl });
          collected.push(...r.findings);
          errors.push(...r.warnings.map((w) => `${conn.kind}:${conn.name}: ${w}`));
        }
      } catch (err) {
        errors.push(
          `${conn.kind}:${conn.name}: ${err instanceof Error ? err.message : "sync failed"}`,
        );
      }
      if (errors.length > before) dirtyKinds.add(conn.kind);
      else if (conn.kind === "github" || conn.kind === "gitlab") cleanKinds.add(conn.kind);
    }
  }

  // Append notices after dirty-kind tracking so they appear in the result for the user
  // without affecting stale-finding resolution.
  errors.push(...notices);

  for (const e of errors) console.warn(`[security-sync] org=${input.orgId} ${e}`);
  const written = await upsertFindings(input.orgId, collected);
  for (const kind of cleanKinds) {
    if (dirtyKinds.has(kind)) continue;
    await resolveUnseenFindings(input.orgId, kind, collected);
  }
  // A report with no findings resolves nothing: an empty or wrong scan root looks just like a
  // host with everything fixed.
  let resolved = 0;
  const complete = (input.trivyReport as { Results?: unknown } | null | undefined)?.Results;
  if (
    scanKind === "host_posture" &&
    agentId &&
    Array.isArray(complete) &&
    isStringList(input.droppedSeverities) &&
    isStringList(input.unreadablePaths)
  ) {
    const seen = collected.filter((f) => f.source === "host_posture");
    if (seen.length > 0) {
      resolved = await resolveUnseenHostFindings(
        input.orgId,
        agentId,
        seen,
        input.droppedSeverities,
        input.unreadablePaths,
      );
    }
  }
  await resolveFindingAlarms(input.orgId);
  return { written, resolved, bySource: countBySource(collected), errors };
}

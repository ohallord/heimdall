import { getDb } from "@/lib/db/client";
import { createOrgAndAdmin } from "@/lib/db/store";
import { newId } from "@/lib/ids";

export async function mkOrgAgent(tag: string) {
  const { org } = await createOrgAndAdmin({
    orgName: `Org ${tag}`,
    adminName: "Admin",
    email: `${tag}@example.com`,
    password: "CorrectHorse1",
  });
  const db = await getDb();
  const agentId = newId("agt");
  await db.query(
    `INSERT INTO agents (id, org_id, hostname, version) VALUES ($1, $2, $3, 'test')`,
    [agentId, org.id, `host-${tag}`],
  );
  return { orgId: org.id, agentId };
}

export async function addAgentSample(
  orgId: string,
  agentId: string,
  at: Date,
  v: {
    cpu: number;
    mem?: number;
    load1?: number;
    disks?: Array<{ mountPoint: string; usedPercent: number }>;
    /** Phase 26C row shape: disks_json '[]' and the per-mount percents in agent_mount_points. */
    narrow?: boolean;
  },
) {
  const db = await getDb();
  await db.query(
    `INSERT INTO agent_metric_samples
       (id, agent_id, org_id, collected_at, cpu_percent, mem_percent, load1, disks_json)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [
      newId("ams"),
      agentId,
      orgId,
      at.toISOString(),
      v.cpu,
      v.mem ?? 50,
      v.load1 ?? 1,
      v.narrow ? "[]" : JSON.stringify(v.disks ?? []),
    ],
  );
  if (v.narrow) {
    for (const d of v.disks ?? []) {
      await db.query(
        `INSERT INTO agent_mount_points (agent_id, mount, collected_at, used_pct) VALUES ($1,$2,$3,$4)`,
        [agentId, d.mountPoint, at.toISOString(), d.usedPercent],
      );
    }
  }
}

export async function addOtelPoint(
  orgId: string,
  at: Date,
  v: { value: number; metric?: string; host?: string | null; attrs?: string; service?: string | null; unit?: string | null },
) {
  const db = await getDb();
  await db.query(
    `INSERT INTO otel_metric_samples
       (id, org_id, resource_service, resource_host, metric_name, attributes_json, value, collected_at, unit)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [
      newId("otm"),
      orgId,
      v.service === undefined ? "svc" : v.service,
      v.host === undefined ? "h1" : v.host,
      v.metric ?? "system.cpu.load",
      v.attrs ?? "{}",
      v.value,
      at.toISOString(),
      v.unit ?? null,
    ],
  );
}

/** Same shape as addOtelPoint, but writes through the narrow tables (series + points). */
export async function addNarrowPoint(
  orgId: string,
  at: Date,
  v: { value: number; metric?: string; host?: string | null; attrs?: string; service?: string | null; unit?: string | null },
) {
  const { writeOtelPoints } = await import("@/lib/otel/narrow");
  await writeOtelPoints(orgId, [
    {
      metricName: v.metric ?? "system.cpu.load",
      unit: v.unit ?? null,
      value: v.value,
      collectedAt: at,
      attributes: JSON.parse(v.attrs ?? "{}") as Record<string, string>,
      resourceService: v.service === undefined ? "svc" : v.service,
      resourceHost: v.host === undefined ? "h1" : v.host,
      agentId: null,
    },
  ]);
}

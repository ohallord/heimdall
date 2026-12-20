import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

const DIR = path.resolve(process.cwd(), "../../ops/reclaim");
const SCRIPT = path.join(DIR, "reclaim-otel-metrics.sh");
// ops/ is not in the public snapshot, so these tests run only in the private repo.
const HAS_OPS = existsSync(DIR);
const sql = (f: string) => readFileSync(path.join(DIR, f), "utf8");

/** Fill psql :var and :'var' the way psql does, so the SQL files can run on PGlite. */
function subst(text: string, vars: Record<string, string>): string {
  return text
    .replace(/(?<!:):'(\w+)'/g, (_m, k: string) => `'${vars[k]}'`)
    .replace(/(?<!:):(\w+)\b/g, (m, k: string) => (k in vars ? vars[k] : m));
}

describe.skipIf(!HAS_OPS)("reclaim script: shell", () => {
  it("parses (bash -n) and passes shellcheck when available", () => {
    expect(spawnSync("bash", ["-n", SCRIPT]).status).toBe(0);
    const sc = spawnSync("shellcheck", [SCRIPT]);
    if (!sc.error) expect(sc.stdout.toString()).toBe("");
  });

  function fakePsql(report: string) {
    const dir = mkdtempSync(path.join(tmpdir(), "reclaim-"));
    const log = path.join(dir, "calls.log");
    const reportFile = path.join(dir, "report.txt");
    writeFileSync(reportFile, report);
    writeFileSync(log, "");
    const bin = path.join(dir, "psql");
    writeFileSync(
      bin,
      `#!/usr/bin/env bash
echo "$*" >> "${log}"
case "$*" in
  *otel-metrics-report.sql*) cat "${reportFile}" ;;
  *"least("*) echo "2026-01-02T00:00:00Z" ;;
  *"::timestamptz <"*) if [ -f "${dir}/looped" ]; then echo f; else touch "${dir}/looped"; echo t; fi ;;
  *"to_char(now()"*) echo "2026-01-02T00:00:00Z" ;;
  *"to_char((now()"*) echo "2026-01-01T00:00:00Z" ;;
esac
`,
    );
    chmodSync(bin, 0o755);
    return { dir, log, env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, DATABASE_URL: "postgres://fake" } };
  }

  const READY =
    "total_rows|1000\nkept_rows|250\ntotal_bytes|1073741824\nexpected_bytes|268435456\nuncovered_orgs|0\nverify_checked|50\nverify_mismatches|0\n" +
    "legacy_oldest|2026-01-01 00:00:00+00\nlegacy_newest|2026-03-01 00:00:00+00\nlegacy_state|in_window\npoints_bytes|0\npoints_rows_est|0\n";
  const run = (env: NodeJS.ProcessEnv, ...args: string[]) =>
    spawnSync("bash", [SCRIPT, ...args], { env, encoding: "utf8" });

  it("is a dry run by default: reports, runs only the read-only report, changes nothing", () => {
    const f = fakePsql(READY);
    const res = run(f.env);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("DRY RUN");
    expect(res.stdout).toContain("expected size after: 256.0 MiB");
    const calls = readFileSync(f.log, "utf8").trim().split("\n");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("otel-metrics-report.sql");
  });

  it("--apply refuses when rollups are not caught up or do not match", () => {
    const f = fakePsql(READY.replace("uncovered_orgs|0", "uncovered_orgs|1").replace("mismatches|0", "mismatches|2"));
    const res = run(f.env, "--apply", "--yes");
    expect(res.status).toBe(2);
    expect(res.stdout).toContain("NOT READY");
    expect(readFileSync(f.log, "utf8").trim().split("\n")).toHaveLength(1);
  });

  it("--apply --yes runs prepare, copy, swap and never drops the old table", () => {
    const f = fakePsql(READY);
    const res = run(f.env, "--apply", "--yes", "--keep-days", "14");
    expect(res.status).toBe(0);
    const log = readFileSync(f.log, "utf8");
    expect(log).toContain("otel-metrics-prepare.sql");
    expect(log).toContain("otel-metrics-copy.sql");
    expect(log).toContain("otel-metrics-swap.sql");
    expect(log).not.toMatch(/DROP/i);
    expect(res.stdout).toContain("DROP TABLE otel_metric_samples_old;");
  });

  it("dry run shows legacy size, rows and oldest row, and offers no DROP while the legacy table is in use", () => {
    const f = fakePsql(READY);
    const res = run(f.env);
    expect(res.stdout).toContain("legacy table otel_metric_samples:");
    expect(res.stdout).toContain("size:              1.0 GiB");
    expect(res.stdout).toContain("oldest row:        2026-01-01 00:00:00+00");
    expect(res.stdout).toContain("still holds rows newer than 14 days");
    expect(res.stdout).not.toContain("otel-metrics-drop-legacy.sql");
  });

  it("prints (never runs) the legacy drop command when the table is empty or fully old and covered", () => {
    for (const state of ["empty", "drainable"]) {
      const f = fakePsql(READY.replace("legacy_state|in_window", `legacy_state|${state}`));
      const res = run(f.env);
      expect(res.status).toBe(0);
      expect(res.stdout).toContain("ops/reclaim/otel-metrics-drop-legacy.sql");
      expect(res.stdout).toContain("NOT run by this script");
      const calls = readFileSync(f.log, "utf8").trim().split("\n");
      expect(calls).toHaveLength(1);
      expect(readFileSync(f.log, "utf8")).not.toMatch(/DROP|drop-legacy/i);
    }
  });

  it("does not offer the drop when rollups differ, are not caught up, or the table is empty and tiny", () => {
    const mism = fakePsql(READY.replace("legacy_state|in_window", "legacy_state|drainable").replace("mismatches|0", "mismatches|3"));
    expect(run(mism.env).stdout).not.toContain("drop-legacy.sql");
    const cov = fakePsql(READY.replace("legacy_state|in_window", "legacy_state|not_rolled_up"));
    expect(run(cov.env).stdout).not.toContain("drop-legacy.sql");
    const tiny = fakePsql(READY.replace("legacy_state|in_window", "legacy_state|empty").replace("total_bytes|1073741824", "total_bytes|8192").replace("total_rows|1000", "total_rows|0"));
    const res = run(tiny.env);
    expect(res.stdout).toContain("nothing left to reclaim");
    expect(res.stdout).not.toContain("drop-legacy.sql");
  });

  it("--apply (the copy/swap fallback) refuses when narrow points exist, unless --force-legacy", () => {
    const f = fakePsql(READY.replace("points_rows_est|0", "points_rows_est|5000000"));
    const res = run(f.env, "--apply", "--yes");
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("HEIMDALL_OTEL_NARROW_WRITE=0");
    expect(readFileSync(f.log, "utf8").trim().split("\n")).toHaveLength(1);
    const forced = fakePsql(READY.replace("points_rows_est|0", "points_rows_est|5000000"));
    expect(run(forced.env, "--apply", "--yes", "--force-legacy").status).toBe(0);
  });

  it("rejects bad arguments", () => {
    expect(run(fakePsql(READY).env, "--keep-days", "0").status).toBe(1);
    expect(run(fakePsql(READY).env, "--nope").status).toBe(1);
  });
});

describe.skipIf(!HAS_OPS)("reclaim SQL on PGlite", () => {
  async function setup() {
    const { PGlite } = await import("@electric-sql/pglite");
    const db = new PGlite();
    await db.exec(readFileSync(path.resolve(process.cwd(), "db/schema.sql"), "utf8"));
    await db.exec(`INSERT INTO organizations (id, name) VALUES ('orgA', 'A'), ('orgB', 'B')`);
    const t0 = "date_trunc('hour', now()) - interval '30 days'";
    const raw = (id: string, org: string, at: string, v: number, attrs = "{}") =>
      db.query(
        `INSERT INTO otel_metric_samples (id, org_id, resource_host, resource_service, metric_name, attributes_json, value, collected_at)
         VALUES ($1, $2, 'h', 's', 'm', $3, $4, ${at})`,
        [id, org, attrs, v],
      );
    await raw("r0", "orgA", `${t0} - interval '2 hours' + interval '5 minutes'`, 1);
    await raw("r1", "orgA", `${t0} + interval '10 minutes'`, 3);
    await raw("r2", "orgA", `${t0} + interval '20 minutes'`, 7);
    await raw("r3", "orgA", `now() - interval '1 day'`, 5);
    await raw("r4", "orgB", `now() - interval '40 days'`, 9);
    await db.exec(`
      INSERT INTO otel_metric_hourly (org_id, resource_host, resource_service, metric_name, attrs_key, hour, n, min, avg, max, sum, p95)
      VALUES ('orgA', 'h', 's', 'm', md5('{}'), ${t0}, 2, 3, 5, 7, 10, 7);
      INSERT INTO rollup_state (org_id, kind, high_water) VALUES ('orgA', 'otel_metric', now() - interval '10 days');`);
    return db;
  }

  async function report(db: Awaited<ReturnType<typeof setup>>) {
    const res = await db.query<{ "?column?": string }>(subst(sql("otel-metrics-report.sql"), { keep_days: "14" }).replace(/;\s*$/, ""));
    return Object.fromEntries(res.rows.map((r) => String(Object.values(r)[0]).split("|")));
  }

  it("report: counts the retained window, flags the org that is not rolled up, passes the sample check", async () => {
    const db = await setup();
    const r = await report(db);
    expect(r.total_rows).toBe("5");
    expect(r.kept_rows).toBe("1");
    expect(Number(r.expected_bytes)).toBeLessThan(Number(r.total_bytes));
    expect(r.uncovered_orgs).toBe("1"); // orgB has old raw rows and no rollup_state
    expect(r.verify_checked).toBe("1");
    expect(r.verify_mismatches).toBe("0");
    await db.exec(`UPDATE otel_metric_hourly SET max = 99`);
    expect((await report(db)).verify_mismatches).toBe("1");
  });

  it("report: legacy oldest/newest, drain state and the narrow points size; the sample check reads narrow points too", async () => {
    const db = await setup();
    const r = await report(db);
    expect(r.legacy_state).toBe("in_window");
    expect(r.legacy_oldest).toBeTruthy();
    expect(r.legacy_newest).toBeTruthy();
    expect(Number(r.points_bytes)).toBeGreaterThanOrEqual(0);

    // Everything legacy is old and rolled up: drainable. Empty: empty.
    await db.exec(`DELETE FROM otel_metric_samples WHERE id = 'r3'`);
    await db.exec(`INSERT INTO rollup_state (org_id, kind, high_water) VALUES ('orgB', 'otel_metric', now()) ON CONFLICT DO NOTHING`);
    expect((await report(db)).legacy_state).toBe("drainable");
    await db.exec(`DELETE FROM rollup_state WHERE org_id = 'orgB'`);
    expect((await report(db)).legacy_state).toBe("not_rolled_up");
    await db.exec(`DELETE FROM otel_metric_samples`);
    expect((await report(db)).legacy_state).toBe("empty");

    // A narrow point in a rolled-up hour is counted by the sample check.
    await db.exec(`INSERT INTO otel_metric_series (org_id, resource_service, resource_host, metric_name, attributes_json, series_key)
                   VALUES ('orgA', 's', 'h', 'm', '{}', 'k1')`);
    await db.exec(`INSERT INTO otel_metric_points (series_id, collected_at, value)
                   VALUES (1, date_trunc('hour', now()) - interval '30 days', 100)`);
    expect((await report(db)).verify_mismatches).toBe("1"); // rollup says n=2/max=7, raw is now one point of 100
  });

  it("the drop-legacy file drops the legacy table, keeps readers working and the hub schema re-applies", async () => {
    const db = await setup();
    await db.exec(`INSERT INTO otel_metric_series (org_id, resource_service, resource_host, metric_name, attributes_json, series_key)
                   VALUES ('orgA', 's', 'h', 'm', '{}', 'k1');
                   INSERT INTO otel_metric_points (series_id, collected_at, value) VALUES (1, now(), 42)`);
    await db.exec(sql("otel-metrics-drop-legacy.sql"));
    const gone = await db.query(`SELECT 1 FROM pg_class WHERE relname = 'otel_metric_samples' AND relkind = 'r'`);
    expect(gone.rows).toHaveLength(0);
    const rows = await db.query<{ value: number }>(`SELECT value FROM otel_metric_samples_all`);
    expect(rows.rows.map((r) => Number(r.value))).toEqual([42]);
    // The next hub start applies the schema again: empty legacy table and the full view come back.
    await db.exec(readFileSync(path.resolve(process.cwd(), "db/schema.sql"), "utf8"));
    const again = await db.query<{ value: number }>(`SELECT value FROM otel_metric_samples_all`);
    expect(again.rows.map((r) => Number(r.value))).toEqual([42]);
  });

  it("prepare, copy and swap keep only the window, keep the old table and canonical index names", async () => {
    const db = await setup();
    await db.exec(sql("otel-metrics-prepare.sql"));
    const from = new Date(Date.now() - 14 * 86_400_000).toISOString();
    const until = new Date().toISOString();
    await db.exec(subst(sql("otel-metrics-copy.sql"), { copy_from: from, copy_to: until }));
    await db.exec(subst(sql("otel-metrics-swap.sql"), { copy_until: until }));

    const live = await db.query<{ id: string }>(`SELECT id FROM otel_metric_samples ORDER BY id`);
    expect(live.rows.map((r) => r.id)).toEqual(["r3"]);
    const old = await db.query(`SELECT 1 FROM otel_metric_samples_old`);
    expect(old.rows).toHaveLength(5);
    const idx = await db.query<{ indexname: string; tablename: string }>(
      `SELECT indexname, tablename FROM pg_indexes WHERE tablename IN ('otel_metric_samples','otel_metric_samples_old') ORDER BY 1`,
    );
    const live2 = idx.rows.filter((r) => r.tablename === "otel_metric_samples").map((r) => r.indexname);
    expect(live2).toEqual(
      expect.arrayContaining([
        "otel_metric_samples_org_collected_idx",
        "otel_metric_samples_org_metric_idx",
        "otel_metric_samples_org_service_idx",
        "otel_metric_samples_pkey",
      ]),
    );
    expect(idx.rows.filter((r) => r.tablename === "otel_metric_samples_old").every((r) => r.indexname.endsWith("_old"))).toBe(true);
    // The view follows the swap (it was rebuilt), so readers see the new live table.
    const view = await db.query<{ id: string }>(`SELECT id FROM otel_metric_samples_all`);
    expect(view.rows.map((r) => r.id)).toEqual(["r3"]);
    // The hub's schema step still applies cleanly afterwards.
    await db.exec(`CREATE INDEX IF NOT EXISTS otel_metric_samples_org_collected_idx ON otel_metric_samples (org_id, collected_at DESC)`);
  });
});

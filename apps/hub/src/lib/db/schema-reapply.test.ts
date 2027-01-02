import { readFileSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";
import { CHANNEL_KINDS } from "@/lib/alerts/channel-config";

const schema = readFileSync(path.join(process.cwd(), "db", "schema.sql"), "utf8");

describe("schema.sql on a hub that already has data", () => {
  it("applies again at restart with one alert channel of every kind", async () => {
    const db = new PGlite();
    await db.exec(schema);
    await db.query("INSERT INTO organizations (id, name) VALUES ('o', 'Org')");
    for (const kind of CHANNEL_KINDS) {
      await db.query("INSERT INTO alert_channels (id, org_id, kind) VALUES ($1, 'o', $1)", [kind]);
    }
    await db.exec(schema);
    const { rows } = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM alert_channels");
    expect(rows[0].n).toBe(CHANNEL_KINDS.length);
    await db.close();
  });

  it("adds each CHECK once, so an older, narrower copy cannot reject newer rows", () => {
    const names = [...schema.matchAll(/ADD CONSTRAINT (\w+)/g)].map((m) => m[1]);
    expect(names.filter((n, i) => names.indexOf(n) !== i)).toEqual([]);
  });
});

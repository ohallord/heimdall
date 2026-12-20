import { describe, expect, it } from "vitest";
import { applySchema } from "./client";
import type { SqlClient } from "./types";

describe("applySchema", () => {
  it("runs every schema statement inside the client's exclusive session", async () => {
    const calls: string[] = [];
    const session: SqlClient = {
      async query(text: string) {
        calls.push(`session:${text.slice(0, 20)}`);
        return { rows: [], rowCount: 0 };
      },
    };
    const client: SqlClient = {
      async query(text: string) {
        calls.push(`pool:${text.slice(0, 20)}`);
        return { rows: [], rowCount: 0 };
      },
      async exclusive(fn) {
        calls.push("lock");
        try {
          return await fn(session);
        } finally {
          calls.push("unlock");
        }
      },
    };

    await applySchema(client);

    expect(calls[0]).toBe("lock");
    expect(calls[calls.length - 1]).toBe("unlock");
    expect(calls.length).toBeGreaterThan(10);
    expect(calls.some((c) => c.startsWith("pool:"))).toBe(false);
  });
});

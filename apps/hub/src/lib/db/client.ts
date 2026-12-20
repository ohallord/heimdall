import { migrateSecrets } from "./secrets";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { SqlClient } from "./types";

let clientPromise: Promise<SqlClient> | null = null;
let schemaApplied = false;

function schemaPath(): string {
  return path.join(process.cwd(), "db", "schema.sql");
}

function splitSqlStatements(sql: string): string[] {
  return sql
    .split(/;\s*(?:\n|$)/)
    .map((s) =>
      s
        .split("\n")
        .filter((line) => !line.trim().startsWith("--"))
        .join("\n")
        .trim(),
    )
    .filter((s) => s.length > 0);
}

// Next.js gives instrumentation and route handlers separate module graphs, so
// several getDb() instances apply the schema concurrently at boot; the
// DROP/ADD CONSTRAINT pairs race unless serialized across connections.
const SCHEMA_LOCK_KEY = 4_812_046_046;

export async function applySchema(client: SqlClient): Promise<void> {
  if (schemaApplied) return;
  const statements = splitSqlStatements(readFileSync(schemaPath(), "utf8"));
  const run = async (session: SqlClient) => {
    for (const statement of statements) {
      await session.query(statement);
    }
  };
  if (client.exclusive) {
    await client.exclusive(run);
  } else {
    await run(client);
  }
  schemaApplied = true;
}

async function createPgliteClient(): Promise<SqlClient> {
  const { PGlite } = await import("@electric-sql/pglite");
  const db = new PGlite();
  return {
    async query<T = Record<string, unknown>>(text: string, params: unknown[] = []) {
      const result = await db.query<T>(text, params);
      return { rows: result.rows ?? [], rowCount: result.rows?.length ?? 0 };
    },
    async end() {
      await db.close();
    },
  };
}

async function createPgClient(databaseUrl: string): Promise<SqlClient> {
  const { default: pg } = await import("pg");
  const pool = new pg.Pool({ connectionString: databaseUrl });
  return {
    async query<T = Record<string, unknown>>(text: string, params: unknown[] = []) {
      const result = await pool.query(text, params);
      return { rows: result.rows as T[], rowCount: result.rowCount ?? 0 };
    },
    async end() {
      await pool.end();
    },
    async exclusive<T>(fn: (session: SqlClient) => Promise<T>): Promise<T> {
      const conn = await pool.connect();
      try {
        await conn.query("SELECT pg_advisory_lock($1)", [SCHEMA_LOCK_KEY]);
        try {
          return await fn({
            async query<R = Record<string, unknown>>(text: string, params: unknown[] = []) {
              const result = await conn.query(text, params);
              return { rows: result.rows as R[], rowCount: result.rowCount ?? 0 };
            },
          });
        } finally {
          await conn.query("SELECT pg_advisory_unlock($1)", [SCHEMA_LOCK_KEY]);
        }
      } finally {
        conn.release();
      }
    },
  };
}

export function resetDbForTests(): void {
  clientPromise = null;
  schemaApplied = false;
}

export async function getDb(): Promise<SqlClient> {
  if (!clientPromise) {
    clientPromise = (async () => {
      const url = process.env.DATABASE_URL?.trim() ?? "";
      const useMemory =
        !url ||
        url === "pglite" ||
        url.startsWith("pglite:") ||
        process.env.HEIMDALL_DB_DRIVER === "pglite";

      const client = useMemory
        ? await createPgliteClient()
        : await createPgClient(url);

      await applySchema(client);
      await migrateSecrets(client);
      return client;
    })();
    // Never cache a failure: if the DB was down at first use, retry on the next call
    // instead of serving the same rejected promise until the process restarts.
    const attempt = clientPromise;
    attempt.catch(() => {
      if (clientPromise === attempt) clientPromise = null;
    });
  }
  return clientPromise;
}

export async function withDb<T>(fn: (db: SqlClient) => Promise<T>): Promise<T> {
  const db = await getDb();
  return fn(db);
}

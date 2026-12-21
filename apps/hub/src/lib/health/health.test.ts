/**
 * Phase 47 — Outbound heartbeat and deep health tests.
 *
 * red_first cases (all fail on main before this branch):
 *  1. GET /api/v1/health/ready → 503 when the DB query throws
 *  2. GET /api/v1/health/ready → 503 when the outbox tick is older than 3×interval
 *  3. Heartbeat sends <url> on healthy and <url>/fail on unhealthy
 *  4. No outbound request when HEIMDALL_HEARTBEAT_URL is unset
 *  5. The heartbeat URL never appears in any log line
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// ── Mock deepHealth globally (hoisted) ───────────────────────────────────────
// Route handler and heartbeat sender both import deepHealth; mocking it lets
// each test control what it returns without touching the real DB.
const mockDeepHealth = vi.fn();
vi.mock("@/lib/health/deepHealth", () => ({
  deepHealth: (...a: unknown[]) => mockDeepHealth(...a),
}));

// Static imports below run *after* the hoisted vi.mock.
import { GET } from "@/app/api/v1/health/ready/route";
import { sendHeartbeat, startHeartbeatScheduler, _resetHeartbeatStateForTests } from "@/lib/health/heartbeat";
import type { DeepHealthResult } from "@/lib/health/deepHealth";

// ── Import the REAL deepHealth for unit tests ─────────────────────────────────
// vi.importActual bypasses the mock above so we can test the actual logic.
let realDeepHealth: (deps?: {
  getDb?: () => Promise<{ query: (sql: string) => Promise<unknown>; end?: () => Promise<void> }>;
  outboxLastTick?: () => { lastTickAt: Date | null; intervalMs: number };
  uptimeLastTick?: () => { lastTickAt: Date | null; intervalMs: number };
}) => Promise<DeepHealthResult>;

beforeAll(async () => {
  const actual = await vi.importActual<typeof import("@/lib/health/deepHealth")>("@/lib/health/deepHealth");
  realDeepHealth = actual.deepHealth as typeof realDeepHealth;
});

// ── Shared fixtures ───────────────────────────────────────────────────────────

function okResult(): DeepHealthResult {
  return {
    status: "ok",
    db: "ok",
    outbox: "ok",
    uptime: "ok",
    version: "0.1.0",
    time: new Date().toISOString(),
  };
}

function degradedResult(): DeepHealthResult {
  return { ...okResult(), status: "degraded", db: "degraded" };
}

function makeDb(throws = false) {
  return async () => {
    if (throws) throw new Error("connection refused");
    return {
      query: async () => ({ rows: [{ "?column?": 1 }], rowCount: 1 }),
      end: async () => {},
    };
  };
}

const freshTick = () => ({ lastTickAt: new Date(), intervalMs: 10_000 });
// stale: last tick 60 s ago; limit is 3 × 10 s = 30 s — clearly stale
const staleTick = () => ({ lastTickAt: new Date(Date.now() - 60_000), intervalMs: 10_000 });
const noTick = () => ({ lastTickAt: null, intervalMs: 10_000 });

type MockResponse = { ok: boolean; status: number };
type FetchRecord = { url: string };

function makeFetch(opts: { ok?: boolean; status?: number } = {}): {
  fn: (url: string) => Promise<MockResponse>;
  calls: FetchRecord[];
} {
  const calls: FetchRecord[] = [];
  return {
    fn: async (url: string) => {
      calls.push({ url });
      return { ok: opts.ok ?? true, status: opts.status ?? 200 };
    },
    calls,
  };
}

// ── Route handler tests ───────────────────────────────────────────────────────

describe("GET /api/v1/health/ready", () => {
  beforeEach(() => mockDeepHealth.mockReset());

  it("returns 200 with status ok when deepHealth is healthy", async () => {
    mockDeepHealth.mockResolvedValue(okResult());
    const res = await GET();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe("ok");
    expect(body.db).toBe("ok");
    expect(typeof body.time).toBe("string");
  });

  // red_first #1: 503 when DB query throws
  it("returns 503 when deepHealth reports degraded (DB throws)", async () => {
    mockDeepHealth.mockResolvedValue(degradedResult());
    const res = await GET();
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.status).toBe("degraded");
  });

  // red_first #2: 503 when outbox tick is older than the limit
  it("returns 503 when deepHealth reports degraded (stale outbox tick)", async () => {
    mockDeepHealth.mockResolvedValue({
      ...okResult(),
      status: "degraded" as const,
      outbox: "degraded" as const,
    });
    const res = await GET();
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.outbox).toBe("degraded");
  });

  it("returns 503 when status is degraded regardless of field values", async () => {
    mockDeepHealth.mockResolvedValue({ ...degradedResult(), db: "degraded", outbox: "ok", uptime: "ok" });
    const res = await GET();
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.status).toBe("degraded");
  });
});

// ── deepHealth unit tests (real implementation, no mock) ─────────────────────

describe("deepHealth() DB check", () => {
  it("returns db:ok when SELECT 1 succeeds", async () => {
    const r = await realDeepHealth({
      getDb: makeDb(false),
      outboxLastTick: () => noTick(),
      uptimeLastTick: () => noTick(),
    });
    expect(r.db).toBe("ok");
    expect(r.status).toBe("ok");
  });

  it("returns db:degraded + status:degraded when getDb throws", async () => {
    const r = await realDeepHealth({
      getDb: makeDb(true),
      outboxLastTick: () => noTick(),
      uptimeLastTick: () => noTick(),
    });
    expect(r.db).toBe("degraded");
    expect(r.status).toBe("degraded");
  });

  it("returns db:degraded when query() itself throws", async () => {
    const r = await realDeepHealth({
      getDb: async () => ({ query: async () => { throw new Error("query error"); }, end: async () => {} }),
      outboxLastTick: () => noTick(),
      uptimeLastTick: () => noTick(),
    });
    expect(r.db).toBe("degraded");
    expect(r.status).toBe("degraded");
  });
});

describe("deepHealth() outbox tick check", () => {
  it("returns outbox:ok when tick is fresh", async () => {
    const r = await realDeepHealth({
      getDb: makeDb(false),
      outboxLastTick: () => freshTick(),
      uptimeLastTick: () => noTick(),
    });
    expect(r.outbox).toBe("ok");
    expect(r.status).toBe("ok");
  });

  // red_first #2 (unit): outbox stale → degraded
  it("returns outbox:degraded + status:degraded when tick age exceeds 3×interval", async () => {
    const r = await realDeepHealth({
      getDb: makeDb(false),
      outboxLastTick: () => staleTick(),
      uptimeLastTick: () => noTick(),
    });
    expect(r.outbox).toBe("degraded");
    expect(r.status).toBe("degraded");
  });

  it("returns outbox:ok when lastTickAt is null (scheduler not yet run)", async () => {
    const r = await realDeepHealth({
      getDb: makeDb(false),
      outboxLastTick: () => noTick(),
      uptimeLastTick: () => noTick(),
    });
    expect(r.outbox).toBe("ok");
  });

  it("returns outbox:disabled when HEIMDALL_DISABLE_OUTBOX_JOB=1", async () => {
    process.env.HEIMDALL_DISABLE_OUTBOX_JOB = "1";
    try {
      const r = await realDeepHealth({
        getDb: makeDb(false),
        outboxLastTick: () => staleTick(), // stale but should be ignored
        uptimeLastTick: () => noTick(),
      });
      expect(r.outbox).toBe("disabled");
      expect(r.status).toBe("ok");
    } finally {
      delete process.env.HEIMDALL_DISABLE_OUTBOX_JOB;
    }
  });
});

describe("deepHealth() uptime tick check", () => {
  it("returns uptime:degraded + status:degraded when tick is stale", async () => {
    const r = await realDeepHealth({
      getDb: makeDb(false),
      outboxLastTick: () => noTick(),
      uptimeLastTick: () => staleTick(),
    });
    expect(r.uptime).toBe("degraded");
    expect(r.status).toBe("degraded");
  });

  it("includes version and time fields", async () => {
    const r = await realDeepHealth({
      getDb: makeDb(false),
      outboxLastTick: () => noTick(),
      uptimeLastTick: () => noTick(),
    });
    expect(typeof r.version).toBe("string");
    expect(typeof r.time).toBe("string");
    expect(() => new Date(r.time)).not.toThrow();
  });
});

// ── Heartbeat sender tests ────────────────────────────────────────────────────
// deepHealth is mocked so we control healthy/degraded via mockDeepHealth.

describe("sendHeartbeat()", () => {
  beforeEach(() => {
    _resetHeartbeatStateForTests();
    mockDeepHealth.mockReset();
  });

  // red_first #3a: healthy → GET <url>
  it("sends GET to <url> when deepHealth returns ok", async () => {
    mockDeepHealth.mockResolvedValue(okResult());
    const { fn, calls } = makeFetch();
    await sendHeartbeat("https://hc.example.com/abc123", { fetch: fn });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://hc.example.com/abc123");
  });

  // red_first #3b: unhealthy → GET <url>/fail
  it("sends GET to <url>/fail when deepHealth returns degraded", async () => {
    mockDeepHealth.mockResolvedValue(degradedResult());
    const { fn, calls } = makeFetch();
    await sendHeartbeat("https://hc.example.com/abc123", { fetch: fn });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://hc.example.com/abc123/fail");
  });

  it("does not throw when the ping itself fails (errors are swallowed per-tick)", async () => {
    mockDeepHealth.mockResolvedValue(okResult());
    const badFetch = async (_url: string) => { throw new Error("network error"); };
    await expect(
      sendHeartbeat("https://hc.example.com/abc123", { fetch: badFetch as (url: string) => Promise<MockResponse> }),
    ).resolves.toBeUndefined();
  });
});

// ── No request when env var is unset ─────────────────────────────────────────

describe("startHeartbeatScheduler() — env guard", () => {
  const prevUrl = process.env.HEIMDALL_HEARTBEAT_URL;
  afterEach(() => {
    _resetHeartbeatStateForTests();
    if (prevUrl === undefined) delete process.env.HEIMDALL_HEARTBEAT_URL;
    else process.env.HEIMDALL_HEARTBEAT_URL = prevUrl;
    mockDeepHealth.mockReset();
  });

  // red_first #4: no request when HEIMDALL_HEARTBEAT_URL is unset
  it("makes no outbound request when HEIMDALL_HEARTBEAT_URL is unset", () => {
    delete process.env.HEIMDALL_HEARTBEAT_URL;
    const { fn, calls } = makeFetch();
    startHeartbeatScheduler({ fetch: fn });
    // Scheduler exits early with no timer; fetch is never called.
    expect(calls).toHaveLength(0);
  });
});

// ── URL never appears in logs ─────────────────────────────────────────────────

describe("heartbeat URL is never logged", () => {
  beforeEach(() => {
    _resetHeartbeatStateForTests();
    mockDeepHealth.mockReset();
  });

  // red_first #5a: healthy ping, URL must not appear in any log
  it("does not write the URL to any console method on a healthy ping", async () => {
    const SECRET_URL = "https://hc.example.com/SECRET-PING-URL-12345";
    const logged: string[] = [];
    const capture = (...args: unknown[]) => logged.push(args.map(String).join(" "));
    const origLog = console.log;
    const origWarn = console.warn;
    const origError = console.error;
    console.log = capture;
    console.warn = capture;
    console.error = capture;
    try {
      mockDeepHealth.mockResolvedValue(okResult());
      const { fn } = makeFetch();
      await sendHeartbeat(SECRET_URL, { fetch: fn });
    } finally {
      console.log = origLog;
      console.warn = origWarn;
      console.error = origError;
    }
    for (const line of logged) {
      expect(line).not.toContain(SECRET_URL);
      expect(line).not.toContain("SECRET-PING-URL-12345");
    }
  });

  // red_first #5b: failed ping, URL must not appear in any log
  it("does not write the URL to any console method when ping fails", async () => {
    const SECRET_URL = "https://hc.example.com/SECRET-FAIL-URL-99999";
    const logged: string[] = [];
    const capture = (...args: unknown[]) => logged.push(args.map(String).join(" "));
    const origLog = console.log;
    const origWarn = console.warn;
    const origError = console.error;
    console.log = capture;
    console.warn = capture;
    console.error = capture;
    try {
      mockDeepHealth.mockResolvedValue(degradedResult());
      const badFetch = async (_url: string) => { throw new Error("network error"); };
      await sendHeartbeat(SECRET_URL, { fetch: badFetch as (url: string) => Promise<MockResponse> });
    } finally {
      console.log = origLog;
      console.warn = origWarn;
      console.error = origError;
    }
    for (const line of logged) {
      expect(line).not.toContain(SECRET_URL);
      expect(line).not.toContain("SECRET-FAIL-URL-99999");
    }
  });
});

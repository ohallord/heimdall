import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/http-guard/safe-fetch", async (orig) => ({
  ...(await orig<typeof import("@/lib/http-guard/safe-fetch")>()),
  guardedFetch: (input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init),
}));
import { getDb, resetDbForTests } from "@/lib/db/client";
import { createOrgAndAdmin, listAlertChannels, upsertAlertChannel } from "@/lib/db/store";
import { WebhookChannel, signWebhookBody } from "./channels";
import { backoffSeconds, drainOutbox, enqueueOutbox, listOutbox } from "./outbox";
import { setAlertsPaused } from "./pause";
import { enqueueAlert } from "./queue";

const payload = { subject: "Disk full", message: "root at 97%", severity: "critical" as const };
const T0 = new Date("2026-01-01T00:00:00Z");
const at = (s: number) => new Date(T0.getTime() + s * 1000);

describe("notification outbox", () => {
  let orgId = "";
  beforeEach(async () => {
    process.env.HEIMDALL_DB_DRIVER = "pglite";
    process.env.HEIMDALL_BOOTSTRAP_TOKEN = "test-token";
    delete process.env.DATABASE_URL;
    resetDbForTests();
    const { org } = await createOrgAndAdmin({
      orgName: "Outbox",
      adminName: "A",
      email: "outbox@example.com",
      password: "CorrectHorse1",
    });
    orgId = org.id;
    await upsertAlertChannel({ orgId, kind: "ntfy", config: { topic: "t" } });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    setAlertsPaused(false);
  });

  it("retries a failing channel across dispatcher restarts and delivers exactly once", async () => {
    let calls = 0;
    let delivered = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        calls++;
        if (calls <= 2) return new Response("{}", { status: 503 });
        delivered++;
        return new Response("{}", { status: 200 });
      }),
    );
    await enqueueOutbox({ channels: await listAlertChannels(orgId), payload, now: T0 });

    // Each drain is a fresh dispatcher: state lives only in the table.
    expect(await drainOutbox({ now: T0 })).toMatchObject({ sent: 0, retried: 1, dead: 0 });
    // Not due yet: a restart inside the backoff window must not resend.
    expect(await drainOutbox({ now: at(1) })).toMatchObject({ sent: 0, retried: 0 });
    expect(await drainOutbox({ now: at(backoffSeconds(1) + 1) })).toMatchObject({ retried: 1 });
    expect(await drainOutbox({ now: at(3600) })).toMatchObject({ sent: 1 });
    // Drained again after success: still one delivery.
    expect(await drainOutbox({ now: at(7200) })).toMatchObject({ sent: 0, retried: 0, dead: 0 });
    expect(delivered).toBe(1);
    expect(calls).toBe(3);
    const rows = await listOutbox(orgId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "sent", attempts: 3 });
  });

  it("backs off exponentially with a cap", () => {
    expect(backoffSeconds(1)).toBe(30);
    expect(backoffSeconds(2)).toBe(60);
    expect(backoffSeconds(3)).toBe(120);
    expect(backoffSeconds(20)).toBe(3600);
  });

  it("dead-letters after max attempts and keeps the last error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 500 })));
    await enqueueOutbox({ channels: await listAlertChannels(orgId), payload, now: T0 });
    let t = 0;
    for (let i = 0; i < 3; i++) {
      await drainOutbox({ now: at(t), maxAttempts: 3 });
      t += 4000;
    }
    const [row] = await listOutbox(orgId);
    expect(row.status).toBe("dead");
    expect(row.attempts).toBe(3);
    expect(row.last_error).toMatch(/500/);
    const again = await drainOutbox({ now: at(t + 9999), maxAttempts: 3 });
    expect(again).toMatchObject({ sent: 0, retried: 0, dead: 0 });
  });

  it("dead-letters at once on a non-retryable result (webhook 4xx)", async () => {
    await upsertAlertChannel({ orgId, kind: "webhook", config: { url: "https://hooks.example.com/h" } });
    const channels = (await listAlertChannels(orgId)).filter((c) => c.kind === "webhook");
    vi.stubGlobal("fetch", vi.fn(async () => new Response("gone", { status: 410 })));
    await enqueueOutbox({ channels, payload, now: T0 });
    expect(await drainOutbox({ now: T0 })).toMatchObject({ dead: 1, retried: 0 });
    const [row] = await listOutbox(orgId);
    expect(row).toMatchObject({ status: "dead", attempts: 1 });
  });

  it("dedupes an identical pending notification so a re-enqueue after restart delivers once", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const channels = await listAlertChannels(orgId);
    await enqueueOutbox({ channels, payload, now: T0 });
    await enqueueOutbox({ channels, payload, now: T0 });
    expect(await listOutbox(orgId)).toHaveLength(1);
    await drainOutbox({ now: T0 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not let two dispatchers send the same row (claim)", async () => {
    const fetchMock = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 20));
      return new Response("{}", { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    await enqueueOutbox({ channels: await listAlertChannels(orgId), payload, now: T0 });
    await Promise.all([drainOutbox({ now: T0 }), drainOutbox({ now: T0 })]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("reclaims a row whose dispatcher died mid-send", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await enqueueOutbox({ channels: await listAlertChannels(orgId), payload, now: T0 });
    const db = await getDb();
    await db.query(`UPDATE notification_outbox SET claimed_until = $1`, [at(60).toISOString()]);
    expect(await drainOutbox({ now: at(30) })).toMatchObject({ sent: 0 });
    expect(await drainOutbox({ now: at(120) })).toMatchObject({ sent: 1 });
  });

  it("enqueueAlert writes through the outbox and delivers", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    enqueueAlert({ channels: await listAlertChannels(orgId), payload });
    await vi.waitFor(async () => expect((await listOutbox(orgId))[0]?.status).toBe("sent"));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("honors the pause switch and skips disabled channels", async () => {
    setAlertsPaused(true);
    expect(await enqueueOutbox({ channels: await listAlertChannels(orgId), payload })).toEqual([]);
    setAlertsPaused(false);
    const channels = (await listAlertChannels(orgId)).map((c) => ({ ...c, enabled: false }));
    expect(await enqueueOutbox({ channels, payload })).toEqual([]);
  });
});

describe("generic webhook channel", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("signs timestamp.body with HMAC-SHA256 and sends a delivery id", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const r = await new WebhookChannel({ url: "https://hooks.example.com/h", secret: "s3cret" }).send(payload, {
      deliveryId: "obx_1",
    });
    expect(r.ok).toBe(true);
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    const h = init.headers as Record<string, string>;
    const body = String(init.body);
    expect(h["x-heimdall-delivery"]).toBe("obx_1");
    const expected = createHmac("sha256", "s3cret").update(`${h["x-heimdall-timestamp"]}.${body}`).digest("hex");
    expect(h["x-heimdall-signature"]).toBe(`sha256=${expected}`);
    expect(signWebhookBody("s3cret", h["x-heimdall-timestamp"], body)).toBe(`sha256=${expected}`);
    expect(JSON.parse(body)).toMatchObject({ subject: "Disk full", severity: "critical", kind: "alert" });
  });

  it("omits the signature without a secret, and marks 4xx non-retryable but 5xx retryable", async () => {
    const fetchMock = vi.fn(async () => new Response("no", { status: 404 }));
    vi.stubGlobal("fetch", fetchMock);
    const ch = new WebhookChannel({ url: "https://hooks.example.com/h" });
    const r = await ch.send(payload);
    expect(r).toMatchObject({ ok: false, retryable: false });
    expect((fetchMock.mock.calls[0] as unknown as [unknown, RequestInit])[1].headers).not.toHaveProperty("x-heimdall-signature");
    vi.stubGlobal("fetch", vi.fn(async () => new Response("no", { status: 503 })));
    expect((await ch.send(payload)).retryable).not.toBe(false);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("no", { status: 429 })));
    expect((await ch.send(payload)).retryable).not.toBe(false);
  });
});

describe("webhook SSRF guard (real guard)", () => {
  it("refuses a private target as a non-retryable failure", async () => {
    vi.resetModules();
    vi.doUnmock("@/lib/http-guard/safe-fetch");
    const { WebhookChannel: W } = await vi.importActual<typeof import("./channels")>("./channels");
    const r = await new W({ url: "http://169.254.169.254/x", secret: "s" }).send(payload);
    expect(r.ok).toBe(false);
    expect(r.detail).toMatch(/blocked_host/);
    expect(r.retryable).toBe(false);
  });
});

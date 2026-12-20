import { describe, expect, it, vi } from "vitest";
import { parseHostPort, runProbe, type ExecPingFn, type ProbeCheck } from "./probe";

const base: ProbeCheck = {
  kind: "http",
  target: "https://example.com/health",
  timeout_ms: 1000,
  expected_status: null,
  tls_warn_days: 14,
  keyword: null,
  dns_record_type: null,
  dns_expected: null,
  interval_seconds: 60,
  heartbeat_last_ping_at: null,
  created_at: null,
};
const publicResolve = async () => ["93.184.216.34"];
const NOW = new Date("2026-11-14T12:00:00Z").getTime();

describe("parseHostPort", () => {
  it("parses host:port, ipv6 and defaults", () => {
    expect(parseHostPort("db.example.com:5432")).toEqual({ host: "db.example.com", port: 5432 });
    expect(parseHostPort("[::1]:22")).toEqual({ host: "::1", port: 22 });
    expect(parseHostPort("example.com", 443)).toEqual({ host: "example.com", port: 443 });
    expect(parseHostPort("example.com")).toBeNull();
    expect(parseHostPort("example.com:99999")).toBeNull();
    expect(parseHostPort("http://example.com:80")).toBeNull();
  });
});

describe("http probe", () => {
  it("is up on 2xx and reports latency", async () => {
    let t = 1000;
    const fetchImpl = vi.fn(async () => {
      t += 42;
      return new Response("ok", { status: 200 });
    });
    const r = await runProbe(base, { fetchImpl: fetchImpl as unknown as typeof fetch, now: () => t });
    expect(r).toEqual({ ok: true, latencyMs: 42 });
  });

  it("is down on 500 with the status in the error", async () => {
    const r = await runProbe(base, { fetchImpl: (async () => new Response("", { status: 503 })) as unknown as typeof fetch });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/503/);
  });

  it("honours expected_status exactly", async () => {
    const f = (async () => new Response("", { status: 401 })) as unknown as typeof fetch;
    expect((await runProbe({ ...base, expected_status: 401 }, { fetchImpl: f })).ok).toBe(true);
    const down = await runProbe({ ...base, expected_status: 200 }, { fetchImpl: f });
    expect(down.ok).toBe(false);
    expect(down.error).toMatch(/expected status 200, got 401/);
  });

  it("is down on a network error", async () => {
    const fetchImpl = (async () => {
      throw Object.assign(new Error("connect refused"), { code: "ECONNREFUSED" });
    }) as unknown as typeof fetch;
    const r = await runProbe(base, { fetchImpl });
    expect(r).toMatchObject({ ok: false });
    expect(r.error).toMatch(/ECONNREFUSED/);
  });

  it("times out", async () => {
    const fetchImpl = ((_: unknown, init?: RequestInit) =>
      new Promise((_res, rej) => {
        init?.signal?.addEventListener("abort", () => rej(Object.assign(new Error("aborted"), { name: "AbortError" })));
      })) as unknown as typeof fetch;
    const r = await runProbe({ ...base, timeout_ms: 20 }, { fetchImpl });
    expect(r).toMatchObject({ ok: false, error: "timeout" });
  });
});

describe("tcp probe", () => {
  const tcp: ProbeCheck = { ...base, kind: "tcp", target: "db.example.com:5432" };

  it("is up when the dial succeeds, dialing the validated IP", async () => {
    const dial = vi.fn(async () => undefined);
    const r = await runProbe(tcp, { dial, resolve: publicResolve });
    expect(r.ok).toBe(true);
    expect(dial).toHaveBeenCalledWith({ host: "93.184.216.34", port: 5432, timeoutMs: 1000 });
  });

  it("is down when the dial fails", async () => {
    const dial = vi.fn(async () => {
      throw Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
    });
    const r = await runProbe(tcp, { dial, resolve: publicResolve });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/ECONNREFUSED/);
  });

  it("rejects a malformed target", async () => {
    expect((await runProbe({ ...tcp, target: "nope" })).error).toMatch(/host:port/);
  });
});

describe("tls probe", () => {
  const t: ProbeCheck = { ...base, kind: "tls", target: "example.com", tls_warn_days: 14 };
  const peer = (days: number) => async () => ({ validTo: new Date(NOW + days * 86_400_000 + 3_600_000) });

  it("is up when the certificate has plenty of time left (default port 443)", async () => {
    const tlsPeer = vi.fn(peer(60));
    const r = await runProbe(t, { tlsPeer, resolve: publicResolve, now: () => NOW });
    expect(r.ok).toBe(true);
    expect(tlsPeer).toHaveBeenCalledWith({ host: "93.184.216.34", port: 443, servername: "example.com", timeoutMs: 1000 });
  });

  it("is down inside the warn window", async () => {
    const r = await runProbe(t, { tlsPeer: peer(5), resolve: publicResolve, now: () => NOW });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/expires in 5 day/);
  });

  it("is down when expired", async () => {
    const r = await runProbe(t, { tlsPeer: peer(-3), resolve: publicResolve, now: () => NOW });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/expired/);
  });

  it("is down when the handshake fails verification", async () => {
    const tlsPeer = async () => {
      throw Object.assign(new Error("self-signed certificate"), { code: "DEPTH_ZERO_SELF_SIGNED_CERT" });
    };
    const r = await runProbe(t, { tlsPeer, resolve: publicResolve });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/self-signed/);
  });
});

describe("SSRF guard", () => {
  it.each([
    ["http", "http://127.0.0.1:9/", undefined],
    ["http", "http://169.254.169.254/latest/meta-data", undefined],
    ["tcp", "10.0.0.5:22", undefined],
    ["tls", "192.168.1.1:443", undefined],
  ])("%s check of a private target %s is refused without connecting", async (kind, target) => {
    const dial = vi.fn();
    const tlsPeer = vi.fn();
    const r = await runProbe(
      { ...base, kind: kind as ProbeCheck["kind"], target },
      { dial, tlsPeer, allow: "" },
    );
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/blocked_host/);
    expect(dial).not.toHaveBeenCalled();
    expect(tlsPeer).not.toHaveBeenCalled();
  });

  it("allows a LAN target once allowlisted", async () => {
    const dial = vi.fn(async () => undefined);
    const r = await runProbe({ ...base, kind: "tcp", target: "10.0.0.5:22" }, { dial, allow: "10.0.0.5" });
    expect(r.ok).toBe(true);
    expect(dial).toHaveBeenCalled();
  });
});

describe("keyword probe", () => {
  const kw: ProbeCheck = { ...base, kind: "keyword", target: "https://example.com/", keyword: "All systems go" };
  const body = (text: string, status = 200) => (async () => new Response(text, { status })) as unknown as typeof fetch;

  it("is up when the keyword is in the body", async () => {
    expect((await runProbe(kw, { fetchImpl: body("<p>All systems go</p>") })).ok).toBe(true);
  });

  it("is down when the keyword is missing", async () => {
    const r = await runProbe(kw, { fetchImpl: body("<p>maintenance</p>") });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/keyword not found/);
  });

  it("is down on a bad status even if the keyword is present", async () => {
    const r = await runProbe(kw, { fetchImpl: body("All systems go", 500) });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/500/);
  });

  it("is refused for a private target", async () => {
    const r = await runProbe({ ...kw, target: "http://169.254.169.254/" }, { allow: "" });
    expect(r.error).toMatch(/blocked_host/);
  });
});

describe("heartbeat probe", () => {
  const hb: ProbeCheck = { ...base, kind: "heartbeat", target: "", interval_seconds: 300 };
  const created = new Date(NOW - 3_600_000).toISOString();

  it("is up when a ping arrived inside the window", async () => {
    const r = await runProbe({ ...hb, created_at: created, heartbeat_last_ping_at: new Date(NOW - 100_000).toISOString() }, { now: () => NOW });
    expect(r.ok).toBe(true);
  });

  it("is down when the last ping is older than the window", async () => {
    const r = await runProbe({ ...hb, created_at: created, heartbeat_last_ping_at: new Date(NOW - 400_000).toISOString() }, { now: () => NOW });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/no heartbeat/);
  });

  it("is down when no ping ever arrived and the window since creation has passed", async () => {
    const r = await runProbe({ ...hb, created_at: created }, { now: () => NOW });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/no heartbeat/);
  });

  it("gives a new check a full window before it can be down", async () => {
    const r = await runProbe({ ...hb, created_at: new Date(NOW - 60_000).toISOString() }, { now: () => NOW });
    expect(r.ok).toBe(true);
  });
});

describe("dns probe", () => {
  const dns: ProbeCheck = { ...base, kind: "dns", target: "example.com", dns_record_type: "A" };

  it("is up when the name resolves", async () => {
    const dnsLookup = vi.fn(async () => ["93.184.216.34"]);
    const r = await runProbe(dns, { dnsLookup });
    expect(r.ok).toBe(true);
    expect(dnsLookup).toHaveBeenCalledWith({ name: "example.com", type: "A", timeoutMs: 1000 });
  });

  it("is down when the name does not resolve", async () => {
    const dnsLookup = async () => {
      throw Object.assign(new Error("queryA ENOTFOUND example.com"), { code: "ENOTFOUND" });
    };
    const r = await runProbe(dns, { dnsLookup });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/ENOTFOUND/);
  });

  it("is down when the answer does not include the expected value", async () => {
    const r = await runProbe({ ...dns, dns_expected: "1.2.3.4" }, { dnsLookup: async () => ["93.184.216.34"] });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/expected 1\.2\.3\.4/);
  });

  it("is up when the answer includes the expected value", async () => {
    const r = await runProbe({ ...dns, dns_expected: "93.184.216.34" }, { dnsLookup: async () => ["93.184.216.34"] });
    expect(r.ok).toBe(true);
  });
});

describe("ping probe", () => {
  const ping: ProbeCheck = { ...base, kind: "ping", target: "example.com" };

  it("is up when the echo succeeds, pinging the validated IP", async () => {
    const pingImpl = vi.fn(async () => undefined);
    const r = await runProbe(ping, { pingImpl, resolve: publicResolve });
    expect(r.ok).toBe(true);
    expect(pingImpl).toHaveBeenCalledWith({ host: "93.184.216.34", timeoutMs: 1000 });
  });

  it("is down when the echo fails", async () => {
    const pingImpl = async () => {
      throw new Error("100% packet loss");
    };
    const r = await runProbe(ping, { pingImpl, resolve: publicResolve });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/packet loss/);
  });

  it("is refused for a private target without pinging", async () => {
    const pingImpl = vi.fn();
    const r = await runProbe({ ...ping, target: "10.0.0.5" }, { pingImpl, allow: "" });
    expect(r.error).toMatch(/blocked_host/);
    expect(pingImpl).not.toHaveBeenCalled();
  });

  it("maps exec EPERM (file-cap stripped, no_new_privs) to 'not permitted'", async () => {
    // Red-first: before the fix, EPERM fell through to "no echo reply (100% packet loss)".
    const execPing = vi.fn<ExecPingFn>((_bin, _args, _opts, cb) => {
      cb(Object.assign(new Error("spawn ping EPERM"), { code: "EPERM" }), "", "");
    });
    const r = await runProbe(ping, { execPing, resolve: publicResolve });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/not permitted/);
  });

  it("maps exec EACCES to 'not permitted'", async () => {
    const execPing = vi.fn<ExecPingFn>((_bin, _args, _opts, cb) => {
      cb(Object.assign(new Error("spawn ping EACCES"), { code: "EACCES" }), "", "");
    });
    const r = await runProbe(ping, { execPing, resolve: publicResolve });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/not permitted/);
  });
});

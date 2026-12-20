import { execFile } from "node:child_process";
import dnsPromises from "node:dns/promises";
import net from "node:net";
import tls from "node:tls";
import { assertPublicUrl, BlockedHostError, guardedFetch, type Resolver } from "@/lib/http-guard/safe-fetch";

export type UptimeKind = "http" | "tcp" | "tls" | "keyword" | "dns" | "ping" | "heartbeat";
export const DNS_RECORD_TYPES = ["A", "AAAA", "CNAME", "MX", "TXT", "NS"] as const;
export type DnsRecordType = (typeof DNS_RECORD_TYPES)[number];

export type ProbeCheck = {
  kind: UptimeKind;
  target: string;
  timeout_ms: number;
  expected_status: number | null;
  tls_warn_days: number;
  keyword: string | null;
  dns_record_type: string | null;
  dns_expected: string | null;
  interval_seconds: number;
  heartbeat_last_ping_at: string | Date | null;
  created_at: string | Date | null;
};

export type ProbeResult = { ok: boolean; latencyMs: number; error?: string };

/** execFile subset used by icmpPing; injectable for tests. */
export type ExecPingFn = (
  bin: string,
  args: string[],
  opts: { timeout: number },
  cb: (err: NodeJS.ErrnoException | null, stdout: string, stderr: string) => void,
) => void;

export type ProbeDeps = {
  /** Replaces guardedFetch (tests). */
  fetchImpl?: typeof fetch;
  /** Replaces the TCP dial (tests). Receives the validated IP. */
  dial?: (a: { host: string; port: number; timeoutMs: number }) => Promise<void>;
  /** Replaces the TLS handshake (tests). Receives the validated IP and the SNI name. */
  tlsPeer?: (a: { host: string; port: number; servername: string; timeoutMs: number }) => Promise<{ validTo: Date }>;
  /** Replaces the DNS query (tests). */
  dnsLookup?: (a: { name: string; type: DnsRecordType; timeoutMs: number }) => Promise<string[]>;
  /** Replaces the ICMP echo (tests). Receives the validated IP. */
  pingImpl?: (a: { host: string; timeoutMs: number }) => Promise<void>;
  /** Replaces execFile inside icmpPing (tests). Use when testing error codes from exec itself. */
  execPing?: ExecPingFn;
  resolve?: Resolver;
  allow?: string;
  now?: () => number;
};

/** "host:port" or "[v6]:port" (port optional when `defaultPort` is given). */
export function parseHostPort(
  target: string,
  defaultPort?: number,
): { host: string; port: number } | null {
  const t = target.trim();
  const m = t.match(/^\[([^\]]+)\](?::(\d{1,5}))?$/) ?? t.match(/^([^:\s/]+)(?::(\d{1,5}))?$/);
  if (!m) return null;
  const port = m[2] ? Number(m[2]) : defaultPort;
  if (!port || port < 1 || port > 65535) return null;
  return { host: m[1], port };
}

/** http:// stand-in so TCP/TLS targets go through the same SSRF rules (and allowlist) as HTTP. */
function probeUrl(host: string, port: number): string {
  const h = host.includes(":") ? `[${host}]` : host;
  return `http://${h}:${port}/`;
}

function dialTcp(a: { host: string; port: number; timeoutMs: number }): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: a.host, port: a.port });
    const done = (err?: Error) => {
      socket.destroy();
      if (err) reject(err);
      else resolve();
    };
    socket.setTimeout(a.timeoutMs, () => done(new Error(`timeout after ${a.timeoutMs}ms`)));
    socket.once("connect", () => done());
    socket.once("error", (e) => done(e));
  });
}

function tlsHandshake(a: {
  host: string;
  port: number;
  servername: string;
  timeoutMs: number;
}): Promise<{ validTo: Date }> {
  return new Promise((resolve, reject) => {
    // Verification stays on: an expired, self-signed or mismatched certificate is a failed check.
    const socket = tls.connect({ host: a.host, port: a.port, servername: a.servername, rejectUnauthorized: true });
    const done = (err?: Error, validTo?: Date) => {
      socket.destroy();
      if (err) reject(err);
      else resolve({ validTo: validTo! });
    };
    socket.setTimeout(a.timeoutMs, () => done(new Error(`timeout after ${a.timeoutMs}ms`)));
    socket.once("secureConnect", () => {
      const cert = socket.getPeerCertificate();
      const validTo = cert?.valid_to ? new Date(cert.valid_to) : null;
      if (!validTo || Number.isNaN(validTo.getTime())) done(new Error("certificate has no expiry date"));
      else done(undefined, validTo);
    });
    socket.once("error", (e) => done(e));
  });
}

/** Max response bytes read when searching for a keyword. */
const KEYWORD_MAX_BYTES = 1_000_000;

async function dnsQuery(a: { name: string; type: DnsRecordType; timeoutMs: number }): Promise<string[]> {
  const resolver = new dnsPromises.Resolver({ timeout: a.timeoutMs, tries: 1 });
  const flat = (v: unknown[]): string[] =>
    v.map((x) => {
      if (typeof x === "string") return x;
      if (Array.isArray(x)) return x.join("");
      const mx = x as { exchange?: string };
      return mx.exchange ?? JSON.stringify(x);
    });
  if (a.type === "A") return resolver.resolve4(a.name);
  if (a.type === "AAAA") return resolver.resolve6(a.name);
  if (a.type === "CNAME") return resolver.resolveCname(a.name);
  if (a.type === "MX") return flat(await resolver.resolveMx(a.name));
  if (a.type === "NS") return resolver.resolveNs(a.name);
  return flat(await resolver.resolveTxt(a.name));
}

/**
 * One ICMP echo through the system `ping` binary (execFile, no shell; the host is a validated IP).
 * Unprivileged: relies on net.ipv4.ping_group_range covering the hub gid. File capabilities are
 * stripped from the ping binary in the runner image because exec of a file-capability binary fails
 * with EPERM under no_new_privs / all-caps-dropped (see uptime runbook).
 */
function icmpPing(a: { host: string; timeoutMs: number }, execFn: ExecPingFn = execFile as unknown as ExecPingFn): Promise<void> {
  const secs = Math.max(1, Math.ceil(a.timeoutMs / 1000));
  const bin = a.host.includes(":") ? "ping6" : "ping";
  return new Promise((resolve, reject) => {
    execFn(bin, ["-c", "1", "-n", "-W", String(secs), a.host], { timeout: a.timeoutMs + 1000 }, (err, stdout, stderr) => {
      if (!err) return resolve();
      const e = err as NodeJS.ErrnoException;
      if (e.code === "ENOENT") return reject(new Error("ping binary not installed in this container"));
      if (e.code === "EPERM" || e.code === "EACCES") {
        return reject(new Error("ping not permitted (container lacks CAP_NET_RAW / ping_group_range)"));
      }
      const out = `${stdout}${stderr}`;
      if (/operation not permitted|permission denied|socket/i.test(out)) {
        return reject(new Error("ping not permitted (container lacks CAP_NET_RAW / ping_group_range)"));
      }
      reject(new Error("no echo reply (100% packet loss)"));
    });
  });
}

function describeError(err: unknown): string {
  if (err instanceof BlockedHostError) return err.message;
  const e = err as { code?: string; message?: string; name?: string };
  if (e?.name === "AbortError") return "timeout";
  const msg = e?.message || String(err);
  return e?.code && !msg.includes(e.code) ? `${e.code}: ${msg}` : msg;
}

const DAY_MS = 86_400_000;

/** Run one check. Never throws: every failure (including a blocked target) is a down result. */
export async function runProbe(check: ProbeCheck, deps: ProbeDeps = {}): Promise<ProbeResult> {
  const now = deps.now ?? Date.now;
  const started = now();
  const fail = (error: string): ProbeResult => ({ ok: false, latencyMs: Math.max(0, now() - started), error });
  const ok = (): ProbeResult => ({ ok: true, latencyMs: Math.max(0, now() - started) });
  const guardOpts = { resolve: deps.resolve, allow: deps.allow };

  try {
    if (check.kind === "http") {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), check.timeout_ms);
      try {
        const fetchFn = deps.fetchImpl ?? guardedFetch;
        const res = await fetchFn(check.target, {
          method: "GET",
          headers: { "user-agent": "heimdall-uptime" },
          signal: controller.signal,
        });
        const status = res.status;
        void res.body?.cancel().catch(() => undefined);
        const good = check.expected_status != null ? status === check.expected_status : status >= 200 && status < 400;
        if (good) return ok();
        return fail(
          check.expected_status != null
            ? `expected status ${check.expected_status}, got ${status}`
            : `unexpected status ${status}`,
        );
      } finally {
        clearTimeout(timer);
      }
    }

    if (check.kind === "keyword") {
      if (!check.keyword) return fail("keyword is required");
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), check.timeout_ms);
      try {
        const fetchFn = deps.fetchImpl ?? guardedFetch;
        const res = await fetchFn(check.target, {
          method: "GET",
          headers: { "user-agent": "heimdall-uptime" },
          signal: controller.signal,
        });
        if (res.status < 200 || res.status >= 400) {
          void res.body?.cancel().catch(() => undefined);
          return fail(`unexpected status ${res.status}`);
        }
        const text = (await res.text()).slice(0, KEYWORD_MAX_BYTES);
        return text.includes(check.keyword) ? ok() : fail("keyword not found in response");
      } finally {
        clearTimeout(timer);
      }
    }

    if (check.kind === "heartbeat") {
      const windowMs = check.interval_seconds * 1000;
      const last = check.heartbeat_last_ping_at ?? check.created_at;
      const lastMs = last ? new Date(last).getTime() : NaN;
      if (Number.isNaN(lastMs)) return fail("no heartbeat received");
      const age = now() - lastMs;
      if (age > windowMs) {
        return fail(`no heartbeat received in the last ${check.interval_seconds}s`);
      }
      return ok();
    }

    if (check.kind === "dns") {
      const type = (check.dns_record_type ?? "A") as DnsRecordType;
      const answers = await (deps.dnsLookup ?? dnsQuery)({ name: check.target, type, timeoutMs: check.timeout_ms });
      if (answers.length === 0) return fail(`no ${type} records`);
      const expected = check.dns_expected?.trim();
      if (expected && !answers.some((a) => a.toLowerCase().replace(/\.$/, "") === expected.toLowerCase().replace(/\.$/, ""))) {
        return fail(`expected ${expected}, got ${answers.join(", ").slice(0, 120)}`);
      }
      return ok();
    }

    if (check.kind === "ping") {
      const host = check.target.trim();
      const { addresses } = await assertPublicUrl(probeUrl(host, 80), guardOpts);
      await (deps.pingImpl ?? ((a) => icmpPing(a, deps.execPing)))({ host: addresses[0], timeoutMs: check.timeout_ms });
      return ok();
    }

    if (check.kind === "tcp") {
      const hp = parseHostPort(check.target);
      if (!hp) return fail("target must be host:port");
      const { addresses } = await assertPublicUrl(probeUrl(hp.host, hp.port), guardOpts);
      await (deps.dial ?? dialTcp)({ host: addresses[0], port: hp.port, timeoutMs: check.timeout_ms });
      return ok();
    }

    if (check.kind !== "tls") return fail(`unsupported check type ${check.kind}`);
    const hp = parseHostPort(check.target, 443);
    if (!hp) return fail("target must be host or host:port");
    const { addresses } = await assertPublicUrl(probeUrl(hp.host, hp.port), guardOpts);
    const peer = await (deps.tlsPeer ?? tlsHandshake)({
      host: addresses[0],
      port: hp.port,
      servername: hp.host,
      timeoutMs: check.timeout_ms,
    });
    const daysLeft = Math.floor((peer.validTo.getTime() - now()) / DAY_MS);
    if (daysLeft < 0) return fail(`certificate expired ${-daysLeft} day(s) ago`);
    if (daysLeft < check.tls_warn_days) {
      return fail(`certificate expires in ${daysLeft} day(s) (warn at ${check.tls_warn_days})`);
    }
    return ok();
  } catch (err) {
    return fail(describeError(err));
  }
}

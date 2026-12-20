import type { OrgSettingsJson } from "@/lib/metrics/retention";

export type OtelSpanSamplingConfig = {
  enabled: boolean;
  /** Fraction of healthy, fast traces kept (0.01..1). */
  okRate: number;
  /** Spans at or above this duration are always kept (100..60000 ms). */
  slowMs: number;
  /** Drop the hub's own database spans (unless error or slow). */
  dropSelfSql: boolean;
  selfServices: string[];
};

export type OtelSpanDropReason = "span_self_sql" | "span_sampled";

export type SamplingSpan = {
  traceId: string;
  serviceName: string;
  name: string;
  statusCode: string;
  durationMs: number;
};

export type SamplingDecision =
  | { keep: false; reason: OtelSpanDropReason }
  | { keep: true; weight: number };

export const DEFAULT_OTEL_SPAN_SAMPLING: OtelSpanSamplingConfig = {
  enabled: true,
  okRate: 0.1,
  slowMs: 1000,
  dropSelfSql: true,
  selfServices: ["heimdall"],
};

export const MIN_OK_RATE = 0.01;
export const MAX_OK_RATE = 1;
export const MIN_SLOW_MS = 100;
export const MAX_SLOW_MS = 60_000;
export const MAX_SELF_SERVICES = 20;
export const MAX_SELF_SERVICE_LENGTH = 256;

const SQL_NAME = /^(SELECT|INSERT|UPDATE|DELETE|BEGIN|COMMIT|ROLLBACK)\b/i;

/** First 8 hex chars of the trace id as a fraction of 2^32, in [0, 1). */
export function traceHash(traceId: string): number {
  const n = parseInt(traceId.slice(0, 8), 16);
  return Number.isFinite(n) ? n / 4294967296 : 0;
}

export function decide(span: SamplingSpan, cfg: OtelSpanSamplingConfig): SamplingDecision {
  if (!cfg.enabled) return { keep: true, weight: 1 };
  if (span.statusCode === "error") return { keep: true, weight: 1 };
  if (span.durationMs >= cfg.slowMs) return { keep: true, weight: 1 };
  if (
    cfg.dropSelfSql &&
    cfg.selfServices.includes(span.serviceName) &&
    SQL_NAME.test(span.name)
  ) {
    return { keep: false, reason: "span_self_sql" };
  }
  if (cfg.okRate >= 1) return { keep: true, weight: 1 };
  if (traceHash(span.traceId) < cfg.okRate) return { keep: true, weight: 1 / cfg.okRate };
  return { keep: false, reason: "span_sampled" };
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}

export function resolveSamplingConfig(settings: OrgSettingsJson): OtelSpanSamplingConfig {
  const o = settings.otelSpanSampling;
  const d = DEFAULT_OTEL_SPAN_SAMPLING;
  if (!o || typeof o !== "object") return { ...d, selfServices: [...d.selfServices] };
  const services =
    Array.isArray(o.selfServices) &&
    o.selfServices.length <= MAX_SELF_SERVICES &&
    o.selfServices.every(
      (s) => typeof s === "string" && s.length > 0 && s.length <= MAX_SELF_SERVICE_LENGTH,
    )
      ? (o.selfServices as string[])
      : d.selfServices;
  return {
    enabled: typeof o.enabled === "boolean" ? o.enabled : d.enabled,
    okRate:
      typeof o.okRate === "number" && Number.isFinite(o.okRate)
        ? clamp(o.okRate, MIN_OK_RATE, MAX_OK_RATE)
        : d.okRate,
    slowMs:
      typeof o.slowMs === "number" && Number.isFinite(o.slowMs)
        ? clamp(o.slowMs, MIN_SLOW_MS, MAX_SLOW_MS)
        : d.slowMs,
    dropSelfSql: typeof o.dropSelfSql === "boolean" ? o.dropSelfSql : d.dropSelfSql,
    selfServices: [...services],
  };
}

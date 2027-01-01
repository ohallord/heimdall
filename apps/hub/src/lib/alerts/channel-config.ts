import { z } from "zod";
import { REVIEWER_ORDERS, smtpProbeUrl, validateChannelConfig } from "@/lib/alerts/channels";
import type { AlertChannelKind } from "@/lib/db/types";

export const CHANNEL_KINDS = [
  "smtp",
  "slack",
  "discord",
  "sms",
  "ntfy",
  "pushover",
  "telegram",
  "pagerduty",
  "webhook",
] as const satisfies readonly AlertChannelKind[];

const url = z.string().url();

/** Shape each channel kind stores in alert_channels.config_json (same as the setup wizard writes). */
export const CHANNEL_SCHEMAS: Record<AlertChannelKind, z.ZodType<Record<string, unknown>>> = {
  smtp: z.object({
    host: z.string().min(1),
    port: z.number().int().positive(),
    secure: z.boolean().optional(),
    user: z.string().optional(),
    pass: z.string().optional(),
    from: z.string().min(1),
    to: z.string().min(1),
  }),
  slack: z.object({ url }),
  discord: z.object({ url }),
  sms: z.object({
    provider: z.string().optional(),
    accountSid: z.string().min(1),
    authToken: z.string().min(1),
    from: z.string().min(1),
    to: z.string().min(1),
    apiBaseUrl: url.optional(),
  }),
  ntfy: z.object({ serverUrl: url.optional(), topic: z.string().min(1), token: z.string().optional() }),
  pushover: z.object({
    appToken: z.string().min(1),
    userKey: z.string().min(1),
    device: z.string().optional(),
    apiBaseUrl: url.optional(),
  }),
  telegram: z.object({
    botToken: z.string().min(1),
    chatId: z.union([z.string().min(1), z.number()]),
    apiBaseUrl: url.optional(),
  }),
  pagerduty: z.object({ routingKey: z.string().min(1), apiBaseUrl: url.optional() }),
  webhook: z.object({
    url,
    secret: z.string().min(1).max(256).optional(),
    reviewers: z.enum(REVIEWER_ORDERS).optional(),
  }),
};

export function isChannelKind(kind: string): kind is AlertChannelKind {
  return (CHANNEL_KINDS as readonly string[]).includes(kind);
}

/** Validate a (merged) config; returns the clean config or an error message. */
export function parseChannelConfig(
  kind: AlertChannelKind,
  config: unknown,
): { ok: true; config: Record<string, unknown> } | { ok: false; error: string } {
  const parsed = CHANNEL_SCHEMAS[kind].safeParse(config);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues.map((i) => `${i.path.join(".") || kind}: ${i.message}`).join("; ") };
  }
  const problem = validateChannelConfig(kind, parsed.data);
  if (problem) return { ok: false, error: problem };
  return { ok: true, config: parsed.data };
}

/** Every URL in a config that the hub will call, for the SSRF check. */
export function channelUrls(kind: AlertChannelKind, config: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const key of ["url", "serverUrl", "apiBaseUrl"]) {
    if (typeof config[key] === "string") out.push(config[key] as string);
  }
  if (kind === "smtp") out.push(smtpProbeUrl(String(config.host), Number(config.port)));
  return out;
}

function hostOf(value: unknown): string {
  try {
    return new URL(String(value)).host;
  } catch {
    return "";
  }
}

/** Non-secret one-line description for the UI. Never includes tokens, keys or full webhook URLs. */
export function describeChannel(kind: AlertChannelKind, config: Record<string, unknown>): string {
  switch (kind) {
    case "smtp":
      return `${String(config.host ?? "")}:${String(config.port ?? "")} to ${String(config.to ?? "")}`;
    case "slack":
    case "discord":
      return hostOf(config.url);
    case "webhook": {
      const order = typeof config.reviewers === "string" && config.reviewers !== "default" ? config.reviewers.split(",") : [];
      const names = order.map((n) => n.charAt(0).toUpperCase() + n.slice(1));
      if (names.length === 0) return hostOf(config.url);
      return `${hostOf(config.url)} · ${names.length === 1 ? `${names[0]} only` : names.join(", then ")}`;
    }
    case "ntfy":
      return `topic ${String(config.topic ?? "")}${config.serverUrl ? ` on ${hostOf(config.serverUrl)}` : ""}`;
    case "telegram":
      return `chat ${String(config.chatId ?? "")}`;
    case "sms": {
      const to = String(config.to ?? "");
      return to ? `to ${to.slice(0, 3)}${"*".repeat(Math.max(0, to.length - 5))}${to.slice(-2)}` : "";
    }
    default:
      return "configured";
  }
}

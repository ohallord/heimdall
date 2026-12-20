import { z } from "zod";
import type { AlertChannelRow, AlertRuleRow } from "@/lib/db/types";

/**
 * Phase 36 custom alert rules. Form-based only: a stored metric, an operator, a threshold, a sustain
 * window, a severity and a channel selection. There is no query language and no user regex.
 */

/** Metrics the agent stores per sample (see samplesFromMetrics). The only names a custom rule may use. */
export const CUSTOM_METRICS = [
  "cpu_percent",
  "mem_percent",
  "disk_percent",
  "container_mem_limit_pct",
  "container_cpu_pct",
  "container_restart_loop",
  "container_oom",
] as const;
export type CustomMetric = (typeof CUSTOM_METRICS)[number];

export const CUSTOM_OPERATORS = ["gt", "gte", "lt", "lte", "eq"] as const;
export const CUSTOM_SEVERITIES = ["warning", "critical"] as const;
export const MAX_LOG_PATTERN_LENGTH = 120;
export const MAX_RULE_NAME_LENGTH = 80;
export const MAX_CUSTOM_RULES_PER_ORG = 100;

/** Stored in alert_rules.metric for log rules so they never match a metric sample. */
export const LOG_RULE_METRIC = "log_pattern";

const nameField = z.string().trim().min(1).max(MAX_RULE_NAME_LENGTH);
const severityField = z.enum(CUSTOM_SEVERITIES);
const sustainField = z.number().int().min(0).max(3600).nullable().optional();
const channelIdsField = z.array(z.string().min(1).max(64)).max(50).nullable().optional();

export const metricRuleSchema = z.object({
  kind: z.literal("metric"),
  name: nameField,
  metric: z.enum(CUSTOM_METRICS),
  operator: z.enum(CUSTOM_OPERATORS),
  threshold: z.number().finite(),
  sustainSeconds: sustainField,
  severity: severityField,
  channelIds: channelIdsField,
});

export const logRuleSchema = z.object({
  kind: z.literal("log"),
  name: nameField,
  logPattern: z.string().trim().min(1).max(MAX_LOG_PATTERN_LENGTH),
  severity: severityField,
  channelIds: channelIdsField,
});

export const customRuleSchema = z.discriminatedUnion("kind", [metricRuleSchema, logRuleSchema]);
export type CustomRuleInput = z.infer<typeof customRuleSchema>;

/**
 * Case-insensitive literal substring match. Deliberately not a regex: the pattern is user input, so a
 * linear `includes` keeps ingest safe from catastrophic backtracking.
 */
export function matchLogPattern(pattern: string, line: string): boolean {
  const p = pattern.trim().slice(0, MAX_LOG_PATTERN_LENGTH).toLowerCase();
  if (!p) return false;
  return line.toLowerCase().includes(p);
}

export function isCustomRule(rule: Pick<AlertRuleRow, "kind">): boolean {
  return rule.kind === "custom_metric" || rule.kind === "custom_log";
}

export function isBuiltinRule(rule: Pick<AlertRuleRow, "kind">): boolean {
  return !isCustomRule(rule);
}

export function parseChannelIds(raw: string | null | undefined): string[] | null {
  if (raw == null) return null;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : null;
  } catch {
    return null;
  }
}

/** Channels a rule notifies: its own selection, or every channel when none is set (built-ins). */
export function channelsForRule(
  rule: Pick<AlertRuleRow, "channel_ids">,
  channels: AlertChannelRow[],
): AlertChannelRow[] {
  const ids = parseChannelIds(rule.channel_ids);
  if (ids == null) return channels;
  const wanted = new Set(ids);
  return channels.filter((c) => wanted.has(c.id));
}

export function customRuleView(row: AlertRuleRow) {
  return {
    id: row.id,
    kind: row.kind === "custom_log" ? ("log" as const) : row.kind === "custom_metric" ? ("metric" as const) : ("builtin" as const),
    name: row.name,
    metric: row.metric,
    operator: row.operator,
    threshold: row.threshold,
    warnThreshold: row.warn_threshold,
    alarmThreshold: row.alarm_threshold ?? row.threshold,
    enabled: row.enabled,
    sustainSeconds: row.sustain_seconds ?? null,
    severity: row.severity ?? null,
    channelIds: parseChannelIds(row.channel_ids),
    logPattern: row.log_pattern ?? null,
  };
}

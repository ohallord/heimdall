import { getDb } from "@/lib/db/client";
import type { AlertRuleRow } from "@/lib/db/types";
import { getAlertRule } from "@/lib/db/store";
import { newId } from "@/lib/ids";
import {
  CUSTOM_METRICS,
  CUSTOM_OPERATORS,
  LOG_RULE_METRIC,
  MAX_CUSTOM_RULES_PER_ORG,
  MAX_LOG_PATTERN_LENGTH,
  MAX_RULE_NAME_LENGTH,
  type CustomRuleInput,
} from "./custom-rules";

function badRequest(message: string): Error {
  return Object.assign(new Error(message), { status: 400 });
}

async function assertChannelsInOrg(orgId: string, channelIds: string[] | null | undefined) {
  if (!channelIds || channelIds.length === 0) return;
  const db = await getDb();
  const res = await db.query<{ id: string }>(
    `SELECT id FROM alert_channels WHERE org_id = $1 AND id = ANY($2::text[])`,
    [orgId, channelIds],
  );
  if (res.rows.length !== new Set(channelIds).size) {
    throw badRequest("channelIds must belong to this organization");
  }
}

export async function createCustomAlertRule(
  input: CustomRuleInput & { orgId: string },
): Promise<AlertRuleRow> {
  const db = await getDb();
  const count = Number(
    (
      await db.query<{ n: string }>(
        `SELECT COUNT(*) AS n FROM alert_rules WHERE org_id = $1 AND kind <> 'builtin'`,
        [input.orgId],
      )
    ).rows[0]?.n ?? 0,
  );
  if (count >= MAX_CUSTOM_RULES_PER_ORG) throw badRequest("custom rule limit reached");
  await assertChannelsInOrg(input.orgId, input.channelIds);

  const id = newId("rul");
  const channelIds = input.channelIds && input.channelIds.length > 0 ? JSON.stringify(input.channelIds) : null;
  if (input.kind === "log") {
    await db.query(
      `INSERT INTO alert_rules (
         id, org_id, name, metric, operator, threshold, warn_threshold, alarm_threshold, enabled,
         kind, severity, channel_ids, log_pattern
       ) VALUES ($1, $2, $3, $4, 'gte', 1, NULL, 1, TRUE, 'custom_log', $5, $6, $7)`,
      [id, input.orgId, input.name, LOG_RULE_METRIC, input.severity, channelIds, input.logPattern],
    );
  } else {
    await db.query(
      `INSERT INTO alert_rules (
         id, org_id, name, metric, operator, threshold, warn_threshold, alarm_threshold, enabled,
         sustain_seconds, kind, severity, channel_ids
       ) VALUES ($1, $2, $3, $4, $5, $6, NULL, $6, TRUE, $7, 'custom_metric', $8, $9)`,
      [
        id,
        input.orgId,
        input.name,
        input.metric,
        input.operator,
        input.threshold,
        input.sustainSeconds ?? null,
        input.severity,
        channelIds,
      ],
    );
  }
  return (await getAlertRule(input.orgId, id))!;
}

export type CustomRulePatch = {
  orgId: string;
  ruleId: string;
  name?: string;
  metric?: string;
  operator?: string;
  threshold?: number;
  sustainSeconds?: number | null;
  severity?: "warning" | "critical";
  channelIds?: string[] | null;
  logPattern?: string;
  enabled?: boolean;
};

/** Edit a custom rule. Returns null when the rule is missing, in another org, or built-in. */
export async function updateCustomAlertRule(input: CustomRulePatch): Promise<AlertRuleRow | null> {
  const existing = await getAlertRule(input.orgId, input.ruleId);
  if (!existing || (existing.kind ?? "builtin") === "builtin") return null;
  const isLog = existing.kind === "custom_log";

  const name = input.name !== undefined ? input.name.trim() : existing.name;
  if (!name || name.length > MAX_RULE_NAME_LENGTH) throw badRequest("invalid name");
  let metric = existing.metric;
  let operator = existing.operator as string;
  let threshold = existing.threshold;
  let logPattern = existing.log_pattern ?? null;
  if (isLog) {
    if (input.metric !== undefined || input.operator !== undefined || input.threshold !== undefined) {
      throw badRequest("metric, operator and threshold do not apply to a log rule");
    }
    if (input.logPattern !== undefined) {
      logPattern = input.logPattern.trim();
      if (!logPattern || logPattern.length > MAX_LOG_PATTERN_LENGTH) throw badRequest("invalid logPattern");
    }
  } else {
    if (input.logPattern !== undefined) throw badRequest("logPattern does not apply to a metric rule");
    if (input.metric !== undefined) {
      if (!(CUSTOM_METRICS as readonly string[]).includes(input.metric)) throw badRequest("unknown metric");
      metric = input.metric;
    }
    if (input.operator !== undefined) {
      if (!(CUSTOM_OPERATORS as readonly string[]).includes(input.operator)) throw badRequest("invalid operator");
      operator = input.operator;
    }
    if (input.threshold !== undefined) {
      if (!Number.isFinite(input.threshold)) throw badRequest("invalid threshold");
      threshold = input.threshold;
    }
  }
  const sustain = input.sustainSeconds !== undefined ? input.sustainSeconds : (existing.sustain_seconds ?? null);
  if (sustain != null && (!Number.isInteger(sustain) || sustain < 0 || sustain > 3600)) {
    throw badRequest("sustain must be 0..3600 seconds");
  }
  const severity = input.severity ?? existing.severity ?? "warning";
  if (severity !== "warning" && severity !== "critical") throw badRequest("invalid severity");
  if (input.channelIds !== undefined) await assertChannelsInOrg(input.orgId, input.channelIds);
  const channelIds =
    input.channelIds !== undefined
      ? input.channelIds && input.channelIds.length > 0
        ? JSON.stringify(input.channelIds)
        : null
      : (existing.channel_ids ?? null);
  const enabled = input.enabled ?? existing.enabled;

  const db = await getDb();
  await db.query(
    `UPDATE alert_rules
     SET name = $3, metric = $4, operator = $5, threshold = $6, alarm_threshold = $6,
         sustain_seconds = $7, severity = $8, channel_ids = $9, log_pattern = $10, enabled = $11
     WHERE org_id = $1 AND id = $2 AND kind <> 'builtin'`,
    [input.orgId, input.ruleId, name, metric, operator, threshold, sustain, severity, channelIds, logPattern, enabled],
  );
  return getAlertRule(input.orgId, input.ruleId);
}

/** Delete a custom rule (built-ins cannot be deleted). Past alert events keep their rule_id as NULL. */
export async function deleteCustomAlertRule(input: { orgId: string; ruleId: string }): Promise<boolean> {
  const db = await getDb();
  const res = await db.query<{ id: string }>(
    `DELETE FROM alert_rules WHERE org_id = $1 AND id = $2 AND kind <> 'builtin' RETURNING id`,
    [input.orgId, input.ruleId],
  );
  return res.rows.length > 0;
}

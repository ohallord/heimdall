import { mutating } from "@/lib/http-guard/mutating";
import { recordAudit } from "@/lib/audit/log";
import { NextResponse } from "next/server";
import { apiError } from "@/lib/http-guard/api-error";
import { z } from "zod";
import { requireSession } from "@/lib/auth/session";
import { updateAlertRuleThresholds } from "@/lib/db/store";
import { CUSTOM_METRICS, CUSTOM_OPERATORS, CUSTOM_SEVERITIES, MAX_LOG_PATTERN_LENGTH, MAX_RULE_NAME_LENGTH, customRuleView } from "@/lib/alerts/custom-rules";
import { deleteCustomAlertRule, updateCustomAlertRule } from "@/lib/alerts/custom-rules-store";

export const dynamic = "force-dynamic";

const patchSchema = z.object({
  warnThreshold: z.number().finite().nullable().optional(),
  alarmThreshold: z.number().finite().optional(),
  enabled: z.boolean().optional(),
  /** Seconds a breach must last before alerting. null = use the org default. */
  sustainSeconds: z.number().int().min(0).max(3600).nullable().optional(),
  // Custom rules only (phase 36); the store refuses these on built-in rules.
  name: z.string().trim().min(1).max(MAX_RULE_NAME_LENGTH).optional(),
  metric: z.enum(CUSTOM_METRICS).optional(),
  operator: z.enum(CUSTOM_OPERATORS).optional(),
  threshold: z.number().finite().optional(),
  severity: z.enum(CUSTOM_SEVERITIES).optional(),
  channelIds: z.array(z.string().min(1).max(64)).max(50).nullable().optional(),
  logPattern: z.string().trim().min(1).max(MAX_LOG_PATTERN_LENGTH).optional(),
});

const CUSTOM_ONLY_KEYS = ["name", "metric", "operator", "threshold", "severity", "channelIds", "logPattern"] as const;

async function patchHandler(
  request: Request,
  context: { params: Promise<{ ruleId: string }> },
) {
  try {
    const session = await requireSession({ permission: "alerts:write" });
    const { ruleId } = await context.params;
    const body = patchSchema.safeParse(await request.json().catch(() => null));
    if (!body.success) {
      return NextResponse.json({ error: body.error.flatten() }, { status: 400 });
    }
    if (
      body.data.warnThreshold === undefined &&
      body.data.alarmThreshold === undefined &&
      body.data.enabled === undefined &&
      body.data.sustainSeconds === undefined &&
      CUSTOM_ONLY_KEYS.every((k) => body.data[k] === undefined)
    ) {
      return NextResponse.json({ error: "no fields to update" }, { status: 400 });
    }

    if (CUSTOM_ONLY_KEYS.some((k) => body.data[k] !== undefined)) {
      const custom = await updateCustomAlertRule({
        orgId: session.orgId!,
        ruleId,
        ...body.data,
      });
      if (!custom) {
        return NextResponse.json({ error: "custom rule not found" }, { status: 404 });
      }
      await recordAudit({
        session,
        request,
        action: "alert.rule.update",
        target: ruleId,
        detail: { name: custom.name, ...body.data },
      });
      return NextResponse.json({ rule: customRuleView(custom) });
    }

    const row = await updateAlertRuleThresholds({
      orgId: session.orgId!,
      ruleId,
      warnThreshold: body.data.warnThreshold,
      alarmThreshold: body.data.alarmThreshold,
      enabled: body.data.enabled,
      sustainSeconds: body.data.sustainSeconds,
    });
    if (!row) {
      return NextResponse.json({ error: "rule not found" }, { status: 404 });
    }
    await recordAudit({
      session,
      request,
      action: "alert.rule.update",
      target: ruleId,
      detail: { name: row.name, ...body.data },
    });
    return NextResponse.json({
      rule: {
        id: row.id,
        name: row.name,
        metric: row.metric,
        operator: row.operator,
        threshold: row.threshold,
        warnThreshold: row.warn_threshold,
        alarmThreshold: row.alarm_threshold ?? row.threshold,
        enabled: row.enabled,
        sustainSeconds: row.sustain_seconds ?? null,
      },
    });
  } catch (err) {
    return apiError(err);
  }
}

async function deleteHandler(
  request: Request,
  context: { params: Promise<{ ruleId: string }> },
) {
  try {
    const session = await requireSession({ permission: "alerts:write" });
    const { ruleId } = await context.params;
    const removed = await deleteCustomAlertRule({ orgId: session.orgId!, ruleId });
    if (!removed) {
      return NextResponse.json({ error: "custom rule not found" }, { status: 404 });
    }
    await recordAudit({ session, request, action: "alert.rule.delete", target: ruleId });
    return NextResponse.json({ ok: true });
  } catch (err) {
    return apiError(err);
  }
}

export const PATCH = mutating(patchHandler);
export const DELETE = mutating(deleteHandler);

import { mutating } from "@/lib/http-guard/mutating";
import { recordAudit } from "@/lib/audit/log";
import { NextResponse } from "next/server";
import { apiError } from "@/lib/http-guard/api-error";
import { z } from "zod";
import { requireSession } from "@/lib/auth/session";
import {
  getLogsRetentionDays,
  getMetricsRetentionDays,
  getOtelMetricFilter,
  getOtelSpanSampling,
  setOtelSpanSampling,
  getTracesRetentionDays,
  setOtelMetricFilter,
  setLogsRetentionDays,
  setMetricsRetentionDays,
  setTracesRetentionDays,
} from "@/lib/metrics/retention";
import {
  MAX_ALERT_SUSTAIN_SECONDS,
  getAlertSustainSeconds,
  setAlertSustainSeconds,
} from "@/lib/alerts/sustain-settings";
import { getDropTotals30d } from "@/lib/otel/ingest";
import { MAX_FILTER_ENTRIES, MAX_FILTER_ENTRY_LENGTH } from "@/lib/otel/filter";
import {
  MAX_OK_RATE,
  MAX_SELF_SERVICES,
  MAX_SELF_SERVICE_LENGTH,
  MAX_SLOW_MS,
  MIN_OK_RATE,
  MIN_SLOW_MS,
} from "@/lib/otel/sampling";
import {
  MAX_ESCALATION_DELAY_MINUTES,
  getEscalationSetting,
  setEscalationSetting,
} from "@/lib/alerts/escalation";
import {
  getMinSeverityForAlarms,
  SEVERITY_ORDER,
  setCriticalFindingsToAlarms,
  setMinSeverityForAlarms,
  type FindingsAlarmMinSeverity,
} from "@/lib/security/settings";

export const dynamic = "force-dynamic";

const filterList = z
  .array(z.string().min(1).max(MAX_FILTER_ENTRY_LENGTH))
  .max(MAX_FILTER_ENTRIES);

const otelMetricFilterSchema = z
  .object({
    enabled: z.boolean().optional(),
    denyInterfacePrefixes: filterList.optional(),
    denyInterfaces: filterList.optional(),
    denyFsTypes: filterList.optional(),
    denyMountPrefixes: filterList.optional(),
  })
  .strict();

const otelSpanSamplingSchema = z
  .object({
    enabled: z.boolean().optional(),
    okRate: z.number().finite().min(MIN_OK_RATE).max(MAX_OK_RATE).optional(),
    slowMs: z.number().finite().min(MIN_SLOW_MS).max(MAX_SLOW_MS).optional(),
    dropSelfSql: z.boolean().optional(),
    selfServices: z
      .array(z.string().min(1).max(MAX_SELF_SERVICE_LENGTH))
      .max(MAX_SELF_SERVICES)
      .optional(),
  })
  .strict();

const patchSchema = z
  .object({
    metricsRetentionDays: z.number().finite().optional(),
    logsRetentionDays: z.number().finite().optional(),
    tracesRetentionDays: z.number().finite().optional(),
    /** @deprecated Map to findingsAlarmMinSeverity: false→off, true→high. */
    criticalFindingsToAlarms: z.boolean().optional(),
    /** Phase 40: minimum severity that opens an alarm. Supersedes criticalFindingsToAlarms. */
    findingsAlarmMinSeverity: z.enum(SEVERITY_ORDER).optional(),
    alertSustainSeconds: z.number().int().min(0).max(MAX_ALERT_SUSTAIN_SECONDS).optional(),
    alertEscalation: z
      .object({
        channelId: z.string().min(1).max(64).nullable(),
        delayMinutes: z.number().int().min(1).max(MAX_ESCALATION_DELAY_MINUTES),
      })
      .strict()
      .optional(),
    otelMetricFilter: otelMetricFilterSchema.optional(),
    otelSpanSampling: otelSpanSamplingSchema.optional(),
  })
  .refine(
    (v) =>
      v.metricsRetentionDays !== undefined ||
      v.logsRetentionDays !== undefined ||
      v.tracesRetentionDays !== undefined ||
      v.criticalFindingsToAlarms !== undefined ||
      v.findingsAlarmMinSeverity !== undefined ||
      v.alertSustainSeconds !== undefined ||
      v.alertEscalation !== undefined ||
      v.otelMetricFilter !== undefined ||
      v.otelSpanSampling !== undefined,
    { message: "at least one setting required" },
  );

export async function GET() {
  try {
    const session = await requireSession({ permission: "agents:read" });
    const orgId = session.orgId!;
    const [
      metricsRetentionDays,
      logsRetentionDays,
      tracesRetentionDays,
      findingsAlarmMinSeverity,
      alertSustainSeconds,
      alertEscalation,
      otelMetricFilter,
      otelSpanSampling,
      otelDrops30d,
    ] = await Promise.all([
        getMetricsRetentionDays(orgId),
        getLogsRetentionDays(orgId),
        getTracesRetentionDays(orgId),
        getMinSeverityForAlarms(orgId),
        getAlertSustainSeconds(orgId),
        getEscalationSetting(orgId),
        getOtelMetricFilter(orgId),
        getOtelSpanSampling(orgId),
        getDropTotals30d(orgId),
      ]);
    // criticalFindingsToAlarms is derived for back-compat; new code should use findingsAlarmMinSeverity.
    const criticalFindingsToAlarms = findingsAlarmMinSeverity !== "off";
    return NextResponse.json({
      metricsRetentionDays,
      logsRetentionDays,
      tracesRetentionDays,
      criticalFindingsToAlarms,
      findingsAlarmMinSeverity,
      alertSustainSeconds,
      alertEscalation,
      otelMetricFilter,
      otelSpanSampling,
      otelDrops30d,
    });
  } catch (err) {
    return apiError(err);
  }
}

async function patchHandler(request: Request) {
  try {
    const session = await requireSession({ permission: "alerts:write" });
    const orgId = session.orgId!;
    const body = patchSchema.safeParse(await request.json().catch(() => null));
    if (!body.success) {
      return NextResponse.json({ error: body.error.flatten() }, { status: 400 });
    }
    // Retention also prunes audit rows, so it needs the admin-level permission.
    if (
      body.data.metricsRetentionDays !== undefined ||
      body.data.logsRetentionDays !== undefined ||
      body.data.tracesRetentionDays !== undefined
    ) {
      await requireSession({ permission: "settings:write" });
    }

    let metricsRetentionDays = await getMetricsRetentionDays(orgId);
    let logsRetentionDays = await getLogsRetentionDays(orgId);
    let tracesRetentionDays = await getTracesRetentionDays(orgId);
    let findingsAlarmMinSeverity = await getMinSeverityForAlarms(orgId);
    let alertSustainSeconds = await getAlertSustainSeconds(orgId);
    let alertEscalation = await getEscalationSetting(orgId);
    let otelMetricFilter = await getOtelMetricFilter(orgId);
    let otelSpanSampling = await getOtelSpanSampling(orgId);

    if (body.data.logsRetentionDays !== undefined) {
      logsRetentionDays = await setLogsRetentionDays(
        orgId,
        body.data.logsRetentionDays,
      );
    }
    if (body.data.tracesRetentionDays !== undefined) {
      tracesRetentionDays = await setTracesRetentionDays(
        orgId,
        body.data.tracesRetentionDays,
      );
    }
    if (body.data.metricsRetentionDays !== undefined) {
      metricsRetentionDays = await setMetricsRetentionDays(
        orgId,
        body.data.metricsRetentionDays,
      );
    }
    if (body.data.findingsAlarmMinSeverity !== undefined) {
      findingsAlarmMinSeverity = await setMinSeverityForAlarms(
        orgId,
        body.data.findingsAlarmMinSeverity as FindingsAlarmMinSeverity,
      );
    } else if (body.data.criticalFindingsToAlarms !== undefined) {
      // Legacy back-compat: map boolean → min severity
      findingsAlarmMinSeverity = await setCriticalFindingsToAlarms(
        orgId,
        body.data.criticalFindingsToAlarms,
      ).then(() => getMinSeverityForAlarms(orgId));
    }
    if (body.data.alertSustainSeconds !== undefined) {
      alertSustainSeconds = await setAlertSustainSeconds(
        orgId,
        body.data.alertSustainSeconds,
      );
    }

    if (body.data.alertEscalation !== undefined) {
      alertEscalation = await setEscalationSetting(orgId, body.data.alertEscalation);
    }

    if (body.data.otelMetricFilter !== undefined) {
      otelMetricFilter = await setOtelMetricFilter(
        orgId,
        body.data.otelMetricFilter,
      );
    }

    if (body.data.otelSpanSampling !== undefined) {
      otelSpanSampling = await setOtelSpanSampling(
        orgId,
        body.data.otelSpanSampling,
      );
    }

    await recordAudit({
      session,
      request,
      action: "org.settings.update",
      target: orgId,
      detail: body.data,
    });
    const criticalFindingsToAlarms = findingsAlarmMinSeverity !== "off";
    return NextResponse.json({
      metricsRetentionDays,
      logsRetentionDays,
      tracesRetentionDays,
      criticalFindingsToAlarms,
      findingsAlarmMinSeverity,
      alertSustainSeconds,
      alertEscalation,
      otelMetricFilter,
      otelSpanSampling,
    });
  } catch (err) {
    return apiError(err);
  }
}

export const PATCH = mutating(patchHandler);

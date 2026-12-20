import { NextResponse } from "next/server";
import { recordAudit } from "@/lib/audit/log";
import { customRuleSchema, customRuleView, CUSTOM_METRICS } from "@/lib/alerts/custom-rules";
import { createCustomAlertRule } from "@/lib/alerts/custom-rules-store";
import { mutating } from "@/lib/http-guard/mutating";
import { apiError } from "@/lib/http-guard/api-error";
import { requireSession } from "@/lib/auth/session";
import { ensureHostMetricRules } from "@/lib/metrics/ingest";
import { listAlertRules } from "@/lib/db/store";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const session = await requireSession({ permission: "agents:read" });
    const orgId = session.orgId!;
    await ensureHostMetricRules(orgId);
    const rules = await listAlertRules(orgId);
    return NextResponse.json({
      rules: rules.map((r) => customRuleView(r)),
      customMetrics: CUSTOM_METRICS,
    });
  } catch (err) {
    return apiError(err);
  }
}

/** POST /api/v1/alerts/rules: create a custom rule (form fields only, no query language). */
async function postHandler(request: Request) {
  try {
    const session = await requireSession({ permission: "alerts:write" });
    const body = customRuleSchema.safeParse(await request.json().catch(() => null));
    if (!body.success) {
      return NextResponse.json({ error: body.error.flatten() }, { status: 400 });
    }
    const row = await createCustomAlertRule({ ...body.data, orgId: session.orgId! });
    await recordAudit({
      session,
      request,
      action: "alert.rule.create",
      target: row.id,
      detail: {
        name: row.name,
        kind: body.data.kind,
        ...(body.data.kind === "metric"
          ? { metric: body.data.metric, operator: body.data.operator, threshold: body.data.threshold }
          : { logPattern: body.data.logPattern }),
        severity: body.data.severity,
      },
    });
    return NextResponse.json({ rule: customRuleView(row) }, { status: 201 });
  } catch (err) {
    return apiError(err);
  }
}

export const POST = mutating(postHandler);

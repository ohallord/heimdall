import { mutating } from "@/lib/http-guard/mutating";
import { NextResponse } from "next/server";
import { apiError } from "@/lib/http-guard/api-error";
import { z } from "zod";
import { requireSession } from "@/lib/auth/session";
import { recordAudit } from "@/lib/audit/log";
import {
  getOrCreateNotificationPrefs,
  upsertNotificationPrefs,
} from "@/lib/db/store";

export const dynamic = "force-dynamic";

const patchSchema = z.object({
  notifySmtp: z.boolean().optional(),
  notifySlack: z.boolean().optional(),
  notifyDiscord: z.boolean().optional(),
  notifySms: z.boolean().optional(),
  smsPhone: z.string().nullable().optional(),
  quietHoursEnabled: z.boolean().optional(),
  quietStart: z.string().regex(/^\d{1,2}:\d{2}$/).optional(),
  quietEnd: z.string().regex(/^\d{1,2}:\d{2}$/).optional(),
  timezone: z.string().min(1).optional(),
});

function serialize(row: Awaited<ReturnType<typeof getOrCreateNotificationPrefs>>) {
  return {
    userId: row.user_id,
    orgId: row.org_id,
    notifySmtp: row.notify_smtp,
    notifySlack: row.notify_slack,
    notifyDiscord: row.notify_discord,
    notifySms: row.notify_sms,
    smsPhone: row.sms_phone,
    quietHoursEnabled: row.quiet_hours_enabled,
    quietStart: row.quiet_start,
    quietEnd: row.quiet_end,
    timezone: row.timezone,
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

export async function GET() {
  try {
    const session = await requireSession({ permission: "alerts:read" });
    const prefs = await getOrCreateNotificationPrefs({
      userId: session.userId!,
      orgId: session.orgId!,
    });
    return NextResponse.json({ prefs: serialize(prefs) });
  } catch (err) {
    return apiError(err);
  }
}

async function putHandler(request: Request) {
  try {
    const session = await requireSession({ permission: "alerts:read" });
    const body = patchSchema.safeParse(await request.json().catch(() => null));
    if (!body.success) {
      return NextResponse.json({ error: body.error.flatten() }, { status: 400 });
    }
    const who = { userId: session.userId!, orgId: session.orgId! };
    const before = serialize(await getOrCreateNotificationPrefs(who));
    const prefs = await upsertNotificationPrefs({ ...who, ...body.data });
    const after = serialize(prefs);
    const changed: Record<string, unknown> = {};
    for (const key of Object.keys(body.data) as (keyof typeof body.data)[]) {
      if (before[key] === after[key]) continue;
      // The phone number is personal data: record that it changed, not what to.
      changed[key] = key === "smsPhone" ? "changed" : { from: before[key], to: after[key] };
    }
    if (Object.keys(changed).length > 0) {
      await recordAudit({
        session,
        request,
        action: "notification_prefs.update",
        target: who.userId,
        detail: changed,
      });
    }
    return NextResponse.json({ prefs: serialize(prefs) });
  } catch (err) {
    return apiError(err);
  }
}

export const PUT = mutating(putHandler);

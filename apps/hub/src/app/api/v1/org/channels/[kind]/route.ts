import { NextResponse } from "next/server";
import { z } from "zod";
import { recordAudit } from "@/lib/audit/log";
import { apiError } from "@/lib/http-guard/api-error";
import { mutating } from "@/lib/http-guard/mutating";
import { rejectBlockedUrls } from "@/lib/http-guard/validate-url";
import { requireSession } from "@/lib/auth/session";
import { channelUrls, isChannelKind, parseChannelConfig } from "@/lib/alerts/channel-config";
import { listAlertChannels, removeAlertChannel, upsertAlertChannel } from "@/lib/db/store";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ kind: string }> };

const schema = z.object({
  /** Fields to set. Omitted fields keep their stored value, so a secret need not be re-entered. */
  config: z.record(z.string(), z.unknown()).optional(),
  enabled: z.boolean().optional(),
});

/** PUT /api/v1/org/channels/:kind — create or edit a channel. Admin only (settings:write). */
async function putHandler(request: Request, ctx: Ctx) {
  try {
    const session = await requireSession({ permission: "settings:write" });
    const { kind } = await ctx.params;
    if (!isChannelKind(kind)) return NextResponse.json({ error: "unknown channel kind" }, { status: 404 });
    const body = schema.safeParse(await request.json().catch(() => null));
    if (!body.success) return NextResponse.json({ error: "invalid payload" }, { status: 400 });

    const existing = (await listAlertChannels(session.orgId!)).find((c) => c.kind === kind);
    let stored: Record<string, unknown> = {};
    try {
      stored = existing ? (JSON.parse(existing.config_json) as Record<string, unknown>) : {};
    } catch {
      stored = {};
    }
    const merged = { ...stored, ...(body.data.config ?? {}) };
    if (kind === "sms" && !merged.provider) merged.provider = "twilio-compatible";
    const parsed = parseChannelConfig(kind, merged);
    if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });

    const blocked = await rejectBlockedUrls(channelUrls(kind, parsed.config));
    if (blocked) return blocked;

    await upsertAlertChannel({
      orgId: session.orgId!,
      kind,
      enabled: body.data.enabled ?? existing?.enabled ?? true,
      config: parsed.config,
    });
    await recordAudit({
      session,
      request,
      action: "alert_channel.save",
      target: kind,
      detail: { via: "settings", kind, created: !existing, enabled: body.data.enabled ?? existing?.enabled ?? true },
    });
    return NextResponse.json({ saved: true, kind });
  } catch (err) {
    return apiError(err);
  }
}

/** DELETE /api/v1/org/channels/:kind — remove a channel. Admin only. */
async function deleteHandler(request: Request, ctx: Ctx) {
  try {
    const session = await requireSession({ permission: "settings:write" });
    const { kind } = await ctx.params;
    if (!isChannelKind(kind)) return NextResponse.json({ error: "unknown channel kind" }, { status: 404 });
    const removed = await removeAlertChannel(session.orgId!, kind);
    if (!removed) return NextResponse.json({ error: "channel not found" }, { status: 404 });
    await recordAudit({ session, request, action: "alert_channel.delete", target: kind, detail: { via: "settings", kind } });
    return NextResponse.json({ deleted: true, kind });
  } catch (err) {
    return apiError(err);
  }
}

export const PUT = mutating(putHandler);
export const DELETE = mutating(deleteHandler);

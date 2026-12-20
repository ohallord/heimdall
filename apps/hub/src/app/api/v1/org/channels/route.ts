import { NextResponse } from "next/server";
import { apiError } from "@/lib/http-guard/api-error";
import { requireSession } from "@/lib/auth/session";
import { describeChannel } from "@/lib/alerts/channel-config";
import { listAlertChannels } from "@/lib/db/store";

export const dynamic = "force-dynamic";

/** GET /api/v1/org/channels — configured alert channels with a non-secret summary (never tokens or URLs). */
export async function GET() {
  try {
    const session = await requireSession({ permission: "alerts:read" });
    const rows = await listAlertChannels(session.orgId!);
    return NextResponse.json({
      channels: rows.map((c) => {
        let config: Record<string, unknown> = {};
        try {
          config = JSON.parse(c.config_json) as Record<string, unknown>;
        } catch {
          // unreadable config shows as empty
        }
        return {
          id: c.id,
          kind: c.kind,
          enabled: c.enabled,
          summary: describeChannel(c.kind, config),
          configured: Object.keys(config).length > 0,
        };
      }),
    });
  } catch (err) {
    return apiError(err);
  }
}

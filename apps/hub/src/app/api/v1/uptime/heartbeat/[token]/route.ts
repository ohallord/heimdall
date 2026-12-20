import { NextResponse } from "next/server";
import { recordHeartbeat } from "@/lib/uptime/store";

export const dynamic = "force-dynamic";

/**
 * GET or POST /api/v1/uptime/heartbeat/<token> — push from a cron job or service.
 * The unguessable token in the URL is the credential (stored hashed), so there is no session and no CSRF
 * surface: it carries no ambient cookies and only stamps a timestamp (same exemption as agent ingest).
 */
async function handle(_request: Request, ctx: { params: Promise<{ token: string }> }) {
  const { token } = await ctx.params;
  const row = await recordHeartbeat(token);
  if (!row) return NextResponse.json({ error: "unknown heartbeat" }, { status: 404 });
  return NextResponse.json({ ok: true });
}

export const GET = handle;
export const POST = handle;

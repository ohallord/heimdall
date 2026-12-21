import { NextResponse } from "next/server";
import { recordAudit } from "@/lib/audit/log";
import { apiError } from "@/lib/http-guard/api-error";
import { requireSession } from "@/lib/auth/session";
import { revokeMcpToken } from "@/lib/db/store";
import { mutating } from "@/lib/http-guard/mutating";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ tokenId: string }> };

/** DELETE /api/v1/mcp/tokens/:tokenId — revoke a named MCP token. */
async function deleteHandler(request: Request, ctx: Ctx) {
  try {
    const session = await requireSession({ permission: "settings:write" });
    const { tokenId } = await ctx.params;
    const ok = await revokeMcpToken(tokenId, session.orgId!);
    if (!ok) return NextResponse.json({ error: "token not found" }, { status: 404 });
    await recordAudit({
      session,
      request,
      action: "mcp_token.revoke",
      target: tokenId,
    });
    return NextResponse.json({ ok: true, id: tokenId });
  } catch (err) {
    return apiError(err);
  }
}

export const DELETE = mutating(deleteHandler);

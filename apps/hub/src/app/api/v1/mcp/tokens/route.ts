import { NextResponse } from "next/server";
import { recordAudit } from "@/lib/audit/log";
import { apiError } from "@/lib/http-guard/api-error";
import { z } from "zod";
import { requireSession } from "@/lib/auth/session";
import { createMcpToken, listMcpTokens } from "@/lib/db/store";
import { mutating } from "@/lib/http-guard/mutating";
import { SCOPE_GROUPS } from "@/lib/mcp/scopes";

export const dynamic = "force-dynamic";

const VALID_SCOPES = new Set(Object.keys(SCOPE_GROUPS));

const schema = z.object({
  name: z.string().trim().min(1).max(80),
  scopes: z
    .array(z.string())
    .min(1, "at least one scope required")
    .refine((arr) => arr.every((s) => VALID_SCOPES.has(s)), {
      message: "unknown scope",
    }),
});

/** GET /api/v1/mcp/tokens — list MCP tokens (hints only, never plaintext). */
export async function GET() {
  try {
    const session = await requireSession({ permission: "settings:write" });
    const rows = await listMcpTokens(session.orgId!);
    return NextResponse.json({
      tokens: rows.map((t) => ({
        id: t.id,
        name: t.name,
        hint: t.token_hint,
        scopes: t.scopes,
        createdAt: t.created_at,
        lastUsedAt: t.last_used_at ?? null,
        revokedAt: t.revoked_at ?? null,
      })),
    });
  } catch (err) {
    return apiError(err);
  }
}

/** POST /api/v1/mcp/tokens — mint a named MCP token; the token is shown once. */
async function postHandler(request: Request) {
  try {
    const session = await requireSession({ permission: "settings:write" });
    const body = schema.safeParse(await request.json().catch(() => ({})));
    if (!body.success) {
      const issue = body.error.issues[0];
      return NextResponse.json(
        { error: issue?.message ?? "invalid payload" },
        { status: 400 },
      );
    }
    const scopesStr = body.data.scopes.join(",");
    const { token, row } = await createMcpToken({
      orgId: session.orgId!,
      name: body.data.name,
      scopes: scopesStr,
      createdBy: session.userId,
    });
    await recordAudit({
      session,
      request,
      action: "mcp_token.create",
      target: row.id,
      // Never log the token itself — only name and scopes.
      detail: { name: row.name, scopes: row.scopes },
    });
    return NextResponse.json(
      {
        id: row.id,
        name: row.name,
        // token is returned once and not stored in plaintext
        token,
        hint: row.token_hint,
        scopes: row.scopes,
        createdAt: row.created_at,
      },
      { status: 201 },
    );
  } catch (err) {
    return apiError(err);
  }
}

export const POST = mutating(postHandler);

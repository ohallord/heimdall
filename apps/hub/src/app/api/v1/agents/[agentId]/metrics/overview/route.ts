import { NextResponse } from "next/server";
import { z } from "zod";
import { apiError } from "@/lib/http-guard/api-error";
import { requireSession } from "@/lib/auth/session";
import { getAgentById } from "@/lib/metrics/ingest";
import { queryOverview, OVERVIEW_RANGE_IDS } from "@/lib/metrics/overview-query";

export const dynamic = "force-dynamic";

const querySchema = z.object({
  range: z.enum(OVERVIEW_RANGE_IDS).default("1h"),
});

type Ctx = { params: Promise<{ agentId: string }> };

export async function GET(request: Request, ctx: Ctx) {
  try {
    const session = await requireSession({ permission: "agents:read" });
    const orgId = session.orgId;
    if (!orgId) {
      return NextResponse.json({ error: "no org" }, { status: 400 });
    }

    const { agentId } = await ctx.params;
    const agent = await getAgentById(agentId);
    if (!agent || agent.org_id !== orgId) {
      return NextResponse.json({ error: "agent not found" }, { status: 404 });
    }

    const url = new URL(request.url);
    const parsed = querySchema.safeParse({
      range: url.searchParams.get("range") ?? undefined,
    });
    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 });
    }

    const result = await queryOverview({
      orgId,
      agentId,
      range: parsed.data.range,
    });

    return NextResponse.json(result);
  } catch (err) {
    return apiError(err);
  }
}

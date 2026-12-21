/**
 * GET /api/v1/health/ready — deep health check (Phase 47).
 *
 * Unauthenticated. Runs a DB round trip and checks scheduler tick freshness.
 * Returns 200 {"status":"ok",...} or 503 {"status":"degraded",...}.
 *
 * Intentionally separate from GET /api/v1/health, which stays shallow so
 * Kubernetes liveness/readiness/startup probes never restart the hub on a DB blip.
 */
import { NextResponse } from "next/server";
import { deepHealth } from "@/lib/health/deepHealth";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const result = await deepHealth();
    return NextResponse.json(result, { status: result.status === "ok" ? 200 : 503 });
  } catch (err) {
    console.error("[health/ready] unexpected error:", err instanceof Error ? err.message : err);
    return NextResponse.json({ status: "degraded" }, { status: 503 });
  }
}

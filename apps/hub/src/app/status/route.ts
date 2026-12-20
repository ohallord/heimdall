import { getPublicStatus, renderStatusHtml } from "@/lib/uptime/status";

export const dynamic = "force-dynamic";

/** GET /status — public, unauthenticated, read-only. Shows only checks opted in with status_public. */
export async function GET(request: Request) {
  const status = await getPublicStatus();
  const wantsJson = new URL(request.url).searchParams.get("format") === "json";
  const headers = { "cache-control": "public, max-age=30, s-maxage=30", "x-content-type-options": "nosniff" };
  if (wantsJson) return Response.json(status, { headers });
  return new Response(renderStatusHtml(status), { headers: { ...headers, "content-type": "text/html; charset=utf-8" } });
}

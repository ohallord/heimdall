import { mutating } from "@/lib/http-guard/mutating";
import { recordAudit } from "@/lib/audit/log";
import { NextResponse } from "next/server";
import { apiError } from "@/lib/http-guard/api-error";
import { setupClosed } from "@/lib/auth/setup-guard";
import { z } from "zod";
import { requireSession } from "@/lib/auth/session";
import { rejectBlockedUrls } from "@/lib/http-guard/validate-url";
import { setSetupStep } from "@/lib/db/store";
import { upsertSecurityConnection } from "@/lib/security/store";
import { readJsonLimited } from "@/lib/http-guard/body";

export const dynamic = "force-dynamic";

const schema = z.object({
  github: z
    .object({
      org: z.string().min(1),
      token: z.string().min(1),
      apiBaseUrl: z.string().url().optional(),
    })
    .optional(),
  gitlab: z
    .object({
      projectPath: z.string().min(1),
      token: z.string().min(1),
      apiBaseUrl: z.string().url().optional(),
    })
    .optional(),
  skip: z.boolean().optional(),
});

function hint(token: string): string {
  if (token.length <= 8) return "****";
  return `${token.slice(0, 4)}…${token.slice(-4)}`;
}

async function postHandler(request: Request) {
  const closed = await setupClosed();
  if (closed) return closed;
  try {
    const session = await requireSession({
      permission: "setup:run",
      requireMfa: false,
    });
    const raw = await readJsonLimited(request, 16 * 1024);
    if (!raw.ok && raw.status === 413) {
      return NextResponse.json({ error: "payload_too_large" }, { status: 413 });
    }
    const body = schema.safeParse(raw.ok ? raw.value : null);
    if (!body.success) {
      return NextResponse.json({ error: body.error.flatten() }, { status: 400 });
    }

    const blocked = await rejectBlockedUrls([
      body.data.github?.apiBaseUrl,
      body.data.gitlab?.apiBaseUrl,
    ]);
    if (blocked) return blocked;

    if (body.data.github) {
      await upsertSecurityConnection({
        orgId: session.orgId!,
        kind: "github",
        name: body.data.github.org,
        tokenHint: hint(body.data.github.token),
        config: {
          token: body.data.github.token,
          org: body.data.github.org,
          apiBaseUrl: body.data.github.apiBaseUrl,
        },
      });
    }

    if (body.data.gitlab) {
      await upsertSecurityConnection({
        orgId: session.orgId!,
        kind: "gitlab",
        name: body.data.gitlab.projectPath,
        tokenHint: hint(body.data.gitlab.token),
        config: {
          token: body.data.gitlab.token,
          projectPath: body.data.gitlab.projectPath,
          apiBaseUrl: body.data.gitlab.apiBaseUrl,
        },
      });
    }

    await recordAudit({
      session,
      request,
      action: "security.connection.add",
      detail: {
        via: "setup",
        github: body.data.github?.org,
        gitlab: body.data.gitlab?.projectPath,
      },
    });
    await setSetupStep("mfa");
    return NextResponse.json({ nextStep: "mfa" });
  } catch (err) {
    return apiError(err);
  }
}

export const POST = mutating(postHandler);

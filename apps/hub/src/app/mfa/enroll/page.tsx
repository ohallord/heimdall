import { redirect } from "next/navigation";
import { MfaPanel } from "@/components/mfa-panel";
import { getSession } from "@/lib/auth/session";
import { signOutAction } from "@/lib/auth/sign-out";
import { findUserById, isSetupComplete } from "@/lib/db/store";

export const dynamic = "force-dynamic";

/**
 * Where an admin without a second factor lands: the only page their session can use.
 * Pages send every unverified admin here; enrolled ones go on to the code prompt.
 */
export default async function MfaEnrollPage() {
  if (!(await isSetupComplete())) redirect("/setup");
  const session = await getSession();
  if (!session.isLoggedIn || !session.userId) redirect("/login");
  if (session.role !== "admin" || session.mfaVerified) redirect("/dashboard");
  const user = await findUserById(session.userId);
  if (user?.mfa_enrolled) redirect("/login?mfa=1");

  return (
    <main className="mx-auto flex min-h-screen w-full max-w-2xl flex-col gap-6 px-6 py-10">
      <header className="border-b border-border pb-5">
        <p className="font-mono text-xs uppercase tracking-[0.2em] text-signal">Heimdall</p>
        <h1 className="mt-2 text-3xl font-semibold tracking-tight">Set up a second factor</h1>
        <p className="mt-2 text-sm text-muted">
          Admin accounts need one before they can use Heimdall. Add an authenticator app or a
          passkey, save the recovery codes, then continue.
        </p>
      </header>
      <MfaPanel />
      <div className="flex items-center justify-between">
        {/* A full load: the server decides again with the now-verified cookie. */}
        <a href="/dashboard" className="font-mono text-xs uppercase text-signal hover:underline">
          Continue to dashboard
        </a>
        <form action={signOutAction}>
          <button type="submit" className="font-mono text-xs uppercase text-muted hover:text-foreground">
            Sign out
          </button>
        </form>
      </div>
    </main>
  );
}

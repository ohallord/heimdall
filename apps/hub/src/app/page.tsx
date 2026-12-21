import { redirect } from "next/navigation";
import { getSession } from "@/lib/auth/session";
import { isSetupComplete } from "@/lib/db/store";

export const dynamic = "force-dynamic";

export default async function HomePage() {
  const setupComplete = await isSetupComplete();
  if (!setupComplete) {
    redirect("/setup");
  }
  const session = await getSession();
  if (session.isLoggedIn && session.orgId) {
    redirect("/dashboard");
  }
  redirect("/login");
}

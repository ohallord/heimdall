"use server";

import { redirect } from "next/navigation";
import { getSession } from "@/lib/auth/session";
import { bumpSessionVersion } from "@/lib/db/store";

/** Sign-out for server-rendered pages; revokes copies of the cookie, like POST /api/v1/auth/logout. */
export async function signOutAction() {
  const session = await getSession();
  if (session.isLoggedIn && session.userId) await bumpSessionVersion(session.userId);
  session.destroy();
  redirect("/login");
}

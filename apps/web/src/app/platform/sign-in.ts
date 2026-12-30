import { cookies } from "next/headers";
import { redirect } from "next/navigation";

import { SESSION_COOKIE, authSecret, readSession } from "@/lib/auth";

/** Sends someone who isn't signed in to sign in and back to `path`; whether this deployment has login. */
export async function requireSignIn(path: string): Promise<boolean> {
  if (!authSecret()) return false;
  if (!readSession((await cookies()).get(SESSION_COOKIE)?.value)) {
    redirect(`/api/auth/login?returnTo=${encodeURIComponent(path)}`);
  }
  return true;
}

import { getLocale, getTranslations } from "next-intl/server";
import { NextResponse, type NextRequest } from "next/server";

import { SESSION_COOKIE, authSecret, clearCookie, sessionFrom } from "@/lib/auth";
import { endSession } from "@/lib/login-sessions";
import { refuseOtherSites } from "@/lib/request-origin";

/**
 * Signs out of this app: here, or with ?everywhere=true in every browser the
 * user signed in with. The login provider may still remember the user, so
 * this shows a page instead of sending them straight back into a sign-in.
 */
export async function POST(req: NextRequest) {
  const refused = refuseOtherSites(req);
  if (refused) return refused;
  const locale = await getLocale();
  const t = await getTranslations("entry");
  const everywhere = req.nextUrl.searchParams.get("everywhere") === "true";
  const user = authSecret() ? sessionFrom(req) : null;
  // Without this browser's sign-in there is nobody to end the others for.
  let ended = Boolean(user) || !everywhere;
  try {
    if (user) await endSession(user, everywhere);
  } catch (err) {
    // This browser signs out all the same; only the server's record stays, until it expires.
    console.error(`[auth] the sign-in couldn't be ended: ${err instanceof Error ? err.message : err}`);
    ended = !everywhere;
  }
  const res = new NextResponse(
    `<!doctype html><html lang="${locale}"><meta charset="utf-8"><title>${t("signedOut")}</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>body{font:15px system-ui,sans-serif;display:grid;place-items:center;height:90vh;margin:0}</style>
<main><p>${t(ended ? (everywhere ? "signedOutEverywhere" : "signedOutHint") : "onlyHere")}</p><p><a href="/api/auth/login">${t("again")}</a></p></main></html>`,
    { status: ended ? 200 : 502, headers: { "Content-Type": "text/html; charset=utf-8" } },
  );
  res.cookies.set(clearCookie(req, SESSION_COOKIE));
  return res;
}

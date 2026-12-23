import { getLocale, getTranslations } from "next-intl/server";
import { NextResponse, type NextRequest } from "next/server";

import { SESSION_COOKIE, clearCookie } from "@/lib/auth";
import { refuseOtherSites } from "@/lib/request-origin";

/**
 * Signs out of this app. The login provider may still remember the user, so
 * this shows a page instead of sending them straight back into a sign-in.
 */
export async function POST(req: NextRequest) {
  const refused = refuseOtherSites(req);
  if (refused) return refused;
  const locale = await getLocale();
  const t = await getTranslations("entry");
  const res = new NextResponse(
    `<!doctype html><html lang="${locale}"><meta charset="utf-8"><title>${t("signedOut")}</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>body{font:15px system-ui,sans-serif;display:grid;place-items:center;height:90vh;margin:0}</style>
<main><p>${t("signedOutHint")}</p><p><a href="/api/auth/login">${t("again")}</a></p></main></html>`,
    { headers: { "Content-Type": "text/html; charset=utf-8" } },
  );
  res.cookies.set(clearCookie(req, SESSION_COOKIE));
  return res;
}

import { getLocale, getTranslations } from "next-intl/server";
import { NextResponse } from "next/server";
import { SIGN_IN_HELP } from "../help/pages";
import type { Messages } from "../i18n/messages";

type Reason = keyof Messages["entry"] & ("expired" | "failed" | "noClaims" | "loginUnavailable");

/**
 * The page for a sign-in that couldn't start or finish: why, a way to try again
 * (`returnTo` is where they were going) and the help page for it. The help page is
 * the one part of the app they can read while signed out, so it is linked here.
 */
export async function signInProblem(reason: Reason, status: number, returnTo = "/") {
  const [locale, t, help] = [await getLocale(), await getTranslations("entry"), await getTranslations("help")];
  const again = `/api/auth/login${returnTo === "/" ? "" : `?returnTo=${encodeURIComponent(returnTo)}`}`;
  return new NextResponse(
    `<!doctype html><html lang="${locale}"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${t("failed")}</title>
<p>${t(reason)}</p>
<p><a href="${again}">${t("retry")}</a></p>
<p><a href="${SIGN_IN_HELP}">${help("signIn")}</a></p></html>`,
    { status, headers: { "Content-Type": "text/html; charset=utf-8" } },
  );
}

import { getLocale, getTranslations } from "next-intl/server";
import { NextResponse, type NextRequest } from "next/server";
import * as oidc from "openid-client";

import {
  LOGIN_COOKIE,
  appUrl,
  authSecret,
  clearCookie,
  oidcConfig,
  readLogin,
  safeReturnTo,
  sessionCookie,
  userFromClaims,
} from "@/lib/auth";
import { startSession, type KeptSession } from "@/lib/login-sessions";

async function retry(reason: "expired" | "failed" | "noClaims" | "loginUnavailable", status = 400) {
  const locale = await getLocale();
  const t = await getTranslations("entry");
  return new NextResponse(
    `<!doctype html><html lang="${locale}"><meta charset="utf-8"><title>${t("failed")}</title>
<p>${t(reason)}</p>
<p><a href="/api/auth/login">${t("retry")}</a></p></html>`,
    { status, headers: { "Content-Type": "text/html; charset=utf-8" } },
  );
}

/** The provider sends the browser back here with a code; trade it for who they are. */
export async function GET(req: NextRequest) {
  if (!authSecret()) return NextResponse.redirect(new URL("/", appUrl(req)));
  const login = readLogin(req);
  if (!login) return retry("expired");

  // The URL the provider redirected to, as the user's browser saw it.
  const current = new URL(`${appUrl(req)}/api/auth/callback${req.nextUrl.search}`);
  let claims: oidc.IDToken | undefined;
  let refreshToken: string | undefined;
  try {
    const tokens = await oidc.authorizationCodeGrant(await oidcConfig(), current, {
      pkceCodeVerifier: login.verifier,
      expectedState: login.state,
      expectedNonce: login.nonce,
      idTokenExpected: true,
    });
    claims = tokens.claims();
    refreshToken = tokens.refresh_token;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[auth] sign-in failed: ${message}`);
    return retry("failed");
  }
  if (!claims) return retry("noClaims");

  const user = userFromClaims(claims);
  let kept: KeptSession | null;
  try {
    kept = await startSession(user, refreshToken);
  } catch (err) {
    // Not signed in without it: nobody could end that sign-in.
    console.error(`[auth] the sign-in couldn't be kept: ${err instanceof Error ? err.message : err}`);
    return retry("loginUnavailable", 503);
  }

  // Checked again here, and the result must stay on this app's origin.
  const app = appUrl(req);
  const destination = new URL(safeReturnTo(login.returnTo), app);
  const res = NextResponse.redirect(destination.origin === new URL(app).origin ? destination : new URL("/", app));
  if (claims.email && !user.email) {
    // Says why this person has no email in member lists and admin settings.
    console.warn(
      `[auth] ${user.sub} signed in with an email the provider did not mark verified; it is ignored. ` +
        "If your provider verifies emails but sends no email_verified claim, set OIDC_ASSUME_EMAIL_VERIFIED=true.",
    );
  }
  res.cookies.set(sessionCookie(req, user, kept));
  res.cookies.set(clearCookie(req, LOGIN_COOKIE, "/api/auth"));
  return res;
}

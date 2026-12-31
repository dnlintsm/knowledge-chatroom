import { createHmac, timingSafeEqual } from "node:crypto";
import type { NextRequest } from "next/server";
import * as oidc from "openid-client";

import { authSettings, checkOidcSettings, httpAllowed } from "@knowledge-chatroom/contracts/auth-mode";
import {
  MEMORY_AUDIENCE,
  MEMORY_HEADER,
  REMOTE_VIA,
  STORAGE_AUDIENCE,
  STORAGE_HEADER,
  localMemoryToken,
  readIdentityToken,
  signIdentityToken,
  storageTokenSeconds,
} from "@knowledge-chatroom/contracts/identity-token";

/**
 * Login, for deployments that set AUTH_SECRET (the API server must have the
 * same value). Users sign in with any OpenID Connect provider (Keycloak,
 * Authentik, Google, Entra ID, ...), and the app keeps who they are in a
 * signed cookie, which names the sign-in the API server keeps
 * (src/lib/login-sessions.ts). Every request it forwards to the API server carries a
 * short-lived signed X-Knowledge-User header (packages/contracts/src/identity-token.ts makes
 * it, services/api/api/identity.py checks it), so the server knows whose
 * access rules apply.
 *
 * AUTH_MODE=local turns login off and everyone is the local user; see
 * packages/contracts/src/auth-mode.ts for how the mode is chosen when it is unset.
 */

export const SESSION_COOKIE = "kc_session";
export const LOGIN_COOKIE = "kc_login";
export const IDENTITY_HEADER = "x-knowledge-user";
export { MEMORY_HEADER, STORAGE_HEADER };

const SESSION_SECONDS = 7 * 24 * 3600;
const LOGIN_SECONDS = 10 * 60;
// Long enough for one request to the agent, short enough to be useless if logged.
const HEADER_SECONDS = 5 * 60;

export interface SessionUser {
  /** "<issuer>|<subject>": stable per person and provider. */
  sub: string;
  email?: string;
  name?: string;
  /**
   * The sign-in the API server keeps (src/lib/login-sessions.ts), which goes
   * into every token made for this user. "" when it kept none: a server that
   * has since got a database refuses it, so the user signs in again.
   */
  sid?: string;
}

/**
 * The signing secret when login is on, null in local mode. Throws when the
 * settings are incomplete, so a misconfigured deployment fails closed.
 */
export function authSecret(): string | null {
  const settings = authSettings();
  if (settings.mode === "local") return null;
  checkOidcSettings();
  return settings.secret!;
}

const now = () => Math.floor(Date.now() / 1000);
const b64 = (data: Buffer | string) => Buffer.from(data).toString("base64url");
const mac = (secret: string, data: string) => createHmac("sha256", secret).update(data).digest();

/**
 * `<kind>.<payload>.<hmac>`. The kind is signed too, so a cookie can't be
 * replayed as an identity header or the other way around.
 */
function seal(kind: string, data: object, secret: string): string {
  const body = `${kind}.${b64(JSON.stringify(data))}`;
  return `${body}.${b64(mac(secret, body))}`;
}

function unseal<T extends { exp: number }>(kind: string, token: string | undefined, secret: string): T | null {
  const parts = token?.split(".") ?? [];
  if (parts.length !== 3 || parts[0] !== kind) return null;
  const expected = mac(secret, `${parts[0]}.${parts[1]}`);
  const given = Buffer.from(parts[2], "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const data = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as T;
    return typeof data.exp === "number" && data.exp > now() ? data : null;
  } catch {
    return null;
  }
}

export function readSession(cookie: string | undefined): SessionUser | null {
  const secret = authSecret();
  if (!secret) return null;
  const data = unseal<SessionUser & { exp: number }>("s2", cookie, secret);
  return data && typeof data.sub === "string" && data.sub && typeof data.sid === "string"
    ? { sub: data.sub, email: data.email, name: data.name, sid: data.sid }
    : null;
}

export const sessionFrom = (req: NextRequest) => readSession(req.cookies.get(SESSION_COOKIE)?.value);

/** The same, for a plain Request (as libraries like the CopilotKit runtime pass). */
export function sessionFromRequest(req: Request): SessionUser | null {
  const cookie = req.headers
    .get("cookie")
    ?.split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${SESSION_COOKIE}=`));
  return readSession(cookie && decodeURIComponent(cookie.slice(SESSION_COOKIE.length + 1)));
}

/** The X-Knowledge-User value for a request made for `user`. */
export function identityHeader(user: SessionUser): string {
  return signIdentityToken({ ...user, exp: now() + HEADER_SECONDS }, authSecret()!);
}

/**
 * An X-Knowledge-Storage token for a remote backend (`via` "remote"): it lets
 * the backend use the storage API as Claude acting for this user for as long
 * as a run may take (STORAGE_TOKEN_SECONDS), where X-Knowledge-User lasts
 * minutes. With `ws` it is bound to that workspace: the run's;
 * without, to none, and the API server refuses it. docs/integrate/remote-agent.md.
 */
export function storageHeader(user: SessionUser, via: string, ws: string | null = null): string {
  return signIdentityToken(
    { ...user, ...(ws ? { ws } : {}), aud: STORAGE_AUDIENCE, via, exp: now() + storageTokenSeconds() },
    authSecret()!,
  );
}

/**
 * An X-Knowledge-Memory token for one run of a remote backend's chat agent
 * (`via` "remote"): the user's memory in chat `thread`, through the agent
 * server's /memory/agent, as Claude has it there. The API server checks on
 * each call that memory is on and the chat isn't incognito. Without login
 * (`user` null) it is the unsigned local form. With `ws`, the chat's
 * workspace; without, none, and the API server refuses it. docs/integrate/remote-agent.md.
 */
export function memoryHeader(user: SessionUser | null, thread: string, node: string | null, ws: string | null = null): string {
  const claims = { via: REMOTE_VIA, thread, node, ...(ws ? { ws } : {}) };
  const secret = authSecret();
  if (!secret) return localMemoryToken(claims);
  if (!user) throw new Error("A memory token with login on needs the signed-in user");
  return signIdentityToken(
    { ...user, aud: MEMORY_AUDIENCE, ...claims, exp: now() + storageTokenSeconds() },
    secret,
  );
}

/** The user an X-Knowledge-User value names, when this app signed it for the agent and it hasn't expired. */
export function readIdentityHeader(value: string | undefined): SessionUser | null {
  const secret = authSecret();
  if (!secret) return null;
  const data = readIdentityToken(value, secret);
  return data && typeof data.sub === "string" && data.sub && data.aud === undefined
    ? { sub: data.sub, email: data.email, name: data.name, ...(data.sid === undefined ? {} : { sid: data.sid }) }
    : null;
}

export function appUrl(req: NextRequest): string {
  return (process.env.APP_URL || req.nextUrl.origin).replace(/\/+$/, "");
}

const cookieOptions = (req: NextRequest, maxAge: number, path = "/") => ({
  httpOnly: true,
  sameSite: "lax" as const,
  secure: appUrl(req).startsWith("https:"),
  path,
  maxAge,
});

/** The cookie of a finished sign-in; `kept` is null when the API server keeps none. */
export function sessionCookie(req: NextRequest, user: SessionUser, kept: { id: string; exp: number } | null = null) {
  const exp = kept?.exp ?? now() + SESSION_SECONDS;
  return {
    name: SESSION_COOKIE,
    value: seal("s2", { ...user, sid: kept?.id ?? "", exp }, authSecret()!),
    ...cookieOptions(req, exp - now()),
  };
}

// The login cookie only goes to /api/auth, where the callback reads it.
export const loginCookie = (req: NextRequest, data: LoginState) => ({
  name: LOGIN_COOKIE,
  value: seal("l1", { ...data, exp: now() + LOGIN_SECONDS }, authSecret()!),
  ...cookieOptions(req, LOGIN_SECONDS, "/api/auth"),
});

export const clearCookie = (req: NextRequest, name: string, path = "/") => ({
  name,
  value: "",
  ...cookieOptions(req, 0, path),
});

/** What the callback needs to finish a sign-in this browser started. */
export interface LoginState {
  verifier: string;
  state: string;
  nonce: string;
  returnTo: string;
}

export const readLogin = (req: NextRequest) =>
  unseal<LoginState & { exp: number }>("l1", req.cookies.get(LOGIN_COOKIE)?.value, authSecret()!);

// Stands in for the app's origin: only whether a value stays on it matters.
const SAME_ORIGIN = "https://app.invalid";

/**
 * Only paths on this app, so a link can't send users elsewhere after login.
 * The URL parser drops tabs and newlines and reads "\" as "/", so the value
 * is checked as the parser will see it, and returned in that form.
 */
export function safeReturnTo(value: string | null): string {
  // eslint-disable-next-line no-control-regex
  if (!value || !value.startsWith("/") || /[\u0000-\u001f\u007f\\]/.test(value)) return "/";
  let url: URL;
  try {
    url = new URL(value, SAME_ORIGIN);
  } catch {
    return "/";
  }
  if (url.origin !== SAME_ORIGIN) return "/";
  const path = `${url.pathname}${url.search}${url.hash}`;
  // "/x/..//evil.com" normalizes to "//evil.com": a host once resolved again.
  return path.startsWith("//") ? "/" : path;
}

/**
 * What a sign-in asks the provider for. OIDC_OFFLINE_ACCESS=true also asks for a
 * refresh token that outlasts the provider's own session (or, at some providers,
 * for any at all), for MCP servers with `tokenExchange` (docs/integrate/mcp-servers.md).
 */
export const loginScope = (env: Record<string, string | undefined> = process.env) =>
  `openid email profile${env.OIDC_OFFLINE_ACCESS === "true" ? " offline_access" : ""}`;

let provider: Promise<oidc.Configuration> | null = null;

/** The provider's settings, discovered once from OIDC_ISSUER. */
export function oidcConfig(): Promise<oidc.Configuration> {
  try {
    checkOidcSettings();
  } catch (err) {
    return Promise.reject(err);
  }
  const issuer = process.env.OIDC_ISSUER!;
  const clientId = process.env.OIDC_CLIENT_ID!;
  const secret = process.env.OIDC_CLIENT_SECRET;
  const url = new URL(issuer);
  provider ??= oidc
    .discovery(
      url,
      clientId,
      secret ? { client_secret: secret } : undefined,
      // Without a secret this is a public client; PKCE protects the code.
      secret ? undefined : oidc.None(),
      // checkOidcSettings() only lets http through for this machine or AUTH_ALLOW_HTTP.
      url.protocol === "http:" && httpAllowed(url) ? { execute: [oidc.allowInsecureRequests] } : undefined,
    )
    .catch((err) => {
      provider = null;
      throw err;
    });
  return provider;
}

/**
 * Whether the provider vouches for the email in `claims`. Admin
 * lists and adding people by email match on it, so an address a user typed in
 * themselves must not count: only `email_verified: true` does. A provider that
 * verifies emails but never sends the claim needs OIDC_ASSUME_EMAIL_VERIFIED=true;
 * an explicit `false` is never trusted.
 */
export function emailIsTrusted(claims: oidc.IDToken, env: Record<string, string | undefined> = process.env): boolean {
  if (claims.email_verified === true) return true;
  return claims.email_verified === undefined && env.OIDC_ASSUME_EMAIL_VERIFIED === "true";
}

/** The person a finished sign-in names. An email the provider doesn't vouch for is left out. */
export function userFromClaims(claims: oidc.IDToken, env: Record<string, string | undefined> = process.env): SessionUser {
  const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
  const email = emailIsTrusted(claims, env) ? str(claims.email) : undefined;
  return {
    sub: `${claims.iss}|${claims.sub}`,
    email,
    name: str(claims.name) ?? str(claims.preferred_username) ?? email,
  };
}

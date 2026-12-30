import type { components } from "@knowledge-chatroom/contracts/generated/storage-api";
import { localAgentUrl } from "./agent-target";
import { IDENTITY_HEADER, identityHeader, type SessionUser } from "./auth";

/**
 * Sign-ins, kept by the API server (services/api/api/login_sessions.py) so
 * they can be ended before they expire. The session cookie holds a sign-in's
 * id, every token made for the user names it (`sid`, src/lib/auth.ts), and
 * the API server refuses a token whose sign-in has ended.
 */

/** A kept sign-in: its id, and when it expires in seconds since the epoch. */
export interface KeptSession {
  id: string;
  exp: number;
}

const call = (method: string, path: string, user: SessionUser, body?: object) =>
  fetch(`${localAgentUrl()}${path}`, {
    method,
    headers: { [IDENTITY_HEADER]: identityHeader(user), ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body && JSON.stringify(body),
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
  });

async function unexpected(res: Response): Promise<never> {
  const body = (await res.json().catch(() => null)) as { error?: string } | null;
  throw new Error(`the API server answered ${res.status}${body?.error ? `: ${body.error}` : ""}`);
}

/**
 * Keeps a new sign-in of `user`; null on a server that keeps none (no database).
 * Throws when it can't be kept. The provider's refresh token goes along: the API
 * server keeps it for MCP servers with `tokenExchange`, and ignores it when there are none.
 */
export async function startSession(
  { sub, email, name }: SessionUser,
  refreshToken?: string,
): Promise<KeptSession | null> {
  const res = await call("POST", "/identity/sessions", { sub, email, name }, { refreshToken });
  if (res.status === 404) return null;
  if (res.status !== 201) return unexpected(res);
  const { id, expiresAt } = (await res.json()) as components["schemas"]["LoginSession"];
  return { id, exp: Math.floor(Date.parse(expiresAt) / 1000) };
}

/** Whether the sign-in `user` came with still stands. Throws when the API server can't say. */
export async function sessionStands(user: SessionUser): Promise<boolean> {
  const res = await call("GET", "/identity/session", user);
  await res.body?.cancel();
  // Kept nowhere (404): the cookie stands by itself.
  if (res.ok || res.status === 404) return true;
  if (res.status === 401) return false;
  throw new Error(`the API server answered ${res.status}`);
}

/**
 * The answer to a chat request whose sign-in has ended (401) or can't be
 * checked (503); null when it may go on. The API server checks the requests
 * it gets, but a run (POST) reaches the model before it does, and with
 * `threadsElsewhere` (CopilotKit Intelligence) no history request reaches it.
 */
export async function refuseEndedSignIn(
  method: string,
  user: SessionUser,
  threadsElsewhere: boolean,
): Promise<Response | null> {
  if (method !== "POST" && !threadsElsewhere) return null;
  try {
    return (await sessionStands(user)) ? null : Response.json({ error: "Sign in first" }, { status: 401 });
  } catch (err) {
    console.error(`[auth] the sign-in couldn't be checked: ${err instanceof Error ? err.message : err}`);
    return Response.json({ error: "Sign-in is unavailable. Try again later." }, { status: 503 });
  }
}

/** Ends the sign-in `user` came with, or all of theirs. Throws when it can't, also for all of them with one that has ended. */
export async function endSession(user: SessionUser, everywhere: boolean): Promise<void> {
  const res = await call("DELETE", `/identity/session${everywhere ? "?all=true" : ""}`, user);
  // 401: it had already ended. 404: this server keeps none, so there is only the cookie.
  // Either is as good for this browser, but then no other sign-in was ended.
  const done = res.ok || (!everywhere && (res.status === 401 || res.status === 404));
  if (done) return void (await res.body?.cancel());
  await unexpected(res);
}

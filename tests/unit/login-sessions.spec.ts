import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";

import { readIdentityToken } from "@knowledge-chatroom/contracts/identity-token";
import { identityHeader, loginScope, readIdentityHeader, readSession, sessionCookie, storageHeader } from "../../apps/web/src/lib/auth";
import { AgentChatStore } from "../../apps/web/src/lib/chat-store";
import { endSession, refuseEndedSignIn, sessionStands, startSession } from "../../apps/web/src/lib/login-sessions";
import { findWorkspace } from "../../apps/web/src/lib/workspaces";

/** Sign-ins the API server keeps, as the web app uses them (apps/web/src/lib/login-sessions.ts). */

const SECRET = "unit-test-secret-0123456789abcdef0123456789";
const LOGIN_ENV: Record<string, string> = {
  AUTH_MODE: "oidc",
  AUTH_SECRET: SECRET,
  OIDC_ISSUER: "https://login.example.com",
  OIDC_CLIENT_ID: "knowledge-chatroom",
};
const ID = "11111111-2222-4333-8444-555555555555";
const ALICE = { sub: "kc|alice", name: "Alice", sid: ID };
const saved: Record<string, string | undefined> = {};
const originalFetch = globalThis.fetch;

interface Call {
  method: string;
  path: string;
  sid: string | undefined;
}
let bodies: unknown[] = [];
let calls: Call[] = [];

/** The API server answers `status` and `body` from here on; what it is asked goes in `calls`. */
function answering(status: number, body: unknown = {}) {
  globalThis.fetch = (async (url: string | URL, init: RequestInit = {}) => {
    const { pathname, search } = new URL(url);
    const token = new Headers(init.headers).get("x-knowledge-user") ?? undefined;
    if (init.body) bodies.push(JSON.parse(String(init.body)));
    calls.push({ method: init.method ?? "GET", path: pathname + search, sid: readIdentityToken(token, SECRET)?.sid });
    return Response.json(body, { status });
  }) as typeof fetch;
}

test.beforeEach(() => {
  calls = [];
  bodies = [];
  for (const [key, value] of Object.entries(LOGIN_ENV)) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }
});
test.afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

test("a sign-in's id is in the cookie and in every token made from it", async () => {
  const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
  answering(201, { id: ID, expiresAt });
  const kept = await startSession({ sub: ALICE.sub, name: ALICE.name });
  expect(calls).toEqual([{ method: "POST", path: "/identity/sessions", sid: undefined }]);

  const cookie = sessionCookie(new NextRequest("http://localhost:3000"), { sub: ALICE.sub, name: ALICE.name }, kept);
  // The cookie goes when the sign-in does.
  expect(Math.abs(cookie.maxAge - 3600)).toBeLessThan(3);
  const user = readSession(cookie.value)!;
  expect(user.sid).toBe(ID);
  expect(readIdentityHeader(identityHeader(user))?.sid).toBe(ID);
  expect(readIdentityToken(storageHeader(user, "remote", "ws"), SECRET)?.sid).toBe(ID);
});

test("the provider's refresh token goes to the API server and nowhere else", async () => {
  answering(201, { id: ID, expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
  const user = { sub: ALICE.sub, name: ALICE.name };
  const kept = await startSession(user, "the-refresh-token");
  expect(bodies).toEqual([{ refreshToken: "the-refresh-token" }]);
  const cookie = sessionCookie(new NextRequest("http://localhost:3000"), user, kept);
  const [, payload] = cookie.value.split(".");
  expect(Buffer.from(payload, "base64url").toString()).not.toContain("refresh");
  // A provider that gives none.
  await startSession(user);
  expect(bodies[1]).toEqual({});
});

test("offline access is asked for only when the deployment says so", () => {
  expect(loginScope({})).toBe("openid email profile");
  expect(loginScope({ OIDC_OFFLINE_ACCESS: "1" })).toBe("openid email profile");
  expect(loginScope({ OIDC_OFFLINE_ACCESS: "true" })).toBe("openid email profile offline_access");
});

test("only a server that says it keeps none leaves the cookie on its own", async () => {
  answering(404, { error: "Sign-ins are not kept" });
  expect(await startSession({ sub: "kc|alice" })).toBeNull();
  expect(await sessionStands({ sub: "kc|alice", sid: "" })).toBe(true);
  for (const status of [401, 500, 503]) {
    answering(status);
    await expect(startSession({ sub: "kc|alice" })).rejects.toThrow(String(status));
  }
});

test("whether a sign-in stands", async () => {
  answering(200);
  expect(await sessionStands(ALICE)).toBe(true);
  answering(401);
  expect(await sessionStands(ALICE)).toBe(false);
  answering(503);
  await expect(sessionStands(ALICE)).rejects.toThrow("503");
});

test("signing out ends it on the server too, here or everywhere", async () => {
  answering(200, { ended: 1 });
  await endSession(ALICE, false);
  await endSession(ALICE, true);
  expect(calls).toEqual([
    { method: "DELETE", path: "/identity/session", sid: ID },
    { method: "DELETE", path: "/identity/session?all=true", sid: ID },
  ]);
  // For this browser, already ended or never kept is as good. "Everywhere" then ended nothing.
  for (const status of [401, 404]) {
    answering(status);
    await endSession(ALICE, false);
    await expect(endSession(ALICE, true)).rejects.toThrow(String(status));
  }
});

test("a page whose sign-in has ended goes to sign in, not to 'unavailable'", async () => {
  answering(401);
  expect(await findWorkspace(ALICE, "default")).toEqual({ status: "signedOut" });
  answering(503);
  expect(await findWorkspace(ALICE, "default")).toEqual({ status: "unavailable", reason: "down" });
});

test("a chat request goes on only while its sign-in stands, history too when the API server doesn't keep it", async () => {
  const history = ["GET", "PATCH", "DELETE"];
  for (const status of [401, 503]) {
    answering(status);
    for (const method of [...history, "POST"]) expect((await refuseEndedSignIn(method, ALICE, true))?.status).toBe(status);
    expect((await refuseEndedSignIn("POST", ALICE, false))?.status).toBe(status);
  }
  answering(200);
  for (const method of [...history, "POST"]) expect(await refuseEndedSignIn(method, ALICE, true)).toBeNull();

  // History the API server keeps is checked there, with the request itself.
  calls = [];
  for (const method of history) expect(await refuseEndedSignIn(method, ALICE, false)).toBeNull();
  expect(calls).toEqual([]);
});

test("a finished run is saved also after its sign-in ended", async () => {
  answering(200, { runs: [] });
  const store = new AgentChatStore("http://agent.test");
  await store.runs(ALICE, "t1");
  await store.save(ALICE, "t1", { agentId: "default", runId: "r1", parentRunId: null, events: [], messages: [], name: null });
  expect(calls.map((c) => [c.method, c.sid])).toEqual([
    ["GET", ID],
    ["POST", undefined],
  ]);
});

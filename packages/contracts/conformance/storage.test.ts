/**
 * Storage API conformance: drives every operation in
 * openapi/storage.yaml over HTTP against a running backend and checks each answer
 * against the spec: the status code is documented, JSON bodies validate against
 * the response schema, and no field is missing from the spec. Any backend that
 * claims to serve the storage API (the TypeScript agent today, a Python service
 * later) must pass it.
 *
 * Needs STORAGE_URL (the backend's base URL) and AUTH_SECRET (the backend's
 * secret, to sign the test users' identity tokens). The backend must use a fresh
 * database: the first user to sign in becomes the workspace owner, and the suite
 * relies on that being its own user. `pnpm test:conformance` starts
 * api-py on the test database and runs this file.
 *
 * With CONFORMANCE_SAMPLES set to a file path, every JSON answer that matched the
 * spec, and every JSON request that succeeded, is written there as one JSON line
 * ({operationId, status, response} or {operationId, request}), so the Python
 * models (packages/knowledge) can be checked against real traffic.
 */
import assert from "node:assert/strict";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { describe, test } from "node:test";

import { Ajv2020, type AnySchema } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import YAML from "yaml";

import type { components } from "../src/generated/storage-api";
import { signIdentityToken } from "../src/identity-token";

type Schema = components["schemas"];
type Json = Record<string, unknown>;
type SchemaObject = {
  $ref?: string;
  properties?: Record<string, SchemaObject>;
  additionalProperties?: unknown;
  allOf?: SchemaObject[];
  oneOf?: SchemaObject[];
  items?: SchemaObject;
};
type Operation = { operationId: string; responses: Record<string, unknown> };
type Response = { content?: Record<string, { schema?: SchemaObject }> };
type Spec = { paths: Record<string, Record<string, Operation>>; components: Record<string, unknown> };

const BASE = process.env.STORAGE_URL?.replace(/\/$/, "");
const SECRET = process.env.AUTH_SECRET;
const SAMPLES = process.env.CONFORMANCE_SAMPLES;
if (SAMPLES) writeFileSync(SAMPLES, "");
const sample = (line: Record<string, unknown>) => SAMPLES && appendFileSync(SAMPLES, JSON.stringify(line) + "\n");
const METHODS = ["get", "put", "post", "patch", "delete"];

// Refs become "spec#/components/..." so Ajv resolves them against one shared schema.
const specText = readFileSync(new URL("../openapi/storage.yaml", import.meta.url), "utf8");
const spec = YAML.parse(specText.replaceAll('"#/components/', '"spec#/components/')) as Spec;

// ajv-formats is CommonJS; under ESM its default export may be wrapped once more.
const addFormats = ((addFormatsModule as unknown as { default?: unknown }).default ?? addFormatsModule) as (ajv: Ajv2020) => void;
const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
ajv.addSchema({ $id: "spec", components: spec.components });

const templates = Object.keys(spec.paths).map((template) => ({
  template,
  // {path} takes the rest of the URL path (files in folders); other parameters one segment.
  re: new RegExp("^" + template.replace("{path}", "(.+)").replace(/\{[^}]+\}/g, "[^/]+") + "$"),
  specificity: template.split("/").filter((s) => !s.startsWith("{")).length,
}));

/** Every operation/status pair that answered, for the coverage test at the end. */
const covered = new Set<string>();
/** What the running test found wrong; each test starts with an empty list. */
let problems: string[] = [];

function resolve<T>(node: unknown): T {
  let current = node as { $ref?: string } | undefined;
  while (current?.$ref) {
    const parts = current.$ref.replace("spec#/", "").split("/");
    current = parts.reduce<unknown>((o, k) => (o as Record<string, unknown>)[k], spec) as { $ref?: string };
  }
  return current as T;
}

/** The properties a schema allows for this value, and whether it allows others too. */
function keysOf(node: SchemaObject, data: unknown): { props: Record<string, SchemaObject>; open: boolean } {
  const schema = resolve<SchemaObject>(node);
  let props = { ...(schema.properties ?? {}) };
  let open = schema.additionalProperties === true || (!schema.properties && !schema.allOf && !schema.oneOf);
  for (const part of schema.allOf ?? []) {
    const k = keysOf(part, data);
    props = { ...props, ...k.props };
    open ||= k.open;
  }
  for (const branch of schema.oneOf ?? []) {
    if (!ajv.validate(branch as AnySchema, data)) continue;
    const k = keysOf(branch, data);
    props = { ...props, ...k.props };
    open ||= k.open;
    break;
  }
  return { props, open };
}

/** Fields in the answer that the spec doesn't mention (a backend answering more than documented). */
function undocumented(node: SchemaObject, data: unknown, at: string): string[] {
  const schema = resolve<SchemaObject>(node);
  if (Array.isArray(data)) return schema.items ? data.flatMap((d, i) => undocumented(schema.items!, d, `${at}[${i}]`)) : [];
  if (!data || typeof data !== "object") return [];
  const { props, open } = keysOf(schema, data);
  if (open) return [];
  return Object.entries(data).flatMap(([k, v]) => (props[k] ? undocumented(props[k], v, `${at}.${k}`) : [`${at}.${k}`]));
}

/** Checks an answer against one named schema, undocumented fields included. */
function validates(ref: string, data: unknown, label: string): void {
  const schema = { $ref: `spec#/components/schemas/${ref}` };
  const validate = ajv.compile(schema);
  if (!validate(data)) problems.push(`${label}: not a ${ref}: ${ajv.errorsText(validate.errors)}`);
  else for (const extra of undocumented(schema, data, "")) problems.push(`${label}: field not in the ${ref} schema: ${extra}`);
}

const now = () => Math.floor(Date.now() / 1000);
const user = (sub: string, name: string) => ({
  "X-Knowledge-User": signIdentityToken({ sub, name, email: `${name}@example.com`, exp: now() + 600 }, SECRET!),
});
const WS_HEADER = "X-Knowledge-Workspace";
/**
 * The default workspace's id, once the first step has found it. Every request
 * names it (the header, or a token's `ws` claim), as the app's always name the
 * page's workspace: a request that names none is refused.
 */
let workspace = "";
const memoryToken = (sub: string, thread: string, via = "mcp:conformance") => ({
  "X-Knowledge-Memory": signIdentityToken({ sub, exp: now() + 600, aud: "memory", via, thread, ws: workspace }, SECRET!),
});
const storageToken = (sub: string, via = "mcp:conformance") => ({
  "X-Knowledge-Storage": signIdentityToken({ sub, exp: now() + 600, aud: "storage", via, ws: workspace }, SECRET!),
});

/** `bare`: no X-Knowledge-Workspace header unless `headers` has one. */
type CallOptions = { headers?: Record<string, string>; json?: unknown; body?: BodyInit; expect?: number; bare?: boolean };

/** One request: checks the status is the expected one and the answer matches the spec. */
async function call<T = Json>(method: string, path: string, opts: CallOptions = {}) {
  // AG-UI streams answer in protobuf to Accept: */*; ask for the SSE form the app uses.
  const headers: Record<string, string> = {
    Accept: "application/json, text/event-stream",
    ...(workspace && !opts.bare ? { [WS_HEADER]: workspace } : {}),
    ...opts.headers,
  };
  let body = opts.body;
  if (opts.json !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(opts.json);
  }
  const res = await fetch(BASE + path, { method, headers, body, redirect: "manual" });
  const url = new URL(BASE + path);
  const text = await res.text();
  const label = `${method} ${path} -> ${res.status}`;
  const result = { res, text, data: null as T };
  if (opts.expect !== undefined && res.status !== opts.expect) problems.push(`${label}: expected ${opts.expect}: ${text.slice(0, 200)}`);

  const match = templates.filter((x) => x.re.test(url.pathname)).sort((a, b) => b.specificity - a.specificity)[0];
  if (!match) return problems.push(`${label}: no path in the spec`), result;
  const op = spec.paths[match.template][method.toLowerCase()];
  if (!op) return problems.push(`${label}: no ${method} for ${match.template} in the spec`), result;
  covered.add(`${op.operationId} ${res.status}`);
  const response = resolve<Response | undefined>(op.responses[String(res.status)]);
  if (!response) return problems.push(`${label}: status not in the spec for ${op.operationId}: ${text.slice(0, 200)}`), result;

  const type = (res.headers.get("content-type") ?? "").split(";")[0];
  if (res.ok && opts.json !== undefined) sample({ operationId: op.operationId, request: opts.json });
  if (type === "application/json") {
    result.data = JSON.parse(text) as T;
    const schema = response.content?.["application/json"]?.schema;
    if (!schema) problems.push(`${label}: JSON answer, but the spec has no JSON schema for it`);
    else {
      const validate = ajv.compile(schema as AnySchema);
      if (!validate(result.data)) problems.push(`${label} (${op.operationId}): ${ajv.errorsText(validate.errors)}\n   ${text.slice(0, 300)}`);
      else {
        const extras = undocumented(schema, result.data, "");
        for (const extra of extras) problems.push(`${label} (${op.operationId}): field not in the spec: ${extra}`);
        if (!extras.length) sample({ operationId: op.operationId, status: res.status, response: result.data });
      }
      // A file read with ?versions is the history, not just any JSON (a refusal is an Error).
      if (op.operationId === "readFile" && res.ok && url.searchParams.has("versions")) validates("VersionList", result.data, label);
    }
  } else if (response.content && !response.content[type] && !response.content["*/*"]) {
    problems.push(`${label}: content-type ${type || "(none)"} not in the spec`);
  }
  return result;
}

/** The JSON of each `data:` line of a Server-Sent Events body. */
function sseData(text: string): unknown[] {
  return [...text.matchAll(/^data: (.*)$/gm)].map((m) => JSON.parse(m[1]));
}

/** A test that fails with the list of everything that didn't match the spec. */
function step(name: string, fn: () => Promise<void>) {
  test(name, async () => {
    problems = [];
    try {
      await fn();
    } catch (err) {
      // Show what went wrong before the step gave up (often the cause).
      if (problems.length) (err as Error).message += `\nanswers that didn't match before this:\n- ${problems.join("\n- ")}`;
      throw err;
    }
    assert.deepEqual(problems, [], `${problems.length} answer(s) don't match the spec:\n- ${problems.join("\n- ")}`);
  });
}

describe("storage API conformance", { skip: !(BASE && SECRET) && "STORAGE_URL and AUTH_SECRET not set" }, () => {
  const alice = user("conformance|alice", "alice");
  const bob = user("conformance|bob", "bob");
  const stamp = Date.now();
  let bobId = "";
  let aliceId = "";
  let tech: Schema["KnowledgeNode"];
  let mod: Schema["KnowledgeNode"];
  let grant: Schema["Grant"];
  let q = "";
  let exp: Schema["Experiment"];

  step("identity and access", async () => {
    await call("GET", "/nodes", { expect: 401 });
    // Signing in joins no workspace, except the first user's: the default one, as its Owner.
    const mine = await call<{ workspaces: Schema["Workspace"][] }>("GET", "/workspaces", { headers: alice, expect: 200 });
    workspace = mine.data.workspaces.find((w) => w.slug === "default")!.id;
    // A request must name its workspace, and a token without a `ws` claim names none.
    await call("POST", "/nodes", { headers: alice, json: { parentId: null, name: "Unnamed" }, bare: true, expect: 400 });
    const legacy = signIdentityToken({ sub: "conformance|alice", exp: now() + 600, aud: "storage", via: "mcp:conformance" }, SECRET!);
    await call("POST", "/nodes", { headers: { "X-Knowledge-Storage": legacy }, json: { parentId: null, name: "Legacy" }, expect: 401 });
    const me = await call<{ rootRole: string | null }>("GET", "/access", { headers: alice, expect: 200 });
    assert.equal(me.data?.rootRole, "owner", "the first user must become the workspace owner: run against a fresh database");
    // Bob signs in, joining nothing, and Alice adds him as a Member with no access.
    await call("GET", "/workspaces", { headers: bob, expect: 200 });
    await call("GET", "/access", { headers: bob, expect: 404 });
    const found = await call<{ user: { id: string } }>("GET", `/workspaces/${workspace}/lookup?email=bob@example.com`, { headers: alice, expect: 200 });
    await call("POST", `/workspaces/${workspace}/members`, { headers: alice, json: { userId: found.data.user.id, role: "member", access: "none" }, expect: 201 });
    await call("GET", "/access", { headers: bob, expect: 200 });
    await call("GET", "/access/people", { headers: alice, expect: 200 });
    await call("GET", "/access/people", { headers: bob, expect: 403 });
    const users = await call<{ users: Schema["UserSummary"][] }>("GET", "/access/users", { headers: alice, expect: 200 });
    bobId = users.data.users.find((u) => u.email === "bob@example.com")!.id;
    aliceId = users.data.users.find((u) => u.email === "alice@example.com")!.id;
  });

  step("workspaces", async () => {
    // Every operation once; the isolation rules are in workspaces.test.ts.
    const mine = await call<{ workspaces: Schema["Workspace"][] }>("GET", "/workspaces", { headers: alice, expect: 200 });
    const defaultWs = mine.data.workspaces.find((w) => w.slug === "default")!;
    assert.equal(defaultWs.role, "owner");
    await call("GET", `/workspaces/${defaultWs.id}`, { headers: alice, expect: 200 });
    const lab = (await call<Schema["Workspace"]>("POST", "/workspaces", { headers: alice, json: { name: `Lab ${stamp}` }, expect: 201 })).data;
    await call("POST", "/workspaces", { headers: alice, json: { name: "" }, expect: 400 });
    const named = (await call<Schema["Workspace"]>("POST", "/workspaces", { headers: alice, json: { name: "Named", slug: `named-${stamp}` }, expect: 201 })).data;
    assert.equal(named.slug, `named-${stamp}`);
    await call("POST", "/workspaces", { headers: alice, json: { name: "Again", slug: named.slug }, expect: 409 });
    await call("POST", "/workspaces", { headers: alice, json: { name: "Bad", slug: "Not A Slug" }, expect: 400 });
    const found = await call<{ user: { id: string } }>("GET", `/workspaces/${lab.id}/lookup?email=BOB@example.com`, { headers: alice, expect: 200 });
    assert.equal(found.data.user.id, bobId);
    await call("GET", `/workspaces/${lab.id}/lookup?email=nobody@example.com`, { headers: alice, expect: 404 });
    await call("POST", `/workspaces/${lab.id}/members`, { headers: alice, json: { userId: bobId, role: "member", access: "none" }, expect: 201 });
    await call("POST", `/workspaces/${lab.id}/members`, { headers: alice, json: { userId: bobId, role: "admin" }, expect: 409 });
    await call("POST", `/workspaces/${lab.id}/members`, { headers: alice, json: { userId: bobId, role: "owner" }, expect: 400 });
    await call("GET", `/workspaces/${lab.id}/members`, { headers: alice, expect: 200 });
    await call("GET", `/workspaces/${lab.id}/members`, { headers: bob, expect: 200 });
    await call("GET", `/workspaces/${lab.id}/lookup?email=alice@example.com`, { headers: bob, expect: 403 });
    // Administration: rename, roles, removal, archive.
    await call("PATCH", `/workspaces/${lab.id}`, { headers: alice, json: { name: `Lab renamed ${stamp}` }, expect: 200 });
    await call("PATCH", `/workspaces/${lab.id}`, { headers: alice, json: {}, expect: 400 });
    await call("PATCH", `/workspaces/${lab.id}`, { headers: bob, json: { name: "Mine now" }, expect: 403 });
    await call("PATCH", `/workspaces/${lab.id}/members/${bobId}`, { headers: alice, json: { role: "admin" }, expect: 200 });
    await call("PATCH", `/workspaces/${lab.id}/members/${bobId}`, { headers: alice, json: { role: "boss" }, expect: 400 });
    await call("PATCH", `/workspaces/${lab.id}/members/${aliceId}`, { headers: bob, json: { role: "member" }, expect: 403 });
    await call("PATCH", `/workspaces/${lab.id}/members/${aliceId}`, { headers: alice, json: { role: "member" }, expect: 409 });
    await call("PATCH", `/workspaces/${lab.id}/members/00000000-0000-4000-8000-000000000000`, { headers: alice, json: { role: "member" }, expect: 404 });
    await call("GET", `/workspaces/${lab.id}/members/${bobId}/removal`, { headers: alice, expect: 200 });
    await call("GET", `/workspaces/${lab.id}/members/00000000-0000-4000-8000-000000000000/removal`, { headers: alice, expect: 404 });
    await call("DELETE", `/workspaces/${lab.id}/members/${aliceId}`, { headers: bob, expect: 403 });
    await call("DELETE", `/workspaces/${lab.id}/members/${aliceId}`, { headers: alice, expect: 409 });
    await call("DELETE", `/workspaces/${lab.id}/members/${bobId}`, { headers: alice, expect: 200 });
    await call("DELETE", `/workspaces/${lab.id}/members/${bobId}`, { headers: alice, expect: 404 });
    await call("PATCH", `/workspaces/${defaultWs.id}`, { headers: alice, json: { status: "archived" }, expect: 400 });
    await call("PATCH", `/workspaces/${named.id}`, { headers: alice, json: { status: "archived" }, expect: 200 });
    const archived = await call<{ workspaces: Schema["Workspace"][] }>("GET", "/workspaces?archived=true", { headers: alice, expect: 200 });
    assert.equal(archived.data.workspaces.find((w) => w.id === named.id)?.status, "archived");
    await call("PATCH", `/workspaces/${named.id}`, { headers: alice, json: { status: "active" }, expect: 200 });
    await call("GET", "/workspaces/00000000-0000-4000-8000-000000000000", { headers: alice, expect: 404 });
    await call("GET", "/workspaces", { headers: storageToken("conformance|alice"), expect: 403 });
    await call("GET", "/workspaces", { expect: 401 });
    // The workspace inventory, for the deployment's admins (PLATFORM_ADMINS).
    const platform = user("conformance|platform", "platform");
    const inventory = await call<{ workspaces: Schema["PlatformWorkspace"][] }>("GET", "/platform/workspaces", { headers: platform, expect: 200 });
    assert.deepEqual(inventory.data.workspaces.find((w) => w.id === lab.id)?.owners.map((o) => o.id), [aliceId]);
    await call("GET", "/platform/workspaces", { headers: alice, expect: 403 });
    await call("GET", "/platform/workspaces", { expect: 401 });
    await call("POST", `/platform/workspaces/${lab.id}/owners`, { headers: platform, json: { userId: bobId, fullAccess: true }, expect: 200 });
    await call("POST", `/platform/workspaces/${lab.id}/owners`, { headers: platform, json: { userId: 1 }, expect: 400 });
    await call("POST", `/platform/workspaces/${lab.id}/owners`, { headers: alice, json: { userId: bobId }, expect: 403 });
    await call("POST", "/platform/workspaces/00000000-0000-4000-8000-000000000000/owners", { headers: platform, json: { userId: bobId }, expect: 404 });
    await call("GET", "/platform/workspaces", { headers: storageToken("conformance|platform"), expect: 403 });
    await call("GET", "/platform/users?email=nobody-at-all@example.com", { headers: platform, expect: 404 });
    await call("GET", "/platform/users?email=bob@example.com", { headers: alice, expect: 403 });
    // Who the platform admins are: the ones PLATFORM_ADMINS names add others.
    await call("GET", "/platform", { headers: platform, expect: 200 });
    await call("GET", "/platform", { headers: storageToken("conformance|platform"), expect: 403 });
    await call("GET", "/platform/admins", { headers: alice, expect: 403 });
    await call("POST", "/platform/admins", { headers: platform, json: { userId: bobId }, expect: 200 });
    await call("POST", "/platform/admins", { headers: platform, json: { userId: 1 }, expect: 400 });
    const admins = await call<Schema["PlatformAdmins"]>("GET", "/platform/admins", { headers: platform, expect: 200 });
    const onServer = admins.data.admins.find((a) => a.email === "platform@example.com");
    assert.ok(onServer?.id && onServer.onServer && !onServer.added);
    await call("POST", "/platform/admins", { headers: platform, json: { userId: onServer.id }, expect: 409 });
    await call("DELETE", `/platform/admins/${onServer.id}`, { headers: platform, expect: 409 });
    await call("DELETE", `/platform/admins/${aliceId}`, { headers: platform, expect: 404 });
    await call("DELETE", `/platform/admins/${bobId}`, { headers: bob, expect: 403 });
    await call("DELETE", `/platform/admins/${bobId}`, { headers: platform, expect: 200 });
    const activity = await call<{ entries: Schema["PlatformActivityEntry"][]; next: string | null }>("GET", "/platform/activity?limit=1", { headers: platform, expect: 200 });
    assert.equal(activity.data.entries[0].action, "admin.remove");
    await call("GET", `/platform/activity?before=${activity.data.next}`, { headers: platform, expect: 200 });
    await call("GET", "/platform/activity?before=soon", { headers: platform, expect: 400 });
    // What the platform admins tell everyone.
    const says = { kind: "info", text: `Conformance ${stamp}`, link: "https://example.com/", showUntil: new Date(Date.now() + 3_600_000).toISOString() };
    const published = await call<{ announcement: Schema["PlatformAnnouncement"] }>("POST", "/platform/announcements", { headers: platform, json: says, expect: 201 });
    const { id: said, revision } = published.data.announcement;
    await call("POST", "/platform/announcements", { headers: platform, json: { ...says, link: "http://example.com/" }, expect: 400 });
    await call("POST", "/platform/announcements", { headers: alice, json: says, expect: 403 });
    await call("GET", "/platform/announcements", { headers: platform, expect: 200 });
    await call("GET", "/platform/announcements", { headers: alice, expect: 403 });
    const shown = await call<Schema["Announcements"]>("GET", "/announcements", { headers: alice, expect: 200 });
    assert.equal(shown.data.announcements.find((a) => a.id === said)?.closed, false);
    await call("GET", "/announcements", { headers: storageToken("conformance|alice"), expect: 403 });
    await call("GET", "/announcements", { expect: 401 });
    const after = await call<Schema["Announcements"]>("POST", `/announcements/${said}/dismiss`, { headers: alice, json: { round: 1 }, expect: 200 });
    assert.equal(after.data.announcements.find((a) => a.id === said)?.closed, true);
    await call("POST", `/announcements/${said}/dismiss`, { headers: alice, json: { round: 9 }, expect: 400 });
    await call("POST", "/announcements/00000000-0000-4000-8000-000000000000/dismiss", { headers: alice, json: { round: 1 }, expect: 404 });
    await call("POST", `/announcements/${said}/dismiss`, { headers: storageToken("conformance|alice"), json: { round: 1 }, expect: 403 });
    const edited = await call<{ announcement: Schema["PlatformAnnouncement"] }>("PATCH", `/platform/announcements/${said}`, { headers: platform, json: { ...says, revision, showAgain: true }, expect: 200 });
    assert.equal(edited.data.announcement.round, 2);
    await call("PATCH", `/platform/announcements/${said}`, { headers: platform, json: { ...says, revision }, expect: 409 });
    await call("PATCH", `/platform/announcements/${said}`, { headers: platform, json: says, expect: 400 });
    await call("PATCH", `/platform/announcements/${said}`, { headers: alice, json: { revision: 2, end: true }, expect: 403 });
    await call("PATCH", "/platform/announcements/00000000-0000-4000-8000-000000000000", { headers: platform, json: { revision: 1, end: true }, expect: 404 });
    await call("PATCH", `/platform/announcements/${said}`, { headers: platform, json: { revision: 2, end: true }, expect: 200 });
  });

  step("reports", async () => {
    const platform = user("conformance|platform", "platform");
    const pixels = Buffer.from("89504e470d0a1a0a00", "hex");
    const details: Schema["ReportDetails"] = { version: "0.5.0", screen: "files", place: "node", browser: "A browser", language: "en", run: "run-1" };
    const chat: Schema["ReportChat"] = { question: "What is the dose?", answer: "" };
    const report: Schema["NewReport"] = {
      kind: "problem", message: `The list is empty ${stamp}`, workspaceId: workspace, details, chat,
      screenshots: [{ data: pixels.toString("base64") }],
    };
    const sent = (await call<Schema["ReportAnswer"]>("POST", "/reports", { headers: bob, json: report, expect: 201 })).data.report;
    assert.deepEqual([sent.details, sent.chat, sent.cleanedAt], [details, chat, null]);
    await call("POST", "/reports", { headers: alice, json: { ...report, kind: "idea", workspaceId: null, details: null, chat: null, screenshots: [] }, expect: 201 });
    await call("POST", "/reports", { headers: bob, json: { ...report, message: " " }, expect: 400 });
    await call("POST", "/reports", { headers: bob, json: { ...report, chat: { question: "Only this" } }, expect: 400 });
    await call("POST", "/reports", { headers: bob, json: { ...report, details: { ...details, run: "not an id" } }, expect: 400 });
    await call("POST", "/reports", { headers: bob, json: { ...report, screenshots: [{ data: Buffer.alloc(5 * 1024 * 1024 + 1).toString("base64") }] }, expect: 413 });
    await call("POST", "/reports", { json: report, expect: 401 });
    // Claude, acting for someone, neither sends nor reads them.
    await call("POST", "/reports", { headers: storageToken("conformance|bob"), json: report, expect: 403 });
    await call("GET", "/reports", { headers: storageToken("conformance|bob"), expect: 403 });
    await call("GET", "/platform/reports", { headers: storageToken("conformance|platform"), expect: 403 });

    const image = `/reports/${sent.id}/attachments/${sent.attachments[0].id}`;
    for (const headers of [bob, platform]) {
      const { res } = await call("GET", image, { headers, expect: 200 });
      assert.equal(res.headers.get("content-security-policy"), "sandbox");
      assert.equal(res.headers.get("cache-control"), "no-store");
    }
    await call("GET", image, { headers: alice, expect: 404 });
    await call("GET", image, { headers: storageToken("conformance|bob"), expect: 403 });

    const all = await call<Schema["PlatformReportPage"]>("GET", "/platform/reports?status=new&kind=problem&limit=1", { headers: platform, expect: 200 });
    const [seen] = all.data.reports;
    assert.deepEqual([seen.id, seen.from?.email, seen.workspace?.id], [sent.id, "bob@example.com", workspace]);
    await call("GET", "/platform/reports", { headers: bob, expect: 403 });
    await call("GET", "/platform/reports?status=lost", { headers: platform, expect: 400 });
    const one = `/platform/reports/${sent.id}`;
    const change = { revision: seen.revision, status: "fixed", fixedVersion: "0.6.0", note: "For the admins only" };
    await call("PATCH", one, { headers: bob, json: change, expect: 403 });
    await call("PATCH", one, { headers: platform, json: { ...change, status: "lost" }, expect: 400 });
    await call("PATCH", one, { headers: platform, json: change, expect: 200 });
    await call("PATCH", one, { headers: platform, json: change, expect: 409 });
    // `field not in the spec` would name the note here.
    const own = await call<Schema["ReportPage"]>("GET", "/reports?limit=1", { headers: bob, expect: 200 });
    assert.deepEqual([own.data.reports[0].status, own.data.reports[0].fixedVersion], ["fixed", "0.6.0"]);
    assert.ok(!own.text.includes(change.note));
    await call("GET", "/reports?before=soon", { headers: bob, expect: 400 });
    const changed = { "If-Match": `"${seen.revision + 1}"` };
    await call("DELETE", one, { headers: { ...bob, ...changed }, expect: 403 });
    await call("DELETE", one, { headers: platform, expect: 400 });
    await call("DELETE", one, { headers: { ...platform, "If-Match": `"${seen.revision}"` }, expect: 412 });
    await call("DELETE", one, { headers: { ...platform, ...changed }, expect: 204 });
    await call("DELETE", one, { headers: { ...platform, ...changed }, expect: 404 });
    await call("PATCH", one, { headers: platform, json: change, expect: 404 });
    await call("GET", image, { headers: bob, expect: 404 });
  });

  step("knowledge nodes", async () => {
    tech = (await call<Schema["KnowledgeNode"]>("POST", "/nodes", { headers: alice, json: { parentId: null, name: `Tech ${stamp}` }, expect: 201 })).data;
    mod = (await call<Schema["KnowledgeNode"]>("POST", "/nodes", { headers: alice, json: { parentId: tech.id, name: "Module" }, expect: 201 })).data;
    q = `?node=${mod.id}`;
    await call("POST", "/nodes", { headers: alice, json: { name: 1 }, expect: 400 });
    await call("GET", "/nodes", { headers: alice, expect: 200 });
    await call("GET", `/nodes/${mod.id}`, { headers: alice, expect: 200 });
    for (const method of ["GET", "POST"] as const) {
      await call(method, `/nodes/${mod.id}/similarity`, { headers: alice, expect: 404 });
    }
    const loop = (await call<Schema["KnowledgeNode"]>("POST", "/nodes", { headers: alice, json: { parentId: mod.id, name: "Loop" }, expect: 201 })).data;
    const source = (await call<Schema["KnowledgeNode"]>("POST", "/nodes", { headers: alice, json: { parentId: loop.id, name: "Process" }, expect: 201 })).data;
    const ranking = `/nodes/${source.id}/similarity`;
    await call("GET", ranking, { headers: alice, expect: 200 });
    await call("GET", ranking, { headers: storageToken("conformance|alice"), expect: 403 });
    await call("POST", ranking + "?dimensions=0000", { headers: alice, expect: 400 });
    await call("POST", ranking + "?dimensions=0101&topN=5", { headers: alice, expect: 200 });
    await call("DELETE", `/nodes/${loop.id}`, { headers: alice, expect: 200 });
    await call("PATCH", `/nodes/${mod.id}`, { headers: alice, json: { name: "Module X" }, expect: 200 });
    await call("GET", "/nodes/00000000-0000-0000-0000-000000000000", { headers: alice, expect: 404 });
  });

  step("grants", async () => {
    grant = (await call<Schema["Grant"]>("POST", "/access/grants", { headers: alice, json: { node: tech.id, principalType: "user", principalId: bobId, role: "viewer" }, expect: 200 })).data;
    await call("GET", `/access/grants?node=${tech.id}`, { headers: alice, expect: 200 });
    await call("GET", "/access/grants", { headers: alice, expect: 200 });
    await call("GET", "/nodes", { headers: bob, expect: 200 });
  });

  step("restricted nodes", async () => {
    const secret = (await call<Schema["KnowledgeNode"]>("POST", "/nodes", { headers: alice, json: { parentId: tech.id, name: "Secret" }, expect: 201 })).data;
    const at = `/nodes/${secret.id}`;
    const preview = (await call<Schema["Restriction"]>("GET", `${at}/restriction`, { headers: alice, expect: 200 })).data;
    assert.ok(preview.changes.some((c) => c.user.id === bobId && c.becomes === null));
    await call("PUT", `${at}/restriction`, { headers: alice, json: { restricted: "yes" }, expect: 400 });
    await call("PUT", `${at}/restriction`, { headers: bob, json: { restricted: true }, expect: 403 });
    await call("PUT", `${at}/restriction`, { headers: alice, json: { restricted: true, keep: [] }, expect: 200 });
    await call("GET", `${at}/access`, { headers: alice, expect: 200 });
    await call("GET", `${at}/access`, { headers: bob, expect: 404 });
    await call("GET", `${at}/restriction`, { headers: storageToken("conformance|alice"), expect: 403 });
    await call("POST", `${at}/takeover`, { headers: alice, expect: 200 });
    const tree = (await call<Schema["Tree"]>("GET", "/nodes", { headers: alice, expect: 200 })).data;
    assert.equal(tree.nodes.find((n) => n.id === secret.id)?.takenOver?.user.id, aliceId);
    await call("POST", `/nodes/${tech.id}/takeover`, { headers: alice, expect: 400 });
    await call("PUT", `${at}/restriction`, { headers: alice, json: { restricted: false }, expect: 200 });
    await call("DELETE", at, { headers: alice, expect: 200 });
  });

  step("files", async () => {
    await call("PUT", `/files/notes/a.md${q}`, { headers: { ...alice, "Content-Type": "text/markdown" }, body: "# A\nhello conformance", expect: 200 });
    await call("PUT", `/files/notes/a.md${q}`, { headers: { ...alice, "If-None-Match": "*" }, body: "again", expect: 412 });
    await call("PUT", `/files/uploads/pic.bin${q}`, { headers: { ...alice, "Content-Type": "application/octet-stream" }, body: new Uint8Array([0, 1, 2, 255]), expect: 200 });
    await call("GET", `/files${q}`, { headers: alice, expect: 200 });
    const read = await call("GET", `/files/notes/a.md${q}`, { headers: alice, expect: 200 });
    assert.equal(read.text, "# A\nhello conformance");
    const downloadedText = await call("GET", `/files/notes/a.md${q}&download`, { headers: alice, expect: 200 });
    assert.match(downloadedText.res.headers.get("content-disposition") ?? "", /^attachment;\s*filename\*=UTF-8''a\.md$/);
    await call("GET", `/files/notes/a.md${q}`, { headers: { ...alice, "If-None-Match": read.res.headers.get("etag")! }, expect: 304 });
    // A save names the version it replaces: the same bytes again, then a version that isn't the file's.
    await call("PUT", `/files/notes/a.md${q}`, { headers: { ...alice, "Content-Type": "text/markdown", "If-Match": read.res.headers.get("etag")! }, body: "# A\nhello conformance", expect: 200 });
    const stale = await call<Schema["Error"]>("PUT", `/files/notes/a.md${q}`, { headers: { ...alice, "If-Match": '"0000"' }, body: "lost update", expect: 412 });
    assert.equal(stale.data.changed, true);
    assert.equal(`"${stale.data.sha256}"`, read.res.headers.get("etag"));
    // 200 with the bytes, or 302 to the object store when S3_PUBLIC_URL is set.
    await call("GET", `/files/uploads/pic.bin${q}`, { headers: alice });
    const downloadedBin = await call("GET", `/files/uploads/pic.bin${q}&download`, { headers: alice });
    if (downloadedBin.res.status === 302) {
      const target = new URL(downloadedBin.res.headers.get("location")!);
      assert.match(target.searchParams.get("response-content-disposition") ?? "", /^attachment;\s*filename\*=UTF-8''pic\.bin$/);
    } else {
      assert.equal(downloadedBin.res.status, 200);
      assert.match(downloadedBin.res.headers.get("content-disposition") ?? "", /^attachment;\s*filename\*=UTF-8''pic\.bin$/);
    }
    const history = (await call<Schema["VersionList"]>("GET", `/files/notes/a.md${q}&versions`, { headers: alice, expect: 200 })).data;
    // One of the file's own versions reads as it was; any other id is a missing file.
    const past = await call("GET", `/files/notes/a.md${q}&version=${history.versions.at(-1)!.id}`, { headers: alice, expect: 200 });
    assert.equal(past.text, "# A\nhello conformance");
    await call("GET", `/files/notes/a.md${q}&version=00000000-0000-4000-8000-000000000000`, { headers: alice, expect: 404 });
    await call("GET", `/files/notes/a.md${q}&versions&version=${history.versions[0].id}`, { headers: alice, expect: 400 });
    await call("PUT", `/files/notes/data.json${q}`, { headers: { ...alice, "Content-Type": "application/json" }, body: '{"temperature":60}', expect: 200 });
    await call("GET", `/files/notes/data.json${q}`, { headers: alice, expect: 200 });
    await call("GET", `/files/notes/data.json${q}&versions`, { headers: alice, expect: 200 });
    await call("GET", `/files/notes/missing.md${q}`, { headers: alice, expect: 404 });
    await call("PUT", `/files/notes/b.md${q}`, { headers: alice, body: "b", expect: 200 });
    await call("PATCH", `/files/notes/b.md${q}`, { headers: alice, json: { path: "notes/a.md" }, expect: 412 });
    await call("PATCH", `/files/notes/b.md${q}`, { headers: alice, json: { path: "notes/c.md" }, expect: 200 });
    await call("PATCH", `/files/notes/c.md${q}`, { headers: alice, json: {}, expect: 400 });
    await call("DELETE", `/files/notes/c.md${q}`, { headers: alice, expect: 200 });
    // Bob only views here: the role decides, for every change to a file.
    await call("PUT", `/files/notes/a.md${q}`, { headers: bob, body: "bob edit", expect: 403 });
    await call("PATCH", `/files/notes/a.md${q}`, { headers: bob, json: { path: "notes/bob.md" }, expect: 403 });
    await call("DELETE", `/files/notes/a.md${q}`, { headers: bob, expect: 403 });
    await call("PUT", "/files/notes/root.md", { headers: alice, body: "root note", expect: 200 });
    await call("GET", "/files", { headers: alice, expect: 200 });
    await call("PUT", "/files/..%2Fx.md", { headers: alice, body: "x", expect: 400 });
  });

  step("proposals by a viewer, then decisions", async () => {
    const propose = (path: string, body: string) => call<Schema["Proposal"]>("PUT", `/files/${path}${q}&propose&note=typo`, { headers: bob, body, expect: 201 });
    const p1 = (await propose("notes/a.md", "# A\nfixed")).data;
    const p2 = (await propose("notes/new.md", "new")).data;
    const p3 = (await propose("notes/other.md", "other")).data;
    await call("GET", "/proposals", { headers: alice, expect: 200 });
    await call("GET", `/proposals?node=${mod.id}&status=all`, { headers: alice, expect: 200 });
    await call("GET", "/proposals?status=nope", { headers: alice, expect: 400 });
    await call("GET", `/proposals/${p1.id}`, { headers: alice, expect: 200 });
    await call("GET", `/proposals/${p1.id}/content`, { headers: alice, expect: 200 });
    await call("POST", `/proposals/${p1.id}/accept`, { headers: bob, expect: 403 });
    // An accept of something other than what the reviewer saw: revised content, then a changed file.
    await call("POST", `/proposals/${p1.id}/accept`, { headers: alice, json: { sha256: "0000" }, expect: 409 });
    await call("POST", `/proposals/${p1.id}/accept`, { headers: alice, json: { sha256: p1.sha256, base: null }, expect: 409 });
    await call("POST", `/proposals/${p1.id}/accept`, { headers: alice, json: { sha256: 1 }, expect: 400 });
    await call("POST", `/proposals/${p1.id}/accept`, { headers: alice, json: { sha256: p1.sha256 }, expect: 200 });
    const { data: bell } = await call<Schema["Notifications"]>("GET", "/notifications?limit=100", { headers: bob, expect: 200 });
    assert.equal(bell.notifications.find((n) => n.proposal?.id === p1.id)?.proposal?.decision, "accepted");
    await call("POST", `/proposals/${p2.id}/reject`, { headers: alice, expect: 200 });
    await call("POST", `/proposals/${p3.id}/withdraw`, { headers: bob, expect: 200 });
  });

  step("storage tokens can read but not write or see chats", async () => {
    const token = storageToken("conformance|alice");
    await call("GET", `/files${q}`, { headers: token, expect: 200 });
    await call("PUT", `/files/notes/a.md${q}`, { headers: token, body: "x", expect: 403 });
    await call("GET", "/chats", { headers: token, expect: 403 });
  });

  step("experiments", async () => {
    exp = (await call<Schema["Experiment"]>("POST", "/experiments", { headers: alice, json: { nodeId: mod.id, title: "Try it", hypothesis: "h", params: { a: 1 } }, expect: 201 })).data;
    const rootExp = (await call<Schema["Experiment"]>("POST", "/experiments", { headers: alice, json: { nodeId: null, title: "Root run" }, expect: 201 })).data;
    await call("POST", "/experiments", { headers: alice, json: { nodeId: mod.id, title: 3 }, expect: 400 });
    await call("GET", `/experiments?node=${mod.id}`, { headers: alice, expect: 200 });
    await call("GET", "/experiments?node=root", { headers: alice, expect: 200 });
    await call("GET", "/experiments", { headers: alice, expect: 200 });
    await call("GET", `/experiments/${exp.id}`, { headers: alice, expect: 200 });
    await call("PATCH", `/experiments/${exp.id}`, { headers: alice, json: { results: { ok: true }, state: "running" }, expect: 200 });
    await call("PATCH", `/experiments/${exp.id}`, { headers: storageToken("conformance|alice"), json: { status: "shared" }, expect: 403 });
    await call("PUT", `/files/notes/a.md?experiment=${exp.id}`, { headers: alice, body: "# A\nexperiment change", expect: 200 });
    await call("PUT", `/files/notes/added.md?experiment=${exp.id}`, { headers: alice, body: "added", expect: 200 });
    await call("GET", `/files?experiment=${exp.id}`, { headers: alice, expect: 200 });
    await call("POST", `/experiments/${rootExp.id}/inputs`, { headers: alice, json: { inputs: [{ path: "notes/a.md", node: mod.id }] }, expect: 200 });
    await call("POST", `/experiments/${rootExp.id}/inputs`, { headers: alice, json: { inputs: "x" }, expect: 400 });
    await call("GET", `/proposals/promotable?experiment=${exp.id}`, { headers: alice, expect: 200 });
    await call("GET", "/proposals/promotable", { headers: alice, expect: 400 });
    await call("POST", "/proposals", { headers: alice, json: { experimentId: exp.id, note: "promote" }, expect: 201 });
    await call("GET", `/proposals?experiment=${exp.id}`, { headers: alice, expect: 200 });
    await call("PATCH", `/experiments/${exp.id}`, { headers: alice, json: { status: "shared" }, expect: 200 });
    // Who works on it; the rules are in workspaces.test.ts.
    await call("PUT", `/experiments/${exp.id}/collaborators/${bobId}`, { headers: alice, expect: 200 });
    await call("PUT", `/experiments/${exp.id}/collaborators/00000000-0000-4000-8000-000000000000`, { headers: alice, expect: 400 });
    await call("PUT", `/experiments/${exp.id}/collaborators/${aliceId}`, { headers: bob, expect: 403 });
    await call("PUT", `/experiments/${exp.id}/collaborators/${bobId}`, { headers: storageToken("conformance|alice"), expect: 403 });
    await call("DELETE", `/experiments/${exp.id}/collaborators/${bobId}`, { headers: bob, expect: 200 });
    await call("DELETE", `/experiments/${exp.id}/collaborators/not-a-user`, { headers: alice, expect: 200 });
    await call("DELETE", `/experiments/00000000-0000-4000-8000-000000000000/collaborators/${bobId}`, { headers: alice, expect: 404 });
    const handed = (await call<Schema["Experiment"]>("POST", "/experiments", { headers: alice, json: { nodeId: mod.id, title: "Handed over" }, expect: 201 })).data;
    await call("PUT", `/experiments/${handed.id}/maintainer`, { headers: alice, json: { userId: 3 }, expect: 400 });
    await call("PUT", `/experiments/${handed.id}/maintainer`, { headers: storageToken("conformance|alice"), json: { userId: bobId }, expect: 403 });
    await call("PUT", `/experiments/${handed.id}/maintainer`, { headers: bob, json: { userId: bobId }, expect: 404 });
    await call("PUT", `/experiments/${handed.id}/maintainer`, { headers: alice, json: { userId: bobId }, expect: 200 });
    await call("PUT", `/experiments/${handed.id}/maintainer`, { headers: alice, json: { userId: aliceId }, expect: 403 });
  });

  step("runs", async () => {
    const token = storageToken("conformance|alice");
    const provenance = {
      chat: "chat-1", model: "claude-test", skill: { name: "analysis" }, startedBy: "forged",
      rerunOf: { id: "forged" }, finishedAt: "2000-01-01T00:00:00Z", extra: { kept: true },
    };
    const run = (await call<Schema["Experiment"]>("POST", "/experiments/runs", {
      headers: token,
      json: { nodeId: mod.id, title: "Run it", params: { a: 1 }, inputs: [{ path: "notes/a.md", node: mod.id }], provenance },
      expect: 201,
    })).data;
    assert.equal(run.state, "running");
    assert.equal(run.provenance.chat, "chat-1");
    // Who started it and what it read are the server's to record, not the caller's.
    assert.notEqual(run.provenance.startedBy, "forged");
    // The server's own keys aren't the caller's to set; others are kept.
    assert.equal(run.provenance.rerunOf, undefined);
    assert.equal(run.provenance.finishedAt, undefined);
    assert.deepEqual(run.provenance.extra, { kept: true });
    assert.deepEqual((run.provenance.inputs as { path: string }[]).map((i) => i.path), ["inputs/a.md"]);
    await call("GET", `/files/report.md?experiment=${run.id}`, { headers: alice, expect: 200 });
    await call("POST", "/experiments/runs", { headers: alice, json: { nodeId: mod.id }, expect: 400 });
    await call("POST", "/experiments/runs", { headers: alice, json: { nodeId: mod.id, title: "x", state: "done" }, expect: 400 });
    await call("POST", "/experiments/runs", { headers: alice, json: { nodeId: mod.id, title: "x", provenance: "x" }, expect: 400 });
    // Fields the run panel shows must have the shapes it reads.
    for (const bad of [{ model: { name: "x" } }, { skill: { sha256: 123 } }, { skill: "analysis" }, { tools: { a: 1 } }]) {
      await call("POST", "/experiments/runs", { headers: alice, json: { nodeId: mod.id, title: "x", provenance: bad }, expect: 400 });
    }
    // The agent reading the run's Rules while it runs is one of its reads.
    const rules = `/files/models/general_rules.md?experiment=${run.id}`;
    await call("PUT", rules, { headers: alice, body: "| R1 |", expect: 200 });
    await call("GET", rules, { headers: token, expect: 200 });
    const reads = (await call<{ reads: Schema["RunRead"][] }>("GET", `/runs/${run.latestRun}/reads`, { headers: alice, expect: 200 })).data.reads;
    assert.deepEqual(reads.map((r) => [r.path, r.via]), [["models/general_rules.md", "mcp:conformance"]]);
    await call("GET", "/runs/00000000-0000-4000-8000-000000000000/reads", { headers: alice, expect: 404 });
    await call("POST", `/runs/${run.latestRun}/finish`, { headers: alice, json: { results: "x" }, expect: 400 });
    const done = (await call<Schema["Run"]>("POST", `/runs/${run.latestRun}/finish`, { headers: token, json: { results: { ok: 1 } }, expect: 200 })).data;
    assert.equal(done.state, "done");
    assert.deepEqual((done.provenance.files as Record<string, { sha256: string } | null>)["models/general_rules.md"]?.sha256, reads[0].sha256);
    await call("POST", `/runs/${run.latestRun}/finish`, { headers: alice, json: { results: { ok: 2 }, state: "failed" }, expect: 400 });
    const again = (await call<Schema["Experiment"]>("POST", "/experiments/runs", { headers: token, json: { rerunOf: run.id }, expect: 201 })).data;
    assert.equal(again.title, "Run it (rerun)");
    const first = (await call<{ runs: Schema["Run"][] }>("GET", `/experiments/${run.id}/runs`, { headers: alice, expect: 200 })).data.runs;
    assert.equal(first[0].id, run.latestRun);
    assert.deepEqual(again.provenance.rerunOf, { id: run.id, run: run.latestRun });
  });

  step("runs of one experiment", async () => {
    const token = storageToken("conformance|alice");
    const made = (await call<Schema["Experiment"]>("POST", "/experiments", { headers: alice, json: { nodeId: mod.id, title: "Runs", params: { lr: 1 } }, expect: 201 })).data;
    const runs = `/experiments/${made.id}/runs`;
    assert.deepEqual((await call<{ runs: Schema["Run"][] }>("GET", runs, { headers: alice, expect: 200 })).data.runs, []);
    await call("GET", "/experiments/00000000-0000-4000-8000-000000000000/runs", { headers: alice, expect: 404 });
    await call("GET", `${runs}?archived=1&deleted=1`, { headers: alice, expect: 400 });
    await call("POST", runs, { headers: alice, json: { colour: "red" }, expect: 400 });

    const one = (await call<Schema["Run"]>("POST", runs, { headers: token, json: { label: "first", provenance: { chat: "chat-2" } }, expect: 201 })).data;
    assert.equal(one.number, 1);
    assert.equal(one.state, "running");
    assert.deepEqual(one.params, { lr: 1 });
    assert.equal(one.record, null);
    // One run at a time: they share the working files.
    const busy = await call<Schema["Error"]>("POST", runs, { headers: alice, json: {}, expect: 409 });
    assert.equal(busy.data.running, 1);
    await call("DELETE", `/runs/${one.id}`, { headers: alice, expect: 409 });
    await call("PUT", `/files/notes/out.md?experiment=${made.id}`, { headers: alice, body: "one", expect: 200 });
    await call("POST", `/runs/${one.id}/finish`, { headers: alice, json: { results: "x" }, expect: 400 });
    const ended = (await call<Schema["Run"]>("POST", `/runs/${one.id}/finish`, { headers: token, json: { results: { acc: 0.5 } }, expect: 200 })).data;
    assert.equal(ended.state, "done");
    assert.equal(ended.recordTaken, "finish");
    assert.ok(ended.record?.some((f) => f.path === "notes/out.md"));
    assert.equal(ended.fileCount, ended.record?.length);
    await call("POST", `/runs/${one.id}/finish`, { headers: alice, json: { results: { acc: 0.9 } }, expect: 400 });

    // The working copy moves on; the record keeps what the run wrote.
    await call("PUT", `/files/notes/out.md?experiment=${made.id}`, { headers: alice, body: "two", expect: 200 });
    const recorded = await call("GET", `/runs/${one.id}/files/notes/out.md`, { headers: alice, expect: 200 });
    assert.equal(recorded.text, "one");
    await call("GET", `/runs/${one.id}/files/notes/none.md`, { headers: alice, expect: 404 });
    const record = (await call<{ files: Schema["RunFile"][]; taken: string | null }>("GET", `/runs/${one.id}/files`, { headers: alice, expect: 200 })).data;
    assert.equal(record.taken, "finish");
    await call("GET", `/runs/${one.id}/reads`, { headers: alice, expect: 200 });

    const two = (await call<Schema["Run"]>("POST", `/runs/${one.id}/rerun`, { headers: alice, json: { experiment: made.id }, expect: 201 })).data;
    assert.equal(two.number, 2);
    assert.deepEqual(two.provenance.rerunOf, { id: made.id, run: one.id });
    // A late retry of Run 1's finish answers Run 1's end; Run 2 runs on.
    await call("POST", `/runs/${one.id}/finish`, { headers: alice, json: { results: { acc: 0.5 } }, expect: 200 });
    assert.equal((await call<Schema["Run"]>("GET", `/runs/${two.id}`, { headers: alice, expect: 200 })).data.state, "running");
    await call("POST", `/runs/${one.id}/rerun`, { headers: alice, json: { experiment: "elsewhere" }, expect: 400 });
    await call("POST", `/runs/${one.id}/rerun`, { headers: alice, json: { experiment: made.id }, expect: 409 });
    await call("POST", `/runs/${two.id}/finish`, { headers: alice, json: { results: { acc: 0.7 }, state: "failed" }, expect: 200 });
    const own = (await call<Schema["Run"]>("POST", `/runs/${one.id}/rerun`, { headers: alice, expect: 201 })).data;
    assert.notEqual(own.experimentId, made.id);
    assert.equal(own.number, 1);

    await call("PATCH", `/runs/${one.id}`, { headers: alice, json: {}, expect: 400 });
    await call("PATCH", `/runs/${one.id}`, { headers: token, json: { archived: true }, expect: 403 });
    await call<Schema["Run"]>("PATCH", `/runs/${one.id}`, { headers: token, json: { label: "baseline" }, expect: 200 });
    const archived = (await call<Schema["Run"]>("PATCH", `/runs/${one.id}`, { headers: alice, json: { archived: true }, expect: 200 })).data;
    assert.equal(archived.archived, true);
    const compared = (await call<{ runs: Schema["ComparedRun"][] }>("GET", `/runs?experiment=${made.id}`, { headers: alice, expect: 200 })).data.runs;
    assert.deepEqual(compared.map((r) => r.number), [2]);
    assert.equal(compared[0].experiment.title, "Runs");
    await call("GET", `/runs?node=${mod.id}&descendants=1&archived=1`, { headers: alice, expect: 200 });
    await call("GET", `${runs}?archived=1`, { headers: alice, expect: 200 });

    await call("DELETE", `/runs/${two.id}`, { headers: token, expect: 403 });
    await call("DELETE", `/runs/${two.id}`, { headers: alice, expect: 200 });
    await call("GET", `/runs/${two.id}`, { headers: alice, expect: 404 });
    const gone = (await call<{ runs: Schema["Run"][] }>("GET", `${runs}?deleted=1`, { headers: alice, expect: 200 })).data.runs;
    assert.deepEqual(gone.map((r) => r.id), [two.id]);
    await call("POST", `/runs/${two.id}/restore`, { headers: token, expect: 403 });
    await call<Schema["Run"]>("POST", `/runs/${two.id}/restore`, { headers: alice, expect: 200 });
    await call("POST", `/runs/${two.id}/restore`, { headers: alice, expect: 404 });
    await call("GET", "/runs/00000000-0000-4000-8000-000000000000", { headers: alice, expect: 404 });
  });

  step("discussion", async () => {
    // Every operation once; the rules are in services/api/tests/test_comments.py.
    const token = storageToken("conformance|alice");
    const none = "00000000-0000-4000-8000-000000000000";
    const on = `/experiments/${exp.id}/comments`;
    await call("GET", on, { expect: 401 });
    await call("GET", `/experiments/${none}/comments`, { headers: alice, expect: 404 });
    // Bob views the node, so he reads and comments on the shared experiment.
    const thread = (await call<Schema["Comment"]>("POST", on, { headers: bob, json: { body: "Why did it drop?" }, expect: 201 })).data;
    await call("POST", on, { headers: bob, json: { body: " " }, expect: 400 });
    await call("POST", on, { headers: bob, json: { body: "x", runId: none }, expect: 400 });
    await call("POST", on, { headers: token, json: { body: "from Claude" }, expect: 403 });
    const reply = (await call<Schema["Comment"]>("POST", on, { headers: alice, json: { body: "Pressure", threadId: thread.id }, expect: 201 })).data;
    assert.equal(reply.threadId, thread.id);
    const edited = (await call<Schema["Comment"]>("PATCH", `/comments/${thread.id}`, { headers: bob, json: { body: "Why did the rate drop?", editedAt: null }, expect: 200 })).data;
    // A save from a copy opened before that edit is refused, not applied.
    await call("PATCH", `/comments/${thread.id}`, { headers: bob, json: { body: "stale", editedAt: null }, expect: 409 });
    await call("PATCH", `/comments/${thread.id}`, { headers: bob, json: { body: "Why did it drop?" }, expect: 400 });
    await call("PATCH", `/comments/${thread.id}`, { headers: alice, json: { body: "mine", editedAt: edited.editedAt }, expect: 403 });
    await call("PATCH", `/comments/${thread.id}`, { headers: bob, json: { body: 3, editedAt: null }, expect: 400 });
    await call("PATCH", `/comments/${none}`, { headers: bob, json: { body: "x", editedAt: null }, expect: 404 });
    const versions = (await call<{ versions: Schema["CommentVersion"][] }>("GET", `/comments/${thread.id}/versions`, { headers: alice, expect: 200 })).data;
    assert.deepEqual(versions.versions.map((v) => v.body), ["Why did it drop?"]);
    await call("GET", `/comments/${none}/versions`, { headers: alice, expect: 404 });
    await call("POST", `/comments/${reply.id}/resolve`, { headers: alice, expect: 400 });
    await call("POST", `/comments/${thread.id}/resolve`, { headers: bob, expect: 200 });
    await call("POST", `/comments/${thread.id}/reopen`, { headers: token, expect: 403 });
    await call("POST", `/comments/${thread.id}/reopen`, { headers: alice, expect: 200 });
    const listed = (await call<Schema["Discussion"]>("GET", on, { headers: token, expect: 200 })).data;
    assert.deepEqual(listed.threads[0].replies.map((r) => r.id), [reply.id]);
    // Claude proposes what a thread concluded; the proposal names its thread.
    await call("POST", `/comments/${thread.id}/conclusion`, { headers: alice, json: { text: "x", mode: "section" }, expect: 400 });
    const concluded = (await call<Schema["Proposal"]>("POST", `/comments/${reply.id}/conclusion`, { headers: token, json: { text: "Pressure, not power." }, expect: 201 })).data;
    assert.equal(concluded.commentId, thread.id);
    await call("POST", `/comments/${none}/conclusion`, { headers: alice, json: { text: "x" }, expect: 404 });
    // What the proposer previewed must be the file now, and each thread keeps its own proposal.
    await call("POST", `/comments/${thread.id}/conclusion`, { headers: alice, json: { text: "x", path: "notes/a.md", mode: "section", base: "0".repeat(64) }, expect: 409 });
    const other = (await call<Schema["Comment"]>("POST", on, { headers: bob, json: { body: "And uniformity?" }, expect: 201 })).data;
    await call("POST", `/comments/${other.id}/conclusion`, { headers: token, json: { text: "x", path: concluded.path }, expect: 409 });
    // Its author deletes a comment; the maintainer removes someone else's.
    await call("DELETE", `/comments/${reply.id}`, { headers: alice, expect: 200 });
    await call("DELETE", `/comments/${reply.id}`, { headers: alice, expect: 409 });
    await call("PATCH", `/comments/${reply.id}`, { headers: alice, json: { body: "back", editedAt: null }, expect: 409 });
    await call("DELETE", `/comments/${thread.id}`, { headers: storageToken("conformance|bob"), expect: 403 });
    const removed = (await call<Schema["Comment"]>("DELETE", `/comments/${thread.id}`, { headers: alice, expect: 200 })).data;
    assert.equal(removed.body, null);
    assert.equal(removed.removedBy?.id, aliceId);
    await call("DELETE", `/comments/${none}`, { headers: alice, expect: 404 });
    const shown = (await call<Schema["Discussion"]>("GET", on, { headers: bob, expect: 200 })).data;
    assert.equal(shown.threads.find((t) => t.id === thread.id)?.conclusions[0].id, concluded.id);
  });

  step("importing a folder as an experiment", async () => {
    const body = { node: mod.id, folder: "notes" };
    const seen = (await call<Schema["FolderImport"]>("POST", "/experiments/import?preview", { headers: alice, json: body, expect: 200 })).data;
    assert.ok(seen.files.some((f) => f.path === "a.md"));
    assert.equal(seen.experiment, undefined);
    const made = (await call<Schema["FolderImport"]>("POST", "/experiments/import", { headers: alice, json: { ...body, title: "Imported notes" }, expect: 201 })).data;
    assert.equal(made.experiment?.title, "Imported notes");
    await call("POST", "/experiments/import", { headers: alice, json: { node: mod.id, folder: "nothing-here" }, expect: 400 });
    await call("POST", "/experiments/import", { headers: storageToken("conformance|alice"), json: body, expect: 403 });
    await call("POST", "/experiments/import", { headers: alice, json: { node: "00000000-0000-4000-8000-000000000000", folder: "notes" }, expect: 404 });
  });

  step("experiment uploads", async () => {
    // Under the suite's own tree (deleted with it), adding a loop and a process named None.
    const id = crypto.randomUUID();
    const form = (meta: unknown, files: Record<string, string> = {}) => {
      const body = new FormData();
      body.append("meta", JSON.stringify(meta));
      for (const [path, text] of Object.entries(files)) body.append(path, new Blob([text], { type: "text/plain" }), path.split("/").pop());
      return body;
    };
    const path = `${tech.name}/Module X//`;
    const up = await call<Schema["ExperimentUpload"]>("POST", "/experiments/upload", {
      headers: alice,
      body: form({ id, path, title: "Uploaded", params: { a: 2 } }, { "report.md": "# Uploaded", "data/metrics.csv": "a,b\n1,2" }),
      expect: 201,
    });
    assert.equal(up.data.experiment.id, id);
    assert.deepEqual(up.data.created.map((n) => n.name), ["None", "None"]);
    await call("POST", "/experiments/upload", { headers: alice, body: form({ id, path, title: "Again" }), expect: 409 });
    await call("POST", "/experiments/upload", { headers: alice, body: form({ id: crypto.randomUUID(), path: tech.name, title: "Short" }), expect: 400 });
    await call("POST", "/experiments/upload", { headers: alice, json: { id, path, title: "JSON" }, expect: 415 });
    // Bob only views the tree: adding a process below it needs editor.
    await call("POST", "/experiments/upload", { headers: bob, body: form({ id: crypto.randomUUID(), path: `${tech.name}/Module X/None/Bob's`, title: "Bob" }), expect: 403 });
    await call("POST", "/experiments/upload", { headers: storageToken("conformance|alice"), body: form({ id: crypto.randomUUID(), path, title: "Token" }), expect: 403 });
  });

  step("search", async () => {
    await call("GET", "/search?q=conformance", { headers: alice, expect: 200 });
    await call("GET", `/search?q=hello&scope=${tech.id}&limit=5`, { headers: alice, expect: 200 });
  });

  step("watch streams a WorkspaceEvent after a write", async () => {
    const ctrl = new AbortController();
    const res = await fetch(`${BASE}/files?watch`, { headers: { ...alice, [WS_HEADER]: workspace }, signal: ctrl.signal });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type")?.split(";")[0], "text/event-stream");
    covered.add(`listFiles ${res.status}`);
    const reader = res.body!.getReader();
    const events: string[] = [];
    const reading = (async () => {
      let buffer = "";
      while (!events.length) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += new TextDecoder().decode(value);
        for (const m of buffer.matchAll(/^data: (.*)$/gm)) events.push(m[1]);
      }
    })().catch(() => {});
    await new Promise((r) => setTimeout(r, 300));
    await call("PUT", `/files/notes/watched.md${q}`, { headers: alice, body: "w", expect: 200 });
    await Promise.race([reading, new Promise((r) => setTimeout(r, 5000))]);
    ctrl.abort();
    if (!events.length) problems.push("watch: no event arrived within 5 s of a write");
    for (const line of events) validates("WorkspaceEvent", JSON.parse(line), `watch event ${line}`);
  });

  step("memory: your own notes, the inbox and import", async () => {
    const thread = `conformance-memory-${stamp}`;
    await call("GET", "/memory", { expect: 401 });
    // Storage tokens reach only the storage routes.
    await call("GET", "/memory", { headers: storageToken("conformance|alice"), expect: 401 });
    await call("GET", "/memory", { headers: alice, expect: 200 });
    await call("GET", `/memory?thread=${thread}&node=${mod.id}`, { headers: alice, expect: 200 });
    await call("PUT", "/memory/settings", { headers: alice, json: { mode: "ask" }, expect: 200 });
    await call("PUT", "/memory/settings", { headers: alice, json: { mode: "on", thread: `${thread}-incognito`, incognito: true }, expect: 200 });
    await call("PUT", "/memory/settings", { headers: alice, json: { mode: "sometimes" }, expect: 400 });

    const note = { description: "How alice likes answers", type: "preference", body: "Short sentences." };
    await call("PUT", "/memory/notes/conformance-style?create=1", { headers: alice, json: note, expect: 200 });
    await call("PUT", "/memory/notes/conformance-style?create=1", { headers: alice, json: note, expect: 409 });
    await call("PUT", "/memory/notes/conformance-style", { headers: alice, json: { ...note, body: "Very short sentences." }, expect: 200 });
    await call("PUT", "/memory/notes/conformance-style", { headers: alice, json: { ...note, type: "mood" }, expect: 400 });
    await call("GET", "/memory/notes/conformance-style", { headers: alice, expect: 200 });
    await call("GET", "/memory/notes/no-such-note", { headers: alice, expect: 404 });
    await call("POST", "/memory/notes/conformance-style/restore", { headers: alice, json: { version: 1 }, expect: 200 });
    await call("POST", "/memory/notes/conformance-style/restore", { headers: alice, json: {}, expect: 400 });
    await call("POST", "/memory/notes/conformance-style/archive", { headers: alice, json: { archived: true }, expect: 200 });
    await call("POST", "/memory/notes/conformance-style/archive", { headers: alice, json: { archived: false }, expect: 200 });

    const exported = await call("GET", "/memory/export", { headers: alice, expect: 200 });
    assert.equal(exported.res.headers.get("content-type"), "application/zip");
    const zip = new Uint8Array(await (await fetch(`${BASE}/memory/export`, { headers: { ...alice, [WS_HEADER]: workspace } })).arrayBuffer());
    await call("POST", "/memory/import", { headers: { ...alice, "Content-Type": "application/zip" }, body: zip, expect: 200 });
    const text = (name: string) => `---\nname: ${name}\ndescription: Imported for the conformance suite\ntype: reference\n---\nA note.\n`;
    const imported = await call<Schema["MemoryImport"]>("POST", "/memory/import", { headers: alice, json: { text: text("conformance-kept") + text("conformance-dropped"), label: "suite" }, expect: 200 });
    assert.equal(imported.data.how, "files");
    await call("POST", "/memory/import", { headers: { ...alice, "Content-Type": "application/json" }, body: "{", expect: 400 });

    const overview = await call<Schema["MemoryOverview"]>("GET", "/memory", { headers: alice, expect: 200 });
    // Only a server that embeds text with an outside API says where search sends
    // note text, and then it names a host, not an address with a key or a path.
    // (This suite's own server has no embedding model, so it says nothing.)
    if (overview.data.searchSentTo !== undefined) assert.match(overview.data.searchSentTo, /^[^\s/:@]+$/);
    const waiting = (name: string) => overview.data.inbox.find((i) => i.name === name)!.id;
    await call("POST", `/memory/inbox/${waiting("conformance-kept")}/accept`, { headers: alice, expect: 200 });
    await call("POST", `/memory/inbox/${waiting("conformance-dropped")}/reject`, { headers: alice, expect: 200 });
    await call("POST", `/memory/inbox/${crypto.randomUUID()}/accept`, { headers: alice, expect: 404 });

    const activity = await call<{ activity: Schema["MemoryActivity"][] }>("GET", "/memory/activity", { headers: alice, expect: 200 });
    const change = activity.data.activity.find((a) => a.undoable)!;
    await call("POST", `/memory/events/${change.id}/undo`, { headers: alice, expect: 200 });
    // Undoing the accepted add removed the note, and its history with it.
    await call("POST", `/memory/events/${change.id}/undo`, { headers: alice, expect: 404 });
    await call("POST", `/memory/events/${crypto.randomUUID()}/undo`, { headers: alice, expect: 404 });

    // An outside MCP server with a memory token for one chat: its changes wait in the inbox.
    await call("GET", "/memory/agent", { expect: 401 });
    await call("GET", "/memory/agent", { headers: memoryToken("conformance|alice", thread), expect: 200 });
    await call("GET", "/memory/agent", { headers: memoryToken("conformance|alice", `${thread}-incognito`), expect: 403 });
    const agent = memoryToken("conformance|alice", thread);
    await call("POST", "/memory/agent/tools/memory_save", { headers: agent, json: { name: "conformance-agent", description: "From a server", type: "project", body: "A note." }, expect: 200 });
    await call("POST", "/memory/agent/tools/memory_save", { headers: agent, json: { name: "conformance-agent" }, expect: 400 });
    await call("POST", "/memory/agent/tools/memory_view", { headers: agent, json: { name: "conformance-kept" }, expect: 200 });
    await call("POST", "/memory/agent/tools/chats_search", { headers: agent, json: { query: "anything" }, expect: 404 });

    // A remote backend's chat agent (via "remote", made by the app): Claude in the chat.
    type ToolAnswer = { text: string; isError: boolean; events: Schema["MemoryEvent"][]; tainted: boolean };
    const remote = memoryToken("conformance|alice", thread, "remote");
    await call("PUT", "/memory/settings", { headers: alice, json: { mode: "on" }, expect: 200 });
    const view = await call<{ prompt: string; tools: { name: string }[] }>("GET", "/memory/agent", { headers: remote, expect: 200 });
    assert.ok(view.data.tools.some((t) => t.name === "chats_search"), "a remote chat agent gets the past-chat tools");
    const remoteNote = { name: "conformance-remote", description: "From the chat", type: "project", body: "A note." };
    const made = await call<ToolAnswer>("POST", "/memory/agent/tools/memory_save?run=r1", { headers: remote, json: remoteNote, expect: 200 });
    assert.deepEqual([made.data.events.map((e) => e.kind), made.data.tainted], [["create"], false]);
    const waits = await call<ToolAnswer>("POST", "/memory/agent/tools/memory_delete?tainted=1", { headers: remote, json: { name: "conformance-remote" }, expect: 200 });
    assert.deepEqual([waits.data.events.map((e) => e.kind), waits.data.tainted], [["propose"], true]);
    const searched = await call<ToolAnswer>("POST", "/memory/agent/tools/chats_search", { headers: remote, json: { query: "anything" }, expect: 200 });
    assert.equal(searched.data.tainted, true);
    // An outside server's changes still wait, whatever it asks.
    const outside = await call<ToolAnswer>("POST", "/memory/agent/tools/memory_delete?tainted=0", { headers: agent, json: { name: "conformance-remote" }, expect: 200 });
    assert.deepEqual([outside.data.events.map((e) => e.kind), outside.data.tainted], [["propose"], true]);
    await call("DELETE", "/memory/notes/conformance-remote", { headers: alice, expect: 200 });
    await call("PUT", "/memory/settings", { headers: alice, json: { mode: "ask" }, expect: 200 });

    await call("DELETE", "/memory/notes/conformance-style", { headers: alice, expect: 200 });
    await call("DELETE", "/memory/notes/conformance-style", { headers: alice, expect: 404 });
  });

  step("memory: shared notes and proposals", async () => {
    const input = { description: "How the team names runs", type: "project", body: "Date first." };
    const shared = await call<{ note: Schema["SharedNote"] }>("POST", "/memory/shared", { headers: alice, json: { scope: "workspace", name: "conformance-shared", ...input }, expect: 200 });
    const id = shared.data.note.id;
    await call("POST", "/memory/shared", { headers: alice, json: { scope: "workspace", name: "Not A Name", ...input }, expect: 400 });
    await call("GET", `/memory/shared/${id}`, { headers: alice, expect: 200 });
    await call("GET", `/memory/shared/${crypto.randomUUID()}`, { headers: alice, expect: 404 });
    await call("PUT", `/memory/shared/${id}`, { headers: alice, json: { ...input, body: "Date first, then the tool.", version: 1 }, expect: 200 });
    await call("PUT", `/memory/shared/${id}`, { headers: alice, json: { ...input, version: 1 }, expect: 409 });
    await call("PUT", `/memory/shared/${id}/mode`, { headers: alice, json: { mode: "manual" }, expect: 200 });
    await call("PUT", `/memory/shared/${id}/mode`, { headers: alice, json: { mode: "off", everyone: true }, expect: 200 });
    await call("PUT", `/memory/shared/${id}/mode`, { headers: alice, json: { mode: "loud" }, expect: 400 });

    // Bob views the tech node: what he shares there is a proposal for its editors.
    const propose = async (name: string) =>
      (await call<{ proposal: Schema["SharedProposal"] }>("POST", "/memory/shared", { headers: bob, json: { scope: "node", nodeId: tech.id, name, ...input }, expect: 200 })).data.proposal.id;
    await call("POST", `/memory/shared/proposals/${await propose("conformance-accepted")}/accept`, { headers: alice, expect: 200 });
    await call("POST", `/memory/shared/proposals/${await propose("conformance-rejected")}/reject`, { headers: alice, expect: 200 });
    await call("POST", `/memory/shared/proposals/${await propose("conformance-withdrawn")}/withdraw`, { headers: bob, expect: 200 });
    await call("POST", `/memory/shared/proposals/${crypto.randomUUID()}/accept`, { headers: alice, expect: 400 });
  });

  step("memory: packs", async () => {
    const pack = `conformance-pack-${stamp}`;
    await call("POST", "/memory/packs", { headers: alice, json: { scope: "workspace", name: pack, description: "The suite's notes" }, expect: 200 });
    await call("POST", "/memory/packs", { headers: alice, json: { scope: "workspace", description: "No name" }, expect: 400 });
    // Publishing is for owners of the workspace, which the list says.
    await call("POST", "/memory/packs", { headers: bob, json: { scope: "workspace", name: `${pack}-bob`, description: "Not an owner" }, expect: 400 });
    for (const [headers, canPublish] of [[alice, true], [bob, false]] as const) {
      const packs = await call<{ canPublish: boolean }>("GET", "/memory/packs", { headers, expect: 200 });
      assert.equal(packs.data.canPublish, canPublish);
    }
    await call("GET", `/memory/packs?q=${pack}`, { headers: alice, expect: 200 });
    await call("GET", `/memory/packs/${pack}`, { headers: alice, expect: 200 });
    await call("GET", `/memory/packs/${pack}?version=one`, { headers: alice, expect: 400 });
    await call("GET", "/memory/packs/no-such-pack", { headers: alice, expect: 404 });
    await call("POST", `/memory/packs/${pack}/verify`, { headers: alice, json: { version: 1 }, expect: 200 });
    await call("POST", `/memory/packs/${pack}/verify`, { headers: alice, json: {}, expect: 400 });
    await call("POST", `/memory/packs/${pack}/yank`, { headers: alice, json: { version: 1, reason: "Checking" }, expect: 200 });
    await call("POST", `/memory/packs/${pack}/yank`, { headers: alice, json: { version: 1, yanked: false }, expect: 200 });
    const target = { scope: "node", nodeId: mod.id };
    const install = async () =>
      (await call<{ install: Schema["PackInstall"] }>("POST", `/memory/packs/${pack}/install`, { headers: alice, json: target, expect: 200 })).data.install.id;
    await call("DELETE", `/memory/installs/${await install()}`, { headers: alice, expect: 200 });
    await call("POST", `/memory/installs/${await install()}/fork`, { headers: alice, expect: 200 });
    await call("POST", `/memory/packs/${pack}/install`, { headers: bob, json: target, expect: 400 });
    const shared = await call<Schema["MemoryOverview"]>("GET", "/memory", { headers: alice, expect: 200 });
    const own = shared.data.shared.find((n) => n.name === "conformance-shared" && n.place.scope === "workspace")!;
    await call("DELETE", `/memory/shared/${own.id}`, { headers: alice, expect: 200 });
  });

  step("chats", async () => {
    const chatId = `conformance-chat-${stamp}`;
    await call("POST", `/chats/${chatId}/runs`, { headers: alice, json: { agentId: "default", runId: "r1", events: [{ type: "RUN_STARTED" }], messages: [{ id: "m1", role: "user", content: "hi" }], name: "Hi" }, expect: 201 });
    await call("POST", `/chats/${chatId}/runs`, { headers: alice, json: { agentId: "default", runId: "r2", parentRunId: "r1", events: [], messages: [] }, expect: 201 });
    await call("POST", `/chats/${chatId}/runs`, { headers: bob, json: { agentId: "default", runId: "r3", events: [], messages: [] }, expect: 403 });
    await call("POST", `/chats/${chatId}/runs`, { headers: alice, json: { agentId: "default" }, expect: 400 });
    await call("GET", "/chats", { headers: alice, expect: 200 });
    await call("GET", "/chats?limit=1&archived", { headers: alice, expect: 200 });
    await call("GET", `/chats/${chatId}`, { headers: alice, expect: 200 });
    await call("GET", `/chats/${chatId}`, { headers: bob, expect: 404 });
    await call("GET", `/chats/${chatId}/runs`, { headers: alice, expect: 200 });
    await call("GET", `/chats/${chatId}/run-metadata`, { headers: alice, expect: 200 });
    await call("GET", `/chats/${chatId}/run-metadata`, { headers: bob, expect: 404 });
    const firstRuns = await call<{ runs: Schema["ChatRun"][]; nextCursor: string }>(
      "GET", `/chats/${chatId}/runs?limit=1`, { headers: alice, expect: 200 },
    );
    assert.deepEqual(firstRuns.data.runs.map((run) => run.runId), ["r1"]);
    const lastRuns = await call<{ runs: Schema["ChatRun"][]; nextCursor: null }>(
      "GET", `/chats/${chatId}/runs?limit=1&cursor=${encodeURIComponent(firstRuns.data.nextCursor)}`,
      { headers: alice, expect: 200 },
    );
    assert.deepEqual(lastRuns.data.runs.map((run) => run.runId), ["r2"]);
    assert.equal(lastRuns.data.nextCursor, null);
    await call("GET", `/chats/${chatId}/runs?limit=1`, { headers: bob, expect: 404 });
    await call("GET", `/chats/${chatId}/runs?limit=1&cursor=invalid`, { headers: alice, expect: 400 });
    await call("PATCH", `/chats/${chatId}`, { headers: alice, json: { name: "Renamed", archived: true }, expect: 200 });

    // A shared, read-only copy.
    const talk = [
      { id: "m1", role: "user", content: "What is the etch rate?" },
      { id: "m2", role: "assistant", content: "", toolCalls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: "{}" } }] },
      { id: "m3", role: "tool", toolCallId: "c1", content: "tool result" },
      { id: "m4", role: "assistant", content: "8% per minute." },
    ];
    await call("POST", `/chats/${chatId}/runs`, { headers: alice, json: { agentId: "default", runId: "r3", events: [], messages: talk }, expect: 201 });
    type Share = { share: Schema["ChatShare"] | null; preview: Schema["ChatSharePreview"] };
    const { preview, share: none } = (await call<Share>("GET", `/chats/${chatId}/share`, { headers: alice, expect: 200 })).data;
    assert.equal(none, null);
    assert.deepEqual(preview.messages, [
      { role: "user", text: "What is the etch rate?", attachments: 0 },
      { role: "assistant", text: "8% per minute.", steps: ["read_file"] },
    ]);
    const users = (await call<{ users: { id: string; name: string | null }[] }>("GET", "/access/users", { headers: alice, expect: 200 })).data.users;
    const bobId = users.find((u) => u.name === "bob")!.id;
    const asked = { replaces: null, version: preview.version, users: [bobId], groups: [] };
    await call("GET", `/chats/${chatId}/share`, { headers: bob, expect: 404 });
    await call("PUT", `/chats/${chatId}/share`, { headers: alice, json: { ...asked, users: [] }, expect: 400 });
    await call("PUT", `/chats/${chatId}/share`, { headers: alice, json: { ...asked, version: "another" }, expect: 409 });
    const share = (await call<Schema["ChatShare"]>("PUT", `/chats/${chatId}/share`, { headers: alice, json: asked, expect: 200 })).data;
    await call("PUT", `/chats/${chatId}/share`, { headers: alice, json: asked, expect: 409 });
    const replaces = { id: share.id, revision: share.revision };
    await call("PUT", `/chats/${chatId}/share`, { headers: alice, json: { ...asked, replaces }, expect: 200 });
    await call("GET", `/chats/${chatId}/share`, { headers: alice, expect: 200 });
    const listed = (await call<{ chats: Schema["SharedChat"][] }>("GET", "/shared-chats?limit=5", { headers: bob, expect: 200 })).data;
    assert.ok(listed.chats.some((c) => c.id === share.id));
    await call("GET", "/shared-chats?cursor=nope", { headers: bob, expect: 400 });
    await call("GET", "/shared-chats", { headers: storageToken("conformance|alice"), expect: 403 });
    const opened = (await call<{ messages: Schema["SharedChatMessage"][] }>("GET", `/shared-chats/${share.id}`, { headers: bob, expect: 200 })).data;
    assert.deepEqual(opened.messages, preview.messages);
    // Bob's bell says so, and what was on screen is marked read.
    const bell = (await call<Schema["Notifications"]>("GET", "/notifications?limit=100", { headers: bob, expect: 200 })).data;
    const told = bell.notifications.find((n) => n.sharedChat?.id === share.id)!;
    assert.deepEqual([told.kind, told.events, told.read, told.proposal], ["chat_share", 1, false, null]);
    const seen = { items: [{ id: told.id, revision: told.revision }] };
    const marked = await call<Schema["UnreadNotifications"]>("POST", "/notifications/read", { headers: bob, json: seen, expect: 200 });
    assert.equal(marked.data.unread, bell.unread - 1);
    await call("POST", "/notifications/read", { headers: bob, json: { items: [{ id: "nope", revision: 1 }] }, expect: 400 });
    await call("GET", "/notifications?cursor=nope", { headers: bob, expect: 400 });
    for (const [method, path] of [["GET", "/notifications"], ["POST", "/notifications/read"]] as const) {
      const json = method === "POST" ? seen : undefined;
      await call(method, path, { headers: storageToken("conformance|bob"), json, expect: 403 });
      await call(method, path, { json, expect: 401 });
    }
    await call("GET", `/chats/${chatId}`, { headers: bob, expect: 404 });
    await call("DELETE", `/chats/${chatId}/share`, { headers: alice, expect: 200 });
    await call("DELETE", `/chats/${chatId}/share`, { headers: alice, expect: 404 });
    await call("GET", `/shared-chats/${share.id}`, { headers: bob, expect: 404 });
    await call("DELETE", `/chats/${chatId}`, { headers: alice, expect: 200 });
  });

  step("groups, members and the audit log", async () => {
    const group = (await call<Schema["Group"]>("POST", "/access/groups", { headers: alice, json: { parentId: null, name: `Team ${stamp}` }, expect: 201 })).data;
    await call("POST", "/access/groups", { headers: bob, json: { parentId: null, name: "Nope" }, expect: 403 });
    await call("GET", "/access/groups", { headers: alice, expect: 200 });
    await call("PATCH", `/access/groups/${group.id}`, { headers: alice, json: { name: "Team renamed" }, expect: 200 });
    await call("PUT", `/access/groups/${group.id}/members/${bobId}`, { headers: alice, expect: 200 });
    await call("DELETE", `/access/groups/${group.id}/members/${bobId}`, { headers: alice, expect: 200 });
    await call("GET", "/access/audit?limit=20&kind=grant", { headers: alice, expect: 200 });
    await call("DELETE", `/access/grants/${grant.id}`, { headers: alice, expect: 200 });
    await call("DELETE", `/access/groups/${group.id}`, { headers: alice, expect: 200 });
    await call("DELETE", "/access/groups/00000000-0000-0000-0000-000000000000", { headers: alice, expect: 404 });
  });

  step("sign-ins: kept, named by tokens, and ended by the user or an Owner", async () => {
    const bob = { sub: "conformance|bob", name: "bob", email: "bob@example.com" };
    /** What the app sends for Bob signed in as `sid`; without one, as it asks for a new sign-in. */
    const as = (sid?: string) => ({ "X-Knowledge-User": signIdentityToken({ ...bob, ...(sid ? { sid } : {}), exp: now() + 600 }, SECRET!) });
    const signIn = async () => (await call<{ id: string }>("POST", "/identity/sessions", { headers: as(), expect: 201 })).data.id;
    const [first, second, third] = [await signIn(), await signIn(), await signIn()];
    await call("POST", "/identity/sessions", { headers: as(), json: { refreshToken: 1 }, expect: 400 });

    const seen = await call<{ id: string }>("GET", "/identity/session", { headers: as(first), expect: 200 });
    assert.equal(seen.data.id, first);
    const out = await call<{ ended: number }>("DELETE", "/identity/session", { headers: as(first), expect: 200 });
    assert.equal(out.data.ended, 1);
    await call("GET", "/identity/session", { headers: as(first), expect: 401 });
    await call("GET", "/workspaces", { headers: as(first), expect: 401 });
    await call("GET", "/workspaces", { headers: as(second), expect: 200 });
    const all = await call<{ ended: number }>("DELETE", "/identity/session?all=true", { headers: as(second), expect: 200 });
    assert.equal(all.data.ended, 2);
    await call("GET", "/workspaces", { headers: as(third), expect: 401 });
    await call("POST", "/identity/sessions", { expect: 401 });
    await call("DELETE", "/identity/session", { headers: as(), expect: 401 });

    // An Owner ends a member's.
    const { data } = await call<{ workspaces: { id: string; slug: string }[] }>("GET", "/workspaces", { headers: alice, expect: 200 });
    const members = `/workspaces/${data.workspaces.find((w) => w.slug === "default")!.id}/members`;
    const { data: listed } = await call<{ members: { id: string; name: string | null }[] }>("GET", members, { headers: alice, expect: 200 });
    const bobId = listed.members.find((m) => m.name === "bob")!.id;
    const fourth = await signIn();
    await call("DELETE", `${members}/${bobId}/sessions`, { headers: as(fourth), expect: 403 });
    const ended = await call<{ ended: number }>("DELETE", `${members}/${bobId}/sessions`, { headers: alice, expect: 200 });
    assert.equal(ended.data.ended, 1);
    await call("GET", "/workspaces", { headers: as(fourth), expect: 401 });
    await call("DELETE", `${members}/00000000-0000-4000-8000-000000000000/sessions`, { headers: alice, expect: 404 });
  });

  step("server: health, identity key and follow-up suggestions", async () => {
    await call("GET", "/health", { expect: 200 });
    const key = await call<{ key: string }>("GET", "/identity/public-key", { expect: 200 });
    assert.ok(key.data.key, "a public key");
    // A remote backend trades its run's tokens for its MCP servers'.
    const remote = {
      ...storageToken("conformance|alice", "remote"),
      ...memoryToken("conformance|alice", `conformance-${stamp}`, "remote"),
    };
    const traded = await call<{ tokens: Record<string, Record<string, string>> }>("POST", "/identity/mcp-tokens", {
      headers: remote,
      json: { servers: { lab: ["identity", "storage", "memory"], papers: ["identity"] } },
      expect: 200,
    });
    assert.deepEqual(Object.keys(traded.data.tokens.lab).sort(), ["identity", "memory", "storage"]);
    assert.deepEqual(Object.keys(traded.data.tokens.papers), ["identity"]);
    await call("POST", "/identity/mcp-tokens", { headers: remote, json: { servers: { lab: ["root"] } }, expect: 400 });
    // Only a server with tokenExchange gets the login provider's token.
    const exchanged = await call<{ exchanged: Record<string, { outcome: string }> }>("POST", "/identity/mcp-tokens", {
      headers: remote,
      json: { servers: { lab: ["exchange"] } },
      expect: 200,
    });
    assert.deepEqual(exchanged.data.exchanged, { lab: { outcome: "NOT_CONFIGURED" } });
    await call("POST", "/identity/mcp-tokens", { headers: storageToken("conformance|alice"), json: { servers: { lab: ["identity"] } }, expect: 401 });
    await call("POST", "/identity/mcp-tokens", { json: { servers: {} }, expect: 401 });
    const input = { threadId: `conformance-${stamp}`, runId: "s1", messages: [], tools: [], context: [] };
    await call("POST", "/suggest", { json: input, expect: 401 });
    await call("POST", "/suggest", { headers: { ...alice, "Content-Type": "application/json" }, body: "{", expect: 400 });
    // No copilotkitSuggest tool in the request: RUN_STARTED, then RUN_ERROR, and no model call.
    const res = await call("POST", "/suggest", { headers: alice, json: input, expect: 200 });
    const events = sseData(res.text);
    for (const event of events) validates("AgUiEvent", event, "suggest event");
    assert.deepEqual(events.map((e) => (e as { type: string }).type), ["RUN_STARTED", "RUN_ERROR"]);
  });

  step("tools menu", async () => {
    await call("GET", "/tools", { expect: 401 });
    await call("GET", "/tools", { headers: storageToken("conformance|alice"), expect: 401 });
    const menu = await call<{ tools: { server: string; callable: string[] }[] }>("GET", "/tools", { headers: alice, expect: 200 });
    await call("POST", "/tools/no-such-server/search", { headers: alice, json: { arguments: {} }, expect: 404 });
    // With the runner's MCP_SERVERS (scripts/test-conformance.mjs): a server in the menu that isn't up.
    if (menu.data.tools.some((t) => t.server === "conformance")) {
      await call("POST", "/tools/conformance/delete", { headers: alice, json: { arguments: {} }, expect: 403 });
      await call("POST", "/tools/conformance/search", { headers: alice, json: [], expect: 400 });
      const down = await call<{ error: string }>("POST", "/tools/conformance/search", { headers: alice, json: { arguments: {} }, expect: 502 });
      assert.equal(down.data.error, "Conformance isn't reachable right now");
    }
    // One with tokenExchange, for a user whose sign-in has no token to exchange.
    if (menu.data.tools.some((t) => t.server === "conformance-exchange")) {
      const refused = await call<Schema["ToolRefused"]>("POST", "/tools/conformance-exchange/search", { headers: alice, json: { arguments: {} }, expect: 401 });
      assert.equal(refused.data.outcome, "REAUTH_REQUIRED");
      const run = await call<Schema["McpTokensRefused"]>("POST", "/identity/mcp-tokens", {
        headers: storageToken("conformance|alice", "remote"),
        json: { servers: { "conformance-exchange": ["exchange"] } },
        expect: 200,
      });
      assert.deepEqual(run.data.exchanged, { "conformance-exchange": { outcome: "REAUTH_REQUIRED" } });
    }
  });

  const skill = `conformance-${stamp}`;
  const skillMd = (line: string) => `---\nname: ${skill}\ndescription: A skill for the conformance suite\n---\n\n${line}\n`;

  step("skills", async () => {
    await call("PUT", `/files/skills/${skill}/SKILL.md`, { headers: alice, body: skillMd("First version."), expect: 200 });
    await call("GET", "/skills", { expect: 401 });
    await call("GET", "/skills", { headers: storageToken("conformance|alice"), expect: 401 });
    const list = await call<Schema["SkillList"]>("GET", "/skills", { headers: alice, expect: 200 });
    assert.equal(list.data.skills.find((s) => s.name === skill)?.source, "workspace");
    const builtin = list.data.skills.find((s) => s.source === "builtin")!.name;
    await call("GET", `/skills?thread=conformance-${stamp}`, { headers: alice, expect: 200 });
    await call("PUT", `/skills/${skill}`, { headers: alice, json: { mode: "manual" }, expect: 200 });
    await call("PUT", `/skills/${skill}`, { headers: alice, json: { mode: "off", scope: "chat", thread: `conformance-${stamp}` }, expect: 200 });
    await call("PUT", `/skills/${skill}`, { headers: alice, json: { mode: null, scope: "workspace" }, expect: 200 });
    await call("PUT", `/skills/${skill}`, { headers: alice, json: { mode: "sometimes" }, expect: 400 });
    await call("PUT", `/skills/${builtin}`, { headers: bob, json: { mode: "off", scope: "workspace" }, expect: 403 });
    await call("PUT", "/skills/no-such-skill", { headers: alice, json: { mode: "off" }, expect: 404 });
    const zip = await call("GET", `/skills/${skill}/export`, { headers: alice, expect: 200 });
    assert.equal(zip.res.headers.get("content-type"), "application/zip");
    const bytes = new Uint8Array(await (await fetch(`${BASE}/skills/${skill}/export`, { headers: { ...alice, [WS_HEADER]: workspace } })).arrayBuffer());
    const asZip = { ...alice, "Content-Type": "application/zip" };
    await call("POST", "/skills/import", { headers: asZip, body: bytes, expect: 409 });
    await call("POST", "/skills/import?replace=1", { headers: asZip, body: bytes, expect: 201 });
    await call("POST", "/skills/import", { headers: asZip, body: new Uint8Array([1, 2, 3]), expect: 400 });

    // What an outside agent's run gets, with the run's storage token: modes as in that chat, files in base64.
    const thread = `conformance-run-${stamp}`;
    const runToken = storageToken("conformance|alice", "remote");
    await call("GET", "/plugins/run", { expect: 401 });
    await call("PUT", `/skills/${skill}`, { headers: alice, json: { mode: "manual", scope: "chat", thread }, expect: 200 });
    const run = await call<{ skills: Schema["RunSkill"][] }>(
      "GET", `/plugins/run?thread=${thread}`, { headers: runToken, expect: 200 },
    );
    const mine = run.data.skills.find((s) => s.name === skill)!;
    assert.equal(mine.mode, "manual");
    assert.equal(mine.source, "workspace");
    const md = mine.files.find((f) => f.path === "SKILL.md")!;
    assert.match(Buffer.from(md.content, "base64").toString("utf8"), /name: conformance-/);
    await call("PUT", `/skills/${skill}`, { headers: alice, json: { mode: "off", scope: "chat", thread }, expect: 200 });
    const off = await call<{ skills: Schema["RunSkill"][] }>("GET", `/plugins/run?thread=${thread}`, { headers: runToken, expect: 200 });
    assert.ok(!off.data.skills.some((s) => s.name === skill));
    const used = await call<{ source: string }>("POST", "/skills/used", {
      headers: storageToken("conformance|alice"),
      json: { thread, run: "r1", skill, trigger: "slash" },
      expect: 200,
    });
    assert.equal(used.data.source, "workspace");
    await call("POST", "/skills/used", { headers: alice, json: { thread, skill, trigger: "sometimes" }, expect: 400 });
    await call("POST", "/skills/used", { headers: alice, json: { thread, skill: "no-such-skill", trigger: "model" }, expect: 404 });
    // The token reads skills and notes uses, nothing else on those paths (PUT or DELETE
    // /skills/used is /skills/{name} for a skill named "used"; fetched directly, as the spec
    // matches that path to the literal route). /skills/run was removed in 0.6.0.
    for (const method of ["PUT", "DELETE"]) {
      for (const path of ["/skills/run", "/skills/used"]) {
        const res = await fetch(`${BASE}${path}`, {
          method,
          headers: { ...storageToken("conformance|alice"), "Content-Type": "application/json" },
          body: JSON.stringify({ mode: "off" }),
        });
        assert.equal(res.status, 401, `${method} ${path} with a storage token`);
      }
    }

    // Skill detail & per-chat draft trial (GET /skills/{name}/detail, PUT|DELETE /skills/{name}/try).
    await call("GET", `/skills/${skill}/detail`, { expect: 401 });
    await call("GET", `/skills/${skill}/detail`, { headers: storageToken("conformance|alice"), expect: 401 });
    await call("GET", "/skills/no-such-skill/detail", { headers: alice, expect: 404 });
    const detail = await call<Schema["SkillDetail"]>(
      "GET",
      `/skills/${skill}/detail?thread=${thread}`,
      { headers: alice, expect: 200 },
    );
    assert.equal(detail.data.name, skill);
    assert.equal(detail.data.skill?.source, "workspace");
    assert.ok(detail.data.files.some((f) => f.path === "SKILL.md" && !f.binary));
    assert.equal(detail.data.trial?.active, false);

    // Propose a brand-new draft skill and pin it for one chat thread.
    const draft = `conformance-draft-${stamp}`;
    const draftBody = `---\nname: ${draft}\ndescription: Draft skill.\n---\n\n# Draft\n\nSteps.\n`;
    const draftRes = await call<{ sha256: string }>("PUT", `/files/skills/${draft}/SKILL.md?propose`, {
      headers: alice,
      body: draftBody,
      expect: 201,
    });
    const draftFiles = [{ path: "SKILL.md", sha256: draftRes.data.sha256 }];
    const draftDetail = await call<Schema["SkillDetail"]>(
      "GET",
      `/skills/${draft}/detail?thread=${thread}`,
      { headers: alice, expect: 200 },
    );
    assert.equal(draftDetail.data.skill, null);
    assert.equal(draftDetail.data.trial?.active, false);

    await call("PUT", `/skills/${draft}/try`, { expect: 401 });
    await call("PUT", `/skills/${draft}/try`, {
      headers: storageToken("conformance|alice"),
      json: { thread, files: draftFiles },
      expect: 401,
    });
    await call("PUT", `/skills/${draft}/try`, { headers: alice, json: {}, expect: 400 });
    await call("PUT", `/skills/${draft}/try`, { headers: alice, json: { thread }, expect: 400 });
    await call("PUT", `/skills/${draft}/try`, {
      headers: alice,
      json: { thread, files: [{ path: "SKILL.md", sha256: "0".repeat(64) }] },
      expect: 409,
    });
    await call("PUT", `/skills/${draft}/try`, { headers: bob, json: { thread, files: draftFiles }, expect: 403 });
    await call("PUT", "/skills/no-such-skill/try", { headers: alice, json: { thread, files: draftFiles }, expect: 404 });
    const pinned = await call<Schema["SkillDetail"]>("PUT", `/skills/${draft}/try`, {
      headers: alice,
      json: { thread, files: draftFiles },
      expect: 200,
    });
    assert.equal(pinned.data.trial?.active, true);
    assert.equal(pinned.data.trial?.stale, false);

    const runWithDraft = await call<{ skills: Schema["RunSkill"][] }>(
      "GET",
      `/plugins/run?thread=${thread}`,
      { headers: runToken, expect: 200 },
    );
    const trialSkill = runWithDraft.data.skills.find((s) => s.name === draft)!;
    assert.equal(trialSkill.source, "draft");
    assert.equal(trialSkill.mode, "manual");

    const usedDraft = await call<{ source: string }>("POST", "/skills/used", {
      headers: storageToken("conformance|alice"),
      json: { thread, run: "r2", skill: draft, trigger: "slash" },
      expect: 200,
    });
    assert.equal(usedDraft.data.source, "draft");

    await call("DELETE", `/skills/${draft}/try`, { headers: alice, expect: 400 });
    await call("DELETE", `/skills/${draft}/try?thread=${thread}`, {
      headers: storageToken("conformance|alice"),
      expect: 401,
    });
    const cleared = await call<{ name: string; active: boolean }>(
      "DELETE",
      `/skills/${draft}/try?thread=${thread}`,
      { headers: alice, expect: 200 },
    );
    assert.equal(cleared.data.active, false);
  });

  step("plugins", async () => {
    await call("GET", "/plugins", { expect: 401 });
    await call("GET", "/plugins", { headers: storageToken("conformance|alice"), expect: 401 });
    const list = await call<Schema["PluginList"]>("GET", "/plugins", { headers: alice, expect: 200 });
    const byId = new Map(list.data.plugins.map((p) => [p.id, p]));
    // The built-in papers plugin joins the paper-search skill with the papers server.
    assert.deepEqual(byId.get("builtin:papers")?.skills, ["paper-search"]);
    assert.equal(byId.get("builtin:papers")?.servers[0]?.name, "papers");
    assert.ok(byId.get("workspace:skills")?.skills.includes(skill), "the workspace's skills/ is one plugin");
    const skills = await call<Schema["SkillList"]>("GET", "/skills", { headers: alice, expect: 200 });
    assert.equal(skills.data.skills.find((s) => s.name === skill)?.plugin, "workspace:skills");
    assert.equal(skills.data.skills.find((s) => s.name === "paper-search")?.plugin, "builtin:papers");

    // What a chat run gets: only with a chat run's storage token (via "remote").
    const thread = `conformance-plugins-${stamp}`;
    const run = await call<Schema["PluginRun"]>("GET", `/plugins/run?thread=${thread}`, {
      headers: storageToken("conformance|alice", "remote"),
      expect: 200,
    });
    assert.equal(run.data.skills.find((s) => s.name === skill)?.plugin, "workspace:skills");
    const server = run.data.servers.find((s) => s.name === "conformance")!;
    assert.deepEqual(
      [server.plugin, server.mode, server.access, server.label, server.config],
      ["deployment:conformance", "auto", ["identity"], "Conformance", { type: "http", url: "http://127.0.0.1:9/mcp" }],
    );
    await call("GET", "/plugins/run", { expect: 401 });
    await call("GET", "/plugins/run", { headers: alice, expect: 401 });
    await call("GET", "/plugins/run", { headers: storageToken("conformance|alice"), expect: 401 });

    // Modes: a chat's auto turns the server's chip on there; off for you takes it out of runs.
    const id = encodeURIComponent("deployment:conformance");
    const runServers = async (chat: string) =>
      (
        await call<Schema["PluginRun"]>("GET", `/plugins/run?thread=${chat}`, {
          headers: storageToken("conformance|alice", "remote"),
          expect: 200,
        })
      ).data.servers.filter((s) => s.name === "conformance");
    const inChat = await call<Schema["PluginInfo"]>("PUT", `/plugins/${id}`, {
      headers: alice,
      json: { mode: "auto", scope: "chat", thread },
      expect: 200,
    });
    assert.equal(inChat.data.chatMode, "auto");
    assert.equal((await runServers(thread))[0]?.chipOn, true);
    assert.equal((await runServers(`${thread}-other`))[0]?.chipOn, false);
    const off = await call<Schema["PluginInfo"]>("PUT", `/plugins/${id}`, { headers: alice, json: { mode: "off" }, expect: 200 });
    assert.deepEqual([off.data.userMode, off.data.servers[0]?.mode], ["off", "off"]);
    assert.deepEqual(await runServers(`${thread}-other`), []);
    await call("PUT", `/plugins/${id}`, { headers: alice, json: { mode: null }, expect: 200 });
    await call("PUT", `/plugins/${id}`, { headers: alice, json: { mode: "sometimes" }, expect: 400 });
    await call("PUT", `/plugins/${id}`, { headers: alice, json: { mode: "off", scope: "chat" }, expect: 400 });
    await call("PUT", `/plugins/${id}`, { headers: bob, json: { mode: "off", scope: "workspace" }, expect: 403 });
    await call("PUT", `/plugins/${encodeURIComponent("deployment:no-such-server")}`, { headers: alice, json: { mode: "off" }, expect: 404 });
    await call("PUT", `/plugins/${id}`, { json: { mode: "off" }, expect: 401 });

    // Export and import in Claude Code's layout. The workspace's skills/ exports as a plugin
    // named workspace-skills; imported, it is plugins/workspace-skills/ (its skill keeps to
    // skills/, which has it already).
    const asZip = { ...alice, "Content-Type": "application/zip" };
    const ownId = encodeURIComponent("workspace:skills");
    const exported = await call("GET", `/plugins/${ownId}/export`, { headers: alice, expect: 200 });
    assert.equal(exported.res.headers.get("content-type"), "application/zip");
    const bytes = new Uint8Array(await (await fetch(`${BASE}/plugins/${ownId}/export`, { headers: { ...alice, [WS_HEADER]: workspace } })).arrayBuffer());
    const imported = await call<{ plugin: string; commands: string[] }>("POST", "/skills/import", { headers: asZip, body: bytes, expect: 201 });
    assert.deepEqual([imported.data.plugin, imported.data.commands], ["workspace:workspace-skills", []]);
    await call("POST", "/skills/import", { headers: asZip, body: bytes, expect: 409 });
    const listed = await call<Schema["PluginList"]>("GET", "/plugins", { headers: alice, expect: 200 });
    assert.equal(listed.data.plugins.find((p) => p.id === "workspace:workspace-skills")?.source, "workspace");
    await call("GET", `/plugins/${encodeURIComponent("workspace:workspace-skills")}/export`, { headers: alice, expect: 200 });
    await call("GET", `/plugins/${id}/export`, { headers: alice, expect: 400 });
    await call("GET", `/plugins/${encodeURIComponent("workspace:no-such-plugin")}/export`, { headers: alice, expect: 404 });
    await call("GET", `/plugins/${ownId}/export`, { expect: 401 });
    const detail = await call<Schema["PluginDetail"]>("GET", `/plugins/${encodeURIComponent("workspace:workspace-skills")}/detail`, { headers: alice, expect: 200 });
    assert.equal(detail.data.manifestFormat, "claude-code");
    assert.equal(detail.data.folder, "plugins/workspace-skills/");
    assert.ok(detail.data.files.some((f) => f.path === ".claude-plugin/plugin.json"));
    await call("GET", `/plugins/${encodeURIComponent("workspace:workspace-skills")}/detail`, { headers: bob, expect: 404 });
    await call("GET", `/plugins/${encodeURIComponent("workspace:no-such-plugin")}/detail`, { headers: alice, expect: 404 });
    await call("GET", `/plugins/${encodeURIComponent("workspace:workspace-skills")}/detail`, { expect: 401 });
    // The later steps see the workspace as it was.
    for (const path of [`plugins/workspace-skills/skills/${skill}/SKILL.md`, "plugins/workspace-skills/.claude-plugin/plugin.json"]) {
      await call("DELETE", `/files/${path}`, { headers: alice, expect: 200 });
    }
    // Agent Plugins 1.0 layout (root plugin.json + mcp.json with streamable-http).
    const apKit = `${skill}-ap`;
    const asJson = { ...alice, "Content-Type": "application/json" };
    await call("PUT", `/files/plugins/${apKit}/plugin.json`, {
      headers: asJson,
      body: JSON.stringify({
        $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
        name: apKit,
        version: "1.0.0",
        description: "Agent Plugins 1.0 conformance test",
        extensions: { chatroom: { servers: { probe: { access: ["storage"] } } } },
      }),
      expect: 200,
    });
    await call("PUT", `/files/plugins/${apKit}/mcp.json`, {
      headers: asJson,
      body: JSON.stringify({
        $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
        mcpServers: { probe: { type: "streamable-http", url: "https://probe.example.com/mcp" } },
      }),
      expect: 200,
    });
    const apDetail = await call<Schema["PluginDetail"]>("GET", `/plugins/${encodeURIComponent(`workspace:${apKit}`)}/detail`, { headers: alice, expect: 200 });
    assert.equal(apDetail.data.manifestFormat, "agent-plugins");
    assert.equal(apDetail.data.plugin?.servers[0]?.url, "https://probe.example.com/mcp");
    for (const path of [`plugins/${apKit}/mcp.json`, `plugins/${apKit}/plugin.json`]) {
      await call("DELETE", `/files/${path}`, { headers: alice, expect: 200 });
    }
  });

  step("skill hub", async () => {
    await call("GET", "/hub", { headers: alice, expect: 200 });
    // Bob has no role at the workspace root, which every /hub route needs.
    await call("GET", "/hub", { headers: bob, expect: 403 });
    await call("POST", "/hub", { headers: alice, json: {}, expect: 400 });
    await call("POST", "/hub", { headers: bob, json: { skill }, expect: 403 });
    const v1 = await call<{ version: number }>("POST", "/hub", { headers: alice, json: { skill }, expect: 201 });
    await call("PUT", `/files/skills/${skill}/SKILL.md`, { headers: alice, body: skillMd("Second version."), expect: 200 });
    const v2 = await call<{ version: number }>("POST", "/hub", { headers: alice, json: { skill }, expect: 201 });
    assert.equal(v2.data.version, v1.data.version + 1);
    await call("GET", `/hub?q=${skill}`, { headers: alice, expect: 200 });
    await call("GET", `/hub/${skill}`, { headers: alice, expect: 200 });
    await call("GET", `/hub/${skill}?version=${v1.data.version}`, { headers: alice, expect: 200 });
    await call("GET", "/hub/no-such-skill", { headers: alice, expect: 404 });
    await call("GET", `/hub/${skill}/diff?from=${v1.data.version}&to=${v2.data.version}`, { headers: alice, expect: 200 });
    await call("GET", `/hub/${skill}/diff?from=${v1.data.version}`, { headers: alice, expect: 400 });

    // Reports: anyone who reads the workspace files one, hub admins (HUB_ADMINS) dismiss it.
    await call("POST", `/hub/${skill}/reports`, { headers: bob, json: { reason: "Just checking" }, expect: 403 });
    const report = await call<{ id: string }>("POST", `/hub/${skill}/reports`, { headers: alice, json: { reason: "Just checking", version: v2.data.version }, expect: 201 });
    await call("DELETE", `/hub/${skill}/reports?id=${report.data.id}`, { headers: bob, expect: 403 });
    await call("DELETE", `/hub/${skill}/reports?id=${report.data.id}`, { headers: alice, expect: 200 });
    await call("POST", `/hub/${skill}/verify`, { headers: bob, json: { version: v1.data.version }, expect: 403 });
    await call("POST", `/hub/${skill}/verify`, { headers: alice, json: { version: v1.data.version }, expect: 200 });
    await call("POST", `/hub/${skill}/yank`, { headers: alice, json: { version: v1.data.version, reason: "Old" }, expect: 200 });
    await call("POST", `/hub/${skill}/yank`, { headers: alice, json: {}, expect: 400 });

    // The workspace's own folder of that name is in the way of a fork; once it's gone, both work.
    await call("POST", `/hub/${skill}/fork`, { headers: alice, expect: 409 });
    await call("DELETE", `/skills/${skill}`, { headers: bob, expect: 403 });
    await call("DELETE", `/skills/${skill}`, { headers: alice, expect: 200 });
    await call("DELETE", `/skills/${skill}`, { headers: alice, expect: 404 });
    await call("PUT", `/hub/${skill}/install`, { headers: bob, json: {}, expect: 403 });
    await call("PUT", `/hub/${skill}/install`, { headers: alice, json: { version: v2.data.version }, expect: 200 });
    await call("DELETE", `/hub/${skill}/install`, { headers: alice, expect: 200 });
    await call("DELETE", `/hub/${skill}/install`, { headers: alice, expect: 404 });
    await call("POST", `/hub/${skill}/fork`, { headers: alice, expect: 201 });
    await call("DELETE", `/skills/${skill}`, { headers: alice, expect: 200 });

    // A plugin: published from the workspace's plugins/<name>/, installed whole, forked back there.
    const kit = `${skill}-kit`;
    const kitFiles = [".claude-plugin/plugin.json", `skills/${kit}-weigh/SKILL.md`, ".mcp.json"];
    const scaleUrl = "https://scale.example.com/mcp";
    const asJson = { ...alice, "Content-Type": "application/json" };
    await call("PUT", `/files/plugins/${kit}/${kitFiles[0]}`, { headers: asJson, body: JSON.stringify({ name: kit, description: "Conformance kit", chatroom: { servers: { scale: { access: ["storage"] } } } }), expect: 200 });
    await call("PUT", `/files/plugins/${kit}/${kitFiles[1]}`, { headers: alice, body: `---\nname: ${kit}-weigh\ndescription: Weigh it\n---\nWeigh.\n`, expect: 200 });
    await call("PUT", `/files/plugins/${kit}/${kitFiles[2]}`, { headers: asJson, body: JSON.stringify({ mcpServers: { scale: { type: "http", url: scaleUrl } } }), expect: 200 });
    await call("POST", "/hub", { headers: alice, json: { plugin: kit, skill }, expect: 400 });
    await call("POST", "/hub", { headers: alice, json: { plugin: "no-such-plugin" }, expect: 404 });
    const published = await call<{ version: number }>("POST", "/hub", { headers: alice, json: { plugin: kit }, expect: 201 });
    const listing = await call<Schema["HubList"]>("GET", `/hub?q=${kit}`, { headers: alice, expect: 200 });
    assert.deepEqual(
      listing.data.skills.filter((s) => s.name === kit).map((s) => [s.kind, s.skills]),
      [["plugin", [`${kit}-weigh`]]],
    );
    const kitDetail = await call<Schema["HubDetail"]>("GET", `/hub/${kit}`, { headers: alice, expect: 200 });
    assert.equal(kitDetail.data.page, `skills/${kit}-weigh/SKILL.md`);
    // Its server waits for a hub admin to approve it at its URL.
    assert.deepEqual(kitDetail.data.servers, [{ name: "scale", type: "http", url: scaleUrl, access: ["storage"], granted: null }]);
    const awaiting = await call<Schema["HubList"]>("GET", "/hub?awaiting=servers", { headers: alice, expect: 200 });
    assert.equal(awaiting.data.skills.find((s) => s.name === kit)?.serversAwaiting, 1);
    await call("GET", "/hub?awaiting=nothing", { headers: alice, expect: 400 });
    const approve = { server: "scale", url: scaleUrl, access: ["storage"] };
    await call("POST", `/hub/${kit}/servers`, { headers: bob, json: approve, expect: 403 });
    await call("POST", `/hub/${kit}/servers`, { headers: alice, json: { ...approve, access: ["memory"] }, expect: 400 });
    await call("POST", `/hub/${kit}/servers`, { headers: alice, json: { ...approve, url: "https://other.example.com/mcp" }, expect: 404 });
    const approved = await call<{ granted: string[] | null }>("POST", `/hub/${kit}/servers`, { headers: alice, json: approve, expect: 200 });
    assert.deepEqual(approved.data.granted, ["storage"]);
    for (const path of [...kitFiles].reverse()) await call("DELETE", `/files/plugins/${kit}/${path}`, { headers: alice, expect: 200 });
    await call("PUT", `/hub/${kit}/install`, { headers: alice, json: { version: published.data.version }, expect: 200 });
    const withKit = await call<Schema["PluginList"]>("GET", "/plugins", { headers: alice, expect: 200 });
    const installedKit = withKit.data.plugins.find((p) => p.id === `hub:${kit}`);
    assert.deepEqual(installedKit?.skills, [`${kit}-weigh`]);
    assert.deepEqual(installedKit?.servers.map((s) => [s.name, s.approval, s.url]), [["scale", "approved", scaleUrl]]);
    const revoked = await call<{ granted: string[] | null }>("POST", `/hub/${kit}/servers`, { headers: alice, json: { server: "scale", url: scaleUrl, approved: false }, expect: 200 });
    assert.equal(revoked.data.granted, null);
    const forked = await call<{ path: string }>("POST", `/hub/${kit}/fork`, { headers: alice, expect: 201 });
    assert.equal(forked.data.path, `plugins/${kit}/.claude-plugin/plugin.json`);
    for (const path of [...kitFiles].reverse()) await call("DELETE", `/files/plugins/${kit}/${path}`, { headers: alice, expect: 200 });
  });

  step("pipelines", async () => {
    // Every operation once; the access rules are in workspaces.test.ts.
    const made = await call<{ pipeline: Schema["Pipeline"]; key: Schema["NewPipelineKey"] }>("POST", "/pipelines", {
      headers: alice,
      json: { name: "Nightly import", places: [{ node: tech.id }], operations: ["read", "runs"], expiresInDays: 30 },
      expect: 201,
    });
    const { pipeline, key } = made.data;
    await call("POST", "/pipelines", { headers: alice, json: { name: "No operations", places: null, operations: [] }, expect: 400 });
    await call("GET", "/pipelines", { headers: alice, expect: 200 });
    await call("GET", "/pipelines?all", { headers: bob, expect: 403 });
    await call("GET", `/pipelines/${pipeline.id}`, { headers: alice, expect: 200 });
    await call("GET", `/pipelines/${pipeline.id}`, { headers: bob, expect: 404 });
    await call("PATCH", `/pipelines/${pipeline.id}`, { headers: alice, json: { name: "Nightly sweep" }, expect: 200 });
    await call("PATCH", `/pipelines/${pipeline.id}`, { headers: alice, json: { colour: "red" }, expect: 400 });
    const second = await call<{ key: Schema["NewPipelineKey"] }>("POST", `/pipelines/${pipeline.id}/keys`, { headers: alice, json: { expiresInDays: 7 }, expect: 201 });
    await call("POST", `/pipelines/${pipeline.id}/keys`, { headers: alice, json: {}, expect: 409 });

    // The key, as the web app forwards it: a Run it starts says what it ran as.
    const asPipeline = { "X-Knowledge-Pipeline": key.secret };
    await call("GET", `/files?node=${tech.id}`, { headers: asPipeline, expect: 200 });
    const ran = await call<Schema["Experiment"]>("POST", "/experiments", { headers: asPipeline, json: { nodeId: tech.id, title: "Pipeline sweep" }, expect: 201 });
    const run = await call<Schema["Run"]>("POST", `/experiments/${ran.data.id}/runs`, { headers: asPipeline, json: {}, expect: 201 });
    assert.equal(run.data.provenance.execution?.ranAs.kind, "pipeline");
    await call("POST", `/runs/${run.data.id}/finish`, { headers: alice, json: { results: { rate: 1 } }, expect: 200 });
    await call("PUT", `/files/notes/a.md?node=${tech.id}`, { headers: asPipeline, body: "x", expect: 403 });

    await call("DELETE", `/pipelines/${pipeline.id}/keys/${key.id}`, { headers: alice, expect: 200 });
    await call("DELETE", `/pipelines/${pipeline.id}/keys/${key.id}`, { headers: alice, expect: 404 });
    await call("GET", `/files?node=${tech.id}`, { headers: asPipeline, expect: 401 });
    await call("POST", `/pipelines/${pipeline.id}/owner`, { headers: alice, json: { userId: bobId }, expect: 200 });
    await call("POST", `/pipelines/${pipeline.id}/owner`, { headers: alice, json: {}, expect: 400 });
    await call("DELETE", `/pipelines/${pipeline.id}`, { headers: alice, expect: 200 });
    await call("DELETE", `/pipelines/${pipeline.id}`, { headers: alice, expect: 409 });
    await call("GET", `/files?node=${tech.id}`, { headers: { "X-Knowledge-Pipeline": second.data.key.secret }, expect: 401 });
  });

  step("deletes", async () => {
    await call("DELETE", `/experiments/${exp.id}`, { headers: alice, expect: 200 });
    // A delete is undoable: the maintainer finds it in the deleted list and restores it.
    const gone = (await call<{ experiments: Schema["Experiment"][] }>("GET", "/experiments?deleted=1", { headers: alice, expect: 200 })).data.experiments;
    assert.equal(gone.find((e) => e.id === exp.id)?.restorable, true);
    await call("GET", "/experiments?deleted=1&node=root", { headers: alice, expect: 400 });
    await call("GET", "/experiments?deleted=1", { headers: storageToken("conformance|alice"), expect: 403 });
    await call("POST", `/experiments/${exp.id}/restore`, { headers: storageToken("conformance|alice"), expect: 403 });
    await call<Schema["Experiment"]>("POST", `/experiments/${exp.id}/restore`, { headers: alice, expect: 200 });
    await call("POST", `/experiments/${exp.id}/restore`, { headers: alice, expect: 404 });
    // Deleted with its node, it can't come back on its own.
    await call("DELETE", `/nodes/${tech.id}`, { headers: alice, expect: 200 });
    await call("POST", `/experiments/${exp.id}/restore`, { headers: alice, expect: 409 });
  });

  test("every operation in the spec was called", () => {
    const operations = Object.values(spec.paths).flatMap((item) =>
      Object.entries(item).filter(([method]) => METHODS.includes(method)).map(([, op]) => op.operationId),
    );
    const untouched = operations.filter((id) => ![...covered].some((c) => c.startsWith(`${id} `)));
    assert.deepEqual(untouched, [], "add a call for each new operation in openapi/storage.yaml");
  });
});

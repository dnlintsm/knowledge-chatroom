import { localAgentUrl } from "./agent-target";
import { IDENTITY_HEADER, authSecret, identityHeader, type SessionUser } from "./auth";
import { experimentFromSearch } from "@/components/workspace/runs";
import { DEFAULT_SLUG, WORKSPACE_HEADER, type WorkspaceInfo } from "./workspace-request";

/**
 * Which workspace a page's `/w/<slug>` names (docs/specs/workspaces.md):
 * looked up once, on the server, among the user's own workspaces, which the
 * API server (services/api) lists at GET /workspaces.
 *
 * - found: the user belongs to it.
 * - missing: there is no such workspace, or it isn't the user's (the same
 *   answer for both, as the API server gives); with the user's own, which
 *   may be none, and whether they may create one.
 * - unavailable: the server has no workspaces (`none`: the e2e mock, or api-py
 *   without storage, answers 404), or can't be reached right now (`down`).
 *   Only `none` opens a page without a workspace (opensWithoutWorkspace).
 * - signedOut: the user's sign-in has ended (src/lib/login-sessions.ts).
 */
export type WorkspaceLookup =
  | { status: "found"; workspace: WorkspaceInfo }
  | { status: "missing"; mine: WorkspaceInfo[]; canCreate: boolean }
  | { status: "unavailable"; reason: "none" | "down" }
  | { status: "signedOut" };

const ROLES = new Set(["owner", "admin", "member"]);

function parseWorkspaces(body: unknown): WorkspaceInfo[] | null {
  const list = (body as { workspaces?: unknown } | null)?.workspaces;
  if (!Array.isArray(list)) return null;
  return list.flatMap((w) => {
    const { id, slug, name, role } = (w ?? {}) as Record<string, unknown>;
    return typeof id === "string" && typeof slug === "string" && typeof name === "string" && typeof role === "string" && ROLES.has(role)
      ? [{ id, slug, name, role: role as WorkspaceInfo["role"] }]
      : [];
  });
}

/**
 * The user's workspaces and whether they may create one (the server's
 * WORKSPACE_CREATORS), or why there are none to list. `user` is null without login.
 */
export async function listWorkspaces(
  user: SessionUser | null,
  base = localAgentUrl(),
): Promise<{ workspaces: WorkspaceInfo[]; canCreate: boolean } | { unavailable: "none" | "down" | "signedOut" }> {
  const headers = new Headers();
  if (user && authSecret()) headers.set(IDENTITY_HEADER, identityHeader(user));
  let res: Response;
  try {
    res = await fetch(`${base}/workspaces`, { headers, cache: "no-store", signal: AbortSignal.timeout(10_000) });
  } catch {
    return { unavailable: "down" };
  }
  if (res.status === 404 || res.status === 405) {
    await res.body?.cancel();
    return { unavailable: "none" };
  }
  // Not a wrong AUTH_SECRET: signing in again asks the API server too, and says so.
  if (res.status === 401 && user) {
    await res.body?.cancel();
    return { unavailable: "signedOut" };
  }
  const body: unknown = res.ok ? await res.json().catch(() => null) : null;
  if (!res.ok) await res.body?.cancel();
  const list = parseWorkspaces(body);
  if (!list) return { unavailable: "down" };
  // A server from before the setting says nothing: everyone may.
  return { workspaces: list, canCreate: (body as { canCreate?: unknown }).canCreate !== false };
}

/**
 * Whether `/w/<slug>` opens with no workspace id, its requests naming none:
 * only the default workspace's page, on a server with no workspaces at all.
 * A server that has them but didn't answer (`down`, e.g. while it restarts)
 * refuses a request that names none, so that page waits for it instead.
 */
export function opensWithoutWorkspace(found: WorkspaceLookup, slug: string): boolean {
  return found.status === "unavailable" && found.reason === "none" && slug.toLowerCase() === DEFAULT_SLUG;
}

/** The workspace `/w/<slug>` names for `user`. */
export async function findWorkspace(user: SessionUser | null, slug: string, base?: string): Promise<WorkspaceLookup> {
  const listed = await listWorkspaces(user, base);
  if ("unavailable" in listed) {
    return listed.unavailable === "signedOut"
      ? { status: "signedOut" }
      : { status: "unavailable", reason: listed.unavailable };
  }
  const wanted = slug.toLowerCase();
  const workspace = listed.workspaces.find((w) => w.slug === wanted);
  return workspace
    ? { status: "found", workspace }
    : { status: "missing", mine: listed.workspaces, canCreate: listed.canCreate };
}

/** Where `/` and other URLs without a workspace go: the default workspace, keeping the query. */
export function defaultWorkspacePath(search = ""): string {
  return workspacePathWith(DEFAULT_SLUG, search);
}

function workspacePathWith(slug: string, search: string): string {
  const query = search && !search.startsWith("?") ? `?${search}` : search;
  return `/w/${encodeURIComponent(slug)}${query === "?" ? "" : query}`;
}

/**
 * Whether `user` can open Experiment `id` in `workspace`: the API server
 * answers it only to someone who can see it there, and the same "not found"
 * for one that doesn't exist and one that isn't theirs.
 */
async function opensExperiment(user: SessionUser | null, workspace: WorkspaceInfo, id: string, base: string): Promise<boolean> {
  const headers = new Headers({ [WORKSPACE_HEADER]: workspace.id });
  if (user && authSecret()) headers.set(IDENTITY_HEADER, identityHeader(user));
  try {
    const res = await fetch(`${base}/experiments/${encodeURIComponent(id)}`, {
      headers,
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    });
    await res.body?.cancel();
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Where `/` goes for `user`, keeping the query: the default workspace when
 * they belong to it (and always while the server can't say, as before
 * workspaces), otherwise the first of theirs. With none, the default
 * workspace's page, which then offers to create one.
 *
 * A link that names an Experiment and no workspace (as the links written into
 * files do: a conclusion's, an imported folder's pointer) goes to the one of
 * the user's workspaces it opens in, when that isn't the one above. Where it
 * opens in none, it goes there anyway, and that page says it can't be opened.
 */
export async function homeWorkspacePath(user: SessionUser | null, search = "", base = localAgentUrl()): Promise<string> {
  const listed = await listWorkspaces(user, base);
  const mine = "unavailable" in listed ? [] : listed.workspaces;
  const home = mine.length === 0 ? null : (mine.find((w) => w.slug === DEFAULT_SLUG) ?? mine[0]);
  const linked = experimentFromSearch(search);
  if (home && linked && mine.length > 1) {
    const others = mine.filter((w) => w !== home);
    // Asked of all of them at once; the home workspace wins when it opens there.
    const opens = await Promise.all([home, ...others].map((w) => opensExperiment(user, w, linked, base)));
    const found = [home, ...others][opens.indexOf(true)];
    if (found) return workspacePathWith(found.slug, search);
  }
  return home ? workspacePathWith(home.slug, search) : defaultWorkspacePath(search);
}

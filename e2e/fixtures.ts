import { test as base, expect, type APIRequestContext, type Page } from "@playwright/test";

/**
 * The API calls the tests make themselves name a workspace, as the app's own
 * requests do (apps/web/src/lib/workspace-request.ts): the API server refuses
 * a request that names none. `request` here names the default workspace on
 * every call that doesn't name one already (its header or `?workspace=`).
 */

const WS_HEADER = "X-Knowledge-Workspace";
const METHODS = new Set(["get", "post", "put", "patch", "delete", "head", "fetch"]);

/**
 * The default workspace's id, as GET /api/workspaces lists it for whoever
 * `request` is; null where nobody serves that list (the mock agent) or they
 * aren't a member. Waits for storage to start.
 */
export async function homeWorkspace(request: APIRequestContext, slug = "default"): Promise<string | null> {
  let res = await request.get("/api/workspaces");
  for (let tries = 0; res.status() === 503 && tries < 120; tries++) {
    await new Promise((r) => setTimeout(r, 500));
    res = await request.get("/api/workspaces");
  }
  if (!res.ok()) return null;
  const { workspaces } = (await res.json()) as { workspaces: { id: string; slug: string }[] };
  return workspaces.find((w) => w.slug === slug)?.id ?? null;
}

/** `page.request` (with the page's session), naming the workspace the page is in: its `/w/<slug>`, else the default one. */
export async function pageRequest(page: Page): Promise<APIRequestContext> {
  const slug = /^\/w\/([^/?#]+)/.exec(new URL(page.url()).pathname)?.[1];
  return inWorkspace(page.request, await homeWorkspace(page.request, slug ? decodeURIComponent(slug) : "default"));
}

/** `request`, naming workspace `id` on each call that names none; unchanged for null. */
export function inWorkspace(request: APIRequestContext, id: string | null): APIRequestContext {
  if (!id) return request;
  return new Proxy(request, {
    get(target, prop, receiver) {
      const value: unknown = Reflect.get(target, prop, receiver);
      if (typeof prop !== "string" || !METHODS.has(prop) || typeof value !== "function") return value;
      return (url: string, options: { headers?: Record<string, string> } = {}) => {
        const named =
          /[?&]workspace=/.test(url) ||
          Object.keys(options.headers ?? {}).some((h) => h.toLowerCase() === WS_HEADER.toLowerCase());
        return value.call(target, url, named ? options : { ...options, headers: { [WS_HEADER]: id, ...options.headers } });
      };
    },
  });
}

export const test = base.extend({
  request: async ({ request }, use) => {
    await use(inWorkspace(request, await homeWorkspace(request)));
  },
});

export { expect };

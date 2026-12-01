import type { Page } from "@playwright/test";
import { test, expect } from "./fixtures";
import type { Role, ServerEvent, ServerFile } from "../apps/web/src/components/workspace/server-files";
import { showPlaces } from "./places";

/** Shows the Files view; clicking it while it is already shown would fold the sidebar away. */
async function showFiles(page: Page) {
  const files = page.getByRole("button", { name: "Files", exact: true });
  if ((await files.getAttribute("aria-pressed")) !== "true") await files.click();
}

const PATH = "notes/sync.md";
const otherNode = "other-node";

function gate() {
  let release!: () => void;
  const ready = new Promise<void>((resolve) => { release = resolve; });
  return { ready, release };
}

// Exercise the real provider/UI against controlled transport failures and delays.
// No database or timing-dependent external SSE connection is needed.
async function storage(page: Page) {
  const files = new Map<string, { info: ServerFile; content: string }>();
  let revision = 0;
  const put = (content: string, node = "", path = PATH) => {
    const info: ServerFile = {
      path, kind: "note", mime: "text/markdown", size: content.length,
      sha256: (++revision).toString(16).padStart(64, "0"), updatedAt: new Date().toISOString(), author: "user",
    };
    files.set(`${node}\n${path}`, { info, content });
    return info;
  };
  put("# Original");
  put("# Other place", otherNode);
  const writes: string[] = [];
  const transport = {
    beforeWrite: async (_content: string) => {},
    beforeRead: async () => {},
    failWrite: false,
    rootRole: "owner" as Role,
    listUnavailable: false,
    reads: 0,
  };
  await page.addInitScript(() => {
    class ControlledEvents {
      onmessage: ((event: MessageEvent) => void) | null = null;
      onerror: (() => void) | null = null;
      onopen: (() => void) | null = null;
      message = (event: Event) => this.onmessage?.(new MessageEvent("message", {
        data: JSON.stringify((event as CustomEvent).detail),
      }));
      reconnect = () => { this.onerror?.(); this.onopen?.(); };
      constructor() {
        window.addEventListener("test-storage-message", this.message);
        window.addEventListener("test-storage-reconnect", this.reconnect);
      }
      close() {
        window.removeEventListener("test-storage-message", this.message);
        window.removeEventListener("test-storage-reconnect", this.reconnect);
      }
    }
    Object.defineProperty(window, "EventSource", { value: ControlledEvents });
  });
  await page.route(/\/api\/(files|nodes|experiments|auth\/me)([/?]|$)/, async (route) => {
    const url = new URL(route.request().url());
    const node = url.searchParams.get("node") ?? "";
    if (url.pathname === "/api/auth/me") return route.fulfill({ json: { login: false, user: null } });
    if (url.pathname === "/api/experiments") return route.fulfill({ json: { experiments: [] } });
    if (url.pathname === "/api/nodes") return route.fulfill({ json: {
      types: [{ name: "tech", depth: 1 }], rootRole: transport.rootRole,
      nodes: [{ id: otherNode, parentId: null, type: "tech", depth: 1, name: "Other",
        fileCount: 1, updatedAt: new Date().toISOString(), role: "owner" }],
    } });
    if (url.pathname === "/api/files") {
      transport.reads++;
      if (transport.listUnavailable) return route.fulfill({ status: 503, json: { error: "Storage unavailable" } });
      return route.fulfill({ json: { files: [...files].filter(([key]) => key.startsWith(`${node}\n`)).map(([, file]) => file.info) } });
    }
    const path = decodeURIComponent(url.pathname.slice("/api/files/".length));
    if (route.request().method() === "PUT") {
      const content = route.request().postData() ?? "";
      writes.push(content);
      await transport.beforeWrite(content);
      if (transport.rootRole === "viewer") return route.fulfill({ status: 403, json: { error: "Permission revoked" } });
      if (transport.failWrite) return route.fulfill({ status: 500, json: { error: "Controlled write failure" } });
      return route.fulfill({ json: put(content, node, path) });
    }
    if (route.request().method() === "DELETE") {
      files.delete(`${node}\n${path}`);
      return route.fulfill({ status: 204 });
    }
    // Capture before delaying, so this response can really become stale.
    const file = files.get(`${node}\n${path}`);
    await transport.beforeRead();
    return route.fulfill({ status: file ? 200 : 404, body: file?.content ?? "", contentType: "text/markdown" });
  });
  await page.goto("/");
  await expect(page.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
  // A fresh browser starts in the Files view.
  await page.getByRole("treeitem", { name: /sync\.md/ }).click();
  await expect(page.getByTestId("file-preview")).toContainText("Original");
  await page.getByRole("button", { name: "edit", exact: true }).click();
  return { files, put, writes, transport };
}

async function event(page: Page, change: ServerEvent) {
  await page.evaluate((detail) => window.dispatchEvent(new CustomEvent("test-storage-message", { detail })), change);
}

test("overlapping saves remain ordered when leaving a place", async ({ page }) => {
  const backend = await storage(page);
  const first = gate();
  backend.transport.beforeWrite = async (content) => { if (content === "# First") await first.ready; };
  const firstResponse = page.waitForResponse((response) =>
    response.request().method() === "PUT" && response.request().postData() === "# First");
  try {
    await page.getByTestId("file-editor").fill("# First");
    await expect.poll(() => backend.writes).toEqual(["# First"]);
    await page.getByTestId("file-editor").fill("# Latest");
    await showPlaces(page);
    await page.getByTestId("knowledge-node").filter({ hasText: "Other" }).click();
    await expect(page.getByRole("navigation", { name: "Location" })).toContainText("Other");
    first.release();
    await (await firstResponse).finished();
    await expect.poll(() => backend.files.get(`\n${PATH}`)?.content).toBe("# Latest");
    expect(backend.files.get(`${otherNode}\n${PATH}`)?.content).toBe("# Other place");
  } finally { first.release(); }
});

test("failed writes retain local edits and recover on the next edit", async ({ page }) => {
  const backend = await storage(page);
  backend.transport.failWrite = true;
  await page.getByTestId("file-editor").fill("# Keep this edit");
  await expect(page.getByRole("status").filter({ hasText: "Not saved" })).toBeVisible();
  await expect(page.getByTestId("file-editor")).toHaveValue("# Keep this edit");
  expect(backend.files.get(`\n${PATH}`)?.content).toBe("# Original");
  backend.transport.failWrite = false;
  await page.getByTestId("file-editor").fill("# Recovered");
  await expect.poll(() => backend.files.get(`\n${PATH}`)?.content).toBe("# Recovered");
  await expect(page.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
});

test("a delayed remote update cannot overwrite an edit made while loading", async ({ page }) => {
  const backend = await storage(page);
  const read = gate();
  let loading = false;
  backend.transport.beforeRead = async () => { loading = true; await read.ready; };
  try {
    const info = backend.put("# Remote");
    await event(page, { op: "write", node: null, path: PATH, sha256: info.sha256, author: "user" });
    await expect.poll(() => loading).toBe(true);
    await page.getByTestId("file-editor").fill("# My newer edit");
    read.release();
    await expect.poll(() => backend.files.get(`\n${PATH}`)?.content).toBe("# My newer edit");
    await expect(page.getByTestId("file-editor")).toHaveValue("# My newer edit");
  } finally { read.release(); }
});

test("SSE reconnect catches up on a deletion missed while disconnected", async ({ page }) => {
  const backend = await storage(page);
  backend.files.delete(`\n${PATH}`);
  const before = backend.transport.reads;
  await page.evaluate(() => window.dispatchEvent(new Event("test-storage-reconnect")));
  await expect.poll(() => backend.transport.reads).toBeGreaterThan(before);
  await expect(page.getByRole("treeitem", { name: /sync\.md/ })).toHaveCount(0);
  await expect(page.getByRole("tab", { name: /sync\.md/ })).toHaveCount(0);
});

test("a remote response from the previous place cannot replace the current file", async ({ page }) => {
  const backend = await storage(page);
  const read = gate();
  let loading = false;
  backend.transport.beforeRead = async () => { loading = true; await read.ready; };
  const oldResponse = page.waitForResponse((response) =>
    response.url().endsWith(`/api/files/${PATH}`) && response.request().method() === "GET");
  try {
    const info = backend.put("# Old place remote update");
    await event(page, { op: "write", node: null, path: PATH, sha256: info.sha256 });
    await expect.poll(() => loading).toBe(true);
    backend.transport.beforeRead = async () => {};
    await showPlaces(page);
    await page.getByTestId("knowledge-node").filter({ hasText: "Other" }).click();
    await expect(page.getByRole("navigation", { name: "Location" })).toContainText("Other");
    await showFiles(page);
    await page.getByRole("treeitem", { name: /sync\.md/ }).click();
    read.release();
    await (await oldResponse).finished();
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    await expect(page.getByTestId("file-editor")).toHaveValue("# Other place");
  } finally { read.release(); }
});

test("a file still loading when you leave and come back loads on return", async ({ page }) => {
  const backend = await storage(page);
  const read = gate();
  let loading = false;
  try {
    const enterOther = async () => {
      await showPlaces(page);
      await page.getByTestId("knowledge-node").filter({ hasText: "Other" }).click();
      await expect(page.getByRole("navigation", { name: "Location" })).toContainText("Other");
    };
    await enterOther();
    backend.transport.beforeRead = async () => { loading = true; await read.ready; };
    await showFiles(page);
    await page.getByRole("treeitem", { name: /sync\.md/ }).click();
    await expect.poll(() => loading).toBe(true);
    await expect(page.getByTestId("file-loading")).toBeVisible();
    // Leave while it loads, then come back: the place lists its files anew.
    await page.getByRole("navigation", { name: "Location" }).getByRole("button", { name: "Workspace" }).click();
    await expect(page.getByRole("navigation", { name: "Location" })).not.toContainText("Other");
    await enterOther();
    read.release();
    await expect(page.getByTestId("file-editor")).toHaveValue("# Other place");
  } finally { read.release(); }
});

async function reconnect(page: Page) {
  const response = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/files");
  await page.evaluate(() => window.dispatchEvent(new Event("test-storage-reconnect")));
  await (await response).finished();
}

test("storage outage and reconnect preserve a failed draft until a new edit saves", async ({ page }) => {
  const backend = await storage(page);
  backend.transport.failWrite = true;
  await page.getByTestId("file-editor").fill("# My offline draft");
  await expect(page.getByRole("status").filter({ hasText: "Not saved" })).toBeVisible();
  backend.transport.listUnavailable = true;
  await reconnect(page);
  await expect(page.getByTestId("file-editor")).toHaveValue("# My offline draft");
  backend.transport.listUnavailable = false;
  backend.put("# Remote while offline");
  backend.put("# Reconnect marker", "", "notes/reconnected.md");
  await reconnect(page);
  // A new file appears only after the entire reconnect resync has committed.
  await expect(page.getByRole("treeitem", { name: /reconnected\.md/ })).toBeVisible();
  await expect(page.getByTestId("file-editor")).toHaveValue("# My offline draft");
  await expect(page.getByRole("status").filter({ hasText: "Not saved" })).toBeVisible();
  backend.transport.failWrite = false;
  await page.getByTestId("file-editor").fill("# Recovered draft");
  await expect.poll(() => backend.files.get(`\n${PATH}`)?.content).toBe("# Recovered draft");
  await expect(page.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
});

test("permission revoked during a save keeps the failed draft through reconnect", async ({ page }) => {
  const backend = await storage(page);
  const held = gate();
  backend.transport.beforeWrite = async () => held.ready;
  try {
    await page.getByTestId("file-editor").fill("# Draft before revocation");
    await expect.poll(() => backend.writes.length).toBe(1);
    backend.transport.rootRole = "viewer";
    await event(page, { op: "node", change: "rename", id: otherNode });
    await expect(page.getByTestId("file-editor")).toHaveAttribute("readonly", "");
    held.release();
    await expect(page.getByRole("status").filter({ hasText: "Not saved" })).toBeVisible();
    expect(backend.files.get(`\n${PATH}`)?.content).toBe("# Original");
    backend.put("# Updated by another editor");
    backend.put("# Reconnect marker", "", "notes/reconnected.md");
    await reconnect(page);
    await expect(page.getByRole("treeitem", { name: /reconnected\.md/ })).toBeVisible();
    await expect(page.getByTestId("file-editor")).toHaveValue("# Draft before revocation");
    backend.transport.rootRole = "owner";
    backend.transport.beforeWrite = async () => {};
    await event(page, { op: "node", change: "rename", id: otherNode });
    await expect(page.getByTestId("file-editor")).not.toHaveAttribute("readonly", "");
    await page.getByTestId("file-editor").fill("# Draft after access restored");
    await expect.poll(() => backend.files.get(`\n${PATH}`)?.content).toBe("# Draft after access restored");
    await expect(page.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
  } finally { held.release(); }
});

test("saving another file does not clear a failed file's error or draft", async ({ page }) => {
  const backend = await storage(page);
  backend.transport.failWrite = true;
  await page.getByTestId("file-editor").fill("# Unsaved first file");
  await expect(page.getByRole("status").filter({ hasText: "Not saved" })).toBeVisible();
  backend.transport.failWrite = false;
  const info = backend.put("# Second file", "", "notes/second.md");
  await event(page, { op: "write", node: null, path: info.path, sha256: info.sha256 });
  await page.getByRole("treeitem", { name: /second\.md/ }).click();
  await page.getByRole("button", { name: "edit", exact: true }).click();
  await page.getByTestId("file-editor").fill("# Saved second file");
  await expect.poll(() => backend.files.get("\nnotes/second.md")?.content).toBe("# Saved second file");
  await expect(page.getByRole("status").filter({ hasText: "Not saved" })).toBeVisible();
  await page.getByRole("tab", { name: /sync\.md/ }).click();
  await expect(page.getByTestId("file-editor")).toHaveValue("# Unsaved first file");
  await page.getByTestId("file-editor").fill("# Saved first file");
  await expect.poll(() => backend.files.get(`\n${PATH}`)?.content).toBe("# Saved first file");
  await expect(page.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
});

test("deleting a failed draft clears its error and allows the same path to sync again", async ({ page }) => {
  const backend = await storage(page);
  backend.transport.failWrite = true;
  await page.getByTestId("file-editor").fill("# Draft to discard");
  await expect(page.getByRole("status").filter({ hasText: "Not saved" })).toBeVisible();
  const row = page.getByRole("treeitem", { name: /sync\.md/ });
  await row.hover();
  page.once("dialog", (dialog) => void dialog.accept());
  await row.getByRole("button", { name: `Delete ${PATH}`, exact: true }).click();
  await expect.poll(() => backend.files.has(`\n${PATH}`)).toBe(false);
  await expect(row).toHaveCount(0);
  await expect(page.getByRole("tab", { name: /sync\.md/ })).toHaveCount(0);
  await expect(page.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
  const info = backend.put("# Recreated remotely");
  await event(page, { op: "write", node: null, path: PATH, sha256: info.sha256 });
  await row.click();
  await expect(page.getByTestId("file-editor")).toHaveValue("# Recreated remotely");
});

test("a signed-in workspace waits for storage instead of becoming a browser-only one", async ({ page }) => {
  // With storage down at page load, edits went to this browser and were never uploaded.
  let up = false;
  let asked = 0;
  const info: ServerFile = {
    path: PATH, kind: "note", mime: "text/markdown", size: 8,
    sha256: "1".padStart(64, "0"), updatedAt: new Date().toISOString(), author: "user",
  };
  await page.route(/\/api\/(files|nodes|experiments|proposals|auth\/me)([/?]|$)/, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/auth/me") {
      return route.fulfill({ json: { login: true, user: { sub: "kc|alice", name: "Alice" } } });
    }
    if (url.searchParams.has("watch")) return route.abort();
    if (url.pathname === "/api/experiments") return route.fulfill({ json: { experiments: [] } });
    if (url.pathname === "/api/proposals") return route.fulfill({ json: { proposals: [] } });
    if (url.pathname === "/api/nodes") return route.fulfill({ json: { types: [], rootRole: "owner", nodes: [] } });
    if (url.pathname === "/api/files") {
      asked++;
      return up ? route.fulfill({ json: { files: [info] } }) : route.fulfill({ status: 500, json: { error: "Storage failed" } });
    }
    return route.fulfill({ body: "# Stored", contentType: "text/markdown" });
  });
  await page.goto("/");
  const status = page.getByRole("status");
  await expect(status.filter({ hasText: "Storage unreachable" })).toBeVisible();
  // Not this browser's workspace: nothing can be typed into a copy that would never be uploaded.
  await expect(status.filter({ hasText: "This browser" })).toHaveCount(0);
  await expect(page.getByTestId("file-editor")).toHaveCount(0);
  const before = asked;
  await expect.poll(() => asked, { timeout: 15_000 }).toBeGreaterThan(before);
  await expect(status.filter({ hasText: "Storage unreachable" })).toBeVisible();

  up = true;
  await expect(status.filter({ hasText: "Saved" })).toBeVisible({ timeout: 15_000 });
  await showFiles(page);
  await page.getByRole("treeitem", { name: /sync\.md/ }).click();
  await expect(page.getByTestId("file-preview")).toContainText("Stored");
});

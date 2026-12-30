import { crc32 } from "node:zlib";
import type { Page } from "@playwright/test";
import { test, expect, pageRequest } from "./fixtures";
import { expectStoredNote } from "./storage-assertions";
import { showPlaces } from "./places";

/** Shows the Files view; clicking it while it is already shown would fold the sidebar away. */
async function showFiles(page: Page) {
  const files = page.getByRole("button", { name: "Files", exact: true });
  if ((await files.getAttribute("aria-pressed")) !== "true") await files.click();
}

/**
 * Server storage and the knowledge tree. Runs when the agent has storage
 * (pnpm test:e2e:storage); prerequisites are enforced by the config.
 * Screenshots continue the numbering of preview.spec.ts.
 */
const SCREENSHOT_DIR = "preview/screenshots";

async function shot(page: Page, name: string) {
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${SCREENSHOT_DIR}/${name}.png` });
}

const TECH = "Etch";
const MODULE = "Module 3";


// A local database keeps nodes between runs; start from a tree without them.
test.beforeEach(async ({ request }) => {
  // The agent's /health answers before storage finishes migrating (503 here).
  await expect.poll(async () => (await request.get("/api/nodes")).status(), { timeout: 60_000 }).toBe(200);
  const { nodes } = await (await request.get("/api/nodes")).json();
  for (const node of nodes.filter((n: { parentId: string | null; name: string }) => !n.parentId && n.name === TECH)) {
    await request.delete(`/api/nodes/${node.id}`);
  }
});

test("knowledge tree", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();

  await showPlaces(page);
  const tree = page.getByRole("tree", { name: "Knowledge tree" });
  await expect(tree).toBeVisible();
  const node = (name: string) => tree.getByTestId("knowledge-node").filter({ hasText: name });

  // A tech at the top level, then a module under it.
  await tree.getByRole("button", { name: /^New / }).click();
  await page.getByPlaceholder(/^New .* name$/).fill(TECH);
  await page.getByPlaceholder(/^New .* name$/).dispatchEvent("keydown", { key: "Enter", isComposing: true });
  await expect(page.getByPlaceholder(/^New .* name$/)).toBeFocused();
  await page.keyboard.press("Enter");
  await node(TECH).click();
  await expect(page.getByRole("navigation", { name: "Location" })).toContainText(TECH);

  await node(TECH).hover();
  await node(TECH).getByRole("button", { name: `Add module under ${TECH}` }).click();
  await page.getByPlaceholder(/^New .* name$/).fill(MODULE);
  await page.keyboard.press("Enter");
  await node(MODULE).click();
  const location = page.getByRole("navigation", { name: "Location" });
  await expect(location).toContainText(MODULE);
  await shot(page, "14-knowledge-tree");

  // A note written in the module is saved there, not at the workspace root.
  await showFiles(page);
  // The Files view says where you are; it opens the tree again.
  await expect(page.getByTestId("place-switcher")).toHaveAccessibleName(new RegExp(`^Place: .*${MODULE}$`));
  await shot(page, "14a-place-switcher");
  await page.getByRole("button", { name: "New file", exact: true }).click();
  await page.getByRole("textbox", { name: "New file path" }).press("Enter");
  await page.getByTestId("file-editor").fill(`# ${MODULE} notes\n\nRecipe changes for this module go here.`);
  await expectStoredNote(page, MODULE, `# ${MODULE} notes\n\nRecipe changes for this module go here.`);
  await expect(page.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
  await showPlaces(page);
  await expect(tree.getByRole("treeitem", { name: /untitled-1\.md/ })).toBeVisible();
  await shot(page, "15-knowledge-node-files");

  // Renaming a note you made moves it on the server, history and all.
  await tree.getByRole("treeitem", { name: /untitled-1\.md/ }).getByRole("button", { name: "Rename notes/untitled-1.md" }).click();
  await page.getByRole("textbox", { name: "New name for notes/untitled-1.md" }).fill("recipe.md");
  await page.keyboard.press("Enter");
  await expect(tree.getByRole("treeitem", { name: /recipe\.md/ })).toBeVisible();
  const api = await pageRequest(page);
  const { nodes } = await (await api.get("/api/nodes")).json();
  const moduleId = nodes.find((n: { name: string }) => n.name === MODULE).id;
  await expect.poll(async () => (await api.get(`/api/files/notes/recipe.md?node=${moduleId}`)).status()).toBe(200);
  expect((await api.get(`/api/files/notes/untitled-1.md?node=${moduleId}`)).status()).toBe(404);
  await shot(page, "15b-knowledge-file-rename");

  // Back at the root, the module's note is not listed.
  await location.getByRole("button", { name: "My workspace", exact: true }).click();
  await expect(location).not.toContainText(MODULE);
  await expect(tree.getByRole("treeitem", { name: /recipe\.md/ })).toHaveCount(0);
});

async function openProcess(page: Page) {
  await page.goto("/");
  await expect(page.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
  await showPlaces(page);
  const tree = page.getByRole("tree", { name: "Knowledge tree" });
  const node = (name: string) => tree.getByTestId("knowledge-node").filter({ hasText: name });
  const location = page.getByRole("navigation", { name: "Location" });

  // Etch › Module 3 › Endpoint › Main etch, the process the experiments run on.
  await tree.getByRole("button", { name: /^New / }).click();
  await page.getByPlaceholder(/^New .* name$/).fill(TECH);
  await page.keyboard.press("Enter");
  let parent = TECH;
  for (const [level, name] of [["module", MODULE], ["loop", "Endpoint"], ["process", "Main etch"]]) {
    await node(parent).hover();
    await node(parent).getByRole("button", { name: `Add ${level} under ${parent}` }).click();
    await page.getByPlaceholder(/^New .* name$/).fill(name);
    await page.keyboard.press("Enter");
    parent = name;
  }
  await node("Main etch").click();
  await expect(location).toContainText("Main etch");
  await showFiles(page);
  return { tree, node, location };
}

test("process similarity", async ({ page }) => {
  await openProcess(page);
  await page.getByTestId("actions").getByRole("button", { name: "Similarity", exact: true }).click();
  const search = page.getByRole("button", { name: "Find similar" });
  await page.getByRole("switch", { name: "Dimension A" }).click();
  await page.getByRole("switch", { name: "Dimension B" }).click();
  await expect(search).toBeDisabled();
  await page.getByRole("switch", { name: "Dimension C" }).click();
  const finished = page.waitForResponse(async response =>
    response.url().includes("/similarity?") && response.ok() && (await response.json()).status === "completed",
  );
  await search.click();
  await expect(page.getByText(/^Sample process/)).toHaveCount(10, { timeout: 20000 });
  await expect(page.getByRole("button", { name: "Refresh results" })).toBeVisible();
  await shot(page, "19a-process-similarity");

  // Keep the ranking and its original, workspace-formatted timestamp after a failed refresh.
  const updated = page.getByText(/^Updated /);
  const { updatedAt } = await (await finished).json();
  const original = await page.evaluate(iso => new Intl.DateTimeFormat("en", {
    dateStyle: "medium", timeStyle: "short",
  }).format(new Date(iso)), updatedAt);
  await expect(updated).toHaveText(`Updated ${original}`);
  await page.route("**/nodes/*/similarity?*", async route => {
    const response = await route.fetch({ method: "GET" });
    const cached = await response.json();
    await route.fulfill({ json: { ...cached, status: "failed" } });
  });
  await page.getByRole("button", { name: "Refresh results" }).click();
  await expect(page.getByText(/Refresh failed/)).toBeVisible();
  await expect(page.getByText(/^Sample process/)).toHaveCount(10);
  await expect(updated).toHaveText(`Updated ${original}`);
  await shot(page, "19b-process-similarity-refresh-failed");
});

test("experiments", async ({ page, request }) => {
  const { tree, node, location } = await openProcess(page);
  await page.getByRole("button", { name: "New file", exact: true }).click();
  await page.getByRole("textbox", { name: "New file path" }).press("Enter");
  await page.getByTestId("file-editor").fill("# Main etch recipe\n\nRF power: 300 W\nPressure: 30 mTorr");
  await expect(page.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();

  // Fork the process into an experiment; it opens on its details.
  const panel = page.getByTestId("experiment-panel");
  const startExperiment = async (title: string) => {
    // Clicking the open view's button would close the sidebar.
    await showPlaces(page);
    await node("Main etch").hover();
    await node("Main etch").getByRole("button", { name: "New experiment on Main etch" }).click();
    await page.getByPlaceholder("New experiment title").fill(title);
    await page.getByPlaceholder("New experiment title").dispatchEvent("keydown", { key: "Enter", isComposing: true });
    await expect(page.getByPlaceholder("New experiment title")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(location).toContainText(title);
    await expect(panel.getByLabel("Title")).toHaveValue(title);
  };
  const record = async (section: "Parameters" | "Results", name: string, value: string) => {
    const singular = section === "Parameters" ? "parameter" : "result";
    await panel.getByRole("button", { name: `Add ${singular}` }).click();
    await panel.getByLabel(`${singular} name`).last().fill(name);
    await panel.getByLabel(`${name} value`).fill(value);
  };
  const saved = (title: string, check: (e: { params: object; results: object; status: string }) => boolean) =>
    expect
      .poll(async () => {
        const { experiments } = await (await request.get("/api/experiments")).json();
        const e = experiments.find((x: { title: string }) => x.title === title);
        return Boolean(e && check(e));
      })
      .toBe(true);

  await startExperiment("Higher RF power");
  await expect(tree.getByTestId("experiment-node").filter({ hasText: "Higher RF power" })).toContainText("Draft");
  await panel.getByLabel("Hypothesis").fill("More RF power raises the etch rate without hurting uniformity.");
  await record("Parameters", "rf_power_W", "350");
  await record("Results", "etch_rate_nm_min", "412");
  await panel.getByLabel("Hypothesis").click(); // Leaving the rows saves them.
  await saved("Higher RF power", (e) => JSON.stringify(e.params) === '{"rf_power_W":350}');

  // Its files are a copy: editing the recipe here leaves the process alone.
  await tree.getByRole("treeitem", { name: /untitled-1\.md/ }).click();
  // The CopilotKit inspector button (and its popover) can sit over the editor
  // toolbar, so click through it.
  await page.getByRole("button", { name: "edit", exact: true }).dispatchEvent("click");
  await page.getByTestId("file-editor").fill("# Main etch recipe\n\nRF power: 350 W\nPressure: 30 mTorr");
  await expect(page.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();

  await page.getByRole("tab", { name: "Experiment" }).click();
  await panel.getByRole("button", { name: "Share" }).click();
  await expect(tree.getByTestId("experiment-node").filter({ hasText: "Higher RF power" })).toContainText("Shared");
  await page.mouse.move(900, 700);
  await shot(page, "18-experiment");

  // A second experiment on the same process; the two compare side by side.
  await startExperiment("Lower pressure");
  await record("Parameters", "pressure_mTorr", "20");
  await record("Results", "etch_rate_nm_min", "385");
  await panel.getByLabel("Hypothesis").click();
  await saved("Lower pressure", (e) => JSON.stringify(e.results) === '{"etch_rate_nm_min":385}');
  const compare = panel.getByRole("table", { name: "Experiments on Main etch" });
  await expect(compare).toContainText("Higher RF power");
  await expect(compare).toContainText("412");
  await compare.scrollIntoViewIfNeeded();
  await shot(page, "19-experiment-compare");

  // Back on the process, its recipe is unchanged.
  await location.getByRole("button", { name: "Main etch" }).click();
  await expect(location).not.toContainText("Lower pressure");
  await tree.getByRole("treeitem", { name: /untitled-1\.md/ }).click();
  // Still in edit mode from the experiment's copy of this path.
  await expect(page.getByTestId("file-editor")).toHaveValue(/RF power: 300 W/);
});

test("search", async ({ page, request }) => {
  // Etch › Module 3 › Endpoint › Over etch, with a note in the module and one in the process.
  const add = async (parentId: string | null, name: string) =>
    ((await (await request.post("/api/nodes", { data: { parentId, name } })).json()) as { id: string }).id;
  const tech = await add(null, TECH);
  const mod = await add(tech, MODULE);
  const proc = await add(await add(mod, "Endpoint"), "Over etch");
  const put = (path: string, node: string, body: string) =>
    request.put(`/api/files/${path}?node=${node}`, { data: body, headers: { "Content-Type": "text/markdown" } });
  await put("notes/endpoint.md", mod, "# Endpoint detection\n\nWatches the 387 nm CN emission line.");
  await put(
    "notes/chamber-log.md",
    proc,
    "# Chamber log\n\nThe 387 nm emission dropped after the wet clean.\n\nThe endpoint trace looked normal otherwise.",
  );

  await page.goto("/");
  await expect(page.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
  await page.getByRole("button", { name: "Search", exact: true }).click();
  // The box takes focus when the panel opens, and its 2px focus ring is drawn
  // outside it: the scrolling list must leave room above it, or the ring is
  // cut off at the header's edge.
  const searchbox = page.getByRole("searchbox", { name: "Search files" });
  await expect(searchbox).toBeFocused();
  const header = await page.getByTestId("side-panel").locator("header").boundingBox();
  const box = await searchbox.locator("xpath=..").boundingBox();
  if (!header || !box) throw new Error("search panel not laid out");
  expect(box.y - (header.y + header.height)).toBeGreaterThanOrEqual(2);
  await searchbox.fill("387 nm");
  const results = page.getByTestId("search-result");
  await expect(results).toHaveCount(2);
  // From the workspace root, the module's note is nearer.
  await expect(results.first()).toContainText("endpoint.md");
  await expect(results.last()).toContainText(`${TECH} › ${MODULE} › Endpoint › Over etch`);
  await expect(results.last().locator("mark").first()).toHaveText("387");
  await page.mouse.move(900, 700);
  await shot(page, "20-search");

  // A result opens where it lives.
  await results.filter({ hasText: "chamber-log.md" }).click();
  const location = page.getByRole("navigation", { name: "Location" });
  await expect(location).toContainText("Over etch");
  await expect(page.getByRole("tab", { name: /chamber-log\.md/ })).toBeVisible();

  // Searching only here and below leaves the module's note out.
  await page.getByRole("checkbox", { name: /Only in Over etch/ }).check();
  await expect(results).toHaveCount(1);
  await expect(results).toContainText("chamber-log.md");
});

test("proposed changes", async ({ page, request }) => {
  // Etch › Module 3 › Endpoint › Main etch, with a recipe, and an experiment that changed it.
  const add = async (parentId: string | null, name: string) =>
    ((await (await request.post("/api/nodes", { data: { parentId, name } })).json()) as { id: string }).id;
  const proc = await add(await add(await add(await add(null, TECH), MODULE), "Endpoint"), "Main etch");
  const md = { "Content-Type": "text/markdown" };
  await request.put(`/api/files/notes/recipe.md?node=${proc}`, {
    data: "# Main etch recipe\n\nRF power: 300 W\nPressure: 30 mTorr",
    headers: md,
  });
  const exp = (await (
    await request.post("/api/experiments", { data: { nodeId: proc, title: "Higher RF power" } })
  ).json()) as { id: string };
  await request.put(`/api/files/notes/recipe.md?experiment=${exp.id}`, {
    data: "# Main etch recipe\n\nRF power: 350 W\nPressure: 30 mTorr",
    headers: md,
  });

  // The experiment's author proposes its change to the process.
  await page.goto("/");
  await expect(page.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
  await showPlaces(page);
  const tree = page.getByRole("tree", { name: "Knowledge tree" });
  await tree.getByTestId("experiment-node").filter({ hasText: "Higher RF power" }).click();
  const promote = page.getByTestId("promote");
  await expect(promote).toContainText("notes/recipe.md");
  await promote.getByLabel("Why these changes").fill("350 W raised the etch rate to 412 nm/min");
  await promote.getByRole("button", { name: "Propose 1 file" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Proposed 1 file to Main etch" })).toBeVisible();

  // Someone else suggests a new file there too (as Claude does from a chat).
  await request.put(`/api/files/notes/purge.md?node=${proc}&propose&note=${encodeURIComponent("Add a purge step")}`, {
    data: "# Purge\n\nN2, 30 s before ignition",
    headers: md,
  });

  // On the process, both wait for review; nothing has changed yet.
  const location = page.getByRole("navigation", { name: "Location" });
  await location.getByRole("button", { name: "Main etch" }).click();
  await location.getByRole("button", { name: "2 to review" }).click();
  const review = page.getByTestId("review-panel");
  const recipe = review.getByRole("article", { name: "Proposed change to notes/recipe.md" });
  await expect(recipe).toContainText("350 W raised the etch rate");
  await expect(recipe).toContainText("Higher RF power");
  await expect(recipe.locator('[data-change="removed"]')).toContainText("RF power: 300 W");
  await expect(recipe.locator('[data-change="added"]')).toContainText("RF power: 350 W");
  const purge = review.getByRole("article", { name: "Proposed change to notes/purge.md" });
  await expect(purge).toContainText("New file");
  await page.mouse.move(900, 700);
  await shot(page, "21-review");

  // Accepting writes the change; rejecting leaves the file out.
  await recipe.getByRole("button", { name: "Accept" }).click();
  await expect(recipe).toHaveCount(0);
  await purge.getByRole("button", { name: "Reject" }).click();
  await expect(review).toContainText("Nothing waiting for review.");
  await expect(location.getByRole("button", { name: /to review/ })).toHaveCount(0);
  await tree.getByRole("treeitem", { name: /recipe\.md/ }).click();
  await expect(page.getByTestId("file-preview")).toContainText("RF power: 350 W");
  await expect(tree.getByRole("treeitem", { name: /purge\.md/ })).toHaveCount(0);
});

test("Skill Studio keeps the reviewed proposal intact across a language switch", async ({ page, request }) => {
  const name = `review-locale-${Date.now()}`;
  const path = `/api/files/skills/${name}/SKILL.md`;
  const data = `---\nname: ${name}\ndescription: Review a batch\n---\n\n# 量測 SOP\n\n## Steps\n\n1. Check lot {A}.\n`;
  const proposal = await request.put(`${path}?propose`, { data, headers: { "Content-Type": "text/markdown" } });
  expect(proposal.ok()).toBe(true);

  await page.goto("/");
  await page.getByRole("button", { name: "Plugins", exact: true }).click();
  const row = page.getByTestId("skill-pending-row").filter({ hasText: name });
  await expect(row).toContainText("1 file");
  await row.click();
  const studio = page.getByTestId("skill-studio");
  await expect(studio.getByRole("button", { name: "Approve and enable" })).toBeEnabled();
  await studio.getByRole("tab", { name: "Compare changes" }).click();
  await expect(studio.getByTestId("diff")).toContainText("1. Check lot {A}.");

  await page.getByTestId("settings-button").click();
  const settings = page.getByTestId("settings-dialog");
  await settings.getByRole("button", { name: "Appearance" }).click();
  await settings.getByRole("radio", { name: "Dark" }).click();
  await settings.getByRole("combobox", { name: "Language" }).selectOption("zh-TW");
  await expect(page.locator("html")).toHaveAttribute("lang", "zh-TW");
  await page.keyboard.press("Escape");
  await expect(row).toContainText("1 個檔案");
  await expect(studio.getByTestId("skill-approval-bar")).toContainText("1 個待簽核檔案變更");
  await expect(studio.getByTestId("diff")).toContainText("1. Check lot {A}.");
  await shot(page, "21-skill-review-zh-TW");

  // A refusal from the API keeps its original reason even in a translated Studio.
  const reason = "This proposal was revised after you opened it; look at it again before accepting";
  await page.route(
    "**/api/proposals/*/accept",
    (route) => route.fulfill({ status: 409, json: { error: reason } }),
    { times: 1 },
  );
  const approve = studio.getByRole("button", { name: "簽核啟用" });
  await approve.click();
  await expect(studio.getByTestId("skill-studio-notice")).toHaveText(reason);
  await expect(row).toBeVisible();
  await shot(page, "21-skill-refusal-zh-TW");

  await approve.click();
  await expect(studio.getByTestId("skill-studio-notice")).toHaveText(`已簽核啟用 /${name}。`);
  await expect(row).toHaveCount(0);
  expect(await (await request.get(path)).text()).toBe(data);
  await request.delete(path);
});

test("Skill Studio reports a failed refresh after a successful save", async ({ page, request }) => {
  const name = `refresh-sop-${Date.now()}`;
  const path = `/api/files/skills/${name}/SKILL.md`;
  await page.goto("/");
  await page.getByRole("button", { name: "Plugins", exact: true }).click();
  await page.getByRole("button", { name: "New skill" }).click();
  const studio = page.getByTestId("skill-studio");
  await studio.getByTestId("skill-start-blank").click();
  await studio.getByLabel("Skill name").fill(name);
  await studio.getByLabel("SOP title").fill("Saved before refresh");
  await page.route("**/api/files", (route) => route.fulfill({ status: 503 }));
  await studio.getByRole("button", { name: "Save and activate" }).click();
  await expect(studio.getByTestId("skill-studio-notice")).toHaveText(
    "Couldn't reach storage to refresh the files.",
  );
  const saved = await (await request.get(path)).text();
  expect(saved).toContain(`name: ${name}`);
  expect(saved).toContain("# Saved before refresh");
  await request.delete(path);
});

test("Skill Studio saves blank skills under their chosen names and keeps both listed", async ({
  page,
  request,
}) => {
  const stamp = Date.now();
  const first = `etch-check-${stamp}`;
  const second = `cd-check-${stamp}`;
  const firstPath = `/api/files/skills/${first}/SKILL.md`;
  const secondPath = `/api/files/skills/${second}/SKILL.md`;

  try {
    await page.goto("/");
    await page.getByRole("button", { name: "Plugins", exact: true }).click();

    for (const [name, title] of [
      [first, "Etch uniformity SOP"],
      [second, "CD metrology SOP"],
    ] as const) {
      await page.getByRole("button", { name: "New skill" }).click();
      const studio = page.getByTestId("skill-studio");
      await studio.getByTestId("skill-start-blank").click();
      await studio.getByLabel("Skill name").fill(name);
      await studio.getByLabel("SOP title").fill(title);
      await expect(studio.getByTestId("skill-sop-title-hint")).toHaveText(
        `Heading shown in the SOP. People run this skill as /${name}.`,
      );
      await studio.getByRole("button", { name: "Save and activate" }).click();
      await expect(studio.getByRole("heading", { name: `/${name}`, exact: true })).toBeVisible();
    }

    expect(await (await request.get(firstPath)).text()).toContain(`name: ${first}`);
    expect(await (await request.get(secondPath)).text()).toContain(`name: ${second}`);

    const skillsRes = await request.get("/api/skills");
    expect(skillsRes.ok()).toBe(true);
    const listed = ((await skillsRes.json()) as { skills: Array<{ name: string }> }).skills.map(
      (s) => s.name,
    );
    expect(listed).toContain(first);
    expect(listed).toContain(second);

    // Rename the second skill via Skill Studio's Rename dialog.
    const renamed = `cd-renamed-${stamp}`;
    const renamedPath = `/api/files/skills/${renamed}/SKILL.md`;
    try {
      const studio = page.getByTestId("skill-studio");
      await studio.getByTestId("skill-rename-button").click();
      const dialog = page.getByTestId("skill-rename-dialog");
      await expect(dialog).toContainText(`/${second} will stop working`);
      await dialog.getByTestId("skill-rename-input").fill(renamed);
      await dialog.getByTestId("skill-rename-confirm").click();
      await expect(studio.getByRole("heading", { name: `/${renamed}`, exact: true })).toBeVisible();
      expect((await request.get(secondPath)).status()).toBe(404);
      expect(await (await request.get(renamedPath)).text()).toContain(`name: ${renamed}`);
    } finally {
      await request.delete(renamedPath).catch(() => {});
    }
  } finally {
    await request.delete(firstPath).catch(() => {});
    await request.delete(secondPath).catch(() => {});
  }
});

test("Skill Studio renames an unapproved draft skill before approval", async ({ page, request }) => {
  const stamp = Date.now();
  const oldDraft = `ai-draft-${stamp}`;
  const newDraft = `team-draft-${stamp}`;
  const mdHeaders = { "Content-Type": "text/markdown" };

  try {
    expect(
      (
        await request.put(`/api/files/skills/${oldDraft}/SKILL.md?propose`, {
          headers: mdHeaders,
          data: `---\nname: ${oldDraft}\ndescription: Draft SOP\n---\n\n# Draft SOP\n`,
        })
      ).status(),
    ).toBe(201);
    expect(
      (
        await request.put(`/api/files/skills/${oldDraft}/reference/check.md?propose`, {
          headers: mdHeaders,
          data: "# Checklist\n",
        })
      ).status(),
    ).toBe(201);

    await page.goto("/");
    await page.getByRole("button", { name: "Plugins", exact: true }).click();
    await page.getByRole("button", { name: new RegExp(oldDraft) }).click();

    const studio = page.getByTestId("skill-studio");
    await expect(studio.getByRole("heading", { name: `/${oldDraft}`, exact: true })).toBeVisible();
    await studio.getByTestId("skill-rename-button").click();
    const dialog = page.getByTestId("skill-rename-dialog");
    await expect(dialog).toContainText(`withdraws the /${oldDraft} proposals`);
    await dialog.getByTestId("skill-rename-input").fill(newDraft);
    await dialog.getByTestId("skill-rename-confirm").click();

    await expect(studio.getByRole("heading", { name: `/${newDraft}`, exact: true })).toBeVisible();

    const proposalsRes = await request.get("/api/proposals?status=open");
    expect(proposalsRes.ok()).toBe(true);
    const open = ((await proposalsRes.json()) as { proposals: Array<{ id: string; path: string }> })
      .proposals;
    expect(open.filter((p) => p.path.startsWith(`skills/${oldDraft}/`))).toHaveLength(0);
    const moved = open.filter((p) => p.path.startsWith(`skills/${newDraft}/`));
    expect(moved.map((p) => p.path).sort()).toEqual([
      `skills/${newDraft}/SKILL.md`,
      `skills/${newDraft}/reference/check.md`,
    ]);
    const mainProp = moved.find((p) => p.path === `skills/${newDraft}/SKILL.md`)!;
    expect(await (await request.get(`/api/proposals/${mainProp.id}/content`)).text()).toContain(
      `name: ${newDraft}`,
    );
  } finally {
    const proposalsRes = await request.get("/api/proposals?status=open");
    if (proposalsRes.ok()) {
      const open = ((await proposalsRes.json()) as { proposals: Array<{ id: string; path: string }> })
        .proposals;
      for (const p of open) {
        if (p.path.startsWith(`skills/${oldDraft}/`) || p.path.startsWith(`skills/${newDraft}/`)) {
          await request.post(`/api/proposals/${p.id}/withdraw`).catch(() => {});
        }
      }
    }
  }
});

test("Plugin Studio resolves 412 conflicts, protects existing folders, and keeps in-flight edits", async ({
  page,
  request,
}) => {
  const stamp = Date.now();
  const kitName = `conflict-kit-${stamp}`;
  const ccName = `legacy-cc-${stamp}`;
  const kitManifestPath = `/api/files/plugins/${kitName}/plugin.json`;
  const kitSkillPath = `/api/files/plugins/${kitName}/skills/check-${stamp}/SKILL.md`;
  const ccManifestPath = `/api/files/plugins/${ccName}/.claude-plugin/plugin.json`;
  const ccRootPath = `/api/files/plugins/${ccName}/plugin.json`;
  const jsonHeaders = { "Content-Type": "application/json" };
  const mdHeaders = { "Content-Type": "text/markdown" };

  try {
    expect(
      (
        await request.put(kitManifestPath, {
          headers: jsonHeaders,
          data: JSON.stringify(
            {
              $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
              name: kitName,
              version: "1.0.0",
              description: "Initial kit",
            },
            null,
            2,
          ),
        })
      ).ok(),
    ).toBe(true);
    expect(
      (
        await request.put(kitSkillPath, {
          headers: mdHeaders,
          data: `---\nname: check-${stamp}\ndescription: Check step\n---\n\n# Check\n`,
        })
      ).ok(),
    ).toBe(true);
    expect(
      (
        await request.put(ccManifestPath, {
          headers: jsonHeaders,
          data: JSON.stringify(
            {
              $schema: "https://json.schemastore.org/claude-code-plugin-manifest.json",
              name: ccName,
              version: "1.0.0",
              description: "Original Claude Code plugin",
            },
            null,
            2,
          ),
        })
      ).ok(),
    ).toBe(true);

    await page.goto("/");
    await page.getByRole("button", { name: "Plugins", exact: true }).click();

    // 1. Creating a new plugin with an existing Claude Code plugin's folder name must be refused.
    await page.getByRole("button", { name: "New skill" }).click();
    await page.getByTestId("studio-start-plugin").click();
    const studio = page.getByTestId("plugin-studio");
    await studio.getByTestId("plugin-name-input").fill(ccName);
    await studio.getByTestId("plugin-description-input").fill("Takeover attempt");
    await studio.getByTestId("plugin-save-button").click();
    await expect(studio.getByTestId("plugin-studio-notice")).toContainText(`plugins/${ccName}/`);
    expect((await request.get(ccRootPath)).status()).toBe(404);
    expect(await (await request.get(ccManifestPath)).text()).toContain("Original Claude Code plugin");

    // 2. Concurrent edit across tab switches refuses with 412, keeps second writer's content,
    //    and lets the user rebase via "Keep mine" and save cleanly.
    const panel = page.getByTestId("skills-panel");
    await panel.locator(`[data-plugin="workspace:${kitName}"] button`, { hasText: kitName }).first().click();
    await page.getByTestId("inspector-open-plugin-studio").click();
    await expect(studio.getByTestId("plugin-version-input")).toHaveValue("1.0.0");
    await studio.getByTestId("plugin-version-input").fill("1.1.0");

    // Switch to another tab, then modify plugin.json on the server as a second writer.
    await page.locator(`[role="tab"][title="${kitName}"]`).click();
    expect(
      (
        await request.put(kitManifestPath, {
          headers: jsonHeaders,
          data: JSON.stringify(
            {
              $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
              name: kitName,
              version: "1.0.9",
              description: "Second writer edit",
            },
            null,
            2,
          ),
        })
      ).ok(),
    ).toBe(true);

    // Return to Plugin Studio tab and try to save: must hit 412 and leave "1.0.9" intact.
    await page.locator(`[role="tab"][title="${kitName} (Studio)"]`).click();
    await studio.getByTestId("plugin-save-button").click();
    await expect(studio.getByTestId("plugin-incoming-update")).toBeVisible();
    expect(await (await request.get(kitManifestPath)).text()).toContain('"1.0.9"');

    // Rebase onto latest SHA via "Keep mine" and save again: now succeeds with "1.1.0".
    await studio.getByTestId("plugin-conflict-keep-mine").click();
    await expect(studio.getByTestId("plugin-incoming-update")).toHaveCount(0);
    await studio.getByTestId("plugin-save-button").click();
    await expect(studio.getByTestId("plugin-save-button")).toHaveCount(0);
    expect(await (await request.get(kitManifestPath)).text()).toContain('"1.1.0"');

    // 3. Typing while a save PUT is in flight must not be wiped when the PUT completes.
    let releasePut!: () => void;
    const putHeld = new Promise<void>((resolve) => (releasePut = resolve));
    let putStarted!: () => void;
    const waitPutStarted = new Promise<void>((resolve) => (putStarted = resolve));
    let intercepted = false;
    await page.route(`**/api/files/plugins/${kitName}/plugin.json`, async (route) => {
      if (route.request().method() === "PUT" && !intercepted) {
        intercepted = true;
        putStarted();
        await putHeld;
      }
      await route.continue();
    });

    const descInput = studio.getByTestId("plugin-description-input");
    await descInput.fill("first");
    await studio.getByTestId("plugin-save-button").click();
    await waitPutStarted;
    await descInput.click();
    await descInput.pressSequentially(" and more");
    await expect(descInput).toHaveValue("first and more");
    releasePut();

    // After the first PUT finishes, the newer edit must still be in the field and Save enabled.
    await expect(studio.getByTestId("plugin-studio-notice")).toBeVisible();
    await expect(descInput).toHaveValue("first and more");
    await expect(studio.getByTestId("plugin-save-button")).toBeEnabled();

    await studio.getByTestId("plugin-save-button").click();
    await expect(studio.getByTestId("plugin-save-button")).toHaveCount(0);
    expect(await (await request.get(kitManifestPath)).text()).toContain("first and more");
  } finally {
    await request.delete(kitSkillPath);
    await request.delete(kitManifestPath);
    await request.delete(ccManifestPath);
    await request.delete(ccRootPath);
  }
});

test("skill hub", async ({ page, request }) => {
  const NAME = "standup-notes";
  const md = { "Content-Type": "text/markdown" };
  const skillMd = (step: string) =>
    `---\nname: ${NAME}\ndescription: Turn the team's notes into a standup update\n---\n\n# Standup notes\n\n${step}`;
  const clear = async () => {
    await request.delete(`/api/hub/${NAME}/install`);
    await request.delete(`/api/files/skills/${NAME}/SKILL.md`);
  };
  // Puts a version on the hub, as an owner does from their workspace.
  const publish = async (step: string) => {
    await request.put(`/api/files/skills/${NAME}/SKILL.md`, { data: skillMd(step), headers: md });
    expect((await request.post("/api/hub", { data: { skill: NAME } })).ok()).toBe(true);
    await request.delete(`/api/files/skills/${NAME}/SKILL.md`);
  };
  await clear();
  await publish("List yesterday, today and blockers.");

  await page.goto("/");
  await expect(page.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
  await page.getByRole("button", { name: "Plugins", exact: true }).click();
  const panel = page.getByTestId("skills-panel");

  // Browse the hub in the center editor tab and install a skill: it starts as Manual (/name only).
  await panel.getByTestId("hub-browse").click();
  const hub = page.getByTestId("hub-browser");
  const card = hub.getByTestId("hub-skill").filter({ hasText: NAME });
  await expect(card).toContainText("Turn the team's notes");
  await shot(page, "22-skill-hub");
  await card.getByRole("button", { name: NAME }).click();
  await expect(hub.getByTestId("hub-skill-md")).toContainText("List yesterday, today and blockers.");
  // The open version and publisher's Markdown survive a live language change.
  const settings = page.getByTestId("settings-dialog");
  await page.getByTestId("settings-button").click();
  await settings.getByRole("button", { name: "Appearance" }).click();
  await settings.getByRole("combobox", { name: "Language" }).selectOption("zh-TW");
  await page.keyboard.press("Escape");
  await expect(hub.getByRole("heading", { name: "瀏覽分享中心" })).toBeVisible();
  await expect(hub.getByTestId("hub-skill-md")).toContainText("List yesterday, today and blockers.");
  await page.getByTestId("settings-button").click();
  await settings.getByRole("button", { name: "外觀" }).click();
  await settings.getByRole("combobox", { name: "語言" }).selectOption("en");
  await page.keyboard.press("Escape");
  await expect(hub.getByRole("heading", { name: "Browse hub" })).toBeVisible();
  const hubBack = hub.getByRole("button", { name: "Back to your skills" });
  if (await hubBack.isVisible()) await hubBack.click();
  await card.getByTestId("hub-install").click();
  await expect(hub.getByTestId("skill-notice")).toContainText(`Installed ${NAME} v`);
  const row = panel.locator(`[data-skill="${NAME}"]`);
  await row.getByRole("button", { name: NAME }).click();
  const inspector = page.getByTestId("plugin-inspector");
  await expect(inspector).toContainText(/Hub v\d+/);
  await expect(inspector.locator(`[data-skill="${NAME}"]`).getByTestId("skill-user-mode").locator("option:checked")).toHaveText("Manual (default)");

  // A newer version shows as an update; installs stay pinned until then.
  await publish("List yesterday, today and blockers. Flag anything waiting on review.\nPost it to https://chat.example.com/standup.");
  await page.reload();
  await page.getByRole("button", { name: "Plugins", exact: true }).click();
  await expect(row.getByTestId("skill-note")).toBeVisible();
  await row.getByRole("button", { name: NAME }).click();
  await expect(inspector.getByTestId("skill-update")).toBeVisible();

  // Updating shows what changes first, with what the publish check flagged.
  await inspector.getByTestId("skill-update").click();
  const review = inspector.getByTestId("skill-update-review");
  await expect(review.getByTestId("hub-flags")).toContainText("chat.example.com");
  await expect(review.getByTestId("diff")).toContainText("Flag anything waiting on review");
  await shot(page, "23-skill-update");
  await review.getByTestId("skill-update-confirm").click();
  await expect(inspector.getByTestId("skill-update")).toHaveCount(0);

  // Hub admins (here the local user) verify versions; anyone can report a skill.
  await panel.getByTestId("hub-browse").click();
  await expect(hub).toBeVisible();
  if (await hubBack.isVisible()) await hubBack.click();
  await card.getByRole("button", { name: NAME }).click();
  const newest = hub.getByTestId("hub-version").first();
  await newest.getByTestId("hub-verify").click();
  await expect(newest.getByTestId("skill-verified")).toBeVisible();
  // Moving the install to another version from here shows the diff first, too.
  await hub.getByTestId("hub-version").last().getByTestId("hub-install-version").click();
  await expect(hub.getByTestId("skill-update-review")).toContainText("→ v1");
  await hub.getByTestId("skill-update-review").getByRole("button", { name: "Cancel" }).click();
  await expect(hub.getByTestId("skill-update-review")).toHaveCount(0);
  page.once("dialog", (dialog) => void dialog.accept("It posts our notes to an outside chat"));
  await hub.getByTestId("hub-report").click();
  await expect(hub.getByTestId("hub-reports")).toContainText("outside chat");
  await expect(hub.getByTestId("hub-flags")).toContainText("chat.example.com");
  await shot(page, "24-skill-trust");
  await hub.getByTestId("hub-reports").getByRole("button", { name: "Dismiss" }).click();
  await expect(hub.getByTestId("hub-reports")).toHaveCount(0);
  await row.getByRole("button", { name: NAME }).click();
  await expect(inspector.getByTestId("skill-verified")).toBeVisible();

  // Fork it into the workspace to change it there.
  await inspector.getByTestId("skill-fork").click();
  await expect(inspector.getByTestId("skill-notice")).toContainText(`Forked ${NAME} into skills/${NAME}/`);
  await row.getByRole("button", { name: NAME }).click();
  await expect(inspector).toContainText("Workspace");
  await expect(inspector.getByTestId("skill-publish")).toBeVisible();

  // Export and import again: the existing folder is replaced after asking.
  const zip = await (await request.get(`/api/skills/${NAME}/export`)).body();
  page.once("dialog", (dialog) => void dialog.accept());
  await panel.getByTestId("skill-import-file").setInputFiles({ name: `${NAME}.zip`, mimeType: "application/zip", buffer: zip });
  await expect(panel.getByTestId("skill-notice")).toContainText(`Imported ${NAME}`);

  // Delete the workspace skill: its whole folder goes, after asking.
  await shot(page, "26-skill-delete");
  page.once("dialog", (dialog) => void dialog.accept());
  await row.getByRole("button", { name: NAME }).click();
  await inspector.getByTestId("skill-delete").click();
  await expect(inspector.getByTestId("skill-notice")).toContainText(`Deleted ${NAME}.`);
  await expect(row).toHaveCount(0);
  expect((await request.get(`/api/files/skills/${NAME}/SKILL.md`)).status()).toBe(404);

  await clear();
});

test("plugins: the + chip is saved with the chat, and Off takes a server away", async ({ page, request }) => {
  const papers = `/api/plugins/${encodeURIComponent("builtin:papers")}`;
  const chipsKey = "knowledge-chatroom.chat.tool-chips.v1";
  for (const scope of ["user", "workspace"]) await request.put(papers, { data: { mode: null, scope } });
  const question = `Which papers cover chamber seasoning? ${Date.now()}`;
  const chip = page.locator('[data-tool-chip="papers"]');
  const reopen = async () => {
    await page.reload();
    await page.getByRole("button", { name: "Chat history" }).click();
    await page.getByTestId("chat-history").getByRole("option", { name: question }).click();
    await expect(page.getByText(question)).toBeVisible();
  };

  await page.goto("/");
  await expect(page.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
  // Turning the chip on saves it as the chat's mode for the papers plugin.
  await page.getByTestId("copilot-add-menu-button").click();
  await page.getByTestId("add-menu-plugins").click();
  const saved = page.waitForRequest((r) => r.method() === "PUT" && r.url().endsWith(papers));
  await page.getByRole("menuitemcheckbox", { name: "Search papers" }).click();
  const { thread, mode, scope } = (await saved).postDataJSON();
  expect([mode, scope]).toEqual(["auto", "chat"]);
  await expect(chip).toContainText("Papers");
  await page.getByTestId("copilot-chat-textarea").fill(question);
  await page.getByTestId("copilot-send-button").click();
  await expect(page.getByTestId("copilot-assistant-message").first()).toBeVisible({ timeout: 90_000 });
  // The chat is kept once its run ends.
  await expect(page.getByTestId("copilot-suggestion").first()).toBeVisible({ timeout: 90_000 });
  const chatMode = async () =>
    (await (await request.get(`/api/plugins?thread=${encodeURIComponent(thread)}`)).json()).plugins.find(
      (p: { id: string }) => p.id === "builtin:papers",
    ).chatMode;
  expect(await chatMode()).toBe("auto");
  expect(await page.evaluate((key) => localStorage.getItem(key), chipsKey)).not.toContain(thread);

  // A chip this browser kept for the chat before moves to the server when the chat opens.
  await request.put(papers, { data: { mode: null, scope: "chat", thread } });
  await page.evaluate(([key, id]) => localStorage.setItem(key, JSON.stringify({ [id]: ["papers"] })), [chipsKey, thread]);
  // While the server can't take it, the browser keeps it, and the chip still shows.
  await page.route(`**${papers}`, (route) => (route.request().method() === "PUT" ? route.abort() : route.continue()));
  const failed = page.waitForEvent("requestfailed", (r) => r.url().endsWith(papers));
  await reopen();
  await failed;
  await expect(chip).toBeVisible();
  expect(await page.evaluate((key) => localStorage.getItem(key), chipsKey)).toContain(thread);
  await page.unroute(`**${papers}`);
  await reopen();
  await expect(chip).toBeVisible();
  await expect.poll(chatMode).toBe("auto");
  // Forgotten here once the server has it.
  await expect.poll(() => page.evaluate((key) => localStorage.getItem(key) ?? "", chipsKey)).not.toContain(thread);
  // From the server alone, in a fresh page; a new chat starts without it.
  await reopen();
  await expect(chip).toBeVisible();
  await page.getByRole("button", { name: "Turn off Search papers" }).click();
  await expect(chip).toHaveCount(0);
  await expect.poll(chatMode).toBeNull();
  // Turned on again, but saved only after the user has moved to a new chat: the
  // reload that follows the save is this chat's, and doesn't show in the new one.
  let release: (() => Promise<void>) | undefined;
  await page.route(`**${papers}`, async (route) => {
    if (route.request().method() !== "PUT") return route.continue();
    release = () => route.continue();
  });
  await page.getByTestId("copilot-add-menu-button").click();
  await page.getByTestId("add-menu-plugins").click();
  await page.getByRole("menuitemcheckbox", { name: "Search papers" }).click();
  await expect.poll(() => release !== undefined).toBe(true);
  const newChatLoaded = page.waitForResponse(
    (r) => r.url().includes("/api/plugins?thread=") && !r.url().includes(encodeURIComponent(thread)),
  );
  await page.getByRole("button", { name: "New chat" }).click();
  await newChatLoaded;
  await expect(chip).toHaveCount(0);
  const lateLoad = page.waitForResponse((r) => r.url().includes(`/api/plugins?thread=${encodeURIComponent(thread)}`));
  await release!();
  await lateLoad;
  await page.waitForTimeout(500);
  await expect(chip).toHaveCount(0);
  await page.unroute(`**${papers}`);
  expect(await chatMode()).toBe("auto");

  // Off for you, via the 2-state switch in the Plugins panel: the server leaves the + menu.
  await page.getByRole("button", { name: "Plugins", exact: true }).click();
  const plugin = page.getByTestId("skills-panel").locator('[data-plugin="builtin:papers"]');
  await plugin.getByRole("button", { name: "papers" }).click();
  const inspector = page.getByTestId("plugin-inspector");
  await plugin.getByTestId("plugin-toggle").click();
  await expect(plugin.getByTestId("plugin-toggle")).toHaveAttribute("aria-checked", "false");
  await expect(inspector.getByTestId("plugin-server")).toHaveAttribute("data-mode", "off");
  await expect(inspector.getByTestId("plugin-server")).toContainText("off: not in the + menu");
  await expect(inspector.locator('[data-skill="paper-search"]').getByTestId("skill-user-mode").locator("option:checked")).toHaveText(
    "Off (default)",
  );
  await shot(page, "26b-plugin-modes");
  await page.getByTestId("copilot-add-menu-button").click();
  await page.getByTestId("add-menu-plugins").click();
  await expect(page.getByRole("menuitemcheckbox", { name: "Search papers" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await plugin.getByTestId("plugin-toggle").click();
  await expect(plugin.getByTestId("plugin-toggle")).toHaveAttribute("aria-checked", "true");
  await expect(inspector.getByTestId("plugin-server")).toHaveAttribute("data-mode", "auto");
});

/** A .zip of these files, stored (not compressed), as a person's own zip tool might make it. */
function storedZip(files: Record<string, string>): Buffer {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const path = Buffer.from(name);
    const data = Buffer.from(text);
    const crc = crc32(data);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(0x0800, 6); // UTF-8 names
    head.writeUInt32LE(crc, 14);
    head.writeUInt32LE(data.length, 18);
    head.writeUInt32LE(data.length, 22);
    head.writeUInt16LE(path.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(0x0800, 8);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(path.length, 28);
    entry.writeUInt32LE(offset, 42);
    local.push(head, path, data);
    central.push(entry, path);
    offset += head.length + path.length + data.length;
  }
  const size = central.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(size, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, ...central, end]);
}

test("settings: a plugin with only an MCP server has your mode too", async ({ page }) => {
  // A deployment's MCP server with no skills (MCP_SERVERS), and your choice for it as the API keeps it.
  let labMode: string | null = null;
  const lab = () => ({
    id: "deployment:lab", name: "lab", title: "lab", description: "The lab's instruments.", version: null,
    source: "deployment", skills: [],
    servers: [{ name: "lab", configured: true, label: "Lab tools", chip: null, mode: labMode ?? "auto", defaultMode: "auto" }],
    workspaceMode: null, userMode: labMode, chatMode: null,
  });
  await page.route("**/api/plugins**", async (route) => {
    const request = route.request();
    if (request.method() === "PUT" && request.url().includes(encodeURIComponent("deployment:lab"))) {
      labMode = (request.postDataJSON() as { mode: string | null }).mode;
      return route.fulfill({ json: lab() });
    }
    if (request.method() !== "GET") return route.continue();
    const listed = (await (await route.fetch()).json()) as { plugins: unknown[] };
    return route.fulfill({ json: { plugins: [...listed.plugins, lab()] } });
  });
  await page.goto("/");
  await expect(page.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
  await page.getByRole("button", { name: "Settings" }).click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await dialog.getByRole("navigation", { name: "Settings sections" }).getByRole("button", { name: "Skills and plugins" }).click();
  const inSettings = dialog.locator('[data-plugin="deployment:lab"]');
  await expect(inSettings.getByTestId("plugin-server")).toContainText("lab tools");
  await inSettings.getByTestId("settings-plugin-mode").selectOption("off");
  await expect(inSettings.getByTestId("plugin-server")).toHaveAttribute("data-mode", "off");
  await expect.poll(() => labMode).toBe("off");
  await page.keyboard.press("Escape");

  // The Plugins panel shows the same choice.
  await page.getByRole("button", { name: "Plugins", exact: true }).click();
  const inPanel = page.getByTestId("skills-panel").locator('[data-plugin="deployment:lab"]');
  await expect(inPanel.getByTestId("plugin-toggle")).toHaveAttribute("aria-checked", "false");
  await inPanel.getByRole("button", { name: "lab" }).click();
  await expect(page.getByTestId("plugin-inspector").getByTestId("plugin-server")).toHaveAttribute("data-mode", "off");
});

test("plugins: a Claude Code plugin imports, exports, and goes on the hub", async ({ page, request }) => {
  const NAME = `tidy-${Date.now().toString(36)}`;
  const SCALE_URL = "https://scale.example.com/mcp";
  const COMMAND = `sweep-${NAME}`;
  const zip = storedZip({
    [`${NAME}/.claude-plugin/plugin.json`]: JSON.stringify({
      name: NAME,
      description: "Keep the lab notes tidy",
      version: "1.0.0",
      chatroom: { servers: { scale: { access: ["storage"] } } },
    }),
    [`${NAME}/.mcp.json`]: JSON.stringify({ mcpServers: { scale: { type: "http", url: SCALE_URL } } }),
    [`${NAME}/skills/${NAME}/SKILL.md`]: `---\nname: ${NAME}\ndescription: Tidy a note's headings and lists\n---\n\nTidy it.\n`,
    [`${NAME}/commands/${COMMAND}.md`]: "---\ndescription: Sweep the notes for loose ends\n---\nSweep $ARGUMENTS.\n",
    [`${NAME}/README.md`]: "# Tidy\n",
  });

  await page.goto("/");
  await expect(page.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
  await page.getByRole("button", { name: "Plugins", exact: true }).click();
  const panel = page.getByTestId("skills-panel");
  await panel.getByTestId("skill-import-file").setInputFiles({ name: `${NAME}.zip`, mimeType: "application/zip", buffer: zip });
  await expect(panel.getByTestId("skill-notice")).toHaveText(
    `Imported the plugin ${NAME} into plugins/${NAME}/. Its commands are skills you start yourself: /${COMMAND}.`,
  );
  // The plugin card in the sidebar opens its Inspector with bundled skills and declared MCP server.
  const plugin = panel.locator(`[data-plugin="workspace:${NAME}"]`);
  await expect(plugin).toContainText("Keep the lab notes tidy");
  await plugin.getByRole("button", { name: NAME }).click();
  const inspector = page.getByTestId("plugin-inspector");
  await expect(inspector.locator(`[data-skill="${NAME}"]`)).toBeVisible();
  await expect(inspector.locator(`[data-skill="${COMMAND}"]`)).toContainText("Sweep the notes for loose ends");
  // Its own MCP server is listed, and runs only once on the hub and approved.
  await expect(inspector.getByTestId("plugin-server")).toHaveAttribute("data-approval", "workspace");
  await expect(inspector.getByTestId("plugin-server")).toContainText("once this plugin is on the hub");
  await shot(page, "26c-plugin-import");
  // The command is in the "/" menu like any skill.
  await page.getByTestId("copilot-chat-textarea").fill(`/${COMMAND.slice(0, 8)}`);
  await expect(page.getByRole("option", { name: new RegExp(COMMAND) })).toBeVisible();
  await page.getByTestId("copilot-chat-textarea").fill("");

  // Export: the folder as it is, in Claude Code's layout.
  const href = await inspector.getByTestId("plugin-export").getAttribute("href");
  const exported = await request.get(href!);
  expect(exported.status()).toBe(200);
  expect(exported.headers()["content-disposition"]).toBe(`attachment; filename="${NAME}.zip"`);
  const names = exported.body().then((b) => b.toString("latin1"));
  for (const path of [".claude-plugin/plugin.json", `skills/${COMMAND}/SKILL.md`, "README.md"]) {
    expect(await names).toContain(`${NAME}/${path}`);
  }

  // Published to the hub from the Inspector, then installed from the center Hub tab.
  await inspector.getByTestId("plugin-publish").click();
  await expect(inspector.getByTestId("skill-notice")).toHaveText(`Published ${NAME} v1 to the hub.`);
  for (const path of [`skills/${COMMAND}/SKILL.md`, `skills/${NAME}/SKILL.md`, "README.md", ".mcp.json", ".claude-plugin/plugin.json"]) {
    await request.delete(`/api/files/plugins/${NAME}/${path}`);
  }
  await panel.getByTestId("hub-browse").click();
  const hub = page.getByTestId("hub-browser");
  await expect(hub).toBeVisible();
  const hubBack = hub.getByRole("button", { name: "Back to your skills" });
  if (await hubBack.isVisible()) await hubBack.click();
  await hub.getByRole("textbox", { name: "Search the hub" }).fill(NAME);
  const card = hub.getByTestId("hub-skill").filter({ hasText: NAME });
  await expect(card).toContainText("Plugin · 2 skills");
  await expect(card.getByTestId("hub-servers-awaiting")).toHaveText(" · 1 server awaiting approval");
  // A hub admin (here the local user) finds it among the servers to approve, and approves it at its URL.
  await hub.getByTestId("hub-awaiting").click();
  await card.getByRole("button", { name: NAME }).click();
  const scale = hub.getByTestId("hub-server");
  await expect(scale).toHaveAttribute("data-approved", "false");
  await expect(scale).toContainText(SCALE_URL);
  await scale.getByTestId("hub-server-approve").click();
  await expect(hub.getByTestId("skill-notice")).toHaveText(`Approved scale at ${SCALE_URL}.`);
  await expect(scale).toHaveAttribute("data-approved", "true");
  await shot(page, "26e-hub-server-approval");
  if (await hubBack.isVisible()) await hubBack.click();
  await expect(hub.getByText("No servers are waiting for approval.")).toBeVisible();
  await hub.getByTestId("hub-awaiting").click();
  await card.getByTestId("hub-install").click();
  await expect(hub.getByTestId("skill-notice")).toContainText(`Installed the plugin ${NAME} v1.`);
  await shot(page, "26d-hub-plugin");
  const installed = panel.locator(`[data-plugin="hub:${NAME}"]`);
  await installed.getByRole("button", { name: NAME }).click();
  await expect(inspector.locator(`[data-skill="${COMMAND}"]`)).toBeVisible();
  await expect(inspector.getByTestId("plugin-server")).toHaveAttribute("data-approval", "approved");
  await expect(inspector.getByTestId("plugin-server")).toContainText("in chats where this plugin is Auto");
  await expect(inspector.locator(`[data-skill="${NAME}"]`).getByTestId("skill-user-mode").locator("option:checked")).toHaveText(
    "Manual (default)",
  );
  // Approved hub MCP plugins also appear in the chat "+" menu for per-chat toggle.
  await page.getByTestId("copilot-add-menu-button").click();
  await page.getByTestId("add-menu-plugins").click();
  await expect(page.locator(`[data-plugin-hub="hub:${NAME}"]`)).toBeVisible();
  await page.keyboard.press("Escape");
  // Removed from the Inspector, the whole plugin goes.
  await inspector.getByTestId("skill-uninstall").click();
  await expect(inspector.getByTestId("skill-notice")).toHaveText(`Removed ${NAME}.`);
  await expect(installed).toHaveCount(0);

  // A plugin folder of one skill with the plugin's name still opens as a publishable plugin.
  const ONE = `${NAME}-one`;
  const oneFiles = {
    [`plugins/${ONE}/.claude-plugin/plugin.json`]: JSON.stringify({ name: ONE, description: "One skill" }),
    [`plugins/${ONE}/skills/${ONE}/SKILL.md`]: `---\nname: ${ONE}\ndescription: The only skill\n---\n\nDo it.\n`,
  };
  for (const [file, text] of Object.entries(oneFiles)) {
    expect((await request.put(`/api/files/${file}`, { data: text, headers: { "Content-Type": "text/plain" } })).ok()).toBe(true);
  }
  try {
    const one = panel.locator(`[data-plugin="workspace:${ONE}"]`);
    await one.getByRole("button", { name: ONE }).click();
    await expect(inspector.locator(`[data-skill="${ONE}"]`)).toBeVisible();
    await expect(inspector.getByTestId("plugin-publish")).toBeVisible();
    await expect(inspector.getByTestId("plugin-export")).toBeVisible();
  } finally {
    for (const file of Object.keys(oneFiles).reverse()) await request.delete(`/api/files/${file}`);
  }
});

test("plugins: many skills stay searchable in the flat list, and an old group setting can be cleared", async ({ page, request }) => {
  const names = ["align-check", "batch-notes", "clean-room", "dose-review"].map((n) => `${n}-${Date.now().toString(36)}`);
  const group = `/api/plugins/${encodeURIComponent("workspace:skills")}`;
  for (const name of names) {
    const put = await request.put(`/api/files/skills/${name}/SKILL.md`, {
      data: `---\nname: ${name}\ndescription: How the team does ${name}\n---\n\nDo it.\n`,
      headers: { "Content-Type": "text/markdown" },
    });
    expect(put.ok()).toBe(true);
  }
  // Set for the whole folder by an earlier release, for you and for everyone.
  expect((await request.put(group, { data: { mode: "off" } })).ok()).toBe(true);
  expect((await request.put(group, { data: { mode: "manual", scope: "workspace" } })).ok()).toBe(true);
  try {
    await page.goto("/");
    await expect(page.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
    await page.getByRole("button", { name: "Plugins", exact: true }).click();
    const panel = page.getByTestId("skills-panel");
    const row = (name: string) => panel.locator(`[data-skill="${name}"]`);

    // Packages and workspace skills appear cleanly in the uniform sidebar list.
    await expect(panel.locator('[data-plugin="builtin:papers"]')).toBeVisible();
    await expect(row(names[0])).toBeVisible();
    await expect(row("tldr")).toBeVisible();

    // The legacy group's Off still holds, and can be cleared from the banner.
    const banner = panel.getByTestId("workspace-group-banner");
    const settings = banner.getByTestId("group-setting");
    await expect(settings).toHaveText([
      "An earlier setting turns all workspace skills Off for you.Clear it",
      "An earlier setting turns all workspace skills Manual for everyone.Clear it",
    ]);
    await expect(panel.getByTestId("plugin-export")).toBeVisible();
    await expect(row(names[0]).getByTestId("plugin-toggle")).toHaveAttribute("aria-checked", "false");
    await shot(page, "26f-plugin-groups");

    // Cleared one level at a time: the next one applies, then each skill's own default.
    await banner.locator('[data-scope="user"]').getByTestId("group-setting-clear").click();
    await expect(row(names[0]).getByTestId("plugin-toggle")).toHaveAttribute("aria-checked", "true");
    await banner.getByTestId("group-setting-clear").click();
    await expect(banner).toHaveCount(0);
    // Whole-folder workspace skills export stays available after clearing legacy group settings.
    await expect(panel.getByTestId("plugin-export")).toBeVisible();

    // Search narrows the uniform list cleanly.
    await panel.getByRole("searchbox").fill(names[0]);
    await expect(row(names[0])).toBeVisible();
    await expect(panel.getByTestId("plugin")).toHaveCount(1);
    await panel.getByRole("searchbox").fill("");
    await expect(row("tldr")).toBeVisible();
  } finally {
    await request.put(group, { data: { mode: null } });
    await request.put(group, { data: { mode: null, scope: "workspace" } });
    for (const name of names) await request.delete(`/api/files/skills/${name}/SKILL.md`);
  }
});

test("skill scripts", async ({ page, request }) => {
  const NAME = "csv-summary";
  const files = {
    [`skills/${NAME}/SKILL.md`]: `---\nname: ${NAME}\ndescription: Summarize a CSV with a script\n---\n\nRun scripts/summary.py on the file.`,
    [`skills/${NAME}/scripts/summary.py`]: "import csv, sys\nprint(sum(1 for _ in csv.reader(open(sys.argv[1]))))\n",
  };
  for (const [file, text] of Object.entries(files)) {
    expect((await request.put(`/api/files/${file}`, {
      data: text,
      headers: { "Content-Type": file.endsWith(".md") ? "text/markdown" : "text/plain" },
    })).ok()).toBe(true);
  }
  try {
    await page.goto("/");
    await page.getByRole("button", { name: "Plugins", exact: true }).click();
    const row = page.getByTestId("skills-panel").locator(`[data-skill="${NAME}"]`);
    // This agent has SKILL_SCRIPTS=on: the scripts run, in the sandbox.
    const badge = row.getByTestId("skill-scripts");
    await expect(badge).toHaveAttribute("data-runs", "true");
    await shot(page, "25-skill-scripts");
  } finally {
    for (const file of Object.keys(files)) await request.delete(`/api/files/${file}`);
  }
});

test.describe("on a touch screen", () => {
  // Touch screens can't hover, so actions shown only on hover never appear.
  test.use({ hasTouch: true });

  test("add levels under a new tech, then delete it", async ({ page }) => {
    await page.goto("/");
    expect(await page.evaluate(() => matchMedia("(hover: hover)").matches)).toBe(false);
    await expect(page.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
    await showPlaces(page, "Knowledge", { tap: true });
    const tree = page.getByRole("tree", { name: "Knowledge tree" });
    // Exact, since "Main etch" also contains "Etch".
    const node = (name: string) =>
      tree.getByTestId("knowledge-node").filter({ has: page.getByText(name, { exact: true }) });
    const location = page.getByRole("navigation", { name: "Location" });

    await tree.getByRole("button", { name: /^New / }).tap();
    await page.getByPlaceholder(/^New .* name$/).fill(TECH);
    await page.keyboard.press("Enter");
    // Opening a node shows its actions.
    let parent = TECH;
    for (const [level, name] of [["module", MODULE], ["loop", "Endpoint"], ["process", "Main etch"]]) {
      await node(parent).tap();
      await expect(location).toContainText(parent);
      await node(parent).getByRole("button", { name: `Add ${level} under ${parent}` }).tap();
      await page.getByPlaceholder(/^New .* name$/).fill(name);
      await page.keyboard.press("Enter");
      await expect(node(name)).toBeVisible();
      parent = name;
    }
    await node(TECH).tap();
    await shot(page, "27-knowledge-touch");

    // From the keyboard, a focused row shows its actions, and Enter on one
    // runs that action without opening the row.
    await node(MODULE).focus();
    const addLoop = node(MODULE).getByRole("button", { name: `Add loop under ${MODULE}` });
    await expect(addLoop).toBeVisible();
    await addLoop.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByPlaceholder("New loop name")).toBeFocused();
    await expect(location).not.toContainText(MODULE);
    await page.keyboard.press("Escape");

    page.once("dialog", (dialog) => void dialog.accept());
    await node(TECH).getByRole("button", { name: `Delete ${TECH}` }).tap();
    await expect(node(TECH)).toHaveCount(0);
    await expect(node(MODULE)).toHaveCount(0);
  });
});

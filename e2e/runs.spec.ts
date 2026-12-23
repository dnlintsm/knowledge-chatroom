import type { APIRequestContext, Page } from "@playwright/test";
import { test, expect } from "./fixtures";
// The agent's database client: provenance is only written by Claude's tools,
// which the mock agent doesn't run, so this test writes one directly.
import { createHash } from "node:crypto";
import postgres from "postgres";
import { showPlaces } from "./places";

/** Shows a sidebar view; clicking it while it is already shown would fold the sidebar away. */
async function showView(page: Page, name: "Files" | "Experiments") {
  if (name === "Experiments") return showPlaces(page, "Experiments");
  const button = page.getByRole("button", { name, exact: true });
  if ((await button.getAttribute("aria-pressed")) !== "true") await button.click();
}
const showFiles = (page: Page) => showView(page, "Files");

/**
 * Runs are experiments with a report, shown as experiments.
 * They need server storage,
 * so this runs with it (pnpm test:e2e:storage). Screenshots continue the
 * numbering of preview.spec.ts.
 */
const SCREENSHOT_DIR = "preview/screenshots";

async function shot(page: Page, name: string) {
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${SCREENSHOT_DIR}/${name}.png` });
}

const reply = { timeout: 90_000 };
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const md = { "Content-Type": "text/markdown" };
const ETCH = "runs/etch-2026-10-01";

interface Experiment {
  id: string;
  title: string;
  nodeId: string | null;
}

/** A run at the workspace root, made through the API, with these files. */
async function makeRun(request: APIRequestContext, title: string, files: Record<string, string>) {
  const res = await request.post("/api/experiments", { data: { nodeId: null, title } });
  expect(res.ok()).toBe(true);
  const run = (await res.json()) as Experiment;
  for (const [path, content] of Object.entries(files)) {
    expect((await request.put(`/api/files/${path}?experiment=${run.id}`, { data: content, headers: md })).ok()).toBe(true);
  }
  return run;
}

async function send(page: Page, text: string) {
  await page.getByTestId("copilot-chat-textarea").fill(text);
  await page.getByTestId("copilot-send-button").click();
  await expect(page.getByText(text)).toBeVisible();
}

/** Opens a run by its link and waits for its report. */
async function gotoRun(page: Page, run: Experiment, report: string) {
  await page.goto(`/?experiment_id=${run.id}`);
  await expect(page.getByRole("navigation", { name: "Location" })).toContainText(run.title);
  await expect(page.getByTestId("file-preview")).toContainText(report);
}

// Each test starts with no runs.
test.beforeEach(async ({ request }) => {
  // The agent's /health answers before storage finishes migrating (503 here).
  await expect.poll(async () => (await request.get("/api/nodes")).status(), { timeout: 60_000 }).toBe(200);
  const { experiments } = await (await request.get("/api/experiments")).json();
  for (const e of experiments as Experiment[]) await request.delete(`/api/experiments/${e.id}`);
});

test("runs: runs open from the Runs view and links", async ({ page, request }) => {
  await makeRun(request, "etch-2026-10-01", {
    "report.md": "# xDOE report: etch rate\n\nRF power dominates etch rate.\n",
    "effects.csv": "term,effect\npower,49.0\n",
  });
  await makeRun(request, "litho-2026-10-03", { "report.md": "# xDOE report: CD vs. dose and focus\n" });
  await page.goto("/");
  await expect(page.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
  await showView(page, "Experiments");
  const list = page.getByTestId("run-list");
  await expect(list).toContainText("etch-2026-10-01");
  await expect(list).toContainText("litho-2026-10-03");
  await shot(page, "01-runs");

  // Picking a run moves into it and opens its report.
  await list.getByRole("button").filter({ hasText: "etch-2026-10-01" }).click();
  await expect(page).toHaveURL(/\?experiment_id=[0-9a-f-]{36}$/);
  await expect(page.getByRole("navigation", { name: "Location" })).toContainText("etch-2026-10-01");
  await expect(page.getByTestId("file-preview")).toContainText("xDOE report: etch rate");
  await expect(page.getByTestId("chat-context-run")).toContainText("etch-2026-10-01");
  const etchUrl = page.url();
  // A link made before experiment_id (?experiment=<id>) opens the same run, in today's form.
  const etchId = new URL(etchUrl).searchParams.get("experiment_id");
  await page.goto(`/?experiment=${etchId}`);
  await expect(page).toHaveURL(etchUrl);
  await expect(page.getByTestId("file-preview")).toContainText("xDOE report: etch rate");
  await showFiles(page);
  await expect(page.locator('[role="treeitem"][title="effects.csv"]')).toBeVisible();
  await expect(page.getByTestId("actions")).toBeVisible();
  await expect(page.getByTestId("copilot-suggestion").filter({ hasText: "Analyze the report" })).toBeVisible();
  await shot(page, "02-run");

  // Home: the workspace root's Runs view lists every run.
  await page.getByRole("link", { name: "Knowledge Chatroom" }).click();
  await expect(page).toHaveURL(/\/w\/default$/);
  await expect(list).toContainText("etch-2026-10-01");
  await shot(page, "19-home-link");
  await list.getByRole("button").filter({ hasText: "litho-2026-10-03" }).click();
  await expect(page.getByTestId("file-preview")).toContainText("xDOE report: CD vs. dose and focus");

  // Back and forward move between runs, each with its own report.
  await page.goBack();
  await expect(page).toHaveURL(/\/w\/default$/);
  await page.goBack();
  await expect(page).toHaveURL(etchUrl);
  await expect(page.getByTestId("file-preview")).toContainText("xDOE report: etch rate");

  // Compare: one row per run.
  await showView(page, "Experiments");
  await page.getByRole("button", { name: "Compare experiments" }).click();
  const table = page.getByTestId("runs-panel").getByRole("table");
  await expect(table.locator("tbody tr")).toHaveCount(2);
  await shot(page, "02b-compare-runs");
});

test("the experiment list keeps its scope when an experiment opens (#186)", async ({ page, request }) => {
  const add = async (parentId: string | null, name: string) =>
    ((await (await request.post("/api/nodes", { data: { parentId, name } })).json()) as { id: string }).id;
  const etch = await add(null, "Scope etch");
  const chamber = await add(etch, "Scope chamber");
  const at = async (nodeId: string | null, title: string) =>
    expect((await request.post("/api/experiments", { data: { nodeId, title } })).ok()).toBe(true);
  await at(null, "Root scope check");
  await at(etch, "Etch scope check");
  await at(chamber, "Chamber scope check");
  try {
    await page.goto("/");
    await expect(page.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
    await showView(page, "Experiments");
    const list = page.getByTestId("run-list");
    const scope = page.getByTestId("list-scope");
    const rows = list.getByRole("button");
    await expect(scope).toHaveText("All experiments");
    await expect(rows).toHaveCount(3);

    // Opening one on a node from All leaves the list on All.
    await rows.filter({ hasText: "Chamber scope check" }).click();
    await expect(page.getByRole("navigation", { name: "Location" })).toContainText("Chamber scope check");
    await expect(scope).toHaveText("All experiments");
    await expect(rows).toHaveCount(3);

    // Going to a node in the tree points the list there, sub-levels included.
    await showPlaces(page);
    const tree = page.getByRole("tree", { name: "Knowledge tree" });
    await tree.getByTestId("knowledge-node").filter({ hasText: "Scope etch" }).first().click();
    await showView(page, "Experiments");
    await expect(scope).toContainText("In Scope etch · including sub-levels");
    await expect(rows).toHaveCount(2);
    await expect(page).toHaveURL(new RegExp(`[?&]list=${etch}`));

    // Opening one from outside the list (a link) keeps the node scope.
    const { experiments } = await (await request.get("/api/experiments")).json();
    const root = (experiments as Experiment[]).find((e) => e.title === "Root scope check")!;
    await page.goto(`/?list=${etch}&experiment_id=${root.id}`);
    await expect(page.getByRole("navigation", { name: "Location" })).toContainText("Root scope check");
    await showView(page, "Experiments");
    await expect(scope).toContainText("In Scope etch");
    await expect(rows).toHaveCount(2);
    // The compare tab shows the same experiments.
    await page.getByRole("button", { name: "Compare experiments" }).click();
    await expect(page.getByTestId("runs-panel").locator("tbody tr")).toHaveCount(2);

    // Direct only: just the node's own; the choice survives a reload.
    await page.getByRole("checkbox", { name: "Include sub-levels" }).uncheck();
    await expect(scope).toHaveText("In Scope etch");
    await expect(rows).toHaveCount(1);
    await page.reload();
    // The linked experiment is entered again before the next one opens, so
    // that one gets its own history entry.
    await expect(page.getByRole("navigation", { name: "Location" })).toContainText("Root scope check");
    await showView(page, "Experiments");
    await expect(scope).toHaveText("In Scope etch");
    await expect(rows).toHaveCount(1);

    // Back and forward move between experiments without resetting the scope.
    await rows.filter({ hasText: "Etch scope check" }).click();
    await expect(page.getByRole("navigation", { name: "Location" })).toContainText("Etch scope check");
    await page.goBack();
    await expect(page.getByRole("navigation", { name: "Location" })).toContainText("Root scope check");
    await expect(scope).toHaveText("In Scope etch");

    // ✕ shows every experiment again.
    await page.getByRole("button", { name: "Show all experiments" }).click();
    await expect(scope).toHaveText("All experiments");
    await expect(rows).toHaveCount(3);
    await expect(page).toHaveURL(/[?&]list=all/);

    // On a node, All chosen with ✕ survives a reload too.
    await showPlaces(page);
    await tree.getByTestId("knowledge-node").filter({ hasText: "Scope etch" }).first().click();
    await showView(page, "Experiments");
    await expect(scope).toContainText("In Scope etch");
    await page.getByRole("button", { name: "Show all experiments" }).click();
    await page.reload();
    await showView(page, "Experiments");
    await expect(scope).toHaveText("All experiments");
    await expect(rows).toHaveCount(3);
  } finally {
    await request.delete(`/api/nodes/${chamber}`);
    await request.delete(`/api/nodes/${etch}`);
  }
});

test("runs: a new run at the root starts empty and tracks its state", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
  await showView(page, "Experiments");
  await page.getByRole("button", { name: "New experiment in the workspace" }).click();
  await page.getByRole("textbox", { name: "New experiment title" }).fill("First uploads");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\?experiment_id=/);
  const panel = page.getByTestId("experiment-panel");
  await expect(panel).toContainText("Experiment in the workspace");
  await expect(panel).toContainText("It started empty");
  await panel.getByRole("button", { name: "New run" }).click();
  await panel.getByRole("form", { name: "New run" }).getByRole("button", { name: "Start run" }).click();
  await expect(page.getByTestId("run-list").locator('[data-state="running"]')).toBeVisible();
  await expect(panel.getByTestId("run")).toHaveAttribute("data-state", "running");
  await shot(page, "02c-run-state");
});

test("an experiment runs more than once: two runs, compared, and one archived", async ({ page, request }) => {
  const res = await request.post("/api/experiments", { data: { nodeId: null, title: "Chamber sweep", params: { rf_W: 300 } } });
  const exp = (await res.json()) as Experiment;
  const out = (text: string) => request.put(`/api/files/data/out.csv?experiment=${exp.id}`, { data: text, headers: md });
  expect((await out("rate\n410\n")).ok()).toBe(true);
  await page.goto(`/?experiment_id=${exp.id}`);
  await page.getByRole("navigation", { name: "Location" }).getByRole("button", { name: "Chamber sweep", exact: true }).click();
  const panel = page.getByTestId("experiment-panel");
  const runs = panel.getByRole("list", { name: "Runs" });

  // Run 1 with the planned parameters; its results are recorded when it finishes.
  await panel.getByRole("button", { name: "New run" }).click();
  await panel.getByRole("form", { name: "New run" }).getByRole("button", { name: "Start run" }).click();
  const view = panel.getByTestId("run-view");
  await expect(view).toContainText("Recorded when the run finishes.");
  // Another can't start while it runs: runs share the working files.
  await expect(panel.getByRole("button", { name: "New run" })).toBeDisabled();
  const results = view.getByRole("group", { name: "Results" });
  await results.getByRole("button", { name: "Add result" }).click();
  await results.getByRole("textbox", { name: "result name" }).fill("etch_rate");
  await results.getByRole("textbox", { name: "etch_rate value" }).fill("410");
  await view.getByRole("button", { name: "Finish run" }).click();
  await expect(runs.getByTestId("run").first()).toHaveAttribute("data-state", "done");
  await expect(view.getByTestId("run-file").filter({ hasText: "data/out.csv" })).toBeVisible();

  // Run 2 runs hotter, with a label; the working copy moves on, Run 1's record doesn't.
  await panel.getByRole("button", { name: "New run" }).click();
  const form = panel.getByRole("form", { name: "New run" });
  await form.getByRole("textbox", { name: "Run label" }).fill("hotter");
  // Enter in a parameter starts it with what the field shows, before the field is left.
  await form.getByRole("textbox", { name: "rf_W value" }).fill("400");
  await form.getByRole("textbox", { name: "rf_W value" }).press("Enter");
  expect((await out("rate\n455\n")).ok()).toBe(true);
  await results.getByRole("button", { name: "Add result" }).click();
  await results.getByRole("textbox", { name: "result name" }).fill("etch_rate");
  await results.getByRole("textbox", { name: "etch_rate value" }).fill("455");
  await view.getByRole("button", { name: "Finish run" }).click();
  await expect(runs.getByTestId("run")).toHaveCount(2);
  await expect(runs.getByTestId("run").first()).toContainText("Run 2 · hotter");
  await runs.getByRole("button", { name: /^Run 1/ }).click();
  await expect(view.getByTestId("run-file").filter({ hasText: "data/out.csv" })).toContainText("differs from the working copy");
  await view.getByRole("button", { name: "data/out.csv" }).click();
  await expect(view.getByTestId("run-file-view")).toContainText("410");
  await shot(page, "02f-runs");

  // Compare: one row per run, grouped by experiment.
  await showView(page, "Experiments");
  await page.getByRole("button", { name: "Compare experiments" }).click();
  const compared = page.getByTestId("runs-panel").getByTestId("compared-run");
  await expect(compared.filter({ hasText: "Chamber sweep" })).toHaveCount(1);
  const sweep = page.getByTestId("runs-panel").locator(`[data-experiment="${exp.id}"]`);
  await expect(sweep).toHaveCount(2);
  await expect(sweep.filter({ hasText: "hotter" })).toContainText("455");
  await expect(sweep.filter({ hasText: "hotter" })).toContainText("400");
  await shot(page, "02g-compare-by-run");

  // Archive Run 1: it leaves Compare unless archived runs are shown, and stays readable.
  await page.getByRole("navigation", { name: "Location" }).getByRole("button", { name: "Chamber sweep", exact: true }).click();
  await runs.getByRole("button", { name: /^Run 1/ }).click();
  await view.getByRole("button", { name: "Archive" }).click();
  await expect(runs.getByTestId("run")).toHaveCount(1);
  await panel.getByRole("checkbox", { name: /Show archived/ }).check();
  await expect(runs.getByTestId("run")).toHaveCount(2);
  await expect(runs).toContainText("Archived");
  await page.getByRole("button", { name: "Compare experiments" }).click();
  await expect(sweep).toHaveCount(1);
  await page.getByRole("checkbox", { name: "Show archived runs" }).check();
  await expect(sweep).toHaveCount(2);

  // With every run archived, Compare shows none of their results.
  const { runs: all } = (await (await request.get(`/api/experiments/${exp.id}/runs`)).json()) as { runs: { id: string }[] };
  for (const run of all) expect((await request.patch(`/api/runs/${run.id}`, { data: { archived: true } })).ok()).toBe(true);
  await page.getByRole("checkbox", { name: "Show archived runs" }).uncheck();
  await expect(sweep).toHaveCount(1);
  await expect(sweep).toContainText("Runs archived");
  await expect(sweep).not.toContainText("455");
});

test("a folder in Files becomes an Experiment, from a preview of what it will hold", async ({ page, request }) => {
  const name = `sweep-${Date.now()}`;
  const folder = `imports/${name}`;
  const put = (path: string, text: string) => request.put(`/api/files/${folder}/${path}`, { data: text, headers: md });
  expect((await put("params.json", '{"rf_W": 300, "gas": "CF4"}')).ok()).toBe(true);
  expect((await put("data/out.csv", "rate\n410\n")).ok()).toBe(true);
  expect((await put("notes.md", "# Chamber notes\n")).ok()).toBe(true);

  await page.goto("/");
  await showFiles(page);
  const row = page.getByRole("button", { name, exact: true });
  await row.hover();
  await page.getByRole("button", { name: `Import ${folder} as Experiment` }).click();

  // The preview: its files at their paths in the folder, and the planned parameters from params.json.
  const dialog = page.getByRole("dialog", { name: `Import ${name} as an Experiment` });
  await expect(dialog.getByTestId("import-file")).toHaveCount(3);
  await expect(dialog.getByTestId("import-file").filter({ hasText: "data/out.csv" })).toBeVisible();
  const planned = dialog.getByRole("region", { name: "Planned parameters" });
  await expect(planned).toContainText("rf_W");
  await expect(planned).toContainText("CF4");
  await expect(dialog.getByRole("textbox", { name: "Title" })).toHaveValue(name);
  await dialog.getByRole("textbox", { name: "Hypothesis" }).fill("Hotter RF etches faster");
  await dialog.getByRole("radio", { name: /^Move/ }).check();
  await dialog.getByRole("checkbox", { name: /EXPERIMENT\.md/ }).check();
  await shot(page, "02i-import-folder");
  await dialog.getByRole("button", { name: "Move into an Experiment" }).click();

  // You are in the new Experiment, with the folder's files and its planned parameters.
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("navigation", { name: "Location" })).toContainText(name);
  const { experiments } = (await (await request.get("/api/experiments")).json()) as { experiments: (Experiment & { params: Record<string, unknown>; hypothesis: string })[] };
  const made = experiments.find((e) => e.title === name)!;
  expect(made.params).toEqual({ rf_W: 300, gas: "CF4" });
  expect(made.hypothesis).toBe("Hotter RF etches faster");
  const inside = (await (await request.get(`/api/files?experiment=${made.id}`)).json()) as { files: { path: string }[] };
  expect(inside.files.map((f) => f.path).sort()).toEqual(["data/out.csv", "notes.md", "params.json"]);

  // Moved: the folder keeps only the pointer to it.
  const root = (await (await request.get("/api/files")).json()) as { files: { path: string }[] };
  expect(root.files.map((f) => f.path).filter((p) => p.startsWith(`${folder}/`))).toEqual([`${folder}/EXPERIMENT.md`]);
});

test("a folder's own EXPERIMENT.md isn't replaced by the pointer", async ({ page, request }) => {
  const name = `kept-${Date.now()}`;
  const folder = `imports/${name}`;
  const put = (path: string, text: string) => request.put(`/api/files/${folder}/${path}`, { data: text, headers: md });
  expect((await put("EXPERIMENT.md", "# Notes kept by hand\n")).ok()).toBe(true);
  expect((await put("data/out.csv", "rate\n410\n")).ok()).toBe(true);

  await page.goto("/");
  await showFiles(page);
  await page.getByRole("button", { name, exact: true }).hover();
  await page.getByRole("button", { name: `Import ${folder} as Experiment` }).click();
  const dialog = page.getByRole("dialog", { name: `Import ${name} as an Experiment` });
  await expect(dialog.getByTestId("import-file")).toHaveCount(2);
  // Copy keeps the folder's EXPERIMENT.md, so there is no room for a pointer.
  const pointer = dialog.getByRole("checkbox", { name: /EXPERIMENT\.md/ });
  await expect(pointer).toBeDisabled();
  await expect(dialog).toContainText("The folder has an EXPERIMENT.md of its own. Move takes it into the Experiment.");
  // Move takes it in, and the pointer takes its place.
  await dialog.getByRole("radio", { name: /^Move/ }).check();
  await expect(pointer).toBeEnabled();
  await pointer.check();
  await dialog.getByRole("button", { name: "Move into an Experiment" }).click();
  await expect(dialog).toBeHidden();
  const { experiments } = (await (await request.get("/api/experiments")).json()) as { experiments: Experiment[] };
  const made = experiments.find((e) => e.title === name)!;
  expect(await (await request.get(`/api/files/EXPERIMENT.md?experiment=${made.id}`)).text()).toBe("# Notes kept by hand\n");
  expect(await (await request.get(`/api/files/${folder}/EXPERIMENT.md`)).text()).toContain(`?experiment_id=${made.id}`);
});

test("an archived experiment says why it's read only, and a rerun reads its inputs as recorded (#187)", async ({ page, request }) => {
  const run = await makeRun(request, "Dose sweep", { "uploads/dose.csv": "dose\n30\n" });
  const linked = await request.post(`/api/experiments/${run.id}/inputs`, {
    data: { inputs: [{ path: "uploads/dose.csv", experiment: run.id }] },
  });
  expect(linked.ok()).toBe(true);
  // The copy under inputs/ is an ordinary file; someone edits it.
  const edit = await request.put(`/api/files/inputs/dose.csv?experiment=${run.id}`, { data: "dose\n99\n", headers: md });
  expect(edit.ok()).toBe(true);
  expect((await request.patch(`/api/experiments/${run.id}`, { data: { status: "archived" } })).ok()).toBe(true);

  await page.goto(`/?experiment_id=${run.id}`);
  await page.getByRole("navigation", { name: "Location" }).getByRole("button", { name: "Dose sweep", exact: true }).click();
  const panel = page.getByTestId("experiment-panel");
  await expect(panel.getByTestId("read-only-reason")).toHaveText("Archived, so it's read only. Restore it to change it.");
  await expect(panel.getByRole("button", { name: "Restore" })).toBeVisible();

  // Rerun makes a new experiment that reads the input as the record has it, not the edit.
  await panel.getByRole("button", { name: "Rerun", exact: true }).click();
  await expect(page.getByRole("navigation", { name: "Location" })).toContainText("Dose sweep (rerun)");
  await page.getByRole("navigation", { name: "Location" }).getByRole("button", { name: "Dose sweep (rerun)" }).click();
  await expect(page.getByTestId("experiment-panel")).toContainText("Dose sweep (rerun)");
  await expect(page.getByTestId("experiment-panel").getByTestId("read-only-reason")).toHaveCount(0);
  const { experiments } = await (await request.get("/api/experiments")).json();
  const rerun = (experiments as Experiment[]).find((e) => e.title === "Dose sweep (rerun)")!;
  const input = await request.get(`/api/files/inputs/dose.csv?experiment=${rerun.id}`);
  expect(await input.text()).toBe("dose\n30\n");
});

test("a run Claude started shows where it came from", async ({ page, request }) => {
  const first = await makeRun(request, "Wafer analysis, first try", { "report.md": "# First try\n" });
  const run = await makeRun(request, "Wafer analysis", {
    "inputs/wafers.csv": "wafer,dose\n1,30\n",
    "report.md": "# Wafer analysis\n\nDose is on target.\n",
  });
  const sql = postgres(process.env.DATABASE_URL!, { max: 1 });
  try {
    const provenance = {
      startedBy: { id: run.id, name: "Local user" },
      startedAt: "2026-10-21T09:00:00.000Z",
      finishedAt: "2026-10-21T09:02:00.000Z",
      chat: "thread-e2e",
      model: "claude-test",
      skill: { name: "analysis", source: "workspace", sha256: "ab12cd34ef56" },
      tools: { agent: "0.1.1", claudeAgentSdk: "0.3.296" },
      rerunOf: { id: first.id },
      inputs: [
        {
          path: "inputs/wafers.csv",
          from: { node: null, experiment: null, path: "uploads/wafers.csv" },
          version: run.id,
          sha256: sha256("wafer,dose\n1,30\n"),
          size: 16,
        },
      ],
    };
    await sql`UPDATE experiments SET provenance = ${sql.json(provenance)}, state = 'done' WHERE id = ${run.id}`;
  } finally {
    await sql.end();
  }
  await gotoRun(page, run, "Dose is on target.");
  await page.getByRole("navigation", { name: "Location" }).getByRole("button", { name: run.title }).click();
  const provenance = page.getByTestId("run-provenance");
  await expect(provenance).toContainText("Local user");
  await expect(provenance).toContainText("claude-test");
  await expect(provenance).toContainText("analysis · ab12cd34");
  const inputs = page.getByRole("list", { name: "Inputs" });
  await expect(inputs).toContainText(`from uploads/wafers.csv · ${sha256("wafer,dose\n1,30\n").slice(0, 8)}`);
  await expect(page.getByTestId("run-input")).toHaveAttribute("data-drift", "same");
  // Nothing recorded a read of its Rules, so the row claims none.
  await expect(provenance.getByTestId("run-rules")).toContainText("Not read during the run");
  await shot(page, "02d-run-provenance");
  await inputs.getByRole("button", { name: "inputs/wafers.csv" }).click();
  await expect(page.getByTestId("file-preview")).toContainText("dose");

  // A rerun links back to the run it ran again.
  await page.getByRole("navigation", { name: "Location" }).getByRole("button", { name: run.title }).click();
  await provenance.getByRole("button", { name: first.title }).click();
  await expect(page).toHaveURL(new RegExp(`experiment_id=${first.id}$`));
  await expect(page.getByRole("navigation", { name: "Location" })).toContainText(first.title);
});

test("an edited input says it differs from the record, and the recorded content opens read only", async ({ page, request }) => {
  const recorded = "wafer,dose\n1,30\n";
  const run = await makeRun(request, "Dose check", { "inputs/wafers.csv": recorded, "report.md": "# Dose check\n" });
  const sql = postgres(process.env.DATABASE_URL!, { max: 1 });
  try {
    const inputs = [{
      path: "inputs/wafers.csv",
      from: { node: null, experiment: null, path: "uploads/wafers.csv" },
      version: run.id,
      sha256: sha256(recorded),
      size: recorded.length,
    }];
    await sql`UPDATE experiments SET provenance = ${sql.json({ inputs })} WHERE id = ${run.id}`;
  } finally {
    await sql.end();
  }
  await gotoRun(page, run, "Dose check");
  await page.getByRole("navigation", { name: "Location" }).getByRole("button", { name: run.title }).click();
  const input = page.getByTestId("run-input");
  await expect(input).toHaveAttribute("data-drift", "same");
  await expect(input.getByRole("button", { name: "View recorded" })).toHaveCount(0);

  // Someone edits the copy: the record no longer matches it, as soon as it is saved.
  const edit = (content: string) => request.put(`/api/files/inputs/wafers.csv?experiment=${run.id}`, { data: content, headers: md });
  expect((await edit("wafer,dose\n1,45\n")).ok()).toBe(true);
  await expect(input).toHaveAttribute("data-drift", "differs");
  await expect(input).toContainText("Content differs from the recorded input");
  await input.getByRole("button", { name: "View recorded" }).click();
  const view = page.getByTestId("version-view");
  await expect(view).toContainText("inputs/wafers.csv as recorded");
  await expect(view).toContainText("1,30");
  await expect(view).not.toContainText("1,45");
  await shot(page, "02f-run-input-drift");
  await view.getByRole("button", { name: "Close" }).click();
  await expect(view).toHaveCount(0);

  // The recorded bytes written back are the record again.
  expect((await edit(recorded)).ok()).toBe(true);
  await expect(input).toHaveAttribute("data-drift", "same");
  await expect(input).not.toContainText("differs");
});

test("a deleted experiment comes back with Undo, and later from Recently deleted", async ({ page, request }) => {
  // Every test's experiments end up deleted, so this one's title is its own.
  const title = `Etch to delete ${Date.now().toString(36)}`;
  const run = await makeRun(request, title, { "report.md": "# Etch to delete\n\nKeep me.\n" });
  await gotoRun(page, run, "Keep me.");
  const location = page.getByRole("navigation", { name: "Location" });
  const panel = page.getByTestId("experiment-panel");
  const notice = page.getByTestId("notices").locator("[data-level]").filter({ hasText: `Deleted ${run.title}` });
  const report = () => request.get(`/api/files/report.md?experiment=${run.id}`);

  // No confirmation: the notice offers Undo instead.
  await location.getByRole("button", { name: run.title }).click();
  await panel.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(notice).toBeVisible();
  await expect(page).not.toHaveURL(/experiment_id=/);
  expect((await report()).status()).toBe(404);
  await shot(page, "02g-run-deleted-undo");
  await notice.getByRole("button", { name: "Undo" }).click();
  await expect(notice).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`experiment_id=${run.id}$`));
  await expect(location).toContainText(run.title);
  expect(await (await report()).text()).toContain("Keep me.");

  // Deleted again, it waits in Recently deleted at the end of the Experiments view.
  await location.getByRole("button", { name: run.title }).click();
  await panel.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(page).not.toHaveURL(/experiment_id=/);
  await showView(page, "Experiments");
  await expect(page.getByTestId("run-list")).toHaveCount(0);
  const recent = page.getByRole("region", { name: "Recently deleted" });
  await recent.getByRole("button", { name: /Recently deleted/ }).click();
  const row = recent.getByTestId("deleted-experiment").filter({ hasText: run.title });
  await expect(row).toContainText("in the workspace · deleted by you · 1 file");
  await shot(page, "02h-recently-deleted");
  await row.getByRole("button", { name: `Restore ${run.title}` }).click();
  await expect(page.getByTestId("run-list")).toContainText(run.title);
  await expect(row).toHaveCount(0);
  expect(await (await report()).text()).toContain("Keep me.");
  await page.getByTestId("notices").getByRole("button", { name: "Open" }).click();
  await expect(page).toHaveURL(new RegExp(`experiment_id=${run.id}$`));
});

test("an open notice and its Undo button follow a language switch", async ({ page, request }) => {
  const title = `Etch notice ${Date.now().toString(36)}`;
  const run = await makeRun(request, title, { "report.md": "# Etch notice\n\nKeep me.\n" });
  await gotoRun(page, run, "Keep me.");
  const location = page.getByRole("navigation", { name: "Location" });
  await location.getByRole("button", { name: run.title }).click();
  await page.getByTestId("experiment-panel").getByRole("button", { name: "Delete", exact: true }).click();
  const notices = page.getByTestId("notices").locator("[data-level]");
  await expect(notices).toHaveCount(1);
  await expect(notices).toContainText(`Deleted ${run.title}`);
  await expect(notices.getByRole("button", { name: "Undo" })).toBeVisible();

  // The same notice, still open, now reads in the new language.
  await page.getByTestId("settings-button").click();
  const settings = page.getByTestId("settings-dialog");
  await settings.getByRole("button", { name: "Appearance" }).click();
  await settings.getByRole("combobox", { name: "Language" }).selectOption("zh-TW");
  await expect(page.locator("html")).toHaveAttribute("lang", "zh-TW");
  await page.keyboard.press("Escape");
  await expect(notices).toHaveCount(1);
  await expect(notices).toContainText(`已刪除 ${run.title}`);
  await expect(notices.getByRole("button", { name: "關閉" })).toBeVisible();
  await shot(page, "02j-notice-zh-TW");
  await notices.getByRole("button", { name: "復原" }).click();
  await expect(notices).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`experiment_id=${run.id}$`));
  expect(await (await request.get(`/api/files/report.md?experiment=${run.id}`)).text()).toContain("Keep me.");
});

test("the upload message beside a run follows a language switch", async ({ page, request }) => {
  const run = await makeRun(request, "Wafer notice", { "report.md": "# Wafer notice\n" });
  await gotoRun(page, run, "Wafer notice");
  await showView(page, "Experiments");
  await page.getByRole("button", { name: `Add files to ${run.title}` }).click();
  await page.getByTestId("add-files-input").setInputFiles([
    { name: "lot-8.csv", mimeType: "text/csv", buffer: Buffer.from("wafer,dose\n8,29\n") },
  ]);
  const status = page.getByTestId("experiment-panel").getByRole("status");
  await expect(status).toContainText("added it as inputs under inputs/");

  await page.getByTestId("settings-button").click();
  const settings = page.getByTestId("settings-dialog");
  await settings.getByRole("button", { name: "Appearance" }).click();
  await settings.getByRole("combobox", { name: "Language" }).selectOption("zh-TW");
  await expect(page.locator("html")).toHaveAttribute("lang", "zh-TW");
  await page.keyboard.press("Escape");
  await expect(status).toContainText("已上傳 1 個檔案至 uploads/");
});

test("files can be uploaded into an existing run and added as its inputs", async ({ page, request }) => {
  const run = await makeRun(request, "Wafer data", { "report.md": "# Wafer data\n" });
  await gotoRun(page, run, "Wafer data");
  // The Runs view leads to the run's panel, where files are added.
  await showView(page, "Experiments");
  await page.getByRole("button", { name: `Add files to ${run.title}` }).click();
  const add = page.getByTestId("add-files");
  await expect(add).toContainText(`Upload to ${run.title}`);
  await expect(add.getByRole("checkbox", { name: "Add as inputs" })).toBeChecked();
  await page.getByTestId("add-files-input").setInputFiles([
    { name: "lot-7.csv", mimeType: "text/csv", buffer: Buffer.from("wafer,dose\n7,31\n") },
  ]);
  const panel = page.getByTestId("experiment-panel");
  await expect(panel.getByRole("status")).toContainText("added it as inputs under inputs/");
  const inputs = page.getByRole("list", { name: "Inputs" });
  await expect(inputs).toContainText("from uploads/lot-7.csv");
  await shot(page, "02e-run-add-files");

  // Both land in the run: the upload, and its read-only input copy.
  await showFiles(page);
  await expect(page.locator('[role="treeitem"][title="uploads/lot-7.csv"]')).toBeVisible();
  await expect(page.locator('[role="treeitem"][title="inputs/lot-7.csv"]')).toBeVisible();

  // A finished run keeps its inputs: uploads only.
  await page.getByRole("navigation", { name: "Location" }).getByRole("button", { name: run.title }).click();
  await panel.getByRole("button", { name: "New run" }).click();
  await panel.getByRole("form", { name: "New run" }).getByRole("button", { name: "Start run" }).click();
  await panel.getByTestId("run-view").getByRole("button", { name: "Finish run" }).click();
  await expect(add.getByRole("checkbox", { name: "Add as inputs" })).toBeDisabled();
  await page.getByTestId("add-files-input").setInputFiles([
    { name: "late.csv", mimeType: "text/csv", buffer: Buffer.from("x\n") },
  ]);
  await expect(panel.getByRole("status")).toContainText("Uploaded 1 file to uploads/.");
  await expect(inputs).not.toContainText("late.csv");
});

test("a link to a missing run shows the no-access page until you go elsewhere; an old ?run= link drops out", async ({ page, request }) => {
  const run = await makeRun(request, "Etch elsewhere", { "report.md": "# Etch elsewhere report\n" });
  const missing = "00000000-0000-4000-8000-000000000000";
  await page.goto(`/?experiment_id=${missing}&run_id=r1`);
  const noAccess = page.getByTestId("link-no-access");
  await expect(noAccess).toContainText("You can't open this experiment");
  await expect(noAccess).not.toContainText(missing);
  await expect(page).toHaveURL(new RegExp(`experiment_id=${missing}&run_id=r1`));
  // Opening another experiment leaves it.
  await showView(page, "Experiments");
  await page.getByTestId("run-list").getByRole("button").filter({ hasText: "Etch elsewhere" }).click();
  await expect(page.getByTestId("file-preview")).toContainText("Etch elsewhere report");
  await expect(noAccess).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`experiment_id=${run.id}$`));
  // Back to the link shows its page again, not the run just left.
  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`experiment_id=${missing}&run_id=r1`));
  await expect(noAccess).toContainText("You can't open this experiment");
  await expect(page.getByTestId("file-preview")).toHaveCount(0);
  // Opening a file leaves it too, and the URL no longer names it.
  const note = "link-note.md";
  expect((await request.put(`/api/files/${note}`, { data: "# Link note\n", headers: md })).ok()).toBe(true);
  try {
    await page.goto(`/?experiment_id=${missing}`);
    await expect(noAccess).toBeVisible();
    await showFiles(page);
    await page.locator(`[role="treeitem"][title="${note}"]`).click();
    await expect(page.getByTestId("file-preview")).toContainText("Link note");
    await expect(noAccess).toHaveCount(0);
    await expect(page).not.toHaveURL(/experiment(_id)?=/);
  } finally {
    await request.delete(`/api/files/${note}`);
  }
  // A list on a node that isn't there says the same of the place.
  await page.goto(`/?list=${missing}`);
  await expect(noAccess).toContainText("You can't open this place");
  await noAccess.getByRole("button", { name: "Go to the workspace home" }).click();
  await expect(page).not.toHaveURL(/list=/);
  await page.goto(`/?run=${ETCH}`);
  await expect(page.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
  await expect(page).not.toHaveURL(/run=/);
});

test("the Actions block starts a new chat about the run", async ({ page, request }) => {
  const run = await makeRun(request, "Etch actions", { "report.md": "# Etch actions report\n" });
  await gotoRun(page, run, "Etch actions report");
  await showFiles(page);
  const actions = page.getByTestId("actions");
  await expect(actions).toBeVisible();
  await send(page, "Hello there");
  await expect(page.getByTestId("copilot-assistant-message").first()).toBeVisible(reply);
  await expect(page.getByTestId("copilot-suggestion").first()).toBeVisible(reply);
  await shot(page, "09-actions");

  // A double click starts one new chat, not two (the runner refuses quick repeats).
  await actions.getByRole("button", { name: "New Chat" }).dblclick();
  await expect(page.getByText("Hello there")).toHaveCount(0);
  await expect(page.getByTestId("copilot-chat-textarea")).toBeFocused();
  await expect(page.getByTestId("chat-context-run")).toContainText("Etch actions");

  // The block folds away and stays folded.
  await actions.getByRole("button", { name: "Actions" }).click();
  await expect(actions.getByRole("button", { name: "New Chat" })).toBeHidden();
  await page.reload();
  await expect(page.getByTestId("actions").getByRole("button", { name: "Actions" })).toHaveAttribute(
    "aria-expanded",
    "false",
  );

  // Outside a run there are no actions.
  await page.getByRole("navigation", { name: "Location" }).getByRole("button", { name: "My workspace", exact: true }).click();
  await expect(page).not.toHaveURL(/experiment(_id)?=/);
  await expect(page.getByTestId("actions")).toHaveCount(0);
});

test("Generate Rules writes the run's rules once and opens them; its author can edit and delete them, which brings Generate Rules back", async ({ page, request }) => {
  const run = await makeRun(request, "etch-2026-10-01", { "report.md": "# Etch rules report\n" });
  const other = await makeRun(request, "litho-2026-10-03", { "report.md": "# Litho report\n" });
  const apiCalls: string[] = [];
  page.on("request", (req) => {
    if (new URL(req.url()).pathname === "/api/rules") apiCalls.push(req.url());
  });
  await gotoRun(page, run, "Etch rules report");
  await showFiles(page);
  const actions = page.getByTestId("actions");
  const generate = actions.getByRole("button", { name: "Generate Rules" });
  await expect(generate).toBeEnabled();
  // A double click still asks the API once.
  await generate.dblclick();
  const preview = page.getByTestId("file-preview");
  await expect(preview).toContainText("General rules: etch-2026-10-01");
  // No rules API here, so the file and the notice say these are the built-in sample.
  await expect(preview).toContainText("Sample output. These are built-in example rules");
  await expect(page.getByTestId("notices")).toContainText("Created models/general_rules.md with sample rules");
  await expect(actions.getByRole("button", { name: "Open Rules" })).toBeVisible();
  const row = page.getByRole("treeitem", { name: /general_rules\.md/ });
  await expect(row).toHaveAttribute("title", "models/general_rules.md");
  // An ordinary file of the run: its author may rename or delete it.
  await expect(row.getByRole("button", { name: /Rename/ })).toHaveCount(1);
  await expect(row.getByRole("button", { name: /Delete/ })).toHaveCount(1);
  await shot(page, "10-generated-rules");
  expect(apiCalls).toHaveLength(1);
  const asked = new URL(apiCalls[0]).searchParams;
  expect([asked.get("run"), asked.get("experiment")]).toEqual(["etch-2026-10-01", run.id]);

  // ...and edit it.
  await page.getByRole("group", { name: "View mode" }).getByRole("button", { name: /edit/i }).click();
  const editor = page.getByTestId("file-editor");
  await editor.press("ControlOrMeta+End");
  await editor.pressSequentially("\nReviewed by the author.\n");
  const rulesUrl = `/api/files/models/general_rules.md?experiment=${run.id}`;
  await expect.poll(async () => (await request.get(rulesUrl)).text()).toContain("Reviewed by the author.");
  await page.getByRole("group", { name: "View mode" }).getByRole("button", { name: /preview/i }).click();

  // After a reload the rules are there, so the action only opens them.
  await page.reload();
  await page.getByRole("tab", { name: /report\.md/ }).click();
  await page.getByTestId("actions").getByRole("button", { name: "Open Rules" }).click();
  await expect(preview).toContainText("Reviewed by the author.");
  expect(apiCalls).toHaveLength(1);

  // Deleting the file turns the action back into Generate Rules, which asks the API again.
  page.once("dialog", (dialog) => void dialog.accept());
  await row.hover();
  await row.getByRole("button", { name: /Delete/ }).click();
  await expect(row).toHaveCount(0);
  const again = page.getByTestId("actions").getByRole("button", { name: "Generate Rules" });
  await expect(again).toBeEnabled();
  // The runner refuses an action for 600 ms after it starts (a double click),
  // and Open Rules above was this same action.
  await page.waitForTimeout(700);
  await again.click();
  await expect(preview).toContainText("General rules: etch-2026-10-01");
  await expect(preview).not.toContainText("Reviewed by the author.");
  await expect(page.getByTestId("actions").getByRole("button", { name: "Open Rules" })).toBeVisible();
  expect(apiCalls).toHaveLength(2);

  // The other run has no rules yet.
  await gotoRun(page, other, "Litho report");
  await showFiles(page);
  await expect(page.getByTestId("actions").getByRole("button", { name: "Generate Rules" })).toBeVisible();
});

test("action tool results stay in English with a Traditional Chinese interface", async ({ page, request }) => {
  const run = await makeRun(request, "etch", { "report.md": "# Etch report\n" });
  await gotoRun(page, run, "Etch report");
  await showFiles(page);
  await page.getByTestId("settings-button").click();
  const settings = page.getByTestId("settings-dialog");
  await settings.getByRole("button", { name: "Appearance" }).click();
  await settings.getByRole("combobox", { name: "Language" }).selectOption("zh-TW");
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("actions").getByRole("button", { name: "產生規則" })).toBeEnabled();

  // Read the exact frontend tool result sent back to the agent.
  const nextResult = async () => {
    const posted = await page.waitForRequest((req) =>
      req.method() === "POST" && new URL(req.url()).pathname === "/api/copilotkit/agent/default/run" &&
      req.postDataJSON().messages?.at(-1)?.role === "tool",
    );
    return JSON.parse(posted.postDataJSON().messages.at(-1).content);
  };
  const listed = nextResult();
  await send(page, "List the available actions");
  expect(await listed).toContainEqual(expect.objectContaining({ id: "generate-rules", label: "Generate Rules" }));
  await expect(page.getByText("Listed the available actions.")).toBeVisible(reply);

  await page.route("**/api/rules?*", (route) => route.fulfill({ status: 503, json: {} }));
  const failed = nextResult();
  await send(page, "Please generate the rules");
  await expect(page.getByTestId("notices")).toContainText("產生規則 失敗：規則 API 回傳 503");
  expect(await failed).toEqual({ error: "The rules API answered 503" });

  // The built-in sample says it is one, to the user and to Claude.
  await expect(page.getByText("Generated the run's general rules")).toBeVisible(reply);
  await page.unroute("**/api/rules?*");
  await page.waitForTimeout(700); // the same action right after counts as a double click (REPEAT_MS)
  const sampled = nextResult();
  await send(page, "Please generate the rules once more");
  expect(await sampled).toEqual({ ok: true, id: "generate-rules", note: expect.stringContaining("not results from this experiment") });
  await expect(page.getByTestId("notices")).toContainText("內容為範例規則");
});

test("Claude runs actions and switches runs through the workbench", async ({ page, request }) => {
  const run = await makeRun(request, "etch-2026-10-01", { "report.md": "# Etch report\n" });
  const other = await makeRun(request, "litho-2026-10-03", { "report.md": "# xDOE report: CD vs. dose\n" });
  await gotoRun(page, run, "Etch report");
  await send(page, "Please generate the rules for this run");
  await expect(page.getByTestId("file-preview")).toContainText("General rules: etch-2026-10-01", reply);
  await expect(page.getByText("Generated the run's general rules")).toBeVisible(reply);
  await shot(page, "11-claude-runs-action");

  await send(page, `Now open the run ${other.id}`);
  await expect(page.getByRole("navigation", { name: "Location" })).toContainText("litho-2026-10-03", reply);
  await expect(page.getByTestId("file-preview")).toContainText("xDOE report: CD vs. dose");
  // The conversation carries on in the other run.
  await expect(page.getByText("Switched to the other run.")).toBeVisible(reply);
  await expect(page.getByTestId("chat-context-run")).toContainText("litho-2026-10-03");
  await expect(page).toHaveURL(new RegExp(`experiment_id=${other.id}$`));
});

test("each chat run in a run tells the agent which run (docs/remote-agent.md)", async ({ page, request }) => {
  const run = await makeRun(request, "Etch props", { "report.md": "# Props report\n", "data/effects.csv": "a,b\n" });
  await gotoRun(page, run, "Props report");
  await showFiles(page);
  await page.getByRole("treeitem", { name: /effects\.csv/ }).click();
  await send(page, "What does this file show?");
  await expect(page.getByTestId("copilot-assistant-message").first()).toBeVisible(reply);

  const lastRun = await (await request.get(`${process.env.LOCAL_AGENT_URL}/last-run`)).json();
  expect(lastRun.forwardedProps.knowledge_chatroom).toEqual({
    version: 2,
    user: { id: "local", email: null, name: null, signed_in: false },
    storage: "server",
    node: null,
    experiment: {
      id: run.id, node_id: null, title: "Etch props", status: "draft", state: "ready", can_change: true, report: "report.md",
    },
    selected_path: "data/effects.csv",
    tools: [],
  });
});

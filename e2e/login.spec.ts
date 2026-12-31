import { readFileSync } from "node:fs";
import type { Browser, Page, Route } from "@playwright/test";
import { test, expect, homeWorkspace, inWorkspace } from "./fixtures";
import { expectStoredNote } from "./storage-assertions";
import { showPlaces } from "./places";
import { shot } from "./shot";

/** Shows the Files view; clicking it while it is already shown would fold the sidebar away. */
async function showFiles(page: Page) {
  const files = page.getByRole("button", { name: "Files", exact: true });
  if ((await files.getAttribute("aria-pressed")) !== "true") await files.click();
}

/**
 * Login and sharing: pnpm test:e2e:login.
 * The config supplies the test OIDC provider and public signing key.
 * Use a fresh disposable database: the first sign-in becomes its owner.
 */

const TECH = "Lithography";

/**
 * The default workspace, which Alice owns as the first to sign in. The tests'
 * own API calls name it (`api`) unless they name another, as the app's do.
 */
let home: string | null = null;
const api = (page: Page) => inWorkspace(page.request, home);

/**
 * A browser of its own for one person, signed in through the test provider.
 * Signing in joins no workspace: someone who isn't in one yet (`joined` false)
 * lands on the page that says so.
 */
async function signIn(browser: Browser, who: "Alice Admin" | "Bob Builder", { joined = true, timezoneId = undefined as string | undefined } = {}) {
  const context = await browser.newContext({
    timezoneId,
    viewport: { width: 1440, height: 900 },
    recordVideo: { dir: test.info().outputPath("videos"), size: { width: 1440, height: 900 } },
  });
  const page = await context.newPage();
  await page.goto("/");
  // Not signed in: the app sends the browser to the login provider.
  await page.getByRole("button", { name: `Sign in as ${who}` }).click();
  if (!joined) {
    await expect(page.getByTestId("workspace-onboarding")).toBeVisible();
    return page;
  }
  await expect(page.getByRole("button", { name: "Account" })).toContainText(who);
  await expect(page.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
  home ??= await homeWorkspace(page.request);
  return page;
}

test("login, sharing and read-only access", async ({ browser, request }) => {
  // Without a session the API refuses, rather than acting as anyone.
  expect((await request.get("/api/files")).status()).toBe(401);

  // Alice signs in first, so she owns the workspace.
  const alice = await signIn(browser, "Alice Admin");
  await showPlaces(alice);
  const aliceTree = alice.getByRole("tree", { name: "Knowledge tree" });
  await aliceTree.getByRole("button", { name: /^New / }).click();
  await alice.getByPlaceholder(/^New .* name$/).fill(TECH);
  await alice.keyboard.press("Enter");
  await aliceTree.getByTestId("knowledge-node").filter({ hasText: TECH }).click();
  await expect(alice.getByRole("navigation", { name: "Location" })).toContainText(TECH);
  await showFiles(alice);
  await alice.getByRole("button", { name: "New file", exact: true }).click();
  await alice.getByRole("textbox", { name: "New file path" }).press("Enter");
  await alice.getByTestId("file-editor").fill("# Overlay\n\nAlignment marks moved to the scribe line.");
  await expectStoredNote(alice, TECH, "# Overlay\n\nAlignment marks moved to the scribe line.");
  await expect(alice.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();

  // Bob signs in: that joins him to no workspace, so he is told how to get into one.
  const bob = await signIn(browser, "Bob Builder", { joined: false });
  await expect(bob.getByTestId("workspace-onboarding")).toContainText("bob@example.com");

  // Alice adds him to hers, with no access: nothing is shared with him yet.
  await alice.getByRole("button", { name: "Admin", exact: true }).click();
  const joining = alice.getByRole("dialog", { name: "Admin" });
  const addBob = joining.getByRole("form", { name: "Add a member" });
  await addBob.getByLabel("Email").fill("bob@example.com");
  await addBob.getByLabel("Starting access").selectOption("none");
  await addBob.getByRole("button", { name: "Add" }).click();
  await expect(addBob.getByRole("status")).toContainText("Added Bob Builder as Member");
  await joining.getByRole("button", { name: "Close" }).click();
  await bob.goto("/");
  await expect(bob.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
  await showPlaces(bob);
  await expect(bob.getByRole("tree", { name: "Knowledge tree" })).toContainText(
    "Nothing in the knowledge tree is shared with you yet.",
  );
  await expect(bob.getByRole("button", { name: "Share", exact: true })).toHaveCount(0);

  // Alice shares the tech with Bob, read only.
  await alice.getByRole("button", { name: "Share", exact: true }).click();
  const dialog = alice.getByRole("dialog", { name: `Share ${TECH}` });
  await dialog.getByLabel("Person or group").selectOption({ label: "Bob Builder" });
  await dialog.getByLabel("Role to give").selectOption("viewer");
  await dialog.getByRole("button", { name: "Share", exact: true }).click();
  await expect(dialog.getByRole("list", { name: "People with access" })).toContainText("Bob Builder");
  await shot(alice, "access/share-dialog");
  await dialog.getByRole("button", { name: "Close" }).click();

  // Bob now sees it, can read the note, and gets no editing controls.
  await bob.reload();
  await showPlaces(bob);
  const bobTree = bob.getByRole("tree", { name: "Knowledge tree" });
  await bobTree.getByTestId("knowledge-node").filter({ hasText: TECH }).click();
  await showFiles(bob);
  await bob.getByRole("treeitem", { name: /untitled-1\.md/ }).click();
  await expect(bob.getByTestId("file-preview")).toContainText("Alignment marks moved");
  // The badge says why, without naming who could grant more.
  await expect(bob.getByTestId("read-only-badge")).toHaveText("Read only · view access");
  await expect(bob.getByRole("button", { name: "New file", exact: true })).toHaveCount(0);
  await expect(bob.getByRole("button", { name: "Upload files" })).toHaveCount(0);
  await bob.mouse.move(600, 500);
  await shot(bob, "access/read-only-viewer");

  // Actions follow the role where the run lives: Alice adds a run to the
  // tech; Bob, a viewer there, can open it and start a chat but not generate
  // its rules, while Alice, the owner, can.
  const { nodes } = (await (await api(alice).get("/api/nodes")).json()) as {
    nodes: { id: string; name: string }[];
  };
  const techId = nodes.find((n) => n.name === TECH)!.id;
  const created = await api(alice).post("/api/experiments", { data: { nodeId: techId, title: "r1" } });
  expect(created.ok()).toBe(true);
  const run = (await created.json()) as { id: string };
  // A run is private to its author until shared.
  expect((await api(alice).patch(`/api/experiments/${run.id}`, { data: { status: "shared" } })).ok()).toBe(true);
  const report = await api(alice).put(`/api/files/report.md?experiment=${run.id}`, {
    headers: { "Content-Type": "text/markdown" },
    data: "# xDOE report\n\nOverlay run.",
  });
  expect(report.status()).toBe(200);
  for (const [who, page, canGenerate] of [
    ["Bob", bob, false],
    ["Alice", alice, true],
  ] as const) {
    await page.goto(`/?experiment_id=${run.id}`);
    await expect(page.getByRole("navigation", { name: "Location" }), who).toContainText("r1");
    await expect(page.getByTestId("file-preview"), who).toContainText("Overlay run.");
    await showFiles(page);
    const actions = page.getByTestId("actions");
    const generate = actions.getByRole("button", { name: "Generate Rules" });
    if (canGenerate) {
      await expect(generate, who).toBeEnabled();
    } else {
      await expect(generate, who).toBeDisabled();
      await expect(generate, who).toHaveAttribute("title", "Needs the editor role here (you are a viewer)");
    }
  }
  await bob.mouse.move(600, 500);
  await shot(bob, "access/actions-by-role");

  // Once Alice has generated the rules, Bob can open them, but only read them:
  // his role in the run decides, as for any of its files.
  await alice.getByTestId("actions").getByRole("button", { name: "Generate Rules" }).click();
  await expect(alice.getByTestId("file-preview")).toContainText("General rules: r1");
  await bob.reload();
  await showFiles(bob);
  await bob.getByTestId("actions").getByRole("button", { name: "Open Rules" }).click();
  await expect(bob.getByTestId("file-preview")).toContainText("General rules: r1");
  await expect(bob.getByTestId("read-only-badge")).toHaveText("Read only · only Alice Admin can edit");
  const bobRules = bob.getByRole("treeitem", { name: /general_rules\.md/ });
  await expect(bobRules.getByRole("button", { name: /Delete|Rename/ })).toHaveCount(0);
  const rulesUrl = `/api/files/models/general_rules.md?experiment=${run.id}`;
  expect((await api(bob).put(rulesUrl, { headers: { "Content-Type": "text/markdown" }, data: "# Bob's rules" })).status()).toBe(403);
  expect((await api(bob).delete(rulesUrl)).status()).toBe(403);
  expect((await api(alice).get(rulesUrl)).ok()).toBe(true);

  // The experiment says why Bob can't change it and offers the step he can
  // take: rerun it as his own. Restore is Alice's alone.
  await bob.getByRole("navigation", { name: "Location" }).getByRole("button", { name: "r1" }).click();
  const bobPanel = bob.getByTestId("experiment-panel");
  await expect(bobPanel.getByTestId("read-only-reason")).toHaveText(
    "Only Alice Admin can edit this experiment. Rerun it to work on your own copy.",
  );
  await expect(bobPanel.getByRole("button", { name: "Restore" })).toHaveCount(0);
  await bobPanel.getByRole("button", { name: "Rerun as your own" }).click();
  await expect(bob.getByRole("navigation", { name: "Location" })).toContainText("r1 (rerun)");
  // The new experiment opens on its report, like any other; its panel says it's his.
  await bob.getByRole("navigation", { name: "Location" }).getByRole("button", { name: "r1 (rerun)" }).click();
  await expect(bob.getByTestId("experiment-panel")).toContainText("Only you can see this draft.");
  await expect(bob.getByTestId("experiment-panel").getByTestId("read-only-reason")).toHaveCount(0);

  // Admin panel: only workspace owners get it. Alice puts Bob in a
  // group, sees the change logged, and makes him a workspace editor.
  await expect(bob.getByRole("button", { name: "Admin", exact: true })).toHaveCount(0);
  // Settings shows who you are; only workspace owners get its way into the Admin panel.
  await bob.getByRole("button", { name: "Settings" }).click();
  const bobSettings = bob.getByRole("dialog", { name: "Settings" });
  await expect(bobSettings.getByTestId("settings-account-name")).toHaveText("Bob Builder");
  await expect(bobSettings.getByRole("button", { name: "Sign out", exact: true })).toBeVisible();
  await expect(
    bobSettings.getByRole("navigation", { name: "Settings sections" }).getByRole("button", { name: "Workspace" }),
  ).toHaveCount(0);
  await bob.keyboard.press("Escape");
  await expect(bobSettings).toHaveCount(0);
  await alice.goto("/");
  await alice.getByRole("button", { name: "Settings" }).click();
  const aliceSettings = alice.getByRole("dialog", { name: "Settings" });
  await aliceSettings.getByRole("navigation", { name: "Settings sections" }).getByRole("button", { name: "Workspace" }).click();
  await aliceSettings.getByTestId("settings-workspace").getByRole("button", { name: "Open" }).click();
  await expect(aliceSettings).toHaveCount(0);
  const admin = alice.getByRole("dialog", { name: "Admin" });
  await expect(admin.getByRole("button", { name: "People (2)" })).toBeVisible();
  await admin.getByRole("button", { name: "Close" }).click();
  await expect(admin).toHaveCount(0);
  await alice.getByRole("button", { name: "Admin", exact: true }).click();
  await expect(admin.getByRole("button", { name: "People (2)" })).toBeVisible();
  const peopleTable = admin.getByRole("table", { name: "People" });
  await expect(peopleTable).toContainText("Alice Admin");
  await expect(peopleTable).toContainText("(you)");
  await expect(admin.getByLabel("Access to the workspace for Bob Builder")).toHaveValue("");

  await admin.getByRole("button", { name: /^Groups/ }).click();
  await admin.getByLabel("New group name").fill("Fab");
  await admin.getByRole("button", { name: "Create group" }).click();
  await expect(admin.getByRole("list", { name: "Groups" })).toContainText("Fab");
  await admin.getByLabel("New group name").fill("Litho team");
  await admin.getByLabel("Inside").selectOption({ label: "Fab" });
  await admin.getByRole("button", { name: "Create group" }).click();
  const litho = admin.getByRole("listitem", { name: "Litho team" });
  await litho.getByLabel("Add a member to Litho team").selectOption({ label: "Bob Builder" });
  await expect(litho).toContainText("1 member");
  await expect(litho.getByRole("button", { name: "Remove Bob Builder from Litho team" })).toBeVisible();
  await shot(alice, "admin/groups");

  await admin.getByRole("button", { name: /^People/ }).click();
  await admin.getByLabel("Access to the workspace for Bob Builder").selectOption("editor");
  await expect(admin.getByLabel("Access to the workspace for Bob Builder")).toHaveValue("editor");
  await expect(peopleTable).toContainText("Litho team");
  await shot(alice, "admin/people");

  await admin.getByRole("button", { name: "Activity" }).click();
  const changes = admin.getByRole("list", { name: "Activity" });
  await expect(changes).toContainText("added Bob Builder to Litho team");
  await expect(changes).toContainText("gave Bob Builder edit access to the workspace");
  await shot(alice, "admin/activity");
  await admin.getByRole("button", { name: "Close" }).click();

  // The workspace role reaches Bob on his next request.
  await bob.goto("/");
  // He comes back to the run he was last in, which he only reads; the new
  // role is for the workspace itself.
  await expect(bob.getByRole("navigation", { name: "Location" })).toContainText("r1");
  await bob.getByRole("navigation", { name: "Location" }).getByRole("button", { name: "My workspace", exact: true }).click();
  await showFiles(bob);
  await expect(bob.getByRole("button", { name: "New file", exact: true })).toBeVisible();

  // Alice gives Bob Full access and steps down to Can edit. She stays the
  // workspace's Owner, which is what the Admin panel needs.
  await alice.getByRole("button", { name: "Admin", exact: true }).click();
  await admin.getByLabel("Access to the workspace for Bob Builder").selectOption("owner");
  await expect(admin.getByLabel("Access to the workspace for Bob Builder")).toHaveValue("owner");
  alice.once("dialog", (d) => void d.accept());
  await admin.getByLabel("Access to the workspace for Alice Admin").selectOption("editor");
  await expect(admin.getByLabel("Access to the workspace for Alice Admin")).toHaveValue("editor");
  await expect(admin.getByLabel("Access to the workspace for Bob Builder").locator("option:checked")).toHaveText("Full access");
  await expect(admin.getByRole("table", { name: "People" })).toContainText("Owner");
  await admin.getByRole("button", { name: "Close" }).click();
  await expect(bob.getByRole("button", { name: "Admin", exact: true })).toHaveCount(0);

  // A workspace of her own (docs/specs/workspaces.md, "Screens"): Alice creates it
  // from the switcher and lands there; Bob can't open it until she adds him.
  const lab = `Lab ${Date.now()}`;
  await alice.getByRole("button", { name: "Switch workspace" }).click();
  await alice.getByRole("menuitem", { name: "Create workspace" }).click();
  const create = alice.getByRole("dialog", { name: "Create a workspace" });
  await create.getByLabel("Name").fill(lab);
  await expect(create.getByLabel("Address")).toHaveValue(/^lab-\d+$/);
  await create.getByLabel("Address").fill(`the-${lab.toLowerCase().replace(" ", "-")}`);
  await create.getByRole("button", { name: "Create workspace" }).click();
  await expect(alice).toHaveURL(new RegExp(`/w/the-lab-\\d+$`));
  const labUrl = new URL(alice.url()).pathname;
  await expect(alice.getByRole("navigation", { name: "Location" }).getByRole("button", { name: lab, exact: true })).toBeVisible();

  // She shares an experiment there by its link.
  const labWs = ((await (await api(alice).get("/api/workspaces")).json()).workspaces as { id: string; slug: string }[]).find(
    (w) => labUrl === `/w/${w.slug}`,
  )!;
  const inLab = { "X-Knowledge-Workspace": labWs.id };
  const finding = (await (
    await api(alice).post("/api/experiments", { headers: inLab, data: { nodeId: null, title: "Lab finding" } })
  ).json()) as { id: string };
  expect((await api(alice).patch(`/api/experiments/${finding.id}`, { headers: inLab, data: { status: "shared" } })).ok()).toBe(true);
  const findingUrl = `${labUrl}?experiment_id=${finding.id}`;
  await alice.goto(findingUrl);
  await expect(alice.getByRole("navigation", { name: "Location" })).toContainText("Lab finding");
  // In the default workspace there is no such experiment.
  expect((await api(alice).get(`/api/experiments/${finding.id}`)).status()).toBe(404);

  // Bob isn't a member yet: the link opens the no-access page, which names nothing.
  await bob.goto(findingUrl);
  await expect(bob.getByTestId("workspace-no-access")).toBeVisible();
  await expect(bob.getByTestId("workspace-no-access")).not.toContainText(lab);
  await expect(bob.getByTestId("workspace-no-access")).not.toContainText("Lab finding");

  // A fresh browser keeps both the locale and the experiment URL through OIDC.
  const localized = await browser.newPage();
  await localized.context().addCookies([
    { name: "knowledge-chatroom.locale", value: "zh-TW", url: new URL("/", bob.url()).href },
  ]);
  await localized.goto(findingUrl);
  await localized.getByRole("button", { name: "Sign in as Bob Builder" }).click();
  await expect(localized).toHaveURL(findingUrl);
  const denied = localized.getByTestId("workspace-no-access");
  await expect(denied.getByRole("heading", { name: "無法開啟此工作區" })).toBeVisible();
  await expect(denied).not.toContainText(lab);
  await expect(denied).not.toContainText("Lab finding");
  const message = await denied.innerText();
  const missing = await localized.goto("/w/missing-workspace");
  const html = await missing!.text();
  expect(html).toContain('<html lang="zh-TW"');
  expect(html).toContain("無法開啟此工作區");
  expect(await denied.innerText()).toBe(message);
  await shot(localized, "admin/access-zh-tw");

  await alice.getByRole("button", { name: "Admin", exact: true }).click();
  const add = admin.getByRole("form", { name: "Add a member" });
  await add.getByLabel("Email").fill("nobody@example.com");
  await add.getByRole("button", { name: "Add" }).click();
  await expect(add.getByRole("alert")).toContainText("has signed in yet");
  await add.getByLabel("Email").fill("BOB@example.com");
  await add.getByLabel("Starting access").selectOption("editor");
  await add.getByRole("button", { name: "Add" }).click();
  await expect(add.getByRole("status")).toContainText("Added Bob Builder as Member");
  await expect(admin.getByLabel("Access to the workspace for Bob Builder")).toHaveValue("editor");
  await add.getByLabel("Email").fill("bob@example.com");
  await add.getByLabel("Role").selectOption("admin");
  await add.getByRole("button", { name: "Add" }).click();
  await expect(add.getByRole("alert")).toContainText("already in this workspace, as Member");
  await shot(alice, "admin/add-member");
  await admin.getByRole("button", { name: "Close" }).click();

  // Now he can, from the switcher too.
  await bob.goto("/");
  await expect(bob.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
  await bob.getByRole("button", { name: "Switch workspace" }).click();
  await bob.getByRole("menu", { name: "Workspaces" }).getByRole("menuitem", { name: new RegExp(lab) }).click();
  await expect(bob).toHaveURL(new RegExp(`${labUrl}$`));
  await expect(bob.getByRole("navigation", { name: "Location" }).getByRole("button", { name: lab, exact: true })).toBeVisible();
  // And Alice's link opens her experiment there.
  await bob.goto(findingUrl);
  const bobLocation = bob.getByRole("navigation", { name: "Location" });
  await expect(bobLocation.getByRole("button", { name: lab, exact: true })).toBeVisible();
  await expect(bobLocation).toContainText("Lab finding");
  await localized.goto(findingUrl);
  await expect(localized.getByRole("navigation", { name: "位置" })).toContainText("Lab finding");
  await localized.getByRole("button", { name: "切換工作區" }).click();
  await expect(localized.getByRole("menu", { name: "工作區" })).toContainText(lab);
  await localized.goto("/api/auth/callback");
  await expect(localized.getByRole("link", { name: "再試一次" })).toBeVisible();
  const signedOut = await localized.request.post("/api/auth/logout");
  expect(await signedOut.text()).toContain("你已登出。");
  await localized.close();

  // Administration: Alice makes Bob an Admin, then hands the lab
  // over to him and becomes an Admin herself.
  await alice.getByRole("button", { name: "Admin", exact: true }).click();
  await admin.getByLabel("Role of Bob Builder").selectOption("admin");
  await expect(admin.getByLabel("Role of Bob Builder")).toHaveValue("admin");
  await admin.getByLabel("Role of Bob Builder").selectOption("owner");
  const transfer = alice.getByRole("dialog", { name: "Make Bob Builder an Owner" });
  await transfer.getByLabel("Become an Admin").check();
  await expect(transfer.getByLabel(/Give them Full access/)).toBeChecked();
  await shot(alice, "admin/transfer-content");
  const reloaded = alice.waitForEvent("load");
  await transfer.getByRole("button", { name: "Make Owner" }).click();
  // Her own role changed, so the page loads again.
  await reloaded;
  await expect(alice.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
  await alice.getByRole("button", { name: "Admin", exact: true }).click();
  await expect(admin.getByLabel("Role of Alice Admin")).toHaveValue("admin");
  // An Admin doesn't change an Owner's role.
  await expect(admin.getByLabel("Role of Bob Builder")).toHaveCount(0);
  await expect(admin.getByLabel("Access to the workspace for Bob Builder")).toHaveValue("owner");
  await admin.getByRole("button", { name: "Activity" }).click();
  await expect(changes).toContainText("made Bob Builder Owner (was Admin)");
  await expect(changes).toContainText("made Alice Admin Admin (was Owner)");
  await admin.getByRole("button", { name: "Close" }).click();

  // Bob, now its Owner, removes Alice after seeing what goes, then adds her back.
  await bob.goto(labUrl);
  await expect(bob.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
  await bob.getByRole("button", { name: "Admin", exact: true }).click();
  const bobAdmin = bob.getByRole("dialog", { name: "Admin" });
  await bobAdmin.getByRole("button", { name: "Remove Alice Admin" }).click();
  const removal = bob.getByRole("dialog", { name: "Remove Alice Admin?" });
  await expect(removal.getByLabel("What goes")).toContainText("1 direct access they were given");
  await expect(removal.getByRole("list", { name: "Experiments they maintain" })).toContainText("Lab finding");
  await shot(bob, "admin/remove-member");
  // Opening one of them closes the panel, to show it.
  await removal.getByRole("button", { name: "Lab finding" }).click();
  await expect(bobAdmin).toHaveCount(0);
  await expect(bob.getByRole("navigation", { name: "Location" })).toContainText("Lab finding");
  await bob.getByRole("button", { name: "Admin", exact: true }).click();
  await bobAdmin.getByRole("button", { name: "Remove Alice Admin" }).click();
  await removal.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(removal).toHaveCount(0);
  await expect(bobAdmin.getByRole("table", { name: "People" })).not.toContainText("Alice Admin");
  expect((await api(alice).get("/api/files", { headers: inLab })).status()).toBe(404);
  await bobAdmin.getByRole("button", { name: "Close" }).click();

  // Her shared experiment says she has gone, and Bob, an Owner, hands it over
  // to himself (docs/specs/workspaces.md, "Experiment handover").
  await bob.getByRole("navigation", { name: "Location" }).getByRole("button", { name: "Lab finding" }).click();
  const findingPanel = bob.getByTestId("experiment-panel");
  const people = findingPanel.getByTestId("experiment-people");
  await expect(people).toContainText("Maintained by Alice Admin");
  await expect(people).toContainText("No longer a member");
  await expect(findingPanel.getByTestId("read-only-reason")).toHaveText(
    "Only Alice Admin can edit this experiment. Rerun it to work on your own copy.",
  );
  await shot(bob, "access/experiment-maintainer-left");
  await people.getByRole("button", { name: "Hand over" }).click();
  const handOver = bob.getByRole("dialog", { name: "Hand over the experiment" });
  // A departed maintainer isn't kept on, so there's nothing to choose about it.
  await expect(handOver.getByLabel("Stay on as a collaborator")).toHaveCount(0);
  await handOver.getByLabel("New maintainer").selectOption({ label: "Bob Builder" });
  await handOver.getByRole("button", { name: "Hand over" }).click();
  await expect(handOver).toHaveCount(0);
  await expect(people).toContainText("Maintained by you");
  await expect(people).toContainText("started by Alice Admin");
  await expect(people).not.toContainText("No longer a member");
  await expect(findingPanel.getByTestId("read-only-reason")).toHaveCount(0);
  await expect(findingPanel.getByRole("button", { name: "Make private" })).toBeVisible();

  await bob.getByRole("button", { name: "Admin", exact: true }).click();
  const bobAdd = bobAdmin.getByRole("form", { name: "Add a member" });
  await bobAdd.getByLabel("Email").fill("alice@example.com");
  await bobAdd.getByRole("button", { name: "Add" }).click();
  await expect(bobAdd.getByRole("status")).toContainText("Added Alice Admin as Member");
  await bobAdmin.getByRole("button", { name: "Close" }).click();

  // Bob, its maintainer now, adds her back to it as a collaborator: she edits
  // it again, until she stops collaborating.
  await people.getByRole("button", { name: "Add collaborator" }).click();
  const addCollaborator = bob.getByRole("dialog", { name: "Add a collaborator" });
  await addCollaborator.getByLabel("Collaborator").selectOption({ label: "Alice Admin" });
  await addCollaborator.getByRole("button", { name: "Add", exact: true }).click();
  await expect(addCollaborator).toHaveCount(0);
  await expect(people.getByRole("list", { name: "Collaborators" })).toHaveText("Alice Admin");
  await expect(people.getByRole("button", { name: "Remove Alice Admin as a collaborator" })).toBeVisible();
  await shot(bob, "access/experiment-collaborators");

  await alice.goto(findingUrl);
  await expect(alice.getByRole("navigation", { name: "Location" })).toContainText("Lab finding");
  await alice.getByRole("navigation", { name: "Location" }).getByRole("button", { name: "Lab finding" }).click();
  const aliceFinding = alice.getByTestId("experiment-panel");
  await expect(aliceFinding.getByTestId("experiment-people")).toContainText("Maintained by Bob Builder");
  await expect(aliceFinding.getByRole("list", { name: "Collaborators" })).toHaveText("you");
  await expect(aliceFinding.getByTestId("read-only-reason")).toHaveCount(0);
  // Collaborators edit; only the maintainer shares, archives or chooses who works on it.
  await expect(aliceFinding.getByRole("button", { name: "New run" })).toBeVisible();
  await expect(aliceFinding.getByRole("button", { name: "Archive" })).toHaveCount(0);
  await expect(aliceFinding.getByRole("button", { name: "Add collaborator" })).toHaveCount(0);
  await aliceFinding.getByRole("button", { name: "Stop collaborating" }).click();
  await alice.getByRole("dialog", { name: "Stop collaborating?" }).getByRole("button", { name: "Stop collaborating" }).click();
  // It's shared, so she still sees it, read only.
  await expect(aliceFinding.getByTestId("read-only-reason")).toHaveText(
    "Only Bob Builder can edit this experiment. Rerun it to work on your own copy.",
  );
  await expect(aliceFinding.getByRole("list", { name: "Collaborators" })).toHaveCount(0);

  // Alice leaves it from the switcher; Bob, its last Owner, is told he can't yet.
  await alice.goto(labUrl);
  await expect(alice.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
  await alice.getByRole("button", { name: "Switch workspace" }).click();
  await alice.getByRole("menuitem", { name: "Leave workspace" }).click();
  const leaving = alice.getByRole("dialog", { name: `Leave ${lab}?` });
  await expect(leaving).toContainText("come back if you are");
  await leaving.getByRole("button", { name: "Leave", exact: true }).click();
  await expect(alice).toHaveURL(/\/w\/default$/);
  expect((await api(alice).get("/api/files", { headers: inLab })).status()).toBe(404);
  await bob.getByRole("button", { name: "Switch workspace" }).click();
  await bob.getByRole("menuitem", { name: "Leave workspace" }).click();
  const bobLeaving = bob.getByRole("dialog", { name: `Leave ${lab}?` });
  await expect(bobLeaving).toContainText("You're its only Owner");
  await expect(bobLeaving.getByRole("button", { name: "Leave", exact: true })).toHaveCount(0);
  await bob.keyboard.press("Escape");
  await expect(bobLeaving).toHaveCount(0);

  // Appearance lives in the account menu when login is on (no separate title bar toggle).
  await bob.getByRole("button", { name: "Account" }).click();
  await expect(bob.getByRole("button", { name: "Toggle theme" })).toHaveCount(0);
  const wasDark = await bob.locator("html").evaluate((el) => el.classList.contains("dark"));
  await bob.getByRole("button", { name: /^Appearance/ }).click();
  if (wasDark) {
    await expect(bob.locator("html")).not.toHaveClass(/\bdark\b/);
  } else {
    await expect(bob.locator("html")).toHaveClass(/\bdark\b/);
  }

  // Signing out ends the session.
  await bob.getByRole("button", { name: "Sign out" }).click();
  await expect(bob.getByText("You're signed out.")).toBeVisible();
  expect((await api(bob).get("/api/files")).status()).toBe(401);

  await alice.context().close();
  await bob.context().close();
});

test("signing out ends the sign-in itself, everywhere when asked, and an Owner can do it for a member", async ({ browser }) => {
  const alice = await signIn(browser, "Alice Admin");
  const laptop = await signIn(browser, "Bob Builder");
  const phone = await signIn(browser, "Bob Builder");
  const status = async (page: Page) => (await api(page).get("/api/files")).status();

  // A copy of the cookie is no use once its browser has signed out; the other browser stays in.
  const copied = (await laptop.context().cookies()).filter((c) => c.name === "kc_session");
  expect(copied).toHaveLength(1);
  await laptop.getByRole("button", { name: "Account" }).click();
  await laptop.getByRole("button", { name: "Sign out" }).click();
  await expect(laptop.getByText("You're signed out.")).toBeVisible();
  await laptop.context().addCookies(copied);
  expect(await status(laptop)).toBe(401);
  expect(await status(phone)).toBe(200);
  // The page it opens is the sign-in, not an error.
  await laptop.goto("/w/default");
  await laptop.getByRole("button", { name: "Sign in as Bob Builder" }).click();
  await expect(laptop.getByRole("button", { name: "Account" })).toContainText("Bob Builder");

  // Alice, an Owner, signs Bob out of both.
  await alice.getByRole("button", { name: "Admin", exact: true }).click();
  const admin = alice.getByRole("dialog", { name: "Admin" });
  await expect(admin.getByRole("button", { name: "Sign out Alice Admin" })).toHaveCount(0);
  await admin.getByRole("button", { name: "Sign out Bob Builder" }).click();
  const confirm = alice.getByRole("dialog", { name: "Sign Bob Builder out everywhere?" });
  await expect(confirm).toContainText("They stay a member");
  await shot(alice, "admin/sign-out-member");
  await confirm.getByRole("button", { name: "Sign out" }).click();
  await expect(confirm).toHaveCount(0);
  await expect(alice.getByText(/Ended \d+ sign-ins of Bob Builder\./)).toBeVisible();
  expect([await status(laptop), await status(phone)]).toEqual([401, 401]);
  await admin.getByRole("button", { name: /^Activity/ }).click();
  await expect(admin).toContainText("signed Bob Builder out everywhere");

  // Bob signs in again in both, and then out of both himself.
  for (const page of [laptop, phone]) {
    await page.goto("/");
    await page.getByRole("button", { name: "Sign in as Bob Builder" }).click();
    await expect(page.getByRole("button", { name: "Account" })).toContainText("Bob Builder");
  }
  await phone.getByRole("button", { name: "Settings" }).click();
  await shot(phone, "settings/sign-out-everywhere");
  await phone.getByRole("dialog", { name: "Settings" }).getByRole("button", { name: "Sign out everywhere" }).click();
  await expect(phone.getByText("You're signed out in every browser.")).toBeVisible();
  expect([await status(laptop), await status(phone)]).toEqual([401, 401]);

  for (const page of [alice, laptop, phone]) await page.context().close();
});

test("signing out everywhere from a stale tab doesn't claim the other browsers are signed out", async ({ browser }) => {
  const stale = await signIn(browser, "Bob Builder");
  const live = await signIn(browser, "Bob Builder");
  const session = async () => (await stale.context().cookies()).filter((c) => c.name === "kc_session");

  for (const cookie of ["ended", "gone"]) {
    // The tab stays open on Settings while its own sign-in ends.
    await stale.getByRole("button", { name: "Settings" }).click();
    const signOut = stale.getByRole("dialog", { name: "Settings" }).getByRole("button", { name: "Sign out everywhere" });
    await expect(signOut).toBeVisible();
    const kept = await session();
    expect(kept).toHaveLength(1);
    expect((await stale.request.post("/api/auth/logout")).status()).toBe(200);
    expect(await session()).toEqual([]);
    if (cookie === "ended") await stale.context().addCookies(kept);

    await signOut.click();
    await expect(stale.getByText("You're signed out in this browser. The server couldn't end your other sign-ins")).toBeVisible();
    expect(await session(), "this browser's cookie goes all the same").toEqual([]);
    expect((await api(live).get("/api/files")).status(), "the other browser is still signed in").toBe(200);

    await stale.goto("/");
    await stale.getByRole("button", { name: "Sign in as Bob Builder" }).click();
    await expect(stale.getByRole("button", { name: "Account" })).toContainText("Bob Builder");
  }

  for (const page of [stale, live]) await page.context().close();
});

test("a sign-in finishes only in the browser that started it, with the provider's own answer", async ({ playwright, baseURL }) => {
  // One browser starts signing in; the provider's answer comes back changed in one way each time.
  const attempt = async ({ form = {}, query = {}, forget = false }: {
    /** What the provider is asked for instead of what the app sent. */
    form?: Record<string, string>;
    /** What the browser brings back instead of what the provider sent; "" leaves it out. */
    query?: Record<string, string>;
    /** Come back without the cookie that remembers the attempt. */
    forget?: boolean;
  } = {}) => {
    const browser = await playwright.request.newContext({ baseURL });
    const start = await browser.get("/api/auth/login", { maxRedirects: 0 });
    const asked = Object.fromEntries(new URL(start.headers().location).searchParams);
    const answer = await browser.post(new URL("/authorize", start.headers().location).href, {
      form: { ...asked, user: "bob", ...form },
      maxRedirects: 0,
    });
    const back = new URL(answer.headers().location);
    for (const [name, value] of Object.entries(query)) {
      if (value) back.searchParams.set(name, value);
      else back.searchParams.delete(name);
    }
    const from = forget ? await playwright.request.newContext({ baseURL }) : browser;
    const done = await from.get(back.href, { maxRedirects: 0 });
    const signedIn = (await from.storageState()).cookies.some((c) => c.name === "kc_session");
    for (const context of new Set([browser, from])) await context.dispose();
    return { status: done.status(), signedIn };
  };

  expect(await attempt()).toEqual({ status: 307, signedIn: true });
  const refused = { status: 400, signedIn: false };
  expect(await attempt({ query: { state: "" } }), "no state").toEqual(refused);
  expect(await attempt({ query: { state: "another-attempt" } }), "another attempt's state").toEqual(refused);
  expect(await attempt({ form: { nonce: "another-attempt" } }), "an ID token made for another attempt").toEqual(refused);
  expect(await attempt({ form: { code_challenge: "another-attempt" } }), "a code for another attempt's PKCE verifier").toEqual(refused);
  expect(await attempt({ forget: true }), "a browser that started nothing").toEqual(refused);
});

test("the workspace inventory is for the deployment's admins, who add Owners but never themselves", async ({ browser }) => {
  // PLATFORM_ADMINS names Alice here (playwright.config.ts).
  const alice = await signIn(browser, "Alice Admin");
  const bob = await signIn(browser, "Bob Builder");
  const name = `Inventory lab ${Date.now()}`;
  const created = await api(alice).post("/api/workspaces", { data: { name } });
  expect(created.status()).toBe(201);

  // Bob isn't an admin: no menu item, and the page refuses him.
  await bob.goto("/platform");
  await expect(bob.getByTestId("platform-page").getByRole("alert")).toContainText("Only platform admins can open this page.");
  await expect(bob.getByRole("table", { name: "Workspaces" })).toHaveCount(0);

  // Alice opens it from the switcher: her new workspace, with her as its Owner, and no content.
  await alice.getByRole("button", { name: "Switch workspace" }).click();
  await alice.getByRole("menuitem", { name: "Platform admin" }).click();
  await expect(alice).toHaveURL(/\/platform$/);
  const inventory = alice.getByRole("table", { name: "Workspaces" });
  await alice.getByRole("searchbox", { name: "Find a workspace" }).fill(name);
  await expect(inventory.getByRole("row")).toHaveCount(2);
  await expect(inventory.getByRole("list", { name: `Owners of ${name}` })).toContainText("Alice Admin");
  await expect(inventory.getByRole("row", { name })).toContainText("by Alice Admin");

  // She can't make herself an Owner, and someone who never signed in can't be found.
  await inventory.getByRole("button", { name: `Add an Owner to ${name}` }).click();
  const add = alice.getByRole("dialog", { name: `Add an Owner to ${name}` });
  await add.getByLabel("Their email").fill("nobody-yet@example.com");
  await add.getByRole("button", { name: "Find" }).click();
  await expect(add.getByRole("alert")).toContainText("Nobody with that email has signed in yet");
  await add.getByLabel("Their email").fill("alice@example.com");
  await add.getByRole("button", { name: "Find" }).click();
  await add.getByRole("button", { name: "Make Owner" }).click();
  await expect(add.getByRole("alert")).toContainText("can't make themselves Owners");

  // Bob, who isn't a member, becomes an Owner. Alice, active, holds Full access, so it isn't preselected.
  await add.getByLabel("Their email").fill("BOB@example.com");
  await add.getByRole("button", { name: "Find" }).click();
  await expect(add).toContainText("bob@example.com");
  await expect(add.getByLabel(/Also give them Full access/)).not.toBeChecked();
  await shot(alice, "platform/workspaces-add-owner");
  await add.getByRole("button", { name: "Make Owner" }).click();
  await expect(add).toHaveCount(0);
  await expect(alice.getByRole("status")).toContainText(`Bob Builder is now an Owner of ${name}.`);
  await expect(inventory.getByRole("list", { name: `Owners of ${name}` })).toContainText("Bob Builder");
  await alice.getByRole("searchbox", { name: "Find a workspace" }).fill("");
  await shot(alice, "platform/workspaces");
  await alice.context().addCookies([
    { name: "knowledge-chatroom.locale", value: "zh-TW", url: new URL("/", alice.url()).href },
  ]);
  await alice.reload();
  await alice.getByRole("searchbox", { name: "搜尋工作區" }).fill(name);
  const table = alice.getByRole("table", { name: "工作區" });
  await expect(table.getByRole("list", { name: `${name} 的擁有者` })).toContainText("Bob Builder");
  await expect(table.getByRole("button", { name: `為 ${name} 新增擁有者` })).toBeVisible();
  await shot(alice, "platform/workspaces-zh-tw");

  // Bob now has it, as an Owner.
  const mine = (await (await api(bob).get("/api/workspaces")).json()) as { workspaces: { name: string; role: string }[] };
  expect(mine.workspaces.find((w) => w.name === name)?.role).toBe("owner");

  await alice.context().close();
  await bob.context().close();
});

test("a platform admin the server names adds and removes others, who can't", async ({ browser }) => {
  // PLATFORM_ADMINS names Alice here (playwright.config.ts).
  const alice = await signIn(browser, "Alice Admin");
  const bob = await signIn(browser, "Bob Builder");

  // From Settings, to the Admins section: Alice is named on the server, so she can't be removed here.
  await alice.getByTestId("settings-button").click();
  const settings = alice.getByTestId("settings-dialog");
  // Every section shows which version this is, as a report does.
  const { version } = JSON.parse(readFileSync("apps/web/package.json", "utf8")) as { version: string };
  await expect(settings).toContainText(`Version ${version}`);
  await settings.getByRole("button", { name: "Platform", exact: true }).click();
  await shot(alice, "settings/version");
  await settings.getByRole("button", { name: "Open" }).click();
  await expect(alice).toHaveURL(/\/platform$/);
  const sections = alice.getByRole("navigation", { name: "Platform sections" });
  await sections.getByRole("link", { name: "Admins" }).click();
  await expect(alice).toHaveURL(/\/platform\/admins$/);
  const admins = alice.getByRole("table", { name: "Admins" });
  await expect(admins.getByRole("row", { name: "Alice Admin" })).toContainText("Set on the server");
  await expect(admins.getByRole("button", { name: "Remove Alice Admin" })).toHaveCount(0);

  // She adds Bob, found by his email.
  await alice.getByRole("button", { name: "Add an admin" }).click();
  const add = alice.getByRole("dialog", { name: "Add an admin" });
  await add.getByLabel("Their email").fill("alice@example.com");
  await add.getByRole("button", { name: "Find" }).click();
  await expect(add.getByTestId("found-person")).toContainText("Already a platform admin.");
  await expect(add.getByRole("button", { name: "Make platform admin" })).toBeDisabled();
  await add.getByLabel("Their email").fill("bob@example.com");
  await expect(add.getByTestId("found-person")).toHaveCount(0);
  await add.getByRole("button", { name: "Find" }).click();
  await expect(add.getByTestId("found-person")).toContainText("Bob Builder");
  await shot(alice, "platform/admins-add");
  await add.getByRole("button", { name: "Make platform admin" }).click();
  await expect(add).toHaveCount(0);
  await expect(alice.getByRole("status")).toContainText("Bob Builder is now a platform admin.");
  await expect(admins.getByRole("row", { name: "Bob Builder" })).toContainText("Added by Alice Admin");
  await shot(alice, "platform/admins");

  // Bob's page is already open: his switcher offers the page the next time it is opened.
  await bob.getByRole("button", { name: "Switch workspace" }).click();
  await bob.getByRole("menuitem", { name: "Platform admin" }).click();
  await expect(bob.getByRole("table", { name: "Workspaces" })).toBeVisible();
  await bob.getByRole("link", { name: "Admins" }).click();
  await expect(bob.getByRole("row", { name: "Bob Builder" })).toBeVisible();
  await expect(bob.getByTestId("platform-page")).toContainText("Only admins set on the server");
  await expect(bob.getByRole("button", { name: /^(Add an admin|Remove)/ })).toHaveCount(0);

  // Bob opens Activity, told there is another page so he has something to ask for.
  let pagesRefused = false;
  let asked = 0;
  await bob.route("**/api/platform/activity*", async (route) => {
    asked++;
    if (pagesRefused) return route.fulfill({ status: 403, json: { error: "Refused" } });
    const answer = await route.fetch();
    if (!answer.ok()) return route.fulfill({ response: answer });
    return route.fulfill({ response: answer, json: { ...(await answer.json()), next: "1" } });
  });
  const bobsPage = bob.getByTestId("platform-page");
  await bob.getByRole("link", { name: "Activity" }).click();
  const seenByBob = bob.getByRole("list", { name: "Activity" });
  await expect(seenByBob).toContainText("Alice Admin made Bob Builder a platform admin");

  // Refused although he is still one: the page asks once more, then stays closed, not in a loop.
  pagesRefused = true;
  asked = 0;
  await bob.getByRole("button", { name: "Show more" }).click();
  await expect(bobsPage.getByRole("alert")).toContainText("This page isn't available right now.");
  await expect(seenByBob).toHaveCount(0);
  expect(asked).toBe(2);
  pagesRefused = false;
  await bob.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(seenByBob).toContainText("Alice Admin made Bob Builder a platform admin");

  // Alice removes him while he has it open.
  await admins.getByRole("button", { name: "Remove Bob Builder" }).click();
  const remove = alice.getByRole("dialog", { name: "Remove Bob Builder" });
  await expect(remove).toContainText("stops being a platform admin right away");
  await remove.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(alice.getByRole("status")).toContainText("Bob Builder is no longer a platform admin.");
  // His next request is refused: what he had loaded goes, though asking who he is fails.
  await bob.route("**/api/platform", (route) => route.fulfill({ status: 503, json: { error: "Starting" } }));
  await bob.getByRole("button", { name: "Show more" }).click();
  await expect(bobsPage.getByRole("alert")).toContainText("This page isn't available right now.");
  await expect(seenByBob).toHaveCount(0);
  await expect(bob.getByRole("navigation", { name: "Platform sections" })).toHaveCount(0);
  // Looking at the page again, with an answer this time, says why.
  await bob.unroute("**/api/platform");
  await bob.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(bobsPage.getByRole("alert")).toContainText("Only platform admins can open this page.");
  await expect(seenByBob).toHaveCount(0);

  // Both changes are in Activity.
  await sections.getByRole("link", { name: "Activity" }).click();
  const activity = alice.getByRole("list", { name: "Activity" }).getByRole("listitem");
  await expect(activity.nth(0)).toContainText("Alice Admin removed Bob Builder as a platform admin");
  await expect(activity.nth(1)).toContainText("Alice Admin made Bob Builder a platform admin");
  await shot(alice, "platform/activity");

  // On a phone, in the dark theme and Chinese, the page itself doesn't scroll sideways.
  await alice.context().addCookies([
    { name: "knowledge-chatroom.locale", value: "zh-TW", url: new URL("/", alice.url()).href },
  ]);
  await alice.emulateMedia({ colorScheme: "dark" });
  await alice.setViewportSize({ width: 390, height: 844 });
  await alice.goto("/platform/admins");
  await expect(alice.getByRole("row", { name: "Alice Admin" })).toContainText("由伺服器設定");
  expect(await alice.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await shot(alice, "platform/admins-phone");

  await alice.context().close();
  await bob.context().close();
});

test("the Admin panel is one place to manage a workspace, and a Member only gets their own pipelines", async ({ browser }) => {
  const alice = await signIn(browser, "Alice Admin");
  const bob = await signIn(browser, "Bob Builder");
  const name = `Panel lab ${Date.now()}`;
  const made = await api(alice).post("/api/workspaces", { data: { name } });
  expect(made.status()).toBe(201);
  const lab = (await made.json()) as { id: string; slug: string };
  const inLab = inWorkspace(alice.request, lab.id);
  const me = ((await (await inWorkspace(bob.request, home).get("/api/access")).json()) as { me: { id: string } }).me.id;
  expect((await inLab.post(`/api/workspaces/${lab.id}/members`, { data: { userId: me, role: "member", access: "viewer" } })).status()).toBe(201);
  for (const [page, title] of [[inLab, "Alice's import"], [inLab, "Alice's backup"], [inWorkspace(bob.request, lab.id), "Bob's import"]] as const) {
    const pipeline = await page.post("/api/pipelines", { data: { name: title, places: null, operations: ["read"] } });
    expect(pipeline.status()).toBe(201);
  }
  // More changes than Activity shows at once.
  const groups: string[] = [];
  for (let i = 1; i <= 52; i++) {
    const group = await inLab.post("/api/access/groups", { data: { parentId: null, name: `Shift ${i}` } });
    groups.push(((await group.json()) as { id: string }).id);
  }
  expect((await inLab.put(`/api/access/groups/${groups[6]}/members/${me}`)).ok()).toBe(true);

  /** Holds back the answer to one kind of request until the function it gives is called. */
  const hold = async (page: Page, path: string, method = "POST") => {
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route(path, async (route) => {
      if (route.request().method() === method) await held;
      await route.continue();
    });
    return async () => {
      const answered = page.waitForResponse((res) => res.request().method() === method && res.url().includes("/api/pipelines"));
      release();
      await answered;
      await page.unroute(path);
    };
  };

  // Bob, a Member, has his own pipelines in the menu, and no way to the panel or to Alice's.
  await bob.goto(`/w/${lab.slug}`);
  await bob.getByRole("button", { name: "Switch workspace" }).click();
  await expect(bob.getByRole("menuitem", { name: "Workspace settings" })).toHaveCount(0);
  await bob.getByRole("menuitem", { name: "Pipelines" }).click();
  const his = bob.getByRole("dialog", { name: "Pipelines" });
  await expect(his.getByRole("listitem", { name: "Bob's import" })).toBeVisible();
  await expect(his).not.toContainText("Alice's import");
  await expect(his.getByRole("group", { name: "Whose pipelines" })).toHaveCount(0);
  const hisKey = await hold(bob, "**/api/pipelines/*/keys");
  await his.getByRole("button", { name: "New key" }).click();
  await expect(his.getByRole("button", { name: "New pipeline" })).toBeDisabled();
  await his.getByRole("button", { name: "Close" }).click();
  await expect(his).toBeVisible();
  await hisKey();
  await expect(his.getByRole("region", { name: "The key for Bob's import" })).toContainText("You won't see this key again");
  await expect(bob.getByRole("dialog", { name: "Admin" })).toHaveCount(0);

  // Alice's menu opens the panel at the matching section.
  await alice.goto(`/w/${lab.slug}`);
  await alice.getByRole("button", { name: "Switch workspace" }).click();
  await alice.getByRole("menuitem", { name: "Pipelines" }).click();
  const admin = alice.getByRole("dialog", { name: "Admin" });
  const sections = admin.getByRole("navigation", { name: "Admin sections" });
  await expect(sections.getByRole("button", { name: "Pipelines" })).toHaveAttribute("aria-current", "page");
  await admin.getByRole("button", { name: "Everyone's" }).click();
  await expect(admin.getByRole("listitem", { name: "Bob's import" })).toBeVisible();
  await shot(alice, "admin/pipelines");
  // While a key is being made, nothing takes the panel away from it: not another section's
  // change, Close or Escape.
  const stays = async () => {
    for (const section of ["Settings", "Activity"]) await expect(sections.getByRole("button", { name: section })).toBeDisabled();
    await admin.getByRole("button", { name: "Close" }).click();
    // Chrome closes a dialog that keeps refusing Escape.
    for (let i = 0; i < 4; i++) await alice.keyboard.press("Escape");
    await expect(admin).toBeVisible();
  };
  const keyMade = await hold(alice, "**/api/pipelines/*/keys");
  await admin.getByRole("listitem", { name: "Alice's import" }).getByRole("button", { name: "New key" }).click();
  await stays();
  // Nor another pipeline made meanwhile, which would end first.
  await expect(admin.getByRole("button", { name: "New pipeline" })).toBeDisabled();
  await keyMade();
  // A key that shows only once is still there after a look at another section.
  const secret = await admin.getByTestId("pipeline-secret").textContent();
  await sections.getByRole("button", { name: "Settings" }).click();
  await expect(admin.getByTestId("pipeline-secret")).toBeHidden();
  await expect(admin.getByRole("form", { name: "Rename the workspace" })).toBeVisible();
  await shot(alice, "admin/settings");
  await sections.getByRole("button", { name: "Pipelines" }).click();
  await expect(admin.getByTestId("pipeline-secret")).toHaveText(secret!);
  await admin.getByRole("button", { name: "Done" }).click();
  // The same for a new pipeline, whose first key is in the answer.
  const pipelineMade = await hold(alice, "**/api/pipelines");
  await admin.getByRole("button", { name: "New pipeline" }).click();
  const form = admin.getByRole("form", { name: "New pipeline" });
  await form.getByRole("textbox", { name: "Name" }).fill("Alice's export");
  await form.getByRole("button", { name: "Make pipeline" }).click();
  await stays();
  // Its list is read again after its key shows. That ending doesn't let go of a key asked for since.
  const listed = await hold(alice, "**/api/pipelines?all", "GET");
  await pipelineMade();
  await expect(admin.getByRole("region", { name: "The key for Alice's export" })).toBeVisible();
  await admin.getByRole("button", { name: "Done" }).click();
  const laterKey = await hold(alice, "**/api/pipelines/*/keys");
  await admin.getByRole("listitem", { name: "Alice's backup" }).getByRole("button", { name: "New key" }).click();
  await listed();
  await expect(admin.getByRole("listitem", { name: "Alice's export" })).toBeVisible();
  await stays();
  await laterKey();
  await expect(admin.getByRole("region", { name: "The key for Alice's backup" })).toBeVisible();
  await admin.getByRole("button", { name: "Done" }).click();

  // People are found by name, email or group.
  await sections.getByRole("button", { name: /^People/ }).click();
  const table = admin.getByRole("table", { name: "People" });
  const search = admin.getByRole("searchbox", { name: "Search people" });
  await search.fill("shift 7");
  await expect(table.getByRole("row")).toHaveCount(2);
  await expect(table).toContainText("Bob Builder");
  await expect(admin).toContainText("1 of 2");
  await shot(alice, "admin/people-search");
  await search.fill("nobody here");
  await expect(admin).toContainText("Nobody matches this search.");
  await expect(table).toBeHidden();
  // Escape clears the search, then closes only the dialog in front, then the panel.
  await search.press("Escape");
  await expect(search).toHaveValue("");
  await expect(table.getByRole("row")).toHaveCount(3);
  await admin.getByRole("button", { name: "Remove Bob Builder" }).click();
  const removal = alice.getByRole("dialog", { name: "Remove Bob Builder?" });
  await expect(removal).toContainText("What goes");
  // Tab stays in the dialog in front.
  for (let i = 0; i < 8; i++) {
    await alice.keyboard.press("Tab");
    expect(await alice.evaluate(() => document.activeElement?.closest("dialog")?.getAttribute("aria-label"))).toBe("Remove Bob Builder?");
  }
  await alice.keyboard.press("Escape");
  await expect(removal).toHaveCount(0);
  await expect(admin).toBeVisible();

  // Activity comes a page at a time, by kind and by who did it.
  await sections.getByRole("button", { name: "Activity" }).click();
  const changes = admin.getByRole("list", { name: "Activity" }).getByRole("listitem");
  await expect(changes).toHaveCount(50);
  await expect(admin.getByText("created the group Shift 1", { exact: true })).toHaveCount(0);
  // A change made meanwhile doesn't move the next page.
  await inLab.post("/api/access/groups", { data: { parentId: null, name: "Late shift" } });
  await admin.getByRole("button", { name: "Show more" }).click();
  // The button has another name while it loads, so the next page is waited for itself.
  await expect(changes.nth(50)).toBeVisible();
  await expect(admin.getByRole("button", { name: "Show more" })).toHaveCount(0);
  const texts = await changes.allTextContents();
  for (let i = 1; i <= 52; i++) expect(texts.filter((t) => t.endsWith(`created the group Shift ${i}`)), `Shift ${i}`).toHaveLength(1);
  await admin.getByRole("combobox", { name: "Kind of change" }).selectOption({ label: "Pipelines" });
  await expect(changes).toHaveCount(7);
  await admin.getByRole("combobox", { name: "Made by" }).selectOption({ label: "By Bob Builder" });
  await expect(changes).toHaveCount(2);
  await expect(changes.first()).toContainText("Bob Builder made a key for the pipeline Bob's import");
  await shot(alice, "admin/activity-filtered");
  await admin.getByRole("combobox", { name: "Kind of change" }).selectOption({ label: "Groups" });
  await expect(admin).toContainText("No changes match these filters.");
  await alice.keyboard.press("Escape");
  await expect(admin).toHaveCount(0);

  // On a phone, in Chinese and in the dark.
  await alice.setViewportSize({ width: 390, height: 844 });
  await alice.emulateMedia({ colorScheme: "dark" });
  await alice.context().addCookies([{ name: "knowledge-chatroom.locale", value: "zh-TW", url: alice.url() }]);
  await alice.reload();
  await alice.getByRole("button", { name: "切換工作區" }).click();
  await alice.getByRole("menuitem", { name: "工作區設定" }).click();
  await alice.getByRole("navigation", { name: "管理選單" }).getByRole("button", { name: "活動紀錄" }).click();
  await expect(alice.getByRole("button", { name: "顯示更多" })).toBeVisible();
  await shot(alice, "admin/activity-dark-phone-zh-tw");

  await alice.context().close();
  await bob.context().close();
});

test("on a phone, the top bar in Japanese keeps Share and Admin on one line and named", async ({ browser }) => {
  const alice = await signIn(browser, "Alice Admin");
  // A workspace of her own: in the default one she may be a Member by now, without either button.
  const made = await api(alice).post("/api/workspaces", { data: { name: `Phone lab ${Date.now()}` } });
  expect(made.status()).toBe(201);
  const { slug } = (await made.json()) as { slug: string };
  await alice.context().addCookies([
    { name: "knowledge-chatroom.locale", value: "ja", url: new URL("/", alice.url()).href },
  ]);
  await alice.setViewportSize({ width: 390, height: 844 });
  await alice.goto(`/w/${slug}`);
  for (const name of ["共有", "管理者"]) {
    const button = alice.getByRole("button", { name, exact: true });
    await expect(button).toBeInViewport({ ratio: 1 });
    // A label that breaks one character per line grows past the button's own height.
    expect(await button.evaluate((el) => el.scrollHeight <= el.clientHeight), name).toBe(true);
  }
  await expect(alice.getByRole("button", { name: "アカウント" })).toBeInViewport({ ratio: 1 });
  await shot(alice, "workspace/header-phone-ja");
  await alice.context().close();
});

test("restricting a node: the preview, the lock, and who keeps it", async ({ browser }) => {
  const alice = await signIn(browser, "Alice Admin");
  const bob = await signIn(browser, "Bob Builder");
  // A workspace of Alice's (PLATFORM_ADMINS names her), with Bob a Member who can view everything.
  const created = await api(alice).post("/api/workspaces", { data: { name: `Restricted lab ${Date.now()}` } });
  expect(created.status()).toBe(201);
  const ws = (await created.json()) as { id: string; slug: string };
  const inWs = { "X-Knowledge-Workspace": ws.id };
  const bobId = ((await (await api(bob).get("/api/access")).json()) as { me: { id: string } }).me.id;
  const joined = await api(alice).post(`/api/workspaces/${ws.id}/members`, {
    data: { userId: bobId, role: "member", access: "viewer" },
  });
  expect(joined.status()).toBe(201);
  const node = async (parentId: string | null, name: string) => {
    const made = await api(alice).post("/api/nodes", { headers: inWs, data: { parentId, name } });
    expect(made.status()).toBe(201);
    return ((await made.json()) as { id: string }).id;
  };
  const processId = await node(null, "Process");
  const recipes = await node(processId, "Customer recipes");
  const wrote = await api(alice).put(`/api/files/recipe.md?node=${recipes}`, {
    headers: { ...inWs, "Content-Type": "text/markdown" },
    data: "# Recipe\n\nChamber pressure 4 mTorr.",
  });
  expect(wrote.status()).toBe(200);

  // A group of Bob's can view Process too.
  const group = await api(alice).post("/api/access/groups", { headers: inWs, data: { parentId: null, name: "Process team" } });
  expect(group.status()).toBe(201);
  const teamId = ((await group.json()) as { id: string }).id;
  expect((await api(alice).put(`/api/access/groups/${teamId}/members/${bobId}`, { headers: inWs })).ok()).toBe(true);
  const teamGrant = await api(alice).post("/api/access/grants", {
    headers: inWs,
    data: { node: processId, principalType: "group", principalId: teamId, role: "viewer" },
  });
  expect(teamGrant.ok()).toBe(true);

  // Bob can open it, through the workspace.
  await bob.goto(`/w/${ws.slug}`);
  await showPlaces(bob);
  const bobTree = bob.getByRole("tree", { name: "Knowledge tree" });
  await expect(bobTree.getByTestId("knowledge-node").filter({ hasText: "Customer recipes" })).toBeVisible();

  // Alice opens Sharing there: Who has access says why Bob can.
  await alice.goto(`/w/${ws.slug}`);
  await showPlaces(alice);
  const aliceTree = alice.getByRole("tree", { name: "Knowledge tree" });
  const recipesRow = aliceTree.getByTestId("knowledge-node").filter({ hasText: "Customer recipes" });
  await recipesRow.click();
  await expect(alice.getByRole("navigation", { name: "Location" })).toContainText("Customer recipes");
  await alice.getByRole("button", { name: "Share", exact: true }).click();
  const share = alice.getByRole("dialog", { name: "Share Customer recipes" });
  const who = share.getByRole("region", { name: "Who has access" });
  await expect(who).toContainText("Bob Builder");
  await expect(who).toContainText("on the workspace");

  // Restrict previews who loses access, with nobody kept unless ticked.
  await share.getByRole("button", { name: "Restrict…" }).click();
  const preview = share.getByRole("region", { name: "Restrict Customer recipes" });
  await expect(preview).toContainText("These people will lose access");
  await expect(preview.getByRole("list", { name: "Losing access", exact: true })).toContainText(
    "Can view → No access, from access through Process team on Process",
  );
  await expect(preview).not.toContainText("Alice Admin");
  await expect(preview.getByRole("checkbox", { name: "Keep Bob Builder at Can view" })).not.toBeChecked();
  // Groups whose access from higher up stops are listed too, also unchecked.
  await expect(preview.getByRole("list", { name: "Groups losing access" })).toContainText("Can view on Process");
  await expect(preview.getByRole("checkbox", { name: "Keep Process team at Can view" })).not.toBeChecked();
  await shot(alice, "access/restrict-confirm");
  await preview.getByRole("button", { name: "Restrict", exact: true }).click();
  await expect(share).toContainText("Access from higher up stops here.");
  await expect(who).toContainText("Inheritance stops here");
  await expect(who).not.toContainText("Bob Builder");
  await shot(alice, "access/restricted-sharing");
  await share.getByRole("button", { name: "Close" }).click();

  // The lock shows in the tree and the breadcrumb.
  await expect(recipesRow.getByRole("img", { name: "Restricted" })).toBeVisible();
  await expect(alice.getByRole("navigation", { name: "Location" }).getByRole("img", { name: "Restricted" })).toBeVisible();
  await shot(alice, "access/restricted-lock");

  // Bob loses it from his open tree, and a link to it finds nothing.
  await expect(bobTree.getByTestId("knowledge-node").filter({ hasText: "Customer recipes" })).toHaveCount(0);
  await expect(bobTree.getByTestId("knowledge-node").filter({ hasText: "Process" })).toBeVisible();
  expect((await api(bob).get(`/api/files/recipe.md?node=${recipes}`, { headers: inWs })).status()).toBe(404);

  // As an Admin he sees that it exists and who has access, not its content.
  const promote = (role: string) =>
    api(alice).patch(`/api/workspaces/${ws.id}/members/${bobId}`, { data: { role } });
  expect((await promote("admin")).status()).toBe(200);
  await bob.reload();
  await showPlaces(bob);
  const lockedRow = bobTree.getByTestId("knowledge-node").filter({ hasText: "Customer recipes" });
  await expect(lockedRow.getByRole("img", { name: "Restricted" })).toBeVisible();
  await lockedRow.click();
  const view = bob.getByRole("dialog", { name: "Customer recipes" });
  await expect(view).toContainText("Restricted. You can see who has access but not its content.");
  await expect(view.getByRole("region", { name: "Who has access" })).toContainText("Alice Admin");
  await expect(view.getByRole("button", { name: "Take over…" })).toHaveCount(0);
  await bob.mouse.move(900, 600);
  await shot(bob, "access/restricted-admin-view");
  await view.getByRole("button", { name: "Close" }).click();

  // As an Owner he can take it over, after a confirmation; Alice sees that he did.
  expect((await promote("owner")).status()).toBe(200);
  await bob.reload();
  await showPlaces(bob);
  await lockedRow.click();
  await view.getByRole("button", { name: "Take over…" }).click();
  await expect(view).toContainText("everyone who can open it will see that you took over");
  await view.getByRole("button", { name: "Take over", exact: true }).click();
  await expect(view).toHaveCount(0);
  await expect(bob.getByRole("navigation", { name: "Location" })).toContainText("Customer recipes");
  await showFiles(bob);
  await bob.getByRole("treeitem", { name: /recipe\.md/ }).click();
  await expect(bob.getByTestId("file-preview")).toContainText("Chamber pressure 4 mTorr.");
  // Everyone inside sees it beside the breadcrumb, not only in Sharing.
  const notice = alice.getByRole("navigation", { name: "Location" }).getByText("Taken over by Bob Builder");
  await expect(notice).toBeVisible();
  await expect(notice).toHaveAttribute("title", /^Bob Builder took over Customer recipes on /);
  await shot(alice, "access/restricted-takeover-notice");
  await alice.getByRole("button", { name: "Share", exact: true }).click();
  await expect(share).toContainText(/Bob Builder took over on/);
  // A long list of who has access scrolls inside the dialog, so Restrict stays reachable.
  await expect(share).toHaveCSS("overflow-y", "auto");
  await expect(who).toContainText("took over on");

  await alice.context().close();
  await bob.context().close();
});

/**
 * A workspace of Alice's with Bob a Member who can view everything, a node
 * Etch, and Alice's shared Experiment "Overnight sweep" with a finished Run.
 */
async function discussionLab(alice: Page, bob: Page) {
  const created = await api(alice).post("/api/workspaces", { data: { name: `Discussion lab ${Date.now()}` } });
  expect(created.status()).toBe(201);
  const ws = (await created.json()) as { id: string; slug: string };
  const inWs = { "X-Knowledge-Workspace": ws.id };
  const bobId = ((await (await api(bob).get("/api/access")).json()) as { me: { id: string } }).me.id;
  expect(
    (await api(alice).post(`/api/workspaces/${ws.id}/members`, { data: { userId: bobId, role: "member", access: "viewer" } })).status(),
  ).toBe(201);
  const made = await api(alice).post("/api/nodes", { headers: inWs, data: { parentId: null, name: "Etch" } });
  expect(made.status()).toBe(201);
  const etch = ((await made.json()) as { id: string }).id;
  const exp = await api(alice).post("/api/experiments", { headers: inWs, data: { nodeId: etch, title: "Overnight sweep" } });
  expect(exp.status()).toBe(201);
  const x = ((await exp.json()) as { id: string }).id;
  expect((await api(alice).patch(`/api/experiments/${x}`, { headers: inWs, data: { status: "shared" } })).ok()).toBe(true);
  const started = await api(alice).post(`/api/experiments/${x}/runs`, { headers: inWs, data: { params: { power: 300 } } });
  expect(started.status()).toBe(201);
  const run = ((await started.json()) as { id: string }).id;
  expect(
    (await api(alice).post(`/api/runs/${run}/finish`, { headers: inWs, data: { results: { rate: 42.5 }, state: "done" } })).ok(),
  ).toBe(true);
  return { ws, inWs, etch, x, run };
}

test("two people discuss a Run, resolve the thread, and its conclusion is accepted into Knowledge", async ({ browser }) => {
  const alice = await signIn(browser, "Alice Admin");
  const bob = await signIn(browser, "Bob Builder");
  const { ws, inWs, etch, x } = await discussionLab(alice, bob);

  // Bob, who can only view Etch, discusses Run 1.
  // A finished Run opens on its report; the Experiment's name opens its panel.
  await bob.goto(`/w/${ws.slug}?experiment_id=${x}`);
  await bob.getByRole("navigation", { name: "Location" }).getByRole("button", { name: "Overnight sweep" }).click();
  const bobPanel = bob.getByTestId("experiment-panel");
  await bobPanel.getByTestId("run").getByRole("button", { name: /Run 1/ }).click();
  await bobPanel.getByRole("button", { name: "Discuss this Run" }).click();
  const newThread = bobPanel.getByRole("form", { name: "New thread" });
  await expect(newThread).toContainText("On Run 1");
  await newThread.getByRole("textbox", { name: "New thread" }).fill(
    "The rate rose to **42.5 nm/min** at 300 W. <script>alert(1)</script>\n\nIs power the main driver?",
  );
  await newThread.getByRole("button", { name: "Comment" }).click();
  const bobThread = bobPanel.getByTestId("thread").first();
  await expect(bobThread).toContainText("on Run 1");
  await expect(bobThread.getByTestId("comment-body")).toContainText("42.5 nm/min");
  await expect(bobThread.locator("script")).toHaveCount(0);
  // The Run shows the thread that names it.
  await expect(bobPanel.getByTestId("run").getByLabel("1 thread")).toBeVisible();

  // Alice hears it on her open page, replies, and resolves the thread.
  await alice.goto(`/w/${ws.slug}?experiment_id=${x}`);
  await alice.getByRole("navigation", { name: "Location" }).getByRole("button", { name: "Overnight sweep" }).click();
  const alicePanel = alice.getByTestId("experiment-panel");
  await expect(alicePanel.getByRole("heading", { name: "Discussion · 1 open" })).toBeVisible();
  const aliceThread = alicePanel.getByTestId("thread").first();
  await aliceThread.getByRole("button", { name: "Reply" }).click();
  await aliceThread.getByRole("textbox", { name: "Reply to Bob Builder" }).fill("Yes: the 200 W run was 31 nm/min. Power drives it.");
  await aliceThread.getByRole("button", { name: "Reply", exact: true }).click();
  await expect(aliceThread.getByRole("list", { name: "Replies" })).toContainText("Power drives it.");
  await expect(bobThread.getByRole("list", { name: "Replies" })).toContainText("Power drives it.");
  await bob.mouse.move(600, 500);
  await shot(bob, "runs/discussion-thread");
  await aliceThread.getByRole("button", { name: "Resolve" }).click();
  await expect(alicePanel.getByRole("button", { name: "Resolved thread by Bob Builder" })).toBeVisible();
  await expect(alicePanel.getByRole("heading", { name: "Discussion", exact: true })).toBeVisible();

  // Bob proposes the conclusion to Etch, from the resolved thread.
  const folded = bobPanel.getByRole("button", { name: "Resolved thread by Bob Builder" });
  await expect(folded).toContainText("Bob Builder: The rate rose to 42.5 nm/min at 300 W. alert(1) Is power the main driver?");
  await shot(bob, "runs/discussion-resolved");
  await folded.click();
  await bobThread.getByRole("button", { name: "Propose as conclusion" }).click();
  const form = bobThread.getByRole("form", { name: "Propose as conclusion" });
  await form.getByRole("textbox", { name: "Conclusion" }).fill("Etch rate rises with RF power: 31 nm/min at 200 W, 42.5 at 300 W.");
  const preview = form.getByRole("region", { name: "Preview" });
  await expect(preview).toContainText("conclusions/Overnight sweep.md · new file");
  await expect(preview).toContainText("From the discussion on [Overnight sweep]");
  await preview.scrollIntoViewIfNeeded();
  await shot(bob, "runs/discussion-propose-conclusion");
  await form.getByRole("button", { name: "Propose to Etch" }).click();
  await expect(bobThread.getByTestId("conclusion")).toHaveText("Proposed to Etch · conclusions/Overnight sweep.md · open");

  // Alice reviews it with the discussion beside it, and accepts.
  const location = alice.getByRole("navigation", { name: "Location" });
  await location.getByRole("button", { name: "Etch", exact: true }).click();
  await location.getByRole("button", { name: "1 to review" }).click();
  const card = alice.getByRole("article", { name: "Proposed change to conclusions/Overnight sweep.md" });
  const from = card.getByRole("region", { name: "From a discussion on Overnight sweep" });
  await expect(from).toContainText("Is power the main driver?");
  await expect(from).toContainText("Power drives it.");
  await shot(alice, "runs/discussion-review-conclusion");
  await card.getByRole("button", { name: "Accept" }).click();
  await expect(card).toHaveCount(0);

  // The node has the file, linked back to the thread; the thread says it was accepted.
  const file = await api(alice).get(`/api/files/${encodeURIComponent("conclusions/Overnight sweep.md")}?node=${etch}`, { headers: inWs });
  expect(file.status()).toBe(200);
  const text = await file.text();
  expect(text).toContain("Etch rate rises with RF power");
  expect(text).toContain(`[thread](/?experiment_id=${x}&comment_id=`);
  await expect(bobThread.getByTestId("conclusion")).toHaveText("Proposed to Etch · conclusions/Overnight sweep.md · accepted");

  // Activity says who resolved it.
  await alice.getByRole("button", { name: "Admin", exact: true }).click();
  const admin = alice.getByRole("dialog", { name: "Admin" });
  await admin.getByRole("button", { name: "Activity" }).click();
  await expect(admin.getByRole("list", { name: "Activity" })).toContainText("resolved a thread on Overnight sweep");
  await shot(alice, "runs/discussion-activity");

  await alice.context().close();
  await bob.context().close();
});

test("the discussion keeps what you are writing, and follows changes made elsewhere", async ({ browser }) => {
  test.setTimeout(240_000);
  const alice = await signIn(browser, "Alice Admin");
  const bob = await signIn(browser, "Bob Builder");
  const { ws, inWs, x } = await discussionLab(alice, bob);
  const post = async (page: Page, body: string) => {
    const res = await page.request.post(`/api/experiments/${x}/comments`, { headers: inWs, data: { body } });
    expect(res.status()).toBe(201);
    return ((await res.json()) as { id: string }).id;
  };
  const bobsQuestion = await post(bob, "Is power the main driver?");
  const alicesNote = await post(alice, "Chamber pressure held at 4 mTorr.");
  const bobsAside = await post(bob, "First draft of an aside.");
  expect(
    (await api(bob).patch(`/api/comments/${bobsAside}`, { headers: inWs, data: { body: "An aside, reworded.", editedAt: null } })).ok(),
  ).toBe(true);

  // A conclusion's thread link opens the Experiment's panel at that thread, not its report.
  await bob.goto(`/w/${ws.slug}?experiment_id=${x}&comment_id=${bobsQuestion}`);
  const bobPanel = bob.getByTestId("experiment-panel");
  await expect.soft(bobPanel.locator(`#thread-${bobsQuestion}`)).toBeVisible();
  if (!(await bobPanel.isVisible())) {
    await bob.getByRole("navigation", { name: "Location" }).getByRole("button", { name: "Overnight sweep" }).click();
  }

  // A reply being written stays when someone else resolves the thread.
  const note = bobPanel.locator(`#thread-${alicesNote}`);
  await note.getByRole("button", { name: "Reply" }).click();
  await note.getByRole("textbox", { name: "Reply to Alice Admin" }).fill("Half-written thought");
  expect((await api(alice).post(`/api/comments/${alicesNote}/resolve`, { headers: inWs })).ok()).toBe(true);
  await expect.soft(note).toContainText("Resolved by Alice Admin");
  await expect.soft(note.getByRole("textbox", { name: "Reply to Alice Admin" })).toHaveValue("Half-written thought");

  // While a comment is on its way, its box can't take more text that would be lost.
  await bob.route(`**/api/experiments/${x}/comments`, async (route) => {
    if (route.request().method() === "POST") await new Promise((r) => setTimeout(r, 1500));
    await route.continue();
  });
  const box = bobPanel.getByRole("textbox", { name: "New thread" });
  await box.fill("Sent slowly");
  await bobPanel.getByRole("form", { name: "New thread" }).getByRole("button", { name: "Comment" }).click();
  await expect.soft(box).toHaveAttribute("readonly", "", { timeout: 1000 });
  await expect(bobPanel.getByTestId("thread").filter({ hasText: "Sent slowly" })).toBeVisible();
  await expect(box).toHaveValue("");
  await expect(box).not.toHaveAttribute("readonly", "");
  await bob.unroute(`**/api/experiments/${x}/comments`);

  // Earlier versions on screen go once the comment is removed.
  const aside = bobPanel.locator(`#thread-${bobsAside}`);
  await aside.getByRole("button", { name: "· edited" }).click();
  await expect(aside.getByRole("region", { name: "Earlier versions" })).toContainText("First draft of an aside.");
  expect((await api(alice).delete(`/api/comments/${bobsAside}`, { headers: inWs })).ok()).toBe(true);
  await expect(aside).toContainText("Removed by Alice Admin");
  await expect.soft(aside.getByRole("region", { name: "Earlier versions" })).toHaveCount(0);
  await expect.soft(aside).not.toContainText("First draft of an aside.");

  // A reviewer reading a conclusion's thread sees it as it is now.
  const concluded = await api(bob).post(`/api/comments/${alicesNote}/conclusion`, {
    headers: inWs,
    data: { text: "Pressure was held constant.", mode: "new", base: null },
  });
  expect(concluded.status()).toBe(201);
  await alice.goto(`/w/${ws.slug}`);
  const location = alice.getByRole("navigation", { name: "Location" });
  await showPlaces(alice);
  await alice.getByRole("tree", { name: "Knowledge tree" }).getByTestId("knowledge-node").filter({ hasText: "Etch" }).click();
  await location.getByRole("button", { name: "1 to review" }).click();
  const from = alice.getByRole("region", { name: "From a discussion on Overnight sweep" });
  await expect(from).toContainText("Chamber pressure held at 4 mTorr.");
  expect(
    (await api(alice).patch(`/api/comments/${alicesNote}`, { headers: inWs, data: { body: "Chamber pressure held at 5 mTorr.", editedAt: null } })).ok(),
  ).toBe(true);
  await expect.soft(from).toContainText("Chamber pressure held at 5 mTorr.", { timeout: 10_000 });

  await alice.context().close();
  await bob.context().close();
});

test("a link you can't open shows a page that names nothing, and opens once it is shared", async ({ browser }) => {
  const alice = await signIn(browser, "Alice Admin");
  const bob = await signIn(browser, "Bob Builder");
  const { ws, inWs, etch, x } = await discussionLab(alice, bob);
  // A draft of Alice's, which only she sees for now.
  const made = await api(alice).post("/api/experiments", { headers: inWs, data: { nodeId: etch, title: "Unreleased recipe" } });
  expect(made.status()).toBe(201);
  const draft = ((await made.json()) as { id: string }).id;
  const report = await api(alice).put(`/api/files/report.md?experiment=${draft}`, {
    headers: { ...inWs, "Content-Type": "text/markdown" },
    data: "# Unreleased recipe\n\nChamber pressure 4 mTorr.",
  });
  expect(report.status()).toBe(200);
  // And a restricted node, which Bob can't see at all.
  const node = await api(alice).post("/api/nodes", { headers: inWs, data: { parentId: null, name: "Customer secrets" } });
  expect(node.status()).toBe(201);
  const secrets = ((await node.json()) as { id: string }).id;
  expect((await api(alice).put(`/api/nodes/${secrets}/restriction`, { headers: inWs, data: { restricted: true } })).ok()).toBe(true);

  // Bob opens the draft's link: the page says he can't, and names nothing of it.
  const draftLink = `/w/${ws.slug}?experiment_id=${draft}&comment_id=${draft}`;
  await bob.goto(draftLink);
  const noAccess = bob.getByTestId("link-no-access");
  await expect(noAccess).toContainText("You can't open this experiment");
  await expect(noAccess).toContainText("It doesn't exist, it was deleted, or it isn't shared with you.");
  await expect(bob.locator("body")).not.toContainText("Unreleased recipe");
  await expect(bob.locator("body")).not.toContainText("Chamber pressure");
  // The link stays, so it opens once it is shared.
  await expect(bob).toHaveURL(new RegExp(`experiment_id=${draft}`));
  await bob.mouse.move(600, 500);
  await shot(bob, "access/link-no-access");
  // One that doesn't exist says the same.
  await bob.goto(`/w/${ws.slug}?experiment_id=00000000-0000-4000-8000-000000000000`);
  await expect(noAccess).toContainText("You can't open this experiment");

  expect((await api(alice).patch(`/api/experiments/${draft}`, { headers: inWs, data: { status: "shared" } })).ok()).toBe(true);
  await bob.goto(draftLink);
  await expect(bob.getByRole("navigation", { name: "Location" })).toContainText("Unreleased recipe");
  await expect(noAccess).toHaveCount(0);

  // A link to the list on the restricted node: the same page, naming nothing.
  await bob.goto(`/w/${ws.slug}?list=${secrets}`);
  await expect(noAccess).toContainText("You can't open this place");
  await expect(bob.locator("body")).not.toContainText("Customer secrets");
  // Going home leaves it: the URL no longer names the node, and the list shows every experiment.
  await noAccess.getByRole("button", { name: "Go to the workspace home" }).click();
  await expect(noAccess).toHaveCount(0);
  await expect(bob).not.toHaveURL(/list=/);
  await expect(bob.getByTestId("list-scope")).toHaveText("All experiments");
  // Alice, inside it, opens the same link.
  await alice.goto(`/w/${ws.slug}?list=${secrets}`);
  await expect(alice.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
  await expect(alice.getByTestId("link-no-access")).toHaveCount(0);

  // A link without a workspace, as a conclusion's footer has, opens in the
  // workspace of Bob's that the Experiment is in, not his default one.
  await bob.goto(`/?experiment_id=${x}`);
  await expect(bob).toHaveURL(new RegExp(`/w/${ws.slug}\\?experiment_id=${x}$`));
  await expect(bob.getByRole("navigation", { name: "Location" })).toContainText("Overnight sweep");
  // Signed out first, it does so after sign-in.
  const signedOut = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const fresh = await signedOut.newPage();
  await fresh.goto(`/?experiment_id=${x}`);
  await fresh.getByRole("button", { name: "Sign in as Bob Builder" }).click();
  await expect(fresh).toHaveURL(new RegExp(`/w/${ws.slug}\\?experiment_id=${x}$`));
  await expect(fresh.getByRole("navigation", { name: "Location" })).toContainText("Overnight sweep");

  await signedOut.close();
  await alice.context().close();
  await bob.context().close();
});

test("a chat is shared read-only with a person, updated, and stopped", async ({ browser }) => {
  const alice = await signIn(browser, "Alice Admin");
  const bob = await signIn(browser, "Bob Builder");
  const created = await api(alice).post("/api/workspaces", { data: { name: `Sharing lab ${Date.now()}` } });
  expect(created.status()).toBe(201);
  const ws = (await created.json()) as { id: string; slug: string };
  const inWs = { "X-Knowledge-Workspace": ws.id };
  const bobId = ((await (await api(bob).get("/api/access")).json()) as { me: { id: string } }).me.id;
  const joined = await api(alice).post(`/api/workspaces/${ws.id}/members`, {
    data: { userId: bobId, role: "member", access: "none" },
  });
  expect(joined.status()).toBe(201);

  // Alice asks something Claude takes steps for.
  const ask = async (question: string) => {
    await alice.getByTestId("copilot-chat-textarea").fill(question);
    await alice.getByTestId("copilot-send-button").click();
    await expect(alice.getByTestId("copilot-suggestion").first()).toBeVisible({ timeout: 90_000 });
  };
  await alice.goto(`/w/${ws.slug}`);
  await expect(alice.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
  await expect(alice.getByRole("button", { name: "Share chat" })).toBeDisabled();
  await ask("Think it through: what should I read next?");

  // The preview is what Bob will see: the answer and the steps' names, not
  // what the tools returned or what Claude wrote on the way.
  await alice.getByRole("button", { name: "Share chat" }).click();
  const dialog = alice.getByRole("dialog", { name: "Share chat" });
  const preview = dialog.getByTestId("chat-share-preview");
  await expect(preview).toContainText("The Pragmatic Programmer next");
  await preview.getByText("2 steps").click();
  await expect(preview).toContainText("Read a file");
  await expect(preview).not.toContainText("Let me look at your reading list");
  await expect(preview).not.toContainText("No matches");
  await expect(preview).not.toContainText("I should check");
  const share = dialog.getByRole("button", { name: "Share", exact: true });
  await expect(share).toBeDisabled();
  // Only other people can be picked.
  await expect(dialog.getByLabel("Person or group").getByRole("option", { name: "Alice Admin" })).toHaveCount(0);
  await dialog.getByLabel("Person or group").selectOption({ label: "Bob Builder" });
  await dialog.getByRole("button", { name: "Add", exact: true }).click();
  await expect(dialog.getByRole("list", { name: "People with access" })).toContainText("Bob Builder");
  await shot(alice, "chat-sharing/share-dialog");
  await share.click();
  await expect(dialog.getByRole("status")).toContainText("Shared.");
  const link = await dialog.getByLabel("Link to the shared chat").inputValue();
  expect(link).toContain(`/w/${ws.slug}?shared_chat_id=`);
  await shot(alice, "chat-sharing/share-dialog-shared");
  await dialog.getByRole("button", { name: "Close" }).click();
  await alice.getByRole("button", { name: "Chat history" }).click();
  await expect(alice.getByTestId("chat-shared-mark")).toHaveCount(1);

  // Bob finds it in his chat history, and can't write in it.
  await bob.goto(`/w/${ws.slug}`);
  await expect(bob.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
  await bob.getByRole("button", { name: "Chat history" }).click();
  await bob.getByRole("button", { name: "Shared with me" }).click();
  await expect(bob.getByTestId("shared-chat-item")).toContainText("Alice Admin");
  await shot(bob, "chat-sharing/shared-with-me");
  await bob.getByTestId("shared-chat-item").click();
  const shared = bob.getByTestId("shared-chat");
  await expect(shared).toContainText("Shared by Alice Admin");
  await expect(shared).toContainText("The Pragmatic Programmer next");
  await expect(bob).toHaveURL(link);
  await expect(bob.getByTestId("copilot-chat-textarea")).toBeHidden();
  await expect(bob.getByRole("button", { name: "Share chat" })).toHaveCount(0);
  await bob.mouse.move(600, 500);
  await shot(bob, "chat-sharing/shared-copy");
  await bob.getByRole("button", { name: "Back to your chat" }).click();
  await expect(shared).toHaveCount(0);
  await expect(bob.getByTestId("copilot-chat-textarea")).toBeVisible();
  await expect(bob).toHaveURL(new RegExp(`/w/${ws.slug}$`));
  // The browser's Back shows it again, and a new chat leaves it.
  await bob.goBack();
  await expect(shared).toBeVisible();
  await bob.getByRole("button", { name: "New chat" }).click();
  await expect(shared).toHaveCount(0);
  await expect(bob.getByTestId("copilot-chat-textarea")).toBeFocused();

  // Alice goes on. Bob keeps the earlier copy until she updates it.
  await alice.getByRole("button", { name: "Chat history" }).click();
  await ask("And after that one?");
  await bob.goto(link);
  await expect(shared).toContainText("what should I read next?");
  await expect(shared).not.toContainText("And after that one?");
  await alice.getByRole("button", { name: "Share chat" }).click();
  await expect(dialog.getByTestId("chat-share-stale")).toBeVisible();
  await expect(preview).toContainText("And after that one?");
  await shot(alice, "chat-sharing/share-dialog-stale");

  // The share changed in another tab meanwhile: nothing is saved, and the dialog shows how it is now.
  const chats = (await (await api(alice).get("/api/copilotkit/threads?agentId=default", { headers: inWs })).json()) as {
    threads: { id: string; shared?: boolean }[];
  };
  const chat = chats.threads.find((c) => c.shared)!.id;
  const now = (await (await api(alice).get(`/api/chats/${chat}/share`, { headers: inWs })).json()) as { share: { id: string; revision: number } };
  const made = await api(alice).post("/api/access/groups", { headers: inWs, data: { parentId: null, name: "Process team" } });
  const { id: teamId } = (await made.json()) as { id: string };
  const elsewhere = await api(alice).put(`/api/chats/${chat}/share`, {
    headers: inWs,
    data: { replaces: { id: now.share.id, revision: now.share.revision }, version: null, users: [bobId], groups: [teamId] },
  });
  expect(elsewhere.status()).toBe(200);
  const sharedWith = dialog.getByRole("list", { name: "People with access" });
  await dialog.getByRole("button", { name: "Update copy" }).click();
  await expect(dialog.getByRole("alert")).toContainText("changed since you opened this");
  await expect(sharedWith).toContainText("Process team");
  // So does deleting a group it is shared with, which takes the group off the share.
  expect((await api(alice).delete(`/api/access/groups/${teamId}`, { headers: inWs })).ok()).toBe(true);
  await dialog.getByRole("button", { name: "Update copy" }).click();
  await expect(sharedWith).not.toContainText("Process team");
  await expect(dialog.getByRole("alert")).toContainText("changed since you opened this");
  await dialog.getByRole("button", { name: "Update copy" }).click();
  await expect(dialog.getByRole("status")).toContainText("Copy updated.");
  await expect(dialog.getByTestId("chat-share-stale")).toHaveCount(0);
  await bob.reload();
  await expect(shared).toContainText("And after that one?");

  // On a phone, in Chinese and dark: the link shows the chat, not the files.
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, storageState: await bob.context().storageState(), colorScheme: "dark" });
  await phone.addCookies([{ name: "knowledge-chatroom.locale", value: "zh-TW", url: new URL("/", bob.url()).href }]);
  const small = await phone.newPage();
  await small.goto(link);
  await expect(small.getByTestId("shared-chat")).toContainText("由 Alice Admin 分享");
  await expect(small.getByTestId("shared-chat")).toBeInViewport();
  await shot(small, "chat-sharing/shared-copy-phone-zh-tw");
  await phone.close();

  // Once stopped, the link says no more than one that never existed.
  await dialog.getByRole("button", { name: "Stop sharing" }).click();
  await expect(dialog.getByRole("status")).toContainText("Stopped sharing.");
  await dialog.getByRole("button", { name: "Close" }).click();
  await bob.reload();
  const gone = bob.getByTestId("shared-chat-unavailable");
  await expect(gone).toContainText("You can’t open this chat");
  await shot(bob, "chat-sharing/shared-copy-stopped");
  const words = await gone.innerText();
  await bob.goto(`/w/${ws.slug}?shared_chat_id=00000000-0000-4000-8000-000000000000`);
  await expect(gone).toBeVisible();
  expect(await gone.innerText()).toBe(words);

  // The workspace's activity says who shared with whom, not what.
  await alice.getByRole("button", { name: "Admin", exact: true }).click();
  const admin = alice.getByRole("dialog", { name: "Admin" });
  await admin.getByRole("button", { name: "Activity" }).click();
  const activity = admin.getByRole("list", { name: "Activity" });
  await expect(activity).toContainText("shared a chat with Bob Builder");
  await expect(activity).toContainText("stopped sharing a chat");
  await expect(activity).not.toContainText("read next");

  await alice.context().close();
  await bob.context().close();
});

test("sharing a chat names who gets it and shows the copy they get", async ({ browser }) => {
  const alice = await signIn(browser, "Alice Admin");
  const bob = await signIn(browser, "Bob Builder");
  await alice.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  const created = await api(alice).post("/api/workspaces", { data: { name: `Copies lab ${Date.now()}` } });
  expect(created.status()).toBe(201);
  const ws = (await created.json()) as { id: string; slug: string };
  const inWs = { "X-Knowledge-Workspace": ws.id };
  const bobId = ((await (await api(bob).get("/api/access")).json()) as { me: { id: string } }).me.id;
  expect((await api(alice).post(`/api/workspaces/${ws.id}/members`, { data: { userId: bobId, role: "member", access: "none" } })).status()).toBe(201);
  const group = async (name: string, parentId: string | null) => {
    const made = await api(alice).post("/api/access/groups", { headers: inWs, data: { parentId, name } });
    expect(made.status()).toBe(201);
    return ((await made.json()) as { id: string }).id;
  };
  const [fabA, fabB] = [await group("Fab A", null), await group("Fab B", null)];
  const [etchA, etchB] = [await group("Etch", fabA), await group("Etch", fabB)];

  await alice.goto(`/w/${ws.slug}`);
  await expect(alice.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
  await alice.getByTestId("copilot-chat-textarea").fill("What should I read next?");
  await alice.getByTestId("copilot-send-button").click();
  await expect(alice.getByTestId("copilot-suggestion").first()).toBeVisible({ timeout: 90_000 });
  const threads = (await (await api(alice).get("/api/copilotkit/threads?agentId=default", { headers: inWs })).json()) as { threads: { id: string }[] };
  const chat = threads.threads[0].id;
  const rename = async (name: string) =>
    expect((await api(alice).patch(`/api/copilotkit/threads/${chat}`, { headers: inWs, data: { agentId: "default", name } })).ok()).toBe(true);
  const sharedWith = async () => {
    const { share } = (await (await api(alice).get(`/api/chats/${chat}/share`, { headers: inWs })).json()) as {
      share: { users: { id: string }[]; groups: { id: string }[] };
    };
    return { users: share.users.map((u) => u.id), groups: share.groups.map((g) => g.id) };
  };
  await rename("Confidential project");

  // Two teams have the same name: each reads by its place, in the picker and once picked.
  const dialog = alice.getByRole("dialog", { name: "Share chat" });
  const picker = dialog.getByLabel("Person or group");
  const recipients = dialog.getByRole("list", { name: "People with access" });
  await alice.getByRole("button", { name: "Share chat" }).click();
  await expect(picker.getByRole("option", { name: "Fab A › Etch (group)", exact: true })).toHaveAttribute("value", `group:${etchA}`);
  await picker.selectOption({ label: "Fab B › Etch (group)" });
  await dialog.getByRole("button", { name: "Add", exact: true }).click();
  await expect(recipients.getByRole("listitem")).toHaveText(["Fab B › Etch (group)"]);
  await dialog.getByRole("button", { name: "Share", exact: true }).click();
  await expect(dialog.getByRole("status")).toContainText("Shared.");
  expect(await sharedWith()).toEqual({ users: [], groups: [etchB] });

  // "Copied" is about the link shown: sharing again makes another.
  const link = dialog.getByLabel("Link to the shared chat");
  const clipboard = () => alice.evaluate(() => navigator.clipboard.readText());
  await dialog.getByRole("button", { name: "Copy link" }).click();
  await expect(dialog.getByRole("button", { name: "Copied" })).toBeVisible();
  const stopped = await link.inputValue();
  expect(await clipboard()).toBe(stopped);
  await dialog.getByRole("button", { name: "Stop sharing" }).click();
  await expect(dialog.getByRole("status")).toContainText("Stopped sharing.");
  await picker.selectOption({ label: "Fab B › Etch (group)" });
  await dialog.getByRole("button", { name: "Share", exact: true }).click();
  await expect(dialog.getByRole("status")).toContainText("Shared.");
  expect(await link.inputValue()).not.toBe(stopped);
  await expect(dialog.getByRole("button", { name: "Copied" })).toHaveCount(0);
  await dialog.getByRole("button", { name: "Copy link" }).click();
  await expect(dialog.getByRole("button", { name: "Copied" })).toBeVisible();
  const url = await link.inputValue();
  expect(await clipboard()).toBe(url);
  await dialog.getByRole("button", { name: "Close" }).click();

  // Until both the share and the people and groups are read, nothing can be
  // given to anyone, whichever is late; stopping needs only the share.
  await rename("Public notes");
  const shareUrl = `**/api/chats/${chat}/share`;
  const groupsUrl = "**/api/access/groups";
  const late = async (url: string) => {
    let release = () => {};
    const released = new Promise<void>((resolve) => { release = resolve; });
    await alice.route(url, async (route) => {
      await released;
      await route.continue();
    });
    return release;
  };
  const locked = async () => {
    await expect(picker).toBeDisabled();
    await expect(recipients).toHaveCount(0);
    for (const name of ["Add", "Share", "Save changes", "Update copy"]) {
      const button = dialog.getByRole("button", { name, exact: true });
      if (await button.count()) await expect(button).toBeDisabled();
    }
  };
  const unlocked = async () => {
    await expect(recipients.getByRole("listitem")).toHaveText(["Fab B › Etch (group)"]);
    await expect(picker).toBeEnabled();
    await expect(dialog.getByRole("button", { name: "Update copy" })).toBeEnabled();
  };
  const open = () => alice.getByRole("button", { name: "Share chat" }).click();
  const close = () => dialog.getByRole("button", { name: "Close" }).click();

  let release = await late(groupsUrl);
  await open();
  await expect(dialog.getByRole("button", { name: "Update copy" })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Stop sharing" })).toBeEnabled();
  await locked();
  release();
  await unlocked();
  await alice.unroute(groupsUrl);
  await close();

  release = await late(shareUrl);
  const groupsRead = alice.waitForResponse(groupsUrl);
  await open();
  await (await groupsRead).finished();
  await expect(picker.getByRole("option", { name: "Fab A › Etch (group)" })).toBeAttached();
  await locked();
  release();
  await unlocked();
  await alice.unroute(shareUrl);
  await close();

  await alice.route(groupsUrl, (route) => route.fulfill({ status: 503, json: { error: "Starting" } }), { times: 1 });
  await open();
  await expect(dialog.getByRole("alert")).toContainText("Couldn’t load the people and groups");
  await expect(dialog.getByRole("button", { name: "Stop sharing" })).toBeEnabled();
  await locked();
  await shot(alice, "chat-sharing/share-dialog-no-directory");
  await dialog.getByRole("button", { name: "Try again" }).click();
  await unlocked();
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await close();

  // A group deleted between the two reads leaves the share too: trying again reads both.
  const fabC = await group("Fab C", null);
  const { share: before } = (await (await api(alice).get(`/api/chats/${chat}/share`, { headers: inWs })).json()) as { share: { id: string; revision: number } };
  const both = await api(alice).put(`/api/chats/${chat}/share`, {
    headers: inWs,
    data: { replaces: { id: before.id, revision: before.revision }, version: null, users: [], groups: [etchB, fabC] },
  });
  expect(both.status()).toBe(200);
  release = await late(groupsUrl);
  await open();
  await expect(dialog.getByRole("button", { name: "Update copy" })).toBeVisible();
  expect((await api(alice).delete(`/api/access/groups/${fabC}`, { headers: inWs })).ok()).toBe(true);
  release();
  await expect(dialog.getByRole("alert")).toContainText("Couldn’t load the people and groups");
  await locked();
  await dialog.getByRole("button", { name: "Try again" }).click();
  await unlocked();
  await alice.unroute(groupsUrl);
  await close();

  // The chat was renamed since. Saving who has it gives the new person the
  // stored copy, and the dialog shows that one apart from the updated one.
  await open();
  const stored = dialog.getByRole("region", { name: "What they see", exact: true });
  const updated = dialog.getByRole("region", { name: "What they’ll see once you update the copy" });
  await expect(stored).toContainText("Confidential project");
  await expect(stored).not.toContainText("Public notes");
  await expect(updated).toContainText("Public notes");
  await picker.selectOption({ label: "Bob Builder" });
  await shot(alice, "chat-sharing/share-dialog-two-copies");
  await dialog.getByRole("button", { name: "Save changes" }).click();
  await expect(dialog.getByRole("status")).toContainText("Shared.");
  expect(await sharedWith()).toEqual({ users: [bobId], groups: [etchB] });
  await expect(stored).toContainText("Confidential project");
  await bob.goto(url);
  const title = bob.getByTestId("shared-chat").getByRole("heading").first();
  await expect(title).toHaveText("Confidential project");
  await dialog.getByRole("button", { name: "Update copy" }).click();
  await expect(dialog.getByRole("status")).toContainText("Copy updated.");
  await expect(updated).toHaveCount(0);
  await expect(stored).toContainText("Public notes");
  await bob.reload();
  await expect(title).toHaveText("Public notes");

  // A link cut short or mistyped says the same as one that was stopped, and Back leaves it.
  await bob.goto(`/w/${ws.slug}?shared_chat_id=.`);
  await expect(bob.getByTestId("shared-chat-unavailable")).toContainText("You can’t open this chat");
  await bob.getByRole("button", { name: "Back to your chat" }).click();
  await expect(bob.getByTestId("copilot-chat-textarea")).toBeVisible();

  await alice.context().close();
  await bob.context().close();
});

test("an announcement reaches everyone at once, and closing it holds until it is shown again", async ({ browser }) => {
  // PLATFORM_ADMINS names Alice here (playwright.config.ts).
  const alice = await signIn(browser, "Alice Admin");
  const bob = await signIn(browser, "Bob Builder");
  // Bob's second tab, in a workspace of his own; Alice also has the app open beside the admin page.
  const made = await api(bob).post("/api/workspaces", { data: { name: `Bob's lab ${Date.now()}` } });
  expect(made.status()).toBe(201);
  const bobsLab = await bob.context().newPage();
  await bobsLab.goto(`/w/${((await made.json()) as { slug: string }).slug}`);
  await expect(bobsLab.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
  const aliceApp = await alice.context().newPage();
  await aliceApp.goto("/");
  await expect(aliceApp.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
  const banner = (page: Page) => page.getByTestId("announcement");
  // A retry starts without what the attempt before it left showing.
  const before = (await (await api(alice).get("/api/platform/announcements")).json()) as {
    announcements: { id: string; revision: number; current: boolean }[];
  };
  for (const { id, revision } of before.announcements.filter((a) => a.current)) {
    const data = { revision, end: true };
    expect((await api(alice).patch(`/api/platform/announcements/${id}`, { data })).status()).toBe(200);
  }
  for (const page of [bob, bobsLab, aliceApp]) await expect(banner(page)).toHaveCount(0);

  await alice.goto("/platform");
  await alice.getByRole("link", { name: "Announcements" }).click();
  await expect(alice).toHaveURL(/\/platform\/announcements$/);
  await alice.getByRole("button", { name: "New announcement" }).click();
  const write = alice.getByRole("dialog", { name: "New announcement" });
  // Nothing is sent until it can be.
  await write.getByRole("button", { name: "Publish" }).click();
  await expect(write.getByRole("alert")).toContainText("Write the text first.");
  const typed = "Version 0.6 is out: <b>shared chats</b> and **discussions**";
  await write.getByLabel("Text", { exact: true }).fill(typed);
  await write.getByLabel("Link (optional)").fill("javascript:alert(1)");
  await expect(write.getByRole("alert")).toContainText("must be a full https:// address");
  await write.getByLabel("Link (optional)").fill("https://example.com/release-notes");
  await expect(banner(alice)).toContainText(typed);
  await write.getByRole("button", { name: "Publish" }).click();
  await expect(write).toHaveCount(0);
  await expect(alice.getByRole("status")).toContainText("Published. Everyone sees it now.");

  // On pages already open, in every workspace, exactly as typed.
  for (const page of [bob, bobsLab, aliceApp]) {
    await expect(banner(page)).toContainText(typed);
    const link = banner(page).getByRole("link", { name: /Read more/ });
    await expect(link).toHaveAttribute("href", "https://example.com/release-notes");
    await expect(link).toHaveAttribute("rel", /noopener/);
  }
  await expect(banner(bob).locator("b")).toHaveCount(0);
  await shot(bob, "announcements/banner");

  // Bob closes it: gone from his other tab too, and still there for Alice.
  await banner(bob).getByRole("button", { name: "Close announcement" }).click();
  await expect(banner(bob)).toHaveCount(0);
  await expect(banner(bobsLab)).toHaveCount(0);
  await expect(banner(aliceApp)).toHaveCount(1);
  await bob.reload();
  await expect(bob.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();

  // A typo fix reaches Alice, and doesn't bring it back for Bob.
  const current = alice.getByRole("region", { name: "Showing now" });
  await current.getByRole("button", { name: /^Edit / }).click();
  const edit = alice.getByRole("dialog", { name: "Edit" });
  await expect(edit.getByLabel("Show again to people who closed it")).not.toBeChecked();
  await edit.getByLabel("Text", { exact: true }).fill("Version 0.6 is out, with shared chats");
  await edit.getByRole("button", { name: "Save" }).click();
  await expect(edit).toHaveCount(0);
  await expect(banner(aliceApp)).toContainText("Version 0.6 is out, with shared chats");
  await expect(banner(bob)).toHaveCount(0);

  // Maintenance: its times are required, and it stops showing when it ends unless told otherwise.
  await alice.getByRole("button", { name: "New announcement" }).click();
  await write.getByRole("button", { name: "Maintenance" }).click();
  const day = new Date(Date.now() + 3 * 24 * 3_600_000).toISOString().slice(0, 10);
  await write.getByLabel("Text", { exact: true }).fill(
    "The app will be down while we move it to a new server. Please finish your runs and save your work before it starts. " +
      "Your files, chats and settings stay as they are.",
  );
  await write.getByRole("button", { name: "Publish" }).click();
  await expect(write.getByRole("alert")).toContainText("Set when the maintenance starts and ends.");
  await write.getByLabel("Starts").fill(`${day}T18:00`);
  await write.getByLabel("Ends").fill(`${day}T20:00`);
  await expect(write.getByLabel("Show until")).toHaveValue(`${day}T20:00`);
  await expect(banner(alice)).toContainText(/Maintenance · .*6:00.*8:00/);
  await shot(alice, "announcements/write");
  await write.getByRole("button", { name: "Publish" }).click();
  await expect(write).toHaveCount(0);
  await expect(banner(bob)).toContainText("The app will be down");

  // With two, maintenance shows first and Alice steps to the other.
  await expect(banner(aliceApp)).toContainText("1 of 2");
  await expect(banner(aliceApp)).toContainText("The app will be down");
  await shot(aliceApp, "announcements/banner-maintenance");
  const next = banner(aliceApp).getByRole("button", { name: "Next announcement" });
  await next.focus();
  await aliceApp.keyboard.press("Enter");
  await expect(banner(aliceApp)).toContainText("Version 0.6 is out");
  await expect(next).toBeFocused();

  // On a phone, dark and in Chinese: two lines, the rest behind a button, and the panes still fit.
  await bob.context().addCookies([
    { name: "knowledge-chatroom.locale", value: "zh-TW", url: new URL("/", bob.url()).href },
  ]);
  await bob.emulateMedia({ colorScheme: "dark" });
  await bob.setViewportSize({ width: 390, height: 844 });
  await bob.reload();
  await expect(banner(bob)).toContainText("維護");
  const height = async () => (await banner(bob).boundingBox())?.height ?? 0;
  const short = await height();
  await shot(bob, "announcements/banner-phone-zh-tw");
  await banner(bob).getByRole("button", { name: "更多" }).click();
  await expect(banner(bob).getByRole("button", { name: "收合" })).toBeVisible();
  expect(await height()).toBeGreaterThan(short);
  expect(await bob.evaluate(() => document.documentElement.scrollHeight <= window.innerHeight)).toBe(true);
  expect(await bob.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await banner(bob).getByRole("button", { name: "關閉公告" }).click();
  await expect(banner(bob)).toHaveCount(0);

  // Moving the maintenance ticks Show again, so Bob, who closed it, sees the new time.
  await current.getByRole("button", { name: /^Edit “The app will be down/ }).click();
  await edit.getByLabel("Ends").fill(`${day}T21:00`);
  await expect(edit.getByLabel("Show again to people who closed it")).toBeChecked();
  await expect(edit.getByLabel("Show until")).toHaveValue(`${day}T21:00`);
  // Someone else saves first: the form shows theirs, and the whole draft can be taken back.
  const listed = (await (await api(alice).get("/api/platform/announcements")).json()) as {
    announcements: { id: string; kind: string; revision: number }[];
  };
  const down = listed.announcements.find((a) => a.kind === "maintenance")!;
  const theirs = {
    kind: "maintenance",
    text: "The app will be down for two hours",
    startsAt: `${day}T10:00:00Z`,
    endsAt: `${day}T12:00:00Z`,
    showUntil: `${day}T12:00:00Z`,
  };
  const path = `/api/platform/announcements/${down.id}`;
  expect((await api(alice).patch(path, { data: { ...theirs, revision: down.revision } })).status()).toBe(200);
  await edit.getByRole("button", { name: "Save" }).click();
  await expect(edit.getByRole("alert")).toContainText("Someone changed this announcement while you were editing");
  await expect(edit.getByLabel("Text", { exact: true })).toHaveValue("The app will be down for two hours");
  await expect(edit.getByLabel("Ends")).not.toHaveValue(`${day}T21:00`);
  await expect(edit.getByRole("group", { name: "Your version" })).toContainText(/9:00.*Show again/);
  await expect(banner(bob)).toHaveCount(0);
  await shot(alice, "announcements/edit-conflict");
  await edit.getByRole("button", { name: "Use my version" }).click();
  await expect(edit.getByRole("group", { name: "Your version" })).toHaveCount(0);
  await expect(edit.getByLabel("Ends")).toHaveValue(`${day}T21:00`);
  await expect(edit.getByLabel("Show until")).toHaveValue(`${day}T21:00`);
  await expect(edit.getByLabel("Show again to people who closed it")).toBeChecked();
  await edit.getByLabel("Text", { exact: true }).fill("The app will be down for two hours");
  await edit.getByRole("button", { name: "Save" }).click();
  await expect(edit).toHaveCount(0);
  await expect(banner(bob)).toContainText("The app will be down for two hours");
  await shot(alice, "announcements/platform-list");

  // Ending one takes it from every page, and keeps it under Past.
  await current.getByRole("button", { name: /^End “The app will be down/ }).click();
  const end = alice.getByRole("dialog", { name: "End this announcement?" });
  await expect(end).toContainText(/6:00.*9:00/);
  // Someone else moves only its times first: the new ones show before it can be ended.
  const moved = { startsAt: `${day}T13:15:00Z`, endsAt: `${day}T14:45:00Z`, showUntil: `${day}T14:45:00Z` };
  const now = (await (await api(alice).get("/api/platform/announcements")).json()) as typeof listed;
  const { revision } = now.announcements.find((a) => a.id === down.id)!;
  expect((await api(alice).patch(path, { data: { ...theirs, ...moved, revision } })).status()).toBe(200);
  await end.getByRole("button", { name: "End", exact: true }).click();
  await expect(end.getByRole("alert")).toContainText("Someone changed this announcement");
  await expect(end).toContainText(/:15.*:45/);
  await shot(alice, "announcements/end-conflict");
  await end.getByRole("button", { name: "End", exact: true }).click();
  await expect(end).toHaveCount(0);
  await expect(banner(bob)).toHaveCount(0);
  await expect(alice.getByRole("region", { name: "Past" })).toContainText("The app will be down for two hours");
  await current.getByRole("button", { name: /^End “Version 0.6/ }).click();
  await end.getByRole("button", { name: "End", exact: true }).click();
  await expect(banner(aliceApp)).toHaveCount(0);

  // An open page hides one by itself when its time is up.
  const brief = { kind: "info", text: "Back in a moment", showUntil: new Date(Date.now() + 6_000).toISOString() };
  expect((await api(alice).post("/api/platform/announcements", { data: brief })).status()).toBe(201);
  await expect(banner(aliceApp)).toContainText("Back in a moment", { timeout: 5_000 });
  await expect(banner(aliceApp)).toHaveCount(0, { timeout: 10_000 });

  await alice.getByRole("link", { name: "Activity" }).click();
  const activity = alice.getByRole("list", { name: "Activity" });
  await expect(activity).toContainText("Alice Admin ended the announcement “The app will be down for two hours”");
  await expect(activity).toContainText(`Alice Admin published the announcement “${typed}”`);

  await alice.context().close();
  await bob.context().close();
});

test("an announcement that couldn't be closed comes back, and new maintenance shows first", async ({ browser }) => {
  const alice = await signIn(browser, "Alice Admin");
  const banner = alice.getByTestId("announcement");
  const endAll = async () => {
    const listed = (await (await api(alice).get("/api/platform/announcements")).json()) as {
      announcements: { id: string; revision: number; current: boolean }[];
    };
    for (const { id, revision } of listed.announcements.filter((a) => a.current)) {
      const data = { revision, end: true };
      expect((await api(alice).patch(`/api/platform/announcements/${id}`, { data })).status()).toBe(200);
    }
  };
  const publish = async (data: object) =>
    expect((await api(alice).post("/api/platform/announcements", { data })).status()).toBe(201);
  const from = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();

  // What an earlier try left.
  await endAll();
  await expect(banner).toHaveCount(0);
  await publish({ kind: "info", text: "The older news", showUntil: from(24) });
  await publish({ kind: "info", text: "The newer news", showUntil: from(24) });
  await expect(banner).toContainText("1 of 2");
  await expect(banner).toContainText("The newer news");

  // The server is away: the close is tried once more, then the banner is back to close again.
  let sent = 0;
  await alice.route("**/api/announcements/*/dismiss", (route) => {
    sent++;
    return route.fulfill({ status: 503, json: { error: "Not now" } });
  });
  const close = banner.getByRole("button", { name: "Close announcement" });
  await close.click();
  await expect(banner).toContainText("The older news");
  await expect(banner).toContainText("1 of 2", { timeout: 15_000 });
  await expect(banner).toContainText("The newer news");
  expect(sent).toBe(2);

  // Away only for the first try: it stays closed, here and after a reload.
  await alice.unroute("**/api/announcements/*/dismiss");
  await alice.route("**/api/announcements/*/dismiss", (route) => route.fulfill({ status: 503, json: {} }), { times: 1 });
  const retried = alice.waitForResponse((res) => res.url().endsWith("/dismiss") && res.ok());
  await close.click();
  await retried;
  await expect(banner).toContainText("The older news");

  // Maintenance published after closing one shows at once, not behind the one that was left.
  const down = { startsAt: from(2), endsAt: from(3), showUntil: from(3) };
  await publish({ kind: "maintenance", text: "Down for an hour", ...down });
  await expect(banner).toContainText("1 of 2");
  await expect(banner).toContainText("Down for an hour");
  await alice.reload();
  await expect(banner).toContainText("1 of 2");
  await expect(banner).not.toContainText("The newer news");

  // Also when the reader had stepped to another.
  await banner.getByRole("button", { name: "Next announcement" }).click();
  await expect(banner).toContainText("The older news");
  await publish({ kind: "maintenance", text: "Down sooner", ...down, startsAt: from(1) });
  await expect(banner).toContainText("1 of 3");
  await expect(banner).toContainText("Down sooner");

  await endAll();
  await alice.context().close();
});

test("a draft taken back keeps its exact times, and a long link leaves End in reach on a phone", async ({ browser }) => {
  // Where the clocks go back on 3 November 2030, so 1:15 comes twice that night.
  const alice = await signIn(browser, "Alice Admin", { timezoneId: "America/New_York" });
  const text = `Moving house ${Date.now()}`;
  const window = (from: string, to: string) => ({
    startsAt: `2030-11-03T${from}:00.000Z`,
    endsAt: `2030-11-03T${to}:00.000Z`,
    showUntil: `2030-11-03T${to}:00.000Z`,
  });
  const notice = { kind: "maintenance", text, ...window("06:15", "07:15") };
  expect((await api(alice).post("/api/platform/announcements", { data: notice })).status()).toBe(201);
  const now = async () => {
    const listed = (await (await api(alice).get("/api/platform/announcements")).json()) as {
      announcements: { id: string; text: string; revision: number }[];
    };
    return listed.announcements.find((a) => a.text === text)!;
  };
  const { id } = await now();
  // What another admin saves while Alice's dialog is open.
  const elsewhere = async (data: object) => {
    const { revision } = await now();
    const res = await api(alice).patch(`/api/platform/announcements/${id}`, { data: { ...notice, ...data, revision } });
    expect(res.status()).toBe(200);
  };

  await alice.goto("/platform/announcements");
  await alice.getByRole("button", { name: `Edit “${text}”` }).click();
  const edit = alice.getByRole("dialog", { name: "Edit" });
  await edit.getByLabel("Link (optional)").fill("https://example.com/notes");
  await elsewhere(window("08:15", "09:15"));
  const save = async () => {
    const asked = alice.waitForRequest((req) => req.method() === "PATCH" && req.url().includes(id));
    await edit.getByRole("button", { name: "Save" }).click();
    return (await asked).postDataJSON() as object;
  };
  const first = await save();
  expect(first).toMatchObject(window("06:15", "07:15"));
  await expect(edit.getByRole("group", { name: "Your version" })).toContainText(/1:15.*2:15/);
  await edit.getByRole("button", { name: "Use my version" }).click();
  expect(await save()).toMatchObject({ link: "https://example.com/notes", ...window("06:15", "07:15") });
  await expect(edit).toHaveCount(0);

  // On a phone, with the longest link there can be, before and after someone else's change.
  await alice.setViewportSize({ width: 390, height: 844 });
  const link = `https://example.com/${"a".repeat(1980)}`;
  await elsewhere({ link });
  await alice.reload();
  await alice.getByRole("button", { name: `End “${text}”` }).click();
  const end = alice.getByRole("dialog", { name: "End this announcement?" });
  const button = end.getByRole("button", { name: "End", exact: true });
  await button.scrollIntoViewIfNeeded();
  // All of it, but for the rounding of a part of a pixel.
  await expect(button).toBeInViewport({ ratio: 0.99 });
  await elsewhere({ link, ...window("08:15", "09:15") });
  await button.click();
  await expect(end.getByRole("alert")).toContainText("Someone changed this announcement");
  await button.scrollIntoViewIfNeeded();
  await expect(button).toBeInViewport({ ratio: 0.99 });
  await expect(end.getByRole("button", { name: "Cancel" })).toBeInViewport({ ratio: 0.99 });
  await shot(alice, "announcements/end-long-link-phone");
  await button.click();
  await expect(end).toHaveCount(0);
  await alice.context().close();
});

test("someone reports a problem from inside the app, and a platform admin handles it", async ({ browser }) => {
  // PLATFORM_ADMINS names Alice here (playwright.config.ts).
  const alice = await signIn(browser, "Alice Admin");
  const bob = await signIn(browser, "Bob Builder");
  const picture = await bob.screenshot();

  // Bob writes, pastes one picture and picks another, and takes one out again.
  await bob.getByRole("button", { name: "Report a problem" }).click();
  const form = bob.getByRole("dialog", { name: "Report a problem" });
  await expect(form.getByRole("button", { name: "Send" })).toBeDisabled();
  await form.getByLabel("What happened?").fill("The export button does nothing.\nI pressed it twice.");
  // A picture still being read can't be left behind: Send waits for it.
  await bob.evaluate(() => {
    const read = window.createImageBitmap.bind(window) as (file: Blob) => Promise<ImageBitmap>;
    const held = new Promise<void>((go) => window.addEventListener("test:read-pictures", () => go(), { once: true }));
    window.createImageBitmap = ((file: Blob) => held.then(() => read(file))) as typeof window.createImageBitmap;
  });
  await form.getByTestId("report-files").setInputFiles({ name: "one.png", mimeType: "image/png", buffer: picture });
  await expect(form.getByRole("button", { name: "Send" })).toBeDisabled({ timeout: 5000 });
  await expect(form.getByRole("status")).toContainText("Preparing the screenshot");
  await bob.evaluate(() => window.dispatchEvent(new Event("test:read-pictures")));
  await expect(form.getByRole("img", { name: "Screenshot 1" })).toBeVisible();
  await expect(form.getByRole("button", { name: "Send" })).toBeEnabled();
  await form.getByLabel("What happened?").evaluate((box, base64) => {
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    const data = new DataTransfer();
    data.items.add(new File([bytes], "pasted.png", { type: "image/png" }));
    box.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, picture.toString("base64"));
  await expect(form.getByRole("img", { name: "Screenshot 2" })).toBeVisible();
  await form.getByRole("button", { name: "Remove screenshot 2" }).click();
  await expect(form.getByRole("listitem")).toHaveCount(1);
  await form.getByTestId("report-files").setInputFiles({ name: "notes.png", mimeType: "image/png", buffer: Buffer.from("not a picture") });
  await expect(form.getByRole("alert")).toContainText("can't be read as an image");
  // It says what goes with it, who reads it and for how long.
  await expect(form.getByTestId("report-details")).toContainText("Files · in the workspace's own files");
  await expect(form).toContainText("including admins added later");
  await expect(form).toContainText("Screenshots and chat text are deleted 90 days after");

  // Closing it by accident loses nothing, and neither does a failure to send.
  await form.getByRole("button", { name: "Cancel" }).click();
  await bob.getByRole("button", { name: "Report a problem" }).click();
  await expect(form.getByLabel("What happened?")).toHaveValue(/I pressed it twice/);
  await expect(form.getByRole("img", { name: "Screenshot 1" })).toBeVisible();
  await shot(bob, "reports/form");
  await bob.route("**/api/reports", (route) => route.fulfill({ status: 503, json: { error: "Starting" } }));
  await form.getByRole("button", { name: "Send" }).click();
  await expect(form.getByRole("alert").filter({ hasText: "This couldn't be sent" })).toBeVisible();
  await expect(form.getByRole("button", { name: "Copy text" })).toBeVisible();
  await bob.unroute("**/api/reports");
  await form.getByRole("button", { name: "Send" }).click();
  await expect(form.getByRole("status")).toContainText("Sent. Thank you");
  await form.getByRole("button", { name: "Close" }).last().click();
  // The next one starts empty. This one goes without the details.
  await bob.getByRole("button", { name: "Report a problem" }).click();
  await form.getByRole("button", { name: "Idea" }).click();
  await expect(form.getByLabel("What would make this better?")).toHaveValue("");
  await form.getByLabel("What would make this better?").fill("A shortcut for search.");
  await form.getByRole("checkbox", { name: "Include technical details" }).click();
  await expect(form.getByTestId("report-details")).toHaveCount(0);
  await form.getByRole("button", { name: "Send" }).click();
  await expect(form.getByRole("status")).toContainText("Sent. Thank you");
  // He isn't a platform admin, so he can't read what others sent.
  expect((await bob.request.get("/api/platform/reports")).status()).toBe(403);

  // Alice sees there are two new ones, and opens the problem.
  await alice.goto("/platform");
  const sections = alice.getByRole("navigation", { name: "Platform sections" });
  const link = sections.getByRole("link", { name: /^Reports/ });
  await expect(link).toContainText("2");
  await link.click();
  const reports = alice.getByRole("list", { name: "Reports", exact: true });
  await expect(reports.locator("> li")).toHaveCount(2);
  await expect(reports.locator("> li").first()).toContainText("A shortcut for search.");
  const problem = reports.locator("> li").filter({ hasText: "The export button does nothing." });
  await problem.getByRole("button", { name: /The export button does nothing/ }).click();
  await expect(problem).toContainText("I pressed it twice.");
  await expect(problem).toContainText("bob@example.com");
  const seen = problem.getByRole("img", { name: "Screenshot 1" });
  await expect.poll(() => seen.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1440);

  // She looks at the new ones only, and says this is fixed, and in which version. One fewer is new.
  await alice.getByRole("button", { name: "New", exact: true }).click();
  await problem.getByRole("button", { name: /The export button does nothing/ }).click();
  await problem.getByLabel("Status").selectOption("fixed");
  await problem.getByLabel("Fixed in version").fill("0.6.0");
  await problem.getByLabel("Note, for platform admins only").fill("Same cause as the toolbar one.");
  await problem.getByRole("button", { name: "Save" }).click();
  // It isn't new any more, so it leaves this list, and is in All.
  await expect(alice.getByTestId("platform-reports").getByRole("status")).toContainText("That report is now under Fixed.");
  await expect(problem).toHaveCount(0);
  await expect(reports.locator("> li")).toHaveCount(1);
  await expect(link).toContainText("1");
  await alice.getByRole("button", { name: "All", exact: true }).click();
  await expect(problem).toContainText("Fixed in 0.6.0");
  await problem.getByRole("button", { name: /The export button does nothing/ }).click();
  await shot(alice, "reports/platform-list");

  // The draft for a GitHub issue leaves out who sent it and her note.
  await problem.getByRole("button", { name: "Copy as GitHub issue" }).click();
  const draft = alice.getByRole("dialog", { name: "Copy as GitHub issue" });
  await expect(draft.getByLabel("Title", { exact: true })).toHaveValue("The export button does nothing.");
  const body = await draft.getByLabel("Description", { exact: true }).inputValue();
  expect(body).toContain("I pressed it twice.");
  expect(body).not.toMatch(/bob|toolbar/i);
  await shot(alice, "reports/github-draft");
  await draft.getByRole("button", { name: "Close" }).click();

  // What Bob gets of his own report has its status, never the note.
  const own = await (await bob.request.get("/api/reports")).json();
  expect(own.reports).toHaveLength(2);
  expect(own.reports[1]).toMatchObject({ status: "fixed", fixedVersion: "0.6.0" });
  expect(JSON.stringify(own)).not.toContain("toolbar");
  const screenshot = `/api/reports/${own.reports[1].id}/attachments/${own.reports[1].attachments[0].id}`;
  expect((await bob.request.get(screenshot)).status()).toBe(200);

  // Filters, and on a phone in the dark theme and Chinese the page doesn't scroll sideways.
  await alice.getByRole("button", { name: "New", exact: true }).click();
  await expect(reports.locator("> li")).toHaveCount(1);
  await alice.getByRole("button", { name: "Planned" }).click();
  await expect(alice.getByTestId("platform-reports")).toContainText("No reports match.");
  await alice.context().addCookies([
    { name: "knowledge-chatroom.locale", value: "zh-TW", url: new URL("/", alice.url()).href },
  ]);
  await alice.emulateMedia({ colorScheme: "dark" });
  await alice.setViewportSize({ width: 390, height: 844 });
  await alice.reload();
  const row = alice.getByRole("list", { name: "回報", exact: true }).locator("> li").filter({ hasText: "export button" });
  await row.getByRole("button", { name: /export button/ }).click();
  await expect(row).toContainText("已於 0.6.0 修正");
  expect(await alice.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await shot(alice, "reports/platform-list-phone-zh-tw");

  // Changed elsewhere since she opened it, it isn't deleted.
  await row.getByRole("button", { name: "刪除", exact: true }).click();
  const confirm = alice.getByRole("dialog", { name: "要刪除此回報嗎？" });
  const note = "Look at this one again";
  const noted = await alice.request.patch(`/api/platform/reports/${own.reports[1].id}`, { data: { revision: 2, note } });
  expect(noted.status()).toBe(200);
  await confirm.getByRole("button", { name: "刪除", exact: true }).click();
  await expect(confirm.getByRole("alert")).toContainText("因此未刪除");
  await expect(confirm.getByRole("button", { name: "刪除", exact: true })).toBeDisabled();
  expect((await bob.request.get(screenshot)).status()).toBe(200);
  await alice.reload();
  await row.getByRole("button", { name: /export button/ }).click();
  await expect(row.getByRole("textbox", { name: "備註（僅平台管理員可見）" })).toHaveValue(note);

  // Deleted, it is gone for Bob too, with its screenshot.
  await row.getByRole("button", { name: "刪除", exact: true }).click();
  await confirm.getByRole("button", { name: "刪除", exact: true }).click();
  await expect(row).toHaveCount(0);
  expect((await bob.request.get(screenshot)).status()).toBe(404);

  // The form fits a phone too.
  await form.getByRole("button", { name: "Close" }).last().click();
  await bob.emulateMedia({ colorScheme: "dark" });
  await bob.setViewportSize({ width: 390, height: 844 });
  await bob.getByRole("button", { name: "Files", exact: true }).first().click();
  await bob.getByRole("button", { name: "Report a problem" }).click();
  await form.getByLabel("What happened?").fill("The list is cut off on my phone.");
  await expect(form.getByRole("button", { name: "Send" })).toBeInViewport();
  expect(await bob.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await shot(bob, "reports/form-phone");

  await alice.context().close();
  await bob.context().close();
});

test("a failed reply and a crash are reported from where they happened, and their sender follows them", async ({ browser }) => {
  const alice = await signIn(browser, "Alice Admin");
  const bob = await signIn(browser, "Bob Builder");
  const ask = async (text: string) => {
    const box = bob.getByPlaceholder("Type a message...");
    await box.fill(text);
    await box.press("Enter");
  };
  const failed = bob.getByTestId("chat-turn-error");
  const form = bob.getByRole("dialog", { name: "Report a problem" });

  // A reply breaks off. Its notice has a Report link, which knows the run.
  await ask("What is the dose for lot 7? [[mock-failure:interrupted]]");
  await expect(failed).toContainText("Reply interrupted");
  await failed.getByRole("button", { name: "Report", exact: true }).click();
  await expect(form.getByTestId("report-details")).toContainText("Run ID");
  // The chat's text isn't in it, until he ticks it and sees all of what goes.
  await expect(form).not.toContainText("lot 7");
  await form.getByLabel("What happened?").fill("The answer stopped halfway.");
  await form.getByRole("checkbox", { name: "Include my question and this answer" }).click();
  await expect(form.getByTestId("report-chat")).toContainText("What is the dose for lot 7?");
  await expect(form.getByTestId("report-chat")).toContainText("This answer stops before it is");
  await shot(bob, "reports/form-chat-reply");
  const sending = bob.waitForRequest((request) => request.method() === "POST" && request.url().endsWith("/api/reports"));
  await form.getByRole("button", { name: "Send" }).click();
  const sent = (await sending).postDataJSON();
  await expect(form.getByRole("status")).toContainText("Sent. Thank you");
  // It is the run the agent was given.
  const ran = await (await bob.request.get(`${process.env.LOCAL_AGENT_URL}/last-run`)).json();
  expect(sent.details.run).toBe(ran.runId);
  await form.getByRole("button", { name: "Close" }).last().click();

  // A reply that comes back empty has the link too, and a question only.
  await ask("And for lot 8? [[mock-failure:empty]]");
  const empty = bob.getByTestId("chat-turn-status").filter({ hasText: "No response received." });
  await empty.getByRole("button", { name: "Report", exact: true }).click();
  await expect(form.getByRole("checkbox", { name: "Include my question (there is no final answer to include)" })).not.toBeChecked();
  const run = await form.getByTestId("report-details").getByText("Run ID").locator("xpath=following-sibling::dd").innerText();
  expect(run).not.toBe(sent.details.run);
  await form.getByRole("button", { name: "Cancel" }).click();
  // One he stopped himself has none.
  await ask("And for lot 9? [[mock-failure:cancel]]");
  await expect(bob.getByText("This answer stops before it is")).toHaveCount(2);
  await bob.getByTestId("copilot-send-button").click();
  const stopped = bob.locator('[data-status="stopped"]');
  await expect(stopped).toBeVisible();
  await expect(stopped.getByRole("button")).toHaveCount(0);

  // Alice reads what he sent. Her draft for GitHub has neither the chat's text nor the run.
  await alice.goto("/platform/reports");
  const report = alice.getByRole("list", { name: "Reports", exact: true }).locator("> li").filter({ hasText: "The answer stopped halfway." });
  await report.getByRole("button", { name: /The answer stopped halfway/ }).click();
  await expect(report).toContainText("What is the dose for lot 7?");
  await expect(report).toContainText(sent.details.run);
  await shot(alice, "reports/platform-chat-reply");
  await report.getByRole("button", { name: "Copy as GitHub issue" }).click();
  const draft = alice.getByRole("dialog", { name: "Copy as GitHub issue" });
  const body = await draft.getByLabel("Description", { exact: true }).inputValue();
  expect(body).toContain("The answer stopped halfway.");
  expect(body).not.toContain("lot 7");
  expect(body).not.toContain(sent.details.run);
  await draft.getByRole("button", { name: "Close" }).click();
  await report.getByLabel("Status").selectOption("fixed");
  await report.getByLabel("Fixed in version").fill("0.6.0");
  await report.getByLabel("Note, for platform admins only").fill("The gateway timed out.");
  await report.getByRole("button", { name: "Save" }).click();
  await expect(report).toContainText("Fixed in 0.6.0");

  // Bob finds it under My reports, with what became of it and without her note. What he was writing is still there.
  await bob.getByTestId("report-button").click();
  await form.getByLabel("What happened?").fill("Something else");
  await form.getByRole("button", { name: "My reports" }).click();
  const mine = bob.getByRole("dialog", { name: "My reports" });
  const own = mine.getByRole("listitem").filter({ hasText: "The answer stopped halfway." });
  await expect(own).toContainText("Fixed in 0.6.0");
  await own.getByRole("button", { name: /The answer stopped halfway/ }).click();
  await expect(own).toContainText("What is the dose for lot 7?");
  await expect(mine).not.toContainText("gateway");
  await shot(bob, "reports/mine");
  await mine.getByRole("button", { name: "Back" }).click();
  await expect(form.getByLabel("What happened?")).toHaveValue("Something else");

  // An answer that is cut short says so, and the ones before it stay.
  const cut = (route: Route) => route.fulfill({ contentType: "application/json", body: '{"reports": [' });
  await bob.route("**/api/reports", cut);
  await form.getByRole("button", { name: "My reports" }).click();
  await expect(mine.getByRole("alert")).toContainText("Couldn't load the reports.");
  await mine.getByRole("button", { name: "Back" }).click();
  await bob.unroute("**/api/reports");
  await bob.route("**/api/reports", async (route) => {
    const answer = await route.fetch();
    await route.fulfill({ response: answer, json: { ...(await answer.json()), next: "1" } });
  });
  await bob.route("**/api/reports?before=1", cut);
  await form.getByRole("button", { name: "My reports" }).click();
  await mine.getByRole("button", { name: "Show more" }).click();
  await expect(mine.getByRole("alert")).toContainText("Couldn't load the reports.");
  await expect(mine.getByRole("button", { name: "Show more" })).toBeEnabled();
  await expect(own).toBeVisible();
  await mine.getByRole("button", { name: "Back" }).click();
  await bob.unrouteAll();

  // An answer the page can't draw takes the whole page down. The page that takes its place can report it.
  await bob.route("**/api/reports", (route) => route.fulfill({ json: { reports: [{ id: "r", message: null }], next: null, retentionDays: 90 } }));
  await form.getByRole("button", { name: "My reports" }).click();
  const crash = bob.getByTestId("crash-page");
  await expect(crash).toContainText("Something went wrong");
  await bob.unroute("**/api/reports");
  await shot(bob, "reports/crash-page");
  await crash.getByRole("button", { name: "Report a problem" }).click();
  // It says where he was and where in the code it broke, not what the error said.
  await expect(form.getByTestId("report-details")).toContainText("Files · in the workspace's own files");
  await expect(form.getByTestId("report-details")).toContainText(/TypeError at [\w.~-]+\.js:\d+:\d+/);
  await expect(form.getByTestId("report-details")).not.toContainText("split");
  await form.getByLabel("What happened?").fill("The page went away.");
  await form.getByRole("button", { name: "Send" }).click();
  await expect(form.getByRole("status")).toContainText("Sent. Thank you");
  await form.getByRole("button", { name: "Close" }).last().click();
  await crash.getByRole("button", { name: "Reload the page" }).click();
  await expect(bob.getByRole("button", { name: "Account" })).toContainText("Bob Builder");

  // On a phone, in Chinese and the dark theme, a report of his fits.
  await bob.context().addCookies([{ name: "knowledge-chatroom.locale", value: "zh-TW", url: new URL("/", bob.url()).href }]);
  await bob.emulateMedia({ colorScheme: "dark" });
  await bob.setViewportSize({ width: 390, height: 844 });
  await bob.reload();
  await bob.getByRole("button", { name: "檔案", exact: true }).first().click();
  await bob.getByTestId("report-button").click();
  await bob.getByRole("dialog", { name: "回報問題" }).getByRole("button", { name: "我的回報" }).click();
  const phone = bob.getByRole("dialog", { name: "我的回報" });
  await phone.getByRole("button", { name: /The answer stopped halfway/ }).click();
  await expect(phone).toContainText("已於 0.6.0 修正");
  expect(await bob.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await shot(bob, "reports/mine-dark-phone-zh-tw");

  await alice.context().close();
  await bob.context().close();
});

test("the bell tells what involves you, from every workspace, and its lines lead there", async ({ browser }) => {
  const alice = await signIn(browser, "Alice Admin");
  const bob = await signIn(browser, "Bob Builder");
  // What the tests before this one left Bob; a retry starts the same way.
  const left = (await (await api(bob).get("/api/notifications?limit=100")).json()) as {
    notifications: { id: string; revision: number }[];
  };
  const items = left.notifications.map(({ id, revision }) => ({ id, revision }));
  expect(await (await api(bob).post("/api/notifications/read", { data: { items } })).json()).toEqual({ unread: 0 });

  const created = await api(alice).post("/api/workspaces", { data: { name: `Bell lab ${Date.now()}` } });
  expect(created.status()).toBe(201);
  const ws = (await created.json()) as { id: string; slug: string; name: string };
  const inWs = { "X-Knowledge-Workspace": ws.id };
  const bobId = ((await (await api(bob).get("/api/access")).json()) as { me: { id: string } }).me.id;
  expect((await api(alice).post(`/api/workspaces/${ws.id}/members`, { data: { userId: bobId, role: "member", access: "none" } })).status()).toBe(201);
  const node = ((await (await api(alice).post("/api/nodes", { headers: inWs, data: { parentId: null, name: "Etch" } })).json()) as { id: string }).id;
  const grant = { node, principalType: "user", principalId: bobId, role: "viewer" };
  expect((await api(alice).post("/api/access/grants", { headers: inWs, data: grant })).ok()).toBe(true);
  /** Bob proposes a new file on the node, and Alice decides. */
  const decided = async (path: string, decision: "accept" | "reject") => {
    const made = await api(bob).put(`/api/files/${path}?node=${node}&propose`, {
      headers: { ...inWs, "Content-Type": "text/markdown" },
      data: `# ${path}\n\nEtch rate 8% per minute.`,
    });
    expect(made.status()).toBe(201);
    const { id } = (await made.json()) as { id: string };
    expect((await api(alice).post(`/api/proposals/${id}/${decision}`, { headers: inWs })).ok()).toBe(true);
  };
  await alice.goto(`/w/${ws.slug}`);
  await expect(alice.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
  await alice.getByTestId("copilot-chat-textarea").fill("What should I read next?");
  await alice.getByTestId("copilot-send-button").click();
  await expect(alice.getByTestId("copilot-suggestion").first()).toBeVisible({ timeout: 90_000 });
  const threads = (await (await api(alice).get("/api/copilotkit/threads?agentId=default", { headers: inWs })).json()) as { threads: { id: string }[] };
  const chat = threads.threads[0].id;
  expect((await api(alice).patch(`/api/copilotkit/threads/${chat}`, { headers: inWs, data: { agentId: "default", name: "Reading list" } })).ok()).toBe(true);

  // Nothing unread, and the panel is one to read: Escape goes back to the bell.
  const bell = (page: Page) => page.getByRole("button", { name: /^Notifications/ });
  const panel = bob.getByRole("dialog", { name: "Notifications" });
  const line = (text: string | RegExp) => panel.getByRole("listitem").filter({ hasText: text });
  await bob.route("**/api/notifications?*", (route) => route.fulfill({ json: { notifications: [], nextCursor: null, unread: 0 } }));
  await bob.reload();
  await expect(bell(bob)).toHaveAccessibleName("Notifications");
  await bell(bob).click();
  await expect(panel).toContainText("Nothing yet");
  await shot(bob, "notifications/empty");
  await bob.unroute("**/api/notifications?*");
  await bob.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  await expect(bell(bob)).toBeFocused();

  // Bob is in another workspace; it still arrives by itself, and names where it is from.
  await decided("notes/recipe.md", "accept");
  await expect(bell(bob)).toHaveAccessibleName("Notifications, 1 unread");
  await decided("notes/draft.md", "reject");
  const { preview } = (await (await api(alice).get(`/api/chats/${chat}/share`, { headers: inWs })).json()) as { preview: { version: string } };
  const sharing = { replaces: null, version: preview.version, users: [bobId], groups: [] };
  expect((await api(alice).put(`/api/chats/${chat}/share`, { headers: inWs, data: sharing })).ok()).toBe(true);
  await expect(bell(bob)).toHaveAccessibleName("Notifications, 3 unread");
  // Alice did all of it herself.
  await expect(bell(alice)).toHaveAccessibleName("Notifications");
  await bell(bob).click();
  await expect(line("Alice Admin accepted your change to notes/recipe.md")).toContainText(`${ws.name} · in Etch`);
  await expect(line("Alice Admin rejected your change to notes/draft.md")).toBeVisible();
  await expect(line("Alice Admin shared the chat Reading list with you")).toBeVisible();
  await shot(bob, "notifications/list");
  await bob.evaluate(() => document.documentElement.classList.add("dark"));
  await shot(bob, "notifications/list-dark");
  await bob.evaluate(() => document.documentElement.classList.remove("dark"));

  // The file, in the other workspace. The link is used up once it has opened.
  await line("notes/recipe.md").getByRole("link").click();
  await expect(bob).toHaveURL(new RegExp(`/w/${ws.slug}(\\?list=${node})?$`));
  await expect(bob.getByRole("tab", { name: /recipe\.md/ })).toHaveAttribute("aria-selected", "true");
  await expect(bob.locator('[data-pane="editor"]')).toContainText("Etch rate 8% per minute.");
  await expect(bell(bob)).toHaveAccessibleName("Notifications, 2 unread");

  // Here now, so the rest opens in place. A rejected new file isn't there: its node is.
  await bob.getByRole("navigation", { name: "Location" }).getByRole("button", { name: ws.name, exact: true }).click();
  await expect(bob.getByRole("navigation", { name: "Location" })).not.toContainText("Etch");
  await bell(bob).click();
  await expect(line("notes/draft.md")).not.toContainText(ws.name);
  await line("notes/draft.md").getByRole("link").click();
  await expect(bob.getByRole("navigation", { name: "Location" })).toContainText("Etch");
  await bell(bob).click();
  await line("Reading list").getByRole("link").click();
  await expect(bob.getByTestId("shared-chat")).toContainText("Shared by Alice Admin");
  await expect(bell(bob)).toHaveAccessibleName("Notifications");

  // A file on another node of this workspace opens on the first click.
  await decided("notes/first-click.md", "accept");
  await bob.getByRole("navigation", { name: "Location" }).getByRole("button", { name: ws.name, exact: true }).click();
  await expect(bob.getByRole("navigation", { name: "Location" })).not.toContainText("Etch");
  await bell(bob).click();
  await line("notes/first-click.md").getByRole("link").click();
  await expect(bob.getByRole("tab", { name: /first-click\.md/ })).toHaveAttribute("aria-selected", "true");
  await expect(bob.getByTestId("link-no-access")).toHaveCount(0);

  // No longer shared: the line goes too, while the list is open.
  await bell(bob).click();
  await expect(line("Reading list")).toHaveCount(1);
  expect((await api(alice).delete(`/api/chats/${chat}/share`, { headers: inWs })).ok()).toBe(true);
  await expect(line("Reading list")).toHaveCount(0);
  // Shared with a group instead: leaving the group takes the line and its count, still without a click.
  const team = ((await (await api(alice).post("/api/access/groups", { headers: inWs, data: { parentId: null, name: "Etch team" } })).json()) as { id: string }).id;
  const seat = `/api/access/groups/${team}/members/${bobId}`;
  expect((await api(alice).put(seat, { headers: inWs })).ok()).toBe(true);
  expect((await api(alice).put(`/api/chats/${chat}/share`, { headers: inWs, data: { ...sharing, users: [], groups: [team] } })).ok()).toBe(true);
  await expect(line("Reading list")).toHaveCount(1);
  await expect(bell(bob)).toHaveAccessibleName("Notifications, 1 unread");
  expect((await api(alice).delete(seat, { headers: inWs })).ok()).toBe(true);
  await expect(line("Reading list")).toHaveCount(0);
  await expect(bell(bob)).toHaveAccessibleName("Notifications");

  // More than a page of them: the button marks what is on screen, and says so.
  for (let n = 1; n <= 23; n++) await decided(`notes/run-${n}.md`, "accept");
  await expect(bell(bob)).toHaveAccessibleName("Notifications, 23 unread");
  await expect(bell(bob)).toContainText("9+");
  await expect(panel.getByRole("listitem")).toHaveCount(20);
  await shot(bob, "notifications/more-than-a-page");
  await panel.getByRole("button", { name: "Mark these 20 as read" }).click();
  await expect(bell(bob)).toHaveAccessibleName("Notifications, 3 unread");
  await panel.getByRole("button", { name: "Show more" }).click();
  await expect(line("notes/run-1.md")).toHaveCount(1);
  await panel.getByRole("button", { name: "Mark all as read" }).click();
  await expect(bell(bob)).toHaveAccessibleName("Notifications");
  await expect(panel.getByRole("button", { name: /^Mark/ })).toHaveCount(0);
  await bob.keyboard.press("Escape");
  await expect(bell(bob)).toBeFocused();

  // On a phone the panel is as wide as the screen, under the bar.
  await decided("notes/phone.md", "accept");
  await bob.setViewportSize({ width: 390, height: 844 });
  await bell(bob).click();
  await expect(line("notes/phone.md")).toBeVisible();
  const box = (await panel.boundingBox())!;
  expect([box.x, Math.round(box.width)]).toEqual([0, 390]);
  expect(box.y).toBeGreaterThanOrEqual((await bell(bob).boundingBox())!.y + 28);
  await shot(bob, "notifications/list-phone");
  await line("notes/phone.md").getByRole("link").click();
  await expect(bob.locator('[data-pane="editor"]')).toContainText("# notes/phone.md".slice(2));
  await bob.setViewportSize({ width: 1440, height: 900 });

  // A link to a file that is gone says so, and names nothing; the link stays until Bob goes elsewhere.
  const gone = `/w/${ws.slug}?node_id=${node}&file=notes%2Fgone.md`;
  await bob.goto(gone);
  const noAccess = bob.getByTestId("link-no-access");
  await expect(noAccess).toContainText("You can't open this file");
  await expect(bob).toHaveURL(/file=notes%2Fgone\.md/);
  await noAccess.getByRole("button", { name: "Go to the workspace home" }).click();
  await expect(noAccess).toHaveCount(0);
  await expect(bob).not.toHaveURL(/file=|node_id=/);
  // One deleted since the list was read: the same page, without leaving where Bob is.
  await bob.route("**/api/notifications?*", async (route) => {
    const res = await route.fetch();
    const body = await res.text();
    await route.fulfill({ response: res, body: body.replace("notes/phone.md", "notes/gone.md") });
  });
  await bell(bob).click();
  await line("notes/gone.md").getByRole("link").click();
  await expect(noAccess).toContainText("You can't open this file");
  await expect(bob.getByRole("navigation", { name: "Location" })).not.toContainText("Etch");
  await bob.unroute("**/api/notifications?*");

  // When the list can't be read, it says so and can be tried again.
  await bob.route("**/api/notifications?*", (route) => route.fulfill({ status: 500, json: { error: "Storage error" } }));
  await bob.reload();
  await expect(bob.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
  await bell(bob).click();
  await expect(panel.getByRole("alert")).toContainText("Couldn't load your notifications.");
  await bob.unroute("**/api/notifications?*");
  await panel.getByRole("button", { name: "Retry" }).click();
  await expect(line("notes/phone.md")).toHaveCount(1);
  await expect(panel.getByRole("alert")).toHaveCount(0);
  for (const page of [alice, bob]) await page.context().close();
});

test("a line about the workspace root goes there, and a later move wins over one still opening", async ({ browser }) => {
  const alice = await signIn(browser, "Alice Admin");
  const bob = await signIn(browser, "Bob Builder");
  const created = await api(alice).post("/api/workspaces", { data: { name: `Root lab ${Date.now()}` } });
  expect(created.status()).toBe(201);
  const ws = (await created.json()) as { id: string; slug: string };
  const inWs = { "X-Knowledge-Workspace": ws.id };
  const bobId = ((await (await api(bob).get("/api/access")).json()) as { me: { id: string } }).me.id;
  expect((await api(alice).post(`/api/workspaces/${ws.id}/members`, { data: { userId: bobId, role: "member", access: "viewer" } })).status()).toBe(201);
  const node = async (name: string) =>
    ((await (await api(alice).post("/api/nodes", { headers: inWs, data: { parentId: null, name } })).json()) as { id: string }).id;
  const [etch, litho] = [await node("Etch"), await node("Litho")];
  const decided = async (path: string, where: string, decision: "accept" | "reject") => {
    const made = await api(bob).put(`/api/files/${path}?${where}propose`, {
      headers: { ...inWs, "Content-Type": "text/markdown" },
      data: `# ${path}`,
    });
    expect(made.status()).toBe(201);
    const { id } = (await made.json()) as { id: string };
    expect((await api(alice).post(`/api/proposals/${id}/${decision}`, { headers: inWs })).ok()).toBe(true);
  };
  const place = bob.getByRole("navigation", { name: "Location" });
  const line = (text: string) => bob.getByRole("dialog", { name: "Notifications" }).getByRole("listitem").filter({ hasText: text });
  const openBell = () => bob.getByRole("button", { name: /^Notifications/ }).click();

  // Bob was last on a node there; a rejected new file at the root still leads to the root.
  await bob.goto(`/w/${ws.slug}?node_id=${litho}`);
  await expect(place).toContainText("Litho");
  await bob.goto("/");
  await expect(bob.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
  await decided("root-draft.md", "", "reject");
  await openBell();
  await line("root-draft.md").getByRole("link").click();
  await expect(bob).toHaveURL(new RegExp(`/w/${ws.slug}`));
  await expect(bob.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
  await expect(place).not.toContainText("Litho");
  await expect(bob).not.toHaveURL(/node_id=/);

  // A line's file list is slow, and Bob picks another node meanwhile: he stays there.
  await decided("notes/slow.md", `node=${etch}&`, "accept");
  await showPlaces(bob);
  let answer = () => {};
  const held = new Promise<void>((resolve) => (answer = resolve));
  let answered = 0;
  await bob.route(`**/api/files?node=${etch}`, async (route) => {
    await held;
    await route.continue();
    answered++;
  });
  await openBell();
  await line("notes/slow.md").getByRole("link").click();
  await bob.getByTestId("knowledge-node").filter({ hasText: "Litho" }).click();
  await expect(place).toContainText("Litho");
  answer();
  await expect.poll(() => answered).toBeGreaterThan(0);
  await bob.waitForTimeout(500);
  await expect(place).toContainText("Litho");
  await expect(bob.getByRole("tab", { name: /slow\.md/ })).toHaveCount(0);
  for (const page of [alice, bob]) await page.context().close();
});

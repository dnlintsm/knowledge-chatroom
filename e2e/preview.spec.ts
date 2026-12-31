import type { Locator, Page } from "@playwright/test";
import { test, expect } from "./fixtures";
import { shot } from "./shot";

/** The browser suite: the walkthrough, and the screens captured for PR previews (shot.ts). */

// A sample run folder from the seed files (apps/web/src/components/workspace/seed.ts).
// Without server storage it is only a folder: runs are experiments, which
// live on the server (runs.spec.ts shows them).
const RUN = "runs/etch-2026-10-01";
const REPORT = `${RUN}/report.md`;

/** The file list, with the sample run folder's report open. */
async function gotoReport(page: Page) {
  await page.goto("/");
  await page.locator(`[role="treeitem"][title="${REPORT}"]`).click();
  await expect(page.getByTestId("file-preview")).toContainText("xDOE report: etch rate");
}

/** The sample report open, with the chat ready. */
async function openHome(page: Page) {
  await gotoReport(page);
  await expect(page.getByTestId("copilot-chat-textarea")).toBeVisible();
  await expect(page.getByTestId("copilot-suggestion").first()).toBeVisible();
}

// These screens show the browser-only workspace. When the run also has server
// storage (for knowledge.spec.ts), the storage API answers 404 here, which is
// what the app sees without DATABASE_URL.
test.beforeEach(async ({ page }) => {
  await page.route(/\/api\/(files|nodes)([/?]|$)/, (route) => route.fulfill({ status: 404 }));
});

// Long timeouts leave room for a real Claude reply when ANTHROPIC_API_KEY is set.
const reply = { timeout: 90_000 };

/**
 * A sent message's copy button sits left of the bubble, not in a row of its
 * own below it, and shows on hover. An answer's copy shows on hover too.
 */
async function expectCopyBesideBubble(page: Page) {
  const message = page.getByTestId("copilot-user-message").first();
  const copy = message.getByTestId("copilot-user-copy-button");
  const toolbar = message.getByTestId("copilot-user-toolbar");
  const toolbarHeight = await toolbar.evaluate((el) => el.getBoundingClientRect().height);
  const [row, bubble, button] = await Promise.all([message.boundingBox(), message.locator(":scope > :nth-last-child(2)").boundingBox(), copy.boundingBox()]);
  if (!row || !bubble || !button) throw new Error("The sent message, its bubble or its copy button has no box.");
  expect(row.y + row.height - (bubble.y + bubble.height)).toBeLessThan(1);
  expect(button.x + button.width).toBeLessThanOrEqual(bubble.x);
  expect(button.width).toBe(24);
  expect(toolbarHeight).toBeLessThanOrEqual(bubble.height);
  await expect(toolbar).toHaveCSS("opacity", "0");
  await message.hover();
  await expect(toolbar).toHaveCSS("opacity", "1");
  const answer = page.getByTestId("copilot-assistant-message").first();
  const answerTools = answer.getByTestId("copilot-assistant-toolbar");
  await expect(answerTools).toHaveCSS("opacity", "0");
  await answer.hover();
  await expect(answerTools).toHaveCSS("opacity", "1");
}

async function switchLanguage(page: Page, locale: "en" | "zh-TW" | "ja") {
  await page.getByTestId("settings-button").click();
  const dialog = page.getByTestId("settings-dialog");
  await dialog.getByRole("button", { name: /^(Appearance|外觀|外観)$/ }).click();
  await dialog.getByRole("combobox", { name: /^(Language|語言|言語)$/ }).selectOption(locale);
  await expect(page.locator("html")).toHaveAttribute("lang", locale);
  await page.keyboard.press("Escape");
}

test("help opens beside the workspace, in a language of its own", async ({ page, context }) => {
  await page.goto("/");
  await expect(page.getByTestId("help-button")).toBeVisible();
  await switchLanguage(page, "zh-TW");
  const opened = context.waitForEvent("page");
  await page.getByTestId("help-button").click();
  const help = await opened;
  // It starts in the interface's language, with its button names.
  await expect(help.getByRole("heading", { level: 1, name: "你想做什麼？" })).toBeVisible();
  await expect(help.getByTestId("help-language-note")).toHaveCount(0);
  await help.getByRole("link", { name: /^遇到問題時/ }).click();
  await help.getByRole("link", { name: "被要求重新登入" }).first().click();
  await expect(help).toHaveURL(/\/help\/troubleshooting#expired-session$/);
  await shot(help, "help/troubleshooting-zh-tw");

  // Another language keeps the section, and names buttons as the screen does.
  await help.getByRole("link", { name: "English" }).click();
  await expect(help).toHaveURL(/\/help\/troubleshooting\?lang=en#expired-session$/);
  await expect(help.getByRole("heading", { name: "I was sent back to sign in" })).toBeInViewport();
  await expect(help.getByTestId("help-language-note")).toHaveText("Button names are in 繁體中文, as on your screen.");
  await expect(help.getByRole("article")).toContainText("Choose 回報問題, above 設定 at the left edge.");

  // It goes along to the next page, by the list and by a link in the text.
  await help.getByRole("article").getByRole("link", { name: "About two people editing a file" }).click();
  await expect(help).toHaveURL(/\/help\/work-on-files\?lang=en#same-file$/);
  await help.getByRole("link", { name: "Your first 10 minutes" }).first().click();
  await expect(help.getByRole("heading", { level: 1, name: "Your first 10 minutes" })).toBeVisible();
  await expect(help.getByTestId("help-page")).toHaveAttribute("lang", "en");
  // The label that takes the assistant's name, too.
  const sees = (await page.getByTestId("chat-context").locator(":scope > :first-child").innerText()).trim();
  expect(sees).toContain("可看到");
  await expect(help.getByRole("article")).toContainText(`Next to ${sees} is the name of the file`);
  await shot(help, "help/first-10-minutes");
  // Scrolled into a section the address doesn't name, the switch still keeps the place.
  await help.getByRole("heading", { name: "Words used in this app" }).evaluate((h) => h.scrollIntoView());
  await help.getByRole("link", { name: "繁體中文" }).click();
  await expect(help).toHaveURL(/\/help\/first-10-minutes\?lang=zh-TW#words$/);

  await help.setViewportSize({ width: 390, height: 844 });
  await help.goto("/help/work-on-files");
  await shot(help, "help/work-on-files-phone-zh-tw");
  await help.goto("/help/no-such-page");
  await expect(help.getByRole("link", { name: "查看所有說明頁面" })).toBeVisible();

  // The interface kept its language through all of it.
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("lang", "zh-TW");
  await expect(page.getByTestId("help-button")).toHaveAttribute("title", "使用說明");

  // The manual isn't written in Japanese: English prose, the screen's button names, and a note.
  await switchLanguage(page, "ja");
  await help.setViewportSize({ width: 1280, height: 800 });
  await help.goto("/help/troubleshooting");
  await expect(help.getByTestId("help-page")).toHaveAttribute("lang", "en");
  await expect(help.getByTestId("help-language-note")).toHaveText(
    "This help isn't written in 日本語 yet, so it is in English. Button names are in 日本語, as on your screen.",
  );
  await expect(help.getByRole("article")).toContainText("Choose 問題を報告, above 設定 at the left edge.");
  await help.getByRole("link", { name: "Work on files with" }).first().click();
  await expect(help).toHaveURL(/\/help\/work-on-files$/);
  await expect(help.getByRole("heading", { level: 1, name: /^Work on files with/ })).toBeVisible();
  await help.getByRole("link", { name: "繁體中文" }).click();
  await expect(help.getByTestId("help-page")).toHaveAttribute("lang", "zh-TW");
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("lang", "ja");
  await expect(page.getByTestId("help-button")).toHaveAttribute("title", "ヘルプ");
});

async function send(page: Page, text: string) {
  await page.getByTestId("copilot-chat-textarea").fill(text);
  await page.getByTestId("copilot-send-button").click();
  await expect(page.getByText(text)).toBeVisible();
}

test("workspace walkthrough", async ({ page }) => {
  // The files, and the chat beside them.
  await page.goto("/");
  await expect(page.getByRole("treeitem", { name: /welcome\.md/ })).toBeVisible();
  await expect(page.getByTestId("copilot-chat-textarea")).toBeVisible();
  await expect(page.getByTestId("chat-context-run")).toHaveCount(0);
  // A new chat says what Claude can work with instead of starting blank.
  await expect(page.getByTestId("chat-empty")).toContainText("Ask Claude about your workspace");
  await shot(page, "workspace/overview");

  // A report from a sample run folder, and Claude seeing it.
  await page.locator(`[role="treeitem"][title="${REPORT}"]`).click();
  await expect(page.getByTestId("file-preview")).toContainText("xDOE report: etch rate");
  await expect(page.getByRole("treeitem", { name: /effects\.csv/ })).toBeVisible();
  await expect(page.getByTestId("copilot-suggestion").first()).toBeVisible();
  await shot(page, "files/report-preview");

  // Selecting text in the preview shows up as chat context.
  await page.getByTestId("file-preview").getByText("RF power dominates etch rate").selectText();
  await page.getByTestId("file-preview").dispatchEvent("mouseup");
  await expect(page.getByTestId("chat-context")).toContainText("selected chars");

  await send(page, "Summarize this file and save it under artifacts/");
  await expect(page.getByTestId("chat-empty")).toHaveCount(0);
  // The suggestion chips hide while a run streams and come back once it ends.
  await expect(page.getByTestId("copilot-assistant-message").first()).toBeVisible(reply);
  await expect(page.getByTestId("copilot-suggestion").first()).toBeVisible(reply);
  await expectCopyBesideBubble(page);
  await page.getByTestId("copilot-user-message").first().hover();
  await shot(page, "chat/claude-writes-file");

  await page.locator(`[role="treeitem"][title="${REPORT}"]`).click();
  await expect(page.getByTestId("file-preview").locator("table").first()).toBeVisible();
  await page.getByRole("button", { name: "edit", exact: true }).click();
  await expect(page.getByTestId("file-editor")).toBeVisible();
  await shot(page, "files/edit-mode");

  await page.getByRole("button", { name: "Plugins", exact: true }).click();
  await page.getByRole("treeitem", { name: /summarize/ }).click();
  await shot(page, "skills/skill-list");

  // The app's own name and icon in the browser tab.
  await expect(page).toHaveTitle("Knowledge Chatroom");
  await expect(page.locator('link[rel="icon"]')).toHaveAttribute("href", /^\/icon\.svg/);

  // Past chats live in the chat pane now, not on the left icon rail.
  await expect(page.getByRole("button", { name: "Chats", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Chat history" }).click();
  await expect(page.getByTestId("chat-history")).toBeVisible();
  await expect(page.getByTestId("copilot-chat-textarea")).toBeHidden();
  await shot(page, "chat/chat-list");
  await page.getByRole("button", { name: "Chat history" }).click();
  await expect(page.getByTestId("copilot-chat-textarea")).toBeVisible();
  // Hidden while showing the history, the chat reopens on the conversation.
  await page.getByRole("button", { name: "Chat history" }).click();

  // The chat pane collapses and reopens from the single toggle in the title bar.
  await expect(page.getByRole("button", { name: "Hide chat", exact: true })).toHaveCount(1);
  await page.getByTestId("toggle-chat-pane").click();
  await expect(page.locator('[data-pane="chat"]')).toBeHidden();
  await shot(page, "chat/chat-pane-collapsed");
  await page.getByTestId("toggle-chat-pane").click();
  await expect(page.locator('[data-pane="chat"]')).toBeVisible();

  // The app name at the top-left goes home to the Runs view, which needs server storage.
  await page.getByRole("link", { name: "Knowledge Chatroom" }).click();
  await expect(page.getByText("Experiments need server storage.")).toBeVisible();
  await expect(page).toHaveURL(/\/w\/default$/);
});

async function addLabPlugin(page: Page) {
  await page.route(/\/api\/plugins(\?|$)/, async (route) => {
    const response = await route.fetch();
    const { plugins } = await response.json();
    const papers = plugins.find((p: { name: string }) => p.name === "papers");
    const lab = { ...papers, id: "deployment:lab", name: "lab", title: "Lab", skills: [],
      source: "deployment", description: "", servers: [{ ...papers.servers[0], name: "lab", label: "Run batch" }] };
    await route.fulfill({ json: { plugins: [...plugins, lab] } });
  });
}

test("plugins: search and quick filters leave the catalog intact", async ({ page }) => {
  await addLabPlugin(page);
  await openHome(page);
  await page.getByRole("button", { name: "Plugins", exact: true }).click();
  const panel = page.getByTestId("skills-panel");
  const filters = panel.getByRole("group", { name: "Filter plugins" });
  const search = panel.getByRole("searchbox");
  await filters.getByRole("button", { name: "MCP" }).click();
  await expect(panel.getByTestId("plugin")).toHaveCount(2);
  await search.fill("run batch");
  await expect(panel.getByTestId("plugin")).toHaveAttribute("data-plugin", "deployment:lab");
  await search.fill("/paper-search");
  await expect(panel.getByTestId("plugin")).toHaveAttribute("data-plugin", "builtin:papers");
  await shot(page, "plugins/plugin-filter");
  await filters.getByRole("button", { name: "Skills" }).click();
  await expect(panel.locator('[data-plugin="deployment:lab"]')).toHaveCount(0);
  await search.fill("");
  await filters.getByRole("button", { name: "Auto" }).click();
  await expect(panel.locator('[data-skill="write-skill"]')).toHaveCount(0);
  await filters.getByRole("button", { name: "All" }).click();
  await expect(panel.getByTestId("plugin")).toHaveCount(5);
});

test("change language without replacing the workspace or its drafts", async ({ page }) => {
  const errors: string[] = [];
  page.on("console", (entry) => {
    if (/hydrat|MISSING_MESSAGE|FORMATTING_ERROR/i.test(entry.text())) errors.push(entry.text());
  });
  await addLabPlugin(page);
  await openHome(page);
  const url = page.url();
  const composer = page.getByTestId("copilot-chat-textarea");
  await composer.fill("保留這份草稿");
  await page.getByRole("button", { name: "Plugins", exact: true }).click();
  const panel = page.getByTestId("skills-panel");
  await panel.getByRole("group", { name: "Filter plugins" }).getByRole("button", { name: "Skills" }).click();
  await panel.getByRole("searchbox").fill("/paper-search");
  const paper = panel.getByTestId("plugin");
  await expect(paper).toHaveAttribute("data-plugin", "builtin:papers");

  await page.getByTestId("settings-button").click();
  const dialog = page.getByTestId("settings-dialog");
  await dialog.getByRole("button", { name: "Appearance" }).click();
  await dialog.getByLabel("Add file extension").fill("tar.gz");
  await dialog.getByLabel("Add file extension").press("Enter");
  await expect(dialog.getByRole("alert")).toContainText("single extension");

  const navigations: string[] = [];
  page.on("request", (req) => {
    if (req.isNavigationRequest() || req.headers().rsc) navigations.push(req.url());
  });
  await dialog.getByRole("combobox", { name: "Language" }).selectOption("zh-TW");
  await expect(page.locator("html")).toHaveAttribute("lang", "zh-TW");
  await expect(dialog.getByRole("combobox", { name: "語言" })).toHaveValue("zh-TW");
  await expect(dialog.getByRole("alert")).toContainText("單一副檔名");
  await expect(dialog.getByLabel("新增檔案副檔名")).toHaveValue("tar.gz");
  await shot(page, "settings/language-zh-tw");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "設定", exact: true })).toBeFocused();
  await expect(panel.getByRole("searchbox", { name: "搜尋外掛程式與技能" })).toHaveValue("/paper-search");
  const filters = panel.getByRole("group", { name: "篩選外掛程式" });
  await expect(filters.getByRole("button", { name: "技能" })).toHaveAttribute("aria-pressed", "true");
  await expect(paper).toHaveAttribute("data-plugin", "builtin:papers");
  await expect(paper.getByTestId("plugin-toggle")).toHaveAttribute("aria-checked", "true");
  await expect(composer).toHaveValue("保留這份草稿");
  await expect(page).toHaveURL(url);
  expect(navigations).toEqual([]);
  await shot(page, "plugins/plugin-list-zh-tw");
  await panel.getByRole("searchbox").fill("no-such-plugin");
  await expect(panel.getByRole("status")).toHaveText("找不到相符的外掛程式或技能。");

  // From one translation straight to the other, with no reload in between.
  await page.getByTestId("settings-button").click();
  await dialog.getByRole("button", { name: "外觀" }).click();
  await dialog.getByRole("combobox", { name: "語言" }).selectOption("ja");
  await expect(page.locator("html")).toHaveAttribute("lang", "ja");
  await expect(dialog.getByRole("combobox", { name: "言語" })).toHaveValue("ja");
  await shot(page, "settings/language-ja");
  await page.keyboard.press("Escape");
  await expect(panel.getByRole("status")).toHaveText("一致するプラグインやスキルはありません。");
  await panel.getByRole("searchbox").fill("");
  await shot(page, "plugins/plugin-list-ja");
  expect(navigations).toEqual([]);
  const japanese = await page.reload();
  expect(await japanese?.text()).toContain('<html lang="ja"');
  await switchLanguage(page, "zh-TW");

  const response = await page.reload();
  expect(await response?.text()).toContain('<html lang="zh-TW"');
  await page.getByTestId("settings-button").click();
  await dialog.getByRole("button", { name: "外觀" }).click();
  await dialog.getByRole("radio", { name: "深色" }).click();
  await page.keyboard.press("Escape");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "檔案", exact: true }).last().click();
  await page.getByTestId("settings-button").click();
  await dialog.getByRole("button", { name: "外觀" }).click();
  const appearance = dialog.getByTestId("settings-appearance");
  await expect(appearance).toBeVisible();
  expect(await appearance.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await shot(page, "settings/language-phone");
  await dialog.getByRole("combobox", { name: "語言" }).selectOption("en");
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await expect(dialog.getByRole("radio", { name: "Dark" })).toBeChecked();
  expect(errors).toEqual([]);
});

test("skills: modes, the / menu and used-skill chips", async ({ page }) => {
  await openHome(page);
  await page.getByRole("button", { name: "Plugins", exact: true }).click();
  const panel = page.getByTestId("skills-panel");
  const tldrCard = panel.locator('[data-skill="tldr"]');
  const toggle = tldrCard.getByTestId("plugin-toggle");
  await expect(toggle).toHaveAttribute("aria-checked", "true");

  // Selecting a plugin opens its center-pane Inspector with detailed mode & source info.
  await tldrCard.getByRole("button", { name: "tldr" }).click();
  const inspector = page.getByTestId("plugin-inspector");
  await expect(inspector).toContainText("Built-in");
  const skillRow = inspector.locator('[data-skill="tldr"]');
  await expect(skillRow.getByTestId("skill-user-mode").locator("option:checked")).toHaveText("Auto (default)");

  // write-skill may only run by name, so Auto is not offered.
  await panel.locator('[data-skill="write-skill"]').getByRole("button", { name: "write-skill" }).click();
  const writeSkill = inspector.locator('[data-skill="write-skill"]');
  await expect(writeSkill.getByTestId("skill-user-mode").locator("option:checked")).toHaveText("Manual (default)");
  await expect(writeSkill.getByRole("option", { name: "Auto", exact: true })).toBeDisabled();
  await expect(page.getByTestId("skill-status")).toHaveCount(0);

  // The papers plugin: its skill, and the papers server's tools in the "+" menu.
  await panel.locator('[data-plugin="builtin:papers"]').getByRole("button", { name: "papers" }).click();
  await expect(inspector).toContainText("Find, read, cite and save academic papers.");
  await expect(inspector.getByTestId("plugin-server")).toContainText('in the + menu as "Papers"');
  await expect(inspector.locator('[data-skill="paper-search"]')).toBeVisible();
  await shot(page, "plugins/plugin-list");

  // 2-state sidebar switch off takes tldr out of the / menu; back on brings it back.
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await page.getByTestId("copilot-chat-textarea").fill("/");
  await expect(page.getByTestId("skill-menu")).not.toContainText("/tldr");
  // A skill whose plugin has another name says which plugin it comes in.
  await expect(page.getByTestId("skill-menu").getByRole("option", { name: /paper-search/ }).getByTestId("skill-menu-plugin")).toHaveText("papers");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  await page.getByTestId("copilot-chat-textarea").fill("");

  // Typing / lists the skills; Enter picks one and leaves room for its input.
  await page.getByTestId("copilot-chat-textarea").fill("/t");
  await expect(page.getByTestId("skill-menu")).toContainText("/tldr");
  await expect(page.getByTestId("skill-menu")).toContainText("[what to focus on]");
  await shot(page, "skills/skill-menu");
  // Clicking inside the input keeps the / menu open; clicking outside dismisses it.
  await page.getByTestId("copilot-chat-textarea").click();
  await expect(page.getByTestId("skill-menu")).toBeVisible();
  await page.locator('[data-pane="chat"] header span').first().click();
  await expect(page.getByTestId("skill-menu")).toBeHidden();
  await page.getByTestId("copilot-chat-textarea").fill("");
  await page.getByTestId("copilot-chat-textarea").fill("/t");
  await expect(page.getByTestId("skill-menu")).toContainText("/tldr");
  await page.getByTestId("copilot-chat-textarea").press("Enter");
  await expect(page.getByTestId("copilot-chat-textarea")).toHaveValue("/tldr ");
  await expect(page.getByTestId("skill-menu")).toBeHidden();

  await page.getByTestId("copilot-chat-textarea").pressSequentially("RF power");
  await page.getByTestId("copilot-send-button").click();
  await expect(page.getByTestId("skill-used")).toHaveText("/tldr", reply);
  await expect(page.getByTestId("skill-activity")).toContainText("Used:");
  await expect(page.getByTestId("copilot-assistant-message").last()).toContainText("TL;DR", reply);
  await shot(page, "skills/skill-used-chips");
});

test("servers the answer couldn't use: why, and the way to sign in again", async ({ page }) => {
  test.skip(process.env.E2E_MODE === "live", "the mock agent reports them");
  await openHome(page);
  await page.getByTestId("copilot-chat-textarea").fill("How many are in stock?");
  await page.getByTestId("copilot-send-button").click();
  const notices = page.getByTestId("unavailable-servers");
  await expect(notices.locator("li")).toHaveText(
    ["Inventory needs you to sign in again. Sign in again", "You don't have permission to use Finance."],
    reply,
  );
  await expect(page.getByTestId("copilot-assistant-message").last()).toContainText("mock agent", reply);
  await shot(page, "chat/servers-unavailable");

  // They belong to that answer: the next one doesn't show them.
  await page.getByTestId("copilot-chat-textarea").fill("Thanks");
  await page.getByTestId("copilot-send-button").click();
  await expect(page.getByTestId("copilot-assistant-message")).toHaveCount(2, reply);
  await expect(notices).toHaveCount(0);
});

test("a turn without an answer still says which server needs a sign-in, once", async ({ page }) => {
  test.skip(process.env.E2E_MODE === "live", "Uses canned runs.");
  const signIn = { server: "inventory", label: "Inventory", outcome: "REAUTH_REQUIRED" };
  const text = (delta: string) => [
    { type: "TEXT_MESSAGE_START", messageId: "servers-text", role: "assistant" },
    { type: "TEXT_MESSAGE_CONTENT", messageId: "servers-text", delta },
    { type: "TEXT_MESSAGE_END", messageId: "servers-text" },
  ];
  const step = [
    { type: "TOOL_CALL_START", toolCallId: "servers-call", toolCallName: "read_file", parentMessageId: "servers-text" },
    { type: "TOOL_CALL_ARGS", toolCallId: "servers-call", delta: "{}" },
    { type: "TOOL_CALL_END", toolCallId: "servers-call" },
    { type: "TOOL_CALL_RESULT", toolCallId: "servers-call", messageId: "servers-result", role: "tool", content: "ok" },
  ];
  const failed = { type: "RUN_ERROR", message: "boom" };
  const finished = { type: "RUN_FINISHED", outcome: { type: "success" } };
  // How each turn goes on after the notice.
  const endings: Record<string, Record<string, unknown>[]> = {
    "It fails": [failed],
    "It ends empty": [finished],
    "It ends with a blank message": [...text(" "), finished],
    "It fails after a step": [...step, failed],
    "It fails after some text and a step": [...text("Let me check."), ...step, failed],
  };
  await page.route("**/api/copilotkit/agent/default/run", async (route) => {
    const body = route.request().postDataJSON() as { threadId: string; runId: string; messages: { role: string; content: string }[] };
    const { threadId, runId } = body;
    const asked = body.messages.findLast((message) => message.role === "user")!;
    const events = endings[asked.content];
    if (!events) return route.continue();
    const all = [
      { type: "RUN_STARTED", threadId, runId, input: { threadId, runId, messages: [asked] } },
      { type: "CUSTOM", name: "server_unavailable", value: signIn },
      ...events.map((event) => (event === finished ? { ...event, threadId, runId } : event)),
    ];
    await route.fulfill({
      headers: { "content-type": "text/event-stream" },
      body: all.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
    });
  });

  for (const [prompt, events] of Object.entries(endings)) {
    await openHome(page);
    await page.getByTestId("copilot-chat-textarea").fill(prompt);
    await page.getByTestId("copilot-send-button").click();
    const notice = page.getByTestId(events.at(-1) === failed ? "chat-turn-error" : "chat-turn-status");
    await expect(notice, prompt).toHaveCount(1, reply);
    await expect(page.getByRole("button", { name: "Sign in again" }), prompt).toHaveCount(1);
    if (prompt === "It fails") await shot(page, "chat/servers-unavailable-no-answer");
  }

  // A next turn that has none of it.
  await page.getByTestId("copilot-chat-textarea").fill("Thanks");
  await page.getByTestId("copilot-send-button").click();
  await expect(page.getByTestId("copilot-assistant-message").last()).toContainText("mock agent", reply);
  await expect(page.getByTestId("unavailable-servers")).toHaveCount(0);
});

test("skills: defaults for everyone, your choice, and one chat's own", async ({ page }) => {
  await openHome(page);
  await page.getByRole("button", { name: "Plugins", exact: true }).click();
  const panel = page.getByTestId("skills-panel");
  const tldrCard = panel.locator('[data-skill="tldr"]');
  await tldrCard.getByRole("button", { name: "tldr" }).click();
  const inspector = page.getByTestId("plugin-inspector");
  const skillRow = inspector.locator('[data-skill="tldr"]');

  // An editor sets Manual for everyone in the center Inspector; with no choice of your own, you get it too.
  await expect(inspector).toContainText("It only reaches people who haven't chosen for themselves.");
  await inspector.getByTestId("plugin-workspace-mode").selectOption("manual");
  await expect(skillRow.getByTestId("skill-user-mode").locator("option:checked")).toHaveText("Manual (default)");
  // Your own choice wins until you go back to the default.
  await inspector.getByTestId("plugin-user-mode").selectOption("auto");
  await expect(inspector).toContainText("You have your own choice, so you keep Auto.");
  await shot(page, "skills/skill-defaults");

  // Off in this chat only: the / command no longer runs it here.
  const chatMode = inspector.getByTestId("plugin-chat-mode");
  await expect(chatMode).toHaveValue("");
  await chatMode.selectOption("off");
  await expect(tldrCard.getByTestId("skill-note")).toHaveText("This chat: Off");
  await shot(page, "skills/skill-this-chat");
  // Auto filter uses the personal choice, with the chat override still visible.
  const filters = page.getByRole("group", { name: "Filter plugins" });
  await filters.getByRole("button", { name: "Auto" }).click();
  await expect(tldrCard).toContainText("This chat: Off");
  await filters.getByRole("button", { name: "All" }).click();

  if (process.env.E2E_MODE !== "live") {
    // The mock agent runs /tldr only where it is on for the run's chat, so
    // this also checks that the chat's choices reach its runs.
    await page.getByTestId("copilot-chat-textarea").fill("/tldr RF power");
    await page.getByTestId("copilot-send-button").click();
    await expect(page.getByTestId("copilot-assistant-message").last()).toContainText("mock agent", reply);
    await expect(page.getByTestId("skill-used")).toHaveCount(0);
  }

  // Back to yours and workspace default, and the skill goes back to how it was.
  await chatMode.selectOption("");
  await inspector.getByTestId("plugin-user-mode").selectOption("");
  await inspector.getByTestId("plugin-workspace-mode").selectOption("");
  await expect(chatMode).toHaveValue("");
  await expect(skillRow.getByTestId("skill-user-mode").locator("option:checked")).toHaveText("Auto (default)");
  await expect(tldrCard.getByTestId("skill-note")).toHaveCount(0);
});

test("SKILL.md preview keeps SOP lines, source positions and Markdown formatting", async ({ page }) => {
  await gotoReport(page);
  const content = "---\nname: demo\n---\nfirst\nsecond\n\n~~~\na\nb\n~~~\n\n| A | B |\n|---|---|\n| 1 | 2 |";
  const preview = page.getByTestId("file-preview");
  for (const name of ["SKILL.md", "guide.md"]) {
    await page.getByTestId("upload-input").setInputFiles({
      name, mimeType: "text/markdown", buffer: Buffer.from(content),
    });
    await expect(preview.getByRole("table")).toBeVisible();
    const paragraph = preview.locator('p[data-line="4"][data-line-end="5"]');
    await expect(paragraph).toContainText("second");
    expect(await paragraph.locator("br").count()).toBe(name === "SKILL.md" ? 1 : 0);
    await expect(preview.locator("pre br")).toHaveCount(0);
  }
});

test("skills: Skill Studio SOP viewer and process template onboarding", async ({ page }) => {
  await openHome(page);
  await page.getByRole("button", { name: "Plugins", exact: true }).click();
  const panel = page.getByTestId("skills-panel");

  // Selecting a plugin opens its Inspector, from which Skill Studio opens beside the chat.
  await panel.locator('[data-skill="tldr"]').getByRole("button", { name: "tldr" }).click();
  await page.getByTestId("plugin-inspector").getByTestId("inspector-open-studio").click();
  const studio = page.getByTestId("skill-studio");
  await expect(studio).toContainText("/tldr");
  await expect(studio).toContainText("Built-in");
  await expect(studio.getByTestId("skill-sop-view")).toBeVisible();
  await studio.getByTestId("skill-view-raw").click();
  await expect(studio.getByTestId("skill-raw-view")).toContainText("name: tldr");

  // Unsaved draft edits are preserved when switching to another tab and back.
  await studio.getByTestId("skill-view-sop").click();
  await page.getByRole("button", { name: "New skill" }).click();
  await expect(studio.getByTestId("skill-start-from-chat")).toBeVisible();
  await expect(studio.getByTestId("skill-start-template")).toBeVisible();
  await expect(studio.getByTestId("skill-start-interview")).toBeVisible();

  // Picking a process SOP template populates the SOP editor.
  await studio.getByTestId("skill-start-template").click();
  await studio.getByTestId("skill-template-metrology-analysis").click();
  await expect(studio.getByTestId("skill-name-input")).toHaveValue("metrology-check");
  await expect(studio.getByTestId("skill-sop-title")).toHaveValue("Metrology data analysis SOP");
  const intro = studio.getByLabel("SOP intro");
  const body = studio.getByLabel("Steps body");
  for (const field of [intro, body]) {
    await field.fill("step 1");
    await field.press("End");
    await field.press("Enter");
    expect(await field.inputValue()).toBe("step 1\n");
    await field.pressSequentially("step 2");
    await expect(field).toHaveValue("step 1\nstep 2");
  }
  const heading = studio.getByLabel("Section 1 heading");
  await heading.fill("");
  await expect(heading).toHaveValue("");
  await heading.pressSequentially("First step");
  await expect(heading).toHaveValue("First step");
  await studio.getByTestId("skill-sop-title").fill("Wafer ");
  await expect(studio.getByTestId("skill-sop-title")).toHaveValue("Wafer ");
  await shot(page, "skills/studio-sop-lines");

  await studio.getByTestId("skill-view-raw").click();
  const raw = studio.getByTestId("skill-raw-editor");
  expect(await raw.inputValue()).toContain("# Wafer\n\nstep 1\nstep 2");
  await raw.fill((await raw.inputValue()).replace("# Wafer", "# Edited"));
  await studio.getByTestId("skill-view-sop").click();
  await expect(studio.getByTestId("skill-sop-title")).toHaveValue("Edited");
  await studio.getByTestId("skill-sop-title").fill("蝕刻均勻度 SOP");
  await page.getByRole("tab", { name: "welcome.md" }).click();
  await page.getByRole("tab", { name: "New skill" }).click();
  await expect(studio.getByTestId("skill-sop-title")).toHaveValue("蝕刻均勻度 SOP");
  await shot(page, "skills/studio");

  // Save writes skills/metrology-check/SKILL.md and switches the tab to /metrology-check.
  await studio.getByTestId("skill-save-button").click();
  await expect(page.getByRole("tab", { name: "/metrology-check" })).toBeVisible();
});

test("Skill Studio translates open notices but keeps SOP content and composer prompts", async ({ page }) => {
  await openHome(page);
  await page.getByRole("button", { name: "Plugins", exact: true }).click();
  await page.getByRole("button", { name: "New skill" }).click();
  const studio = page.getByTestId("skill-studio");
  const composer = page.getByTestId("copilot-chat-textarea");
  await studio.getByTestId("skill-start-from-chat").click();
  await expect(composer).toHaveValue(/^\/write-skill Turn our conversation/);
  const english = await composer.inputValue();
  await switchLanguage(page, "zh-TW");
  await expect(composer).toHaveValue(english);
  await studio.getByTestId("skill-start-interview").click();
  await expect(composer).toHaveValue(/^\/write-skill 我想新增/);
  const prompt = await composer.inputValue();
  await studio.getByRole("button", { name: /套用製程常見範本/ }).click();
  await studio.getByTestId("skill-template-metrology-analysis").click();
  await expect(studio.getByLabel("SOP 標題", { exact: true })).toHaveValue("量測數據分析 SOP");
  await studio.getByLabel("執行步驟內文").fill("1. Wafer {A}\n2. 量測");
  await studio.getByRole("tab", { name: "原始碼" }).click();
  const source = await studio.getByLabel("SKILL.md 原始碼").inputValue();
  expect(source).toContain("## 執行步驟\n\n1. Wafer {A}\n2. 量測");
  await studio.getByRole("tab", { name: "變更對比" }).click();
  await expect(studio.getByTestId("diff")).toContainText("1. Wafer {A}");
  await expect(studio).toContainText("−0 行");
  await studio.getByRole("tab", { name: "SOP 視角" }).click();
  await studio.getByLabel("技能名稱").fill("!!!");
  await studio.getByTestId("skill-save-button").click();
  const notice = studio.getByTestId("skill-studio-notice");
  await expect(notice).toContainText("技能名稱需使用小寫英數字");
  await shot(page, "skills/studio-zh-tw");

  await switchLanguage(page, "en");
  await expect(notice).toContainText("Use lowercase letters");
  await expect(studio.getByLabel("Skill name")).toHaveValue("!!!");
  await expect(studio.getByLabel("Section 1 heading")).toHaveValue("執行步驟");
  await studio.getByRole("tab", { name: "Source" }).click();
  await expect(studio.getByLabel("SKILL.md source")).toHaveValue(source);
  await expect(composer).toHaveValue(prompt);
});

test("plugins: Plugin Studio builds an Agent Plugins 1.0 package and inspects built-in plugins", async ({ page }) => {
  await openHome(page);
  await page.getByRole("button", { name: "Plugins", exact: true }).click();

  // Inspect a built-in plugin with MCP server (papers) in Plugin Studio via GET /plugins/{id}/detail.
  await page.locator('[data-plugin="builtin:papers"] button', { hasText: "papers" }).first().click();
  await page.getByTestId("inspector-open-plugin-studio").click();
  const builtInStudio = page.getByTestId("plugin-studio");
  await expect(builtInStudio).toContainText("papers");
  await expect(builtInStudio.getByTestId("plugin-manifest-format")).toHaveText("Claude Code");
  await expect(builtInStudio.getByTestId("plugin-skill-card-paper-search")).toBeVisible();

  // Create a new Agent Plugins 1.0 package from Studio onboarding.
  await page.getByRole("button", { name: "New skill" }).click();
  await page.getByTestId("studio-start-plugin").click();
  const studio = page.getByTestId("plugin-studio");
  await expect(studio.getByTestId("plugin-manifest-format")).toHaveText("Agent Plugins 1.0");
  await studio.getByTestId("plugin-name-input").fill("wafer-kit");

  // Type description sequentially (spaces must not be stripped between keystrokes).
  const descInput = studio.getByTestId("plugin-description-input");
  await descInput.click();
  await descInput.pressSequentially("Wafer metrology SOPs");
  await expect(descInput).toHaveValue("Wafer metrology SOPs");

  // Add a bundled skill and type its inline description sequentially with spaces.
  await studio.getByTestId("plugin-add-skill-button").click();
  await studio.getByTestId("plugin-new-skill-name").fill("wafer-check");
  await studio.getByTestId("plugin-confirm-add-skill").click();
  await expect(studio.getByTestId("plugin-skill-card-wafer-check")).toBeVisible();
  const skillDesc = studio.getByTestId("plugin-skill-desc-wafer-check");
  await skillDesc.click();
  await skillDesc.pressSequentially("Check wafer limits");
  await expect(skillDesc).toHaveValue("Check wafer limits");

  // Add a remote streamable-http MCP server, type its name sequentially (must keep focus),
  // add a blank header row and type into it, and verify duplicate server name shows an error.
  await studio.getByTestId("plugin-add-server-button").click();
  const serverNameInput = studio.getByTestId("plugin-server-name-0");
  await serverNameInput.fill("");
  await serverNameInput.pressSequentially("metrology");
  await expect(serverNameInput).toHaveValue("metrology");
  await studio.getByTestId("plugin-server-url-0").fill("https://metrology.example.com/mcp");
  await studio.getByTestId("plugin-server-access-0-storage").check();
  await studio.getByTestId("plugin-server-add-header-0").click();
  await expect(studio.getByTestId("plugin-server-header-key-0-0")).toBeVisible();
  await studio.getByTestId("plugin-server-header-key-0-0").pressSequentially("X-Line");
  await studio.getByTestId("plugin-server-header-val-0-0").pressSequentially("fab-1");

  // Temporarily add a second server with a duplicate name: it must stay mounted and report duplicateServerName.
  await studio.getByTestId("plugin-add-server-button").click();
  await studio.getByTestId("plugin-server-name-1").fill("metrology");
  await expect(studio.getByTestId("plugin-server-card-1")).toBeVisible();
  await expect(studio.getByTestId("plugin-mcp-errors")).toContainText("Duplicate server name.");
  await expect(studio.getByTestId("plugin-save-button")).toBeDisabled();
  await studio.getByTestId("plugin-server-remove-1").click();
  await expect(studio.getByTestId("plugin-save-button")).toBeEnabled();
  await shot(page, "plugins/plugin-studio");

  // Invalid JSON in mcp.json must not be wiped when editing manifest version in Package view,
  // and Save must stay disabled until fixed.
  await studio.getByTestId("plugin-file-mcp.json").click();
  const rawEditor = studio.getByTestId("plugin-raw-editor");
  const validMcpSource = await rawEditor.inputValue();
  expect(validMcpSource).toContain("https://agent-plugins.org/schemas/1.0.0/mcp.schema.json");
  expect(validMcpSource).toContain('"streamable-http"');
  expect(validMcpSource).toContain('"X-Line": "fab-1"');
  await rawEditor.fill('{"mcpServers": {');
  await studio.getByTestId("plugin-view-package").click();
  await expect(studio.getByTestId("plugin-mcp-parse-error")).toBeVisible();
  await expect(studio.getByTestId("plugin-save-button")).toBeDisabled();
  await studio.getByTestId("plugin-version-input").fill("1.0.1");
  await studio.getByTestId("plugin-file-mcp.json").click();
  await expect(rawEditor).toHaveValue('{"mcpServers": {');
  await rawEditor.fill(validMcpSource);
  await expect(studio.getByTestId("plugin-save-button")).toBeEnabled();

  // Hand-editing server access in Source plugin.json must sync to Package view and survive Save.
  await studio.getByTestId("plugin-file-plugin.json").click();
  const manifestBeforeHandEdit = await rawEditor.inputValue();
  expect(manifestBeforeHandEdit).toContain("https://agent-plugins.org/schemas/1.0.0/plugin.schema.json");
  expect(manifestBeforeHandEdit).toContain('"storage"');
  expect(manifestBeforeHandEdit).toContain('"1.0.1"');
  const withMemoryAccess = manifestBeforeHandEdit.replace('"storage"', '"storage", "memory"');
  await rawEditor.fill(withMemoryAccess);
  await studio.getByTestId("plugin-view-package").click();
  await expect(studio.getByTestId("plugin-server-access-0-memory")).toBeChecked();

  // Save writes plugins/wafer-kit/ locally and switches to workspace:wafer-kit Studio tab.
  await studio.getByTestId("plugin-save-button").click();
  await expect(page.getByRole("tab", { name: /wafer-kit/ })).toBeVisible();
  await studio.getByTestId("plugin-file-plugin.json").click();
  const savedManifestSource = await studio.getByTestId("plugin-raw-editor").inputValue();
  expect(savedManifestSource).toContain('"memory"');
  expect(savedManifestSource).toContain('"storage"');

  // Opening the new-plugin builder a second time starts clean with starter files instead of wafer-kit.
  await page.getByRole("button", { name: "New skill" }).click();
  await page.getByTestId("studio-start-plugin").click();
  await expect(studio.getByTestId("plugin-name-input")).toHaveValue("new-plugin");
  await expect(studio.getByTestId("plugin-save-button")).toBeEnabled();
});

test("plugins: the skills don't wait for the plugin list", async ({ page }) => {
  // The plugin list hasn't answered: the skills show anyway, under the plugin each names.
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/api/plugins**", async (route) => {
    await held;
    await route.continue();
  });
  await openHome(page);
  await page.getByRole("button", { name: "Plugins", exact: true }).click();
  const panel = page.getByTestId("skills-panel");
  const papers = panel.locator('[data-plugin="builtin:papers"]');
  await expect(panel.locator('[data-skill="tldr"]').getByTestId("plugin-toggle")).toBeVisible();
  await expect(papers).toBeVisible();
  await expect(papers.getByTestId("plugin-mcp")).toHaveCount(0);
  // Once it answers, the plugin's description and server join in.
  release();
  await expect(papers.getByTestId("plugin-mcp")).toBeVisible();
  await expect(papers).toContainText("Find, read, cite and save academic papers.");
});

test("plugins: without skills here, the + menu's servers still show", async ({ page }) => {
  // Files kept in the browser: the API serves no skills, but GET /plugins lists the servers.
  await page.route("**/api/skills**", (route) => route.fulfill({ status: 404, json: { error: "Not found" } }));
  await page.route("**/api/plugins**", (route) =>
    route.fulfill({
      json: {
        plugins: [
          {
            id: "builtin:papers", name: "papers", title: "papers", description: "Find, read, cite and save academic papers.",
            version: null, source: "builtin", skills: [],
            servers: [{ name: "papers", configured: true, label: "Search papers", chip: "Papers", mode: "auto" }],
          },
        ],
      },
    }),
  );
  await openHome(page);
  await page.getByRole("button", { name: "Plugins", exact: true }).click();
  const papers = page.getByTestId("skills-panel").locator('[data-plugin="builtin:papers"]');
  await expect(papers.getByTestId("plugin-mcp")).toBeVisible();
  await papers.getByRole("button", { name: "papers" }).click();
  await expect(page.getByTestId("plugin-inspector").getByTestId("plugin-server")).toContainText('in the + menu as "Papers"');
});

test("plugins: the + menu shows an empty state when no toggleable tools are configured", async ({ page }) => {
  await page.route("**/api/tools", (route) => route.fulfill({ json: { tools: [] } }));
  await openHome(page);
  await page.getByTestId("copilot-add-menu-button").click();
  await expect(page.getByTestId("chat-add-menu")).toBeVisible();
  await page.getByTestId("add-menu-plugins").click();
  await expect(page.getByTestId("add-menu-plugins-empty")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("chat-add-menu-plugins")).toBeHidden();
  // Escape also closes while focus is on the + trigger, and focus leaving closes it.
  await page.getByTestId("copilot-add-menu-button").click();
  await expect(page.getByTestId("chat-add-menu")).toBeVisible();
  await page.getByTestId("copilot-add-menu-button").focus();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("chat-add-menu")).toBeHidden();
  await page.getByTestId("copilot-add-menu-button").click();
  await expect(page.getByTestId("chat-add-menu")).toBeVisible();
  await page.getByTestId("copilot-chat-textarea").focus();
  await expect(page.getByTestId("chat-add-menu")).toBeHidden();
});

test("Claude remembers across chats, and you see, undo and edit it", async ({ page }) => {
  test.skip(process.env.E2E_MODE === "live", "the mock agent saves the memory");
  await page.goto("/");
  const chip = page.getByTestId("memory-chip");
  await send(page, "Remember that I prefer short answers that lead with the result.");
  await expect(page.getByTestId("copilot-assistant-message").last()).toContainText("keep that in mind", reply);
  await expect(chip).toContainText("reply-style");
  await expect(chip).toHaveAttribute("data-kind", "create");
  await shot(page, "memory/note-saved");

  // Undo takes Claude's change back.
  await page.getByTestId("memory-undo").click();
  await expect(chip).toHaveClass(/line-through/);
  await expect(page.getByTestId("memory-undo")).toHaveCount(0);

  await send(page, "Remember that I prefer short answers, result first.");
  await expect(chip).toHaveAttribute("data-kind", "create", reply);
  await page.getByRole("navigation", { name: "Sidebar views" }).getByRole("button", { name: "Memory" }).click();
  const row = page.getByTestId("memory-row").filter({ hasText: "reply-style" });
  await expect(row).toHaveCount(1);
  await row.click();
  const editor = page.getByTestId("memory-editor");
  await expect(editor.getByLabel("Note")).toHaveValue("I prefer short answers, result first.");
  await editor.getByLabel("Note").fill("Short answers, result first. No em-dashes.");
  await editor.getByRole("button", { name: "Save" }).click();
  await expect(editor.getByTestId("memory-version")).toHaveCount(2);
  await expect(editor.getByRole("button", { name: "Save" })).toBeDisabled();
  await shot(page, "memory/panel");

  // The memory popover sits flush above its trigger and closes on outside click or focus leave.
  const memoryStatus = page.getByTestId("memory-status");
  const memoryTrigger = memoryStatus.locator("summary");
  await memoryTrigger.click();
  await expect(page.getByTestId("memory-incognito")).toBeVisible();
  const triggerBox = await memoryTrigger.boundingBox();
  const panelBox = await memoryStatus.locator("div").first().boundingBox();
  expect(triggerBox).not.toBeNull();
  expect(panelBox).not.toBeNull();
  expect(Math.abs(panelBox!.x - triggerBox!.x)).toBeLessThanOrEqual(1);
  expect(panelBox!.y + panelBox!.height).toBeLessThan(triggerBox!.y);
  await shot(page, "memory/popover");
  await page.getByRole("region", { name: "Chat" }).locator("header").getByText("Chat", { exact: true }).click();
  await expect(page.getByTestId("memory-incognito")).toBeHidden();

  await memoryTrigger.click();
  await expect(page.getByTestId("memory-incognito")).toBeVisible();
  await expect(memoryTrigger).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(page.getByTestId("memory-incognito")).toBeHidden();

  // An incognito chat leaves memory alone; toggling closes the menu and returns focus to its trigger.
  await memoryTrigger.click();
  await page.getByTestId("memory-incognito").click();
  await expect(memoryStatus).toContainText("Incognito");
  await expect(page.getByTestId("memory-incognito")).toBeHidden();
  await expect(memoryTrigger).toBeFocused();
  await send(page, "Remember that I like tables.");
  await expect(page.getByTestId("copilot-assistant-message").last()).toContainText("mock agent", reply);
  await expect(chip).toHaveCount(0);
  await shot(page, "memory/incognito");
  await memoryTrigger.click();
  await page.getByTestId("memory-incognito").click();
  await expect(page.getByTestId("memory-incognito")).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByTestId("memory-incognito")).toBeHidden();
  await expect(memoryTrigger).toBeFocused();

  // Ask first: Claude's change waits in the inbox until accepted.
  await page.getByTestId("memory-mode").selectOption("ask");
  await expect(page.getByTestId("memory-mode")).toHaveValue("ask");
  await send(page, "Remember that I prefer tables for comparisons.");
  await expect(chip).toHaveAttribute("data-kind", "propose", reply);
  const item = page.getByTestId("memory-inbox-item").filter({ hasText: "reply-style" });
  await expect(item).toBeVisible();
  await expect(item).toContainText("Change");
  await page.getByRole("button", { name: "Recent changes by Claude" }).click();
  await expect(page.getByTestId("memory-activity-item").first()).toContainText("reply-style");
  await shot(page, "memory/inbox");
  await item.getByRole("button", { name: "Accept reply-style" }).click();
  await expect(item).toHaveCount(0);
  await expect(editor.getByLabel("Note")).toHaveValue("I prefer tables for comparisons.");
  await expect(page.getByTestId("memory-activity-item").first()).toContainText("accepted from the inbox");
  await page.getByTestId("memory-mode").selectOption("on");

  // Share a copy with the workspace: you check the text first, then it is
  // shared memory, Auto in everyone's chats unless they turn it off.
  await editor.getByRole("button", { name: "Share a copy…" }).click();
  const share = editor.getByTestId("share-copy");
  await expect(share.getByLabel("Share to")).toContainText("Workspace");
  await share.getByLabel("Shared text").fill("Lead with the result; use tables for comparisons.");
  await share.getByRole("button", { name: "Share", exact: true }).click();
  const sharedEditor = page.getByTestId("shared-memory-editor");
  await expect(sharedEditor).toContainText("Shared · Workspace");
  await expect(sharedEditor.getByLabel("Note")).toHaveValue("Lead with the result; use tables for comparisons.");
  const sharedRow = page.getByTestId("shared-memory-row").filter({ hasText: "reply-style" });
  await expect(sharedRow).toBeVisible();
  await sharedRow.getByLabel("Mode for reply-style").selectOption("manual");
  await expect(sharedEditor.getByLabel("Mode for you")).toHaveValue("manual");
  await shot(page, "memory/shared-notes");

  // Import another assistant's memory: each note waits in the inbox.
  await page.getByRole("button", { name: "Import memory…" }).click();
  const importer = page.getByTestId("memory-import");
  await importer.getByLabel("Memory to import").fill("- Materials scientist on the thin-film team\n- Prefers metric units");
  await importer.getByRole("button", { name: "Import", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "2 notes are waiting" })).toBeVisible();
  const imported = page.getByTestId("memory-inbox-item").filter({ hasText: "work-role" });
  await expect(imported).toContainText("Imported from pasted memory");
  await imported.getByRole("button", { name: "Accept work-role" }).click();
  await expect(imported).toHaveCount(0);
  await expect(page.getByTestId("memory-row").filter({ hasText: "work-role" })).toHaveCount(1);

  // Memory packs: install one from the hub; its notes are read-only and Manual.
  await page.getByTestId("installed-packs").getByRole("button", { name: "Browse" }).click();
  const browser = page.getByTestId("pack-browser");
  await browser.getByTestId("pack-row").filter({ hasText: "thin-film-glossary" }).click();
  const pack = browser.getByTestId("pack-detail");
  await expect(pack.getByTestId("pack-note")).toHaveCount(2);
  await pack.getByRole("button", { name: "Install v1" }).click();
  await expect(pack.getByRole("button", { name: "Installed" })).toBeVisible();
  await expect(page.getByTestId("pack-install").filter({ hasText: "thin-film-glossary" })).toBeVisible();
  const packRow = page.getByTestId("shared-memory-row").filter({ hasText: "film-terms" });
  await expect(packRow.getByLabel("Mode for film-terms")).toHaveValue("manual");
  await shot(page, "memory/packs");
  await packRow.getByRole("button").first().click();
  await expect(sharedEditor.getByTestId("pack-badge")).toContainText("thin-film-glossary v1");
  await expect(sharedEditor.getByLabel("Note")).toHaveAttribute("readonly", "");
  await expect(sharedEditor.getByRole("button", { name: "Save" })).toHaveCount(0);

  // Forking makes them the place's own.
  await page.getByRole("button", { name: "Fork thin-film-glossary" }).click();
  await expect(page.getByTestId("pack-install")).toHaveCount(0);
  await expect(packRow).toBeVisible();
});

test("a workspace with no runs still has the chat", async ({ page }) => {
  // A first start with one note and no run folders.
  await page.addInitScript((key) => {
    if (window.localStorage.getItem(key)) return;
    const note = {
      path: "notes/welcome.md", kind: "note", content: "# Welcome\n", mime: "text/markdown",
      author: "user", updatedAt: Date.now(),
    };
    window.localStorage.setItem(key, JSON.stringify({ files: [note], tabs: [], active: null }));
  }, "knowledge-chatroom.workspace.v1");
  await page.goto("/");
  await expect(page.getByTestId("copilot-chat-textarea")).toBeVisible();
  await shot(page, "chat/no-runs");
});

test("chats come back after the page reloads", async ({ page }) => {
  const question = "Which etch runs did we do last week?";
  await page.goto("/");
  await send(page, question);
  await expect(page.getByTestId("copilot-assistant-message").first()).toBeVisible(reply);
  await expect(page.getByTestId("copilot-suggestion").first()).toBeVisible(reply);

  // Starting a new chat clears follow-ups and restores the first-round suggestions.
  await page.getByRole("button", { name: "New chat" }).click();
  await expect(page.getByTestId("chat-empty")).toBeVisible();
  await expect(page.getByTestId("copilot-suggestion").filter({ hasText: "Draft a note" })).toBeVisible();

  // A reload starts a new chat; the last one waits in the history, named after the question.
  await page.reload();
  await expect(page.getByTestId("copilot-chat-textarea")).toBeVisible();
  await expect(page.getByText(question)).toHaveCount(0);
  await page.getByRole("button", { name: "Chat history" }).click();
  const chat = page.getByTestId("chat-history").getByRole("option", { name: question });
  await expect(chat).toBeVisible();
  await shot(page, "chat/history-after-reload");

  await chat.click();
  await expect(page.getByTestId("copilot-chat-textarea")).toBeVisible();
  await expect(page.getByText(question)).toBeVisible();
  await expect(page.getByTestId("copilot-assistant-message").first()).toBeVisible();
  await expect(page.getByTestId("copilot-suggestion").first()).toBeVisible(reply);
  await shot(page, "chat/reopened");

  // Deleting a chat from history uses the custom native modal dialog instead of window.confirm.
  let nativeDialog = false;
  page.on("dialog", () => {
    nativeDialog = true;
  });
  await page.getByRole("button", { name: "Chat history" }).click();
  const row = page.getByTestId("chat-history").getByRole("option", { name: question });
  await row.hover();
  await row.getByRole("button", { name: `Delete ${question}` }).click();
  const confirmDialog = page.getByTestId("chat-delete-dialog");
  await expect(confirmDialog).toBeVisible();
  await shot(page, "chat/delete-dialog");
  // Clicking inside the dialog's own padding stays open rather than acting as a backdrop click.
  await confirmDialog.click({ position: { x: 8, y: 8 } });
  await expect(confirmDialog).toBeVisible();
  // Tab and Shift+Tab wrap inside the modal; Escape dismisses it.
  const deleteConfirm = page.getByTestId("chat-delete-confirm");
  const closeDialog = confirmDialog.getByRole("button", { name: "Close" });
  await deleteConfirm.focus();
  await page.keyboard.press("Tab");
  await expect(closeDialog).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(deleteConfirm).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(confirmDialog).toHaveCount(0);
  await expect(row).toBeVisible();

  await row.hover();
  await row.getByRole("button", { name: `Delete ${question}` }).click();
  await expect(confirmDialog).toBeVisible();
  await deleteConfirm.click();
  await expect(confirmDialog).toHaveCount(0);
  await expect(row).toHaveCount(0);
  expect(nativeDialog).toBe(false);
});

test("failed and interrupted replies show friendly in-place notices without raw errors", async ({ page }) => {
  const sse = (events: Record<string, unknown>[]) =>
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");

  await page.route("**/api/copilotkit/agent/default/run", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    const body = route.request().postDataJSON() as {
      threadId?: string;
      runId?: string;
      messages?: Array<{ role?: string; content?: unknown }>;
    };
    const lastUser = [...(body.messages ?? [])].reverse().find((message) => message.role === "user");
    const prompt = typeof lastUser?.content === "string" ? lastUser.content : "";
    const threadId = body.threadId ?? "preview-error-thread";
    const runId = body.runId ?? "preview-error-run";

    if (prompt === "Simulate reply failure") {
      await route.fulfill({
        status: 200,
        headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
        body: sse([
          { type: "RUN_STARTED", threadId, runId },
          { type: "RUN_ERROR", message: "Traceback: secret internal backend failure" },
        ]),
      });
      return;
    }

    if (prompt === "Simulate steps failure") {
      await route.fulfill({
        status: 200,
        headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
        body: sse([
          { type: "RUN_STARTED", threadId, runId },
          { type: "REASONING_START", messageId: "preview-reason-1" },
          { type: "REASONING_MESSAGE_START", messageId: "preview-reason-1", role: "reasoning" },
          { type: "REASONING_MESSAGE_CONTENT", messageId: "preview-reason-1", delta: "Checking recent etch notes..." },
          { type: "REASONING_MESSAGE_END", messageId: "preview-reason-1" },
          { type: "REASONING_END", messageId: "preview-reason-1" },
          { type: "RUN_ERROR", message: "Traceback: step failure details" },
        ]),
      });
      return;
    }

    if (prompt === "Simulate interrupted reply") {
      await route.fulfill({
        status: 200,
        headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
        body: sse([
          { type: "RUN_STARTED", threadId, runId },
          { type: "TEXT_MESSAGE_START", messageId: "preview-partial-1", role: "assistant" },
          {
            type: "TEXT_MESSAGE_CONTENT",
            messageId: "preview-partial-1",
            delta: "Step 1: check chamber pressure before starting the etch.",
          },
          { type: "TEXT_MESSAGE_END", messageId: "preview-partial-1" },
          { type: "RUN_ERROR", message: "Upstream 529 overloaded_error stack trace" },
        ]),
      });
      return;
    }

    await route.continue();
  });

  await openHome(page);
  const notices = page.getByTestId("chat-turn-error");
  const sendButton = page.getByTestId("copilot-send-button");

  // 1. Failure with no text anchors under UserMessage and hides raw error details.
  await send(page, "Simulate reply failure");
  await expect(notices).toHaveCount(1);
  await expect(notices.nth(0)).toHaveAttribute("data-status", "failed");
  await expect(notices.nth(0)).toContainText("Unable to reply right now. Please try again later.");
  await expect(page.getByTestId("copilot-error-banner")).toHaveCount(0);
  await expect(page.getByText("secret internal backend failure")).toHaveCount(0);
  await expect(sendButton).not.toHaveAttribute("data-running", "true");

  // 2. Failure after thinking steps anchors under StepsBlock.
  await send(page, "Simulate steps failure");
  await expect(page.getByTestId("agent-steps")).toHaveCount(1);
  await expect(notices).toHaveCount(2);
  await expect(notices.nth(1)).toHaveAttribute("data-status", "failed");
  await expect(page.getByText("step failure details")).toHaveCount(0);

  // 3. Failure after partial text preserves partial text and shows interruption marker.
  await send(page, "Simulate interrupted reply");
  await expect(page.getByTestId("copilot-assistant-message").last()).toContainText(
    "Step 1: check chamber pressure before starting the etch.",
  );
  await expect(notices).toHaveCount(3);
  await expect(notices.nth(2)).toHaveAttribute("data-status", "interrupted");
  await expect(notices.nth(2)).toContainText("Reply interrupted; content may be incomplete.");
  await expect(page.getByText("overloaded_error stack trace")).toHaveCount(0);

  // 4. Subsequent user input succeeds normally with no cross-turn error leakage.
  await send(page, "Continue after error");
  await expect(page.getByTestId("copilot-assistant-message")).toHaveCount(2, reply);
  await expect(notices).toHaveCount(3);
  await shot(page, "chat/reply-errors");
});

test("stopped and confirmed empty replies show neutral in-place notices without false positives", async ({ page }) => {
  test.skip(process.env.E2E_MODE === "live", "Uses mock-agent failure markers and canned runs.");
  const sse = (events: Record<string, unknown>[]) =>
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");

  await page.route("**/api/copilotkit/agent/default/run", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    const body = route.request().postDataJSON() as {
      threadId?: string;
      runId?: string;
      messages?: Array<{ id?: string; role?: string; content?: unknown }>;
    };
    const lastUser = [...(body.messages ?? [])].reverse().find((message) => message.role === "user");
    const prompt = typeof lastUser?.content === "string" ? lastUser.content : "";
    const threadId = body.threadId ?? "preview-outcome-thread";
    const runId = body.runId ?? "preview-outcome-run";
    const started = {
      type: "RUN_STARTED",
      threadId,
      runId,
      input: { threadId, runId, messages: lastUser ? [lastUser] : [] },
    };

    if (prompt === "Simulate stop before text") {
      await route.fulfill({
        status: 200,
        headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
        body: sse([
          started,
          { type: "RUN_FINISHED", threadId, runId, outcome: { type: "cancelled" } },
        ]),
      });
      return;
    }

    if (prompt === "Simulate tool-only non-text reply") {
      await route.fulfill({
        status: 200,
        headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
        body: sse([
          started,
          {
            type: "TOOL_CALL_START",
            toolCallId: "preview-tool-call-1",
            toolCallName: "write_file",
            parentMessageId: "preview-tool-msg-1",
          },
          { type: "TOOL_CALL_ARGS", toolCallId: "preview-tool-call-1", delta: '{"path":"notes/summary.md"}' },
          { type: "TOOL_CALL_END", toolCallId: "preview-tool-call-1" },
          {
            type: "TOOL_CALL_RESULT",
            toolCallId: "preview-tool-call-1",
            messageId: "preview-tool-call-1-result",
            role: "tool",
            content: "saved",
          },
          { type: "RUN_FINISHED", threadId, runId, outcome: { type: "success" } },
        ]),
      });
      return;
    }

    if (prompt === "Simulate legacy abort stop") {
      await route.fulfill({
        status: 200,
        headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
        body: sse([
          started,
          { type: "RUN_ERROR", message: "This operation was aborted", code: "abort" },
        ]),
      });
      return;
    }

    await route.continue();
  });

  await openHome(page);
  const statuses = page.getByTestId("chat-turn-status");
  const errors = page.getByTestId("chat-turn-error");
  const sendButton = page.getByTestId("copilot-send-button");

  // 1. Real Stop through ChatRunner + mock-agent ([[mock-failure:cancel]]) preserves partial text and renders stopped.
  await send(page, "Stop mid-stream [[mock-failure:cancel]]");
  const stop = page.getByRole("button", { name: "Stop generating", exact: true });
  await expect(stop).toBeVisible();
  await expect(page.getByTestId("copilot-assistant-message").last()).toContainText("This answer stops before it is");
  await stop.click();
  await expect(statuses).toHaveCount(1);
  await expect(statuses.nth(0)).toHaveAttribute("data-status", "stopped");
  await expect(statuses.nth(0)).toContainText("Generation stopped.");
  await expect(errors).toHaveCount(0);
  await expect(sendButton).not.toHaveAttribute("data-running", "true");

  // 2. Explicit stop before any text anchors under UserMessage.
  await send(page, "Simulate stop before text");
  await expect(statuses).toHaveCount(2);
  await expect(statuses.nth(1)).toHaveAttribute("data-status", "stopped");
  await expect(statuses.nth(1)).toContainText("Generation stopped.");

  // 3. Real ChatRunner + mock-agent empty completion ([[mock-failure:empty]]) renders empty-reply notice.
  await send(page, "Empty reply [[mock-failure:empty]]");
  await expect(statuses).toHaveCount(3);
  await expect(statuses.nth(2)).toHaveAttribute("data-status", "empty");
  await expect(statuses.nth(2)).toContainText("No response received.");

  // 4. Valid non-text tool result shows StepsBlock with no empty-reply notice.
  await send(page, "Simulate tool-only non-text reply");
  await expect(page.getByTestId("agent-steps")).toHaveCount(1);
  await expect(statuses).toHaveCount(3);

  // 5. Legacy RUN_ERROR{code:"abort"} renders as stopped (not failed) and hides raw message/dev banner.
  await send(page, "Simulate legacy abort stop");
  await expect(statuses).toHaveCount(4);
  await expect(statuses.nth(3)).toHaveAttribute("data-status", "stopped");
  await expect(statuses.nth(3)).toContainText("Generation stopped.");
  await expect(errors).toHaveCount(0);
  await expect(page.getByTestId("copilot-error-banner")).toHaveCount(0);
  await expect(page.getByText("This operation was aborted")).toHaveCount(0);

  // 6. Follow-up user turn succeeds cleanly with no cross-turn leakage.
  await send(page, "Continue after stop and empty");
  await expect(page.getByTestId("copilot-assistant-message")).toHaveCount(2, reply);
  await expect(statuses).toHaveCount(4);
  await expect(errors).toHaveCount(0);
  await shot(page, "chat/reply-empty-and-stopped");
});

test("long chats show recent turns while keeping the whole conversation for the agent", async ({ page, request }) => {
  const threadId = `history-window-${Date.now()}`;
  const runPath = "/api/copilotkit/agent/default/run";
  const questions = Array.from({ length: 14 }, (_, i) => ({
    id: `${threadId}-q${i}`,
    role: "user",
    content: i === 0 ? `First history question ${threadId}` : `Saved history question ${i + 1}`,
  }));
  const run = await request.post(runPath, {
    data: { threadId, runId: `${threadId}-seed`, messages: questions, state: {}, tools: [], context: [] },
  });
  expect(run.ok()).toBeTruthy();
  expect(await run.text()).toContain("RUN_FINISHED");

  await page.goto("/");
  await expect(page.getByTestId("copilot-suggestion").first()).toBeVisible();
  await page.getByRole("button", { name: "Chat history" }).click();
  await page.getByTestId("chat-history").getByRole("option", { name: questions[0].content, exact: true }).click();
  const first = page.getByText(questions[0].content, { exact: true });
  const last = page.getByText(questions.at(-1)!.content, { exact: true });
  await expect(last).toBeVisible();
  await expect(first).toHaveCount(0);
  const earlier = page.getByRole("button", { name: "Show earlier messages" });
  await earlier.scrollIntoViewIfNeeded();
  await shot(page, "chat/earlier-messages");

  const posted = page.waitForRequest((req) => new URL(req.url()).pathname === runPath);
  await send(page, "Continue the long history");
  expect((await posted).postDataJSON().messages).toContainEqual(questions[0]);
  await expect(first).toHaveCount(0);

  await earlier.focus();
  await earlier.press("Enter");
  await expect(first).toBeVisible();
  const recent = page.getByRole("button", { name: "Show recent messages" });
  await expect(recent).toBeFocused();
  await recent.press("Enter");
  await expect(first).toHaveCount(0);
});

test("selection is dropped when its file closes", async ({ page }) => {
  await gotoReport(page);
  const preview = page.getByTestId("file-preview");
  await preview.getByRole("heading", { name: "Findings" }).selectText();
  await preview.dispatchEvent("mouseup");
  const context = page.getByTestId("chat-context");
  await expect(context).toContainText("selected chars");
  await page.getByRole("tab", { name: /report\.md/ }).getByRole("button", { name: "Close tab" }).click();
  await expect(preview).toContainText("Welcome to Knowledge Chatroom");
  await expect(context).not.toContainText("selected chars");
});

test("files keep the open editor, filter and paths when switching languages", async ({ page }) => {
  const errors: string[] = [];
  page.on("console", (entry) => {
    if (/MISSING_MESSAGE|FORMATTING_ERROR|INVALID_MESSAGE|hydration failed/i.test(entry.text())) errors.push(entry.text());
  });
  await openHome(page);
  await page.getByRole("group", { name: "View mode" }).getByRole("button", { name: /edit/i }).click();
  const editor = page.getByTestId("file-editor");
  const text = "# 實驗 {A} / draft";
  await editor.fill(text);
  await page.getByRole("button", { name: "Filter files" }).click();
  await page.getByRole("searchbox", { name: "Filter files by name" }).fill("report.md");
  await switchLanguage(page, "zh-TW");
  await expect(page.getByRole("searchbox", { name: "依名稱篩選檔案" })).toHaveValue("report.md");
  await expect(page.getByRole("textbox", { name: `編輯 ${REPORT}` })).toHaveValue(text);
  await expect(page.getByRole("button", { name: "收合所有資料夾" })).toBeVisible();
  await expect(page.locator(`[role="treeitem"][title="${REPORT}"]`)).toBeVisible();
  await shot(page, "files/file-list-zh-tw");
  await page.getByRole("button", { name: "關閉篩選" }).click();
  const rail = page.getByRole("navigation", { name: "側欄檢視" });
  await rail.getByRole("button", { name: "記憶" }).click();
  await expect(page.getByRole("button", { name: "新增記憶" })).toBeVisible();
  await rail.getByRole("button", { name: "檔案" }).click();
  await switchLanguage(page, "en");
  await expect(editor).toHaveValue(text);
  await expect(page.getByRole("button", { name: "New file", exact: true })).toBeVisible();
  expect(errors).toEqual([]);
});

test("files and layout survive a reload", async ({ page }) => {
  await gotoReport(page);
  await page.getByRole("button", { name: "New file", exact: true }).click();
  await page.getByRole("textbox", { name: "New file path" }).press("Enter");
  await page.getByTestId("file-editor").fill("# Kept after reload");
  await page.reload();
  await expect(page.getByRole("treeitem", { name: /untitled-1\.md/ })).toHaveAttribute(
    "title",
    "notes/untitled-1.md",
  );
  const filesButton = page.getByRole("button", { name: "Files", exact: true });
  await filesButton.click();
  await page.reload();
  await expect(filesButton).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByRole("treeitem", { name: /untitled-1\.md/ })).toBeHidden();
});

test("collapsed folders stay collapsed across views and reloads", async ({ page }) => {
  await page.goto("/");
  const files = page.getByRole("button", { name: "Files", exact: true });
  const folder = (name: string) => page.getByRole("button", { name, exact: true });
  const skill = page.locator('[role="treeitem"][title="skills/summarize/SKILL.md"]');
  await expect(skill).toBeVisible();
  await folder("summarize").click();
  await folder("runs").click();
  await expect(folder("summarize")).toHaveAttribute("aria-expanded", "false");
  await expect(skill).toHaveCount(0);
  await shot(page, "files/collapsed-folders");

  // Away to another view and back, then a reload: still as left.
  await page.getByRole("button", { name: "Plugins", exact: true }).click();
  await files.click();
  await expect(folder("summarize")).toHaveAttribute("aria-expanded", "false");
  await page.reload();
  await expect(folder("runs")).toHaveAttribute("aria-expanded", "false");
  await expect(folder("skills")).toHaveAttribute("aria-expanded", "true");
  await expect(skill).toHaveCount(0);

  await folder("summarize").click();
  await expect(skill).toBeVisible();
});

test("file toolbar: collapse all, filter and new file in a folder", async ({ page }) => {
  await gotoReport(page);
  const folder = (name: string) => page.getByRole("button", { name, exact: true });
  const report = page.locator(`[role="treeitem"][title="${REPORT}"]`);

  // Collapse all, then expand all again.
  await page.getByRole("button", { name: "Collapse all folders" }).click();
  for (const name of ["notes", "runs", "skills", "uploads"]) {
    await expect(folder(name)).toHaveAttribute("aria-expanded", "false");
  }
  await expect(report).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Expand all folders" })).toBeVisible();
  await page.getByRole("button", { name: "Expand all folders" }).click();
  await expect(report).toBeVisible();
  await expect(folder("runs")).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByRole("button", { name: "Collapse all folders" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Reveal open file" })).toHaveCount(0);
  await shot(page, "files/toolbar");
  await folder("uploads").click();
  await expect(folder("uploads")).toHaveAttribute("aria-expanded", "false");

  // The name filter shows matches inside collapsed folders, without opening them for good.
  await page.getByRole("button", { name: "Filter files" }).click();
  await page.getByRole("searchbox", { name: "Filter files by name" }).fill("csv");
  await expect(page.getByRole("treeitem", { name: /effects\.csv/ })).toBeVisible();
  await expect(page.getByRole("treeitem", { name: /sales\.csv/ })).toBeVisible();
  await expect(page.getByRole("treeitem", { name: /welcome\.md/ })).toHaveCount(0);
  await shot(page, "files/filter");
  await page.getByRole("searchbox", { name: "Filter files by name" }).fill("no such file");
  await expect(page.getByText("No file names match")).toBeVisible();
  // New file still works after a search that found nothing: it clears the filter.
  await page.getByRole("button", { name: "New file", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "New file path" })).toBeVisible();
  await expect(page.getByRole("searchbox", { name: "Filter files by name" })).toHaveValue("");
  await page.getByRole("textbox", { name: "New file path" }).press("Escape");
  await page.getByRole("searchbox", { name: "Filter files by name" }).press("Escape");
  await expect(page.getByRole("searchbox", { name: "Filter files by name" })).toHaveCount(0);
  await expect(folder("uploads")).toHaveAttribute("aria-expanded", "false");

  // A new file in a folder, by its + button; a taken name is refused.
  await folder("etch-2026-10-01").hover();
  await page.getByRole("button", { name: "New file in runs/etch-2026-10-01" }).click();
  const box = page.getByRole("textbox", { name: "New file path" });
  await expect(box).toHaveValue("runs/etch-2026-10-01/untitled-1.md");
  await box.pressSequentially("report");
  await box.press("Enter");
  await expect(page.getByRole("alert").filter({ hasText: `${REPORT} already exists` })).toBeVisible();
  await box.fill("runs/etch-2026-10-01/plots/notes");
  await shot(page, "files/new-file");
  await box.press("Enter");
  const created = page.locator('[role="treeitem"][title="runs/etch-2026-10-01/plots/notes.md"]');
  await expect(created).toBeVisible();
  await expect(created).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("tab", { name: /notes\.md/ })).toBeVisible();
});

test("hide technical files in the Files sidebar", async ({ page }) => {
  await openHome(page);

  const hideBox = page.getByRole("checkbox", { name: "Hide technical files" });
  await expect(hideBox).not.toBeChecked();

  const createFile = async (path: string) => {
    await page.getByRole("button", { name: "New file", exact: true }).click();
    const box = page.getByRole("textbox", { name: "New file path" });
    await box.fill(path);
    await box.press("Enter");
    await expect(page.locator(`[role="treeitem"][title="${path}"]`)).toBeVisible();
  };

  await createFile("runs/etch-2026-10-01/trace.log");
  await createFile(".places.json");
  await createFile("runs/etch-2026-10-01/params.json");
  await createFile("tools/.mcp.json");
  await createFile("plugins/tidy/.claude-plugin/plugin.json");

  // Select a non-technical file so none of the technical files stays shown as active.
  await page.locator(`[role="treeitem"][title="${REPORT}"]`).click();

  // Enable hiding with the keyboard.
  await hideBox.focus();
  await expect(hideBox).toBeFocused();
  await page.keyboard.press("Space");
  await expect(hideBox).toBeChecked();

  await expect(page.locator('[role="treeitem"][title="runs/etch-2026-10-01/trace.log"]')).toHaveCount(0);
  await expect(page.locator('[role="treeitem"][title=".places.json"]')).toHaveCount(0);
  await expect(page.locator('[role="treeitem"][title="runs/etch-2026-10-01/params.json"]')).toBeVisible();
  await expect(page.locator('[role="treeitem"][title="tools/.mcp.json"]')).toBeVisible();
  await expect(page.locator('[role="treeitem"][title="plugins/tidy/.claude-plugin/plugin.json"]')).toBeVisible();
  const hiddenNotice = page.getByTestId("hidden-files-notice");
  await expect(hiddenNotice).toContainText("2 files hidden");
  await expect(hiddenNotice.getByRole("button", { name: "Show all" })).toBeVisible();

  // Keep the label and action visible at the 180 px minimum sidebar width.
  const splitter = page.getByRole("separator", { name: "Resize sidebar" });
  const splitterBox = await splitter.boundingBox();
  if (!splitterBox) throw new Error("Sidebar splitter has no bounding box.");
  await page.mouse.move(splitterBox.x + splitterBox.width / 2, splitterBox.y + splitterBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(splitterBox.x - 120, splitterBox.y + splitterBox.height / 2);
  await page.mouse.up();
  const sidePanel = page.getByTestId("side-panel");
  const panelBox = await sidePanel.boundingBox();
  if (!panelBox) throw new Error("Side panel has no bounding box.");
  expect(Math.round(panelBox.width)).toBe(180);
  const labelBox = await page.getByText("Hide technical files").boundingBox();
  const showAllBox = await hiddenNotice.getByRole("button", { name: "Show all" }).boundingBox();
  if (!labelBox || !showAllBox) {
    throw new Error("Hide toggle or Show all button has no bounding box.");
  }
  expect(labelBox.x + labelBox.width).toBeLessThanOrEqual(panelBox.x + panelBox.width + 1);
  expect(showAllBox.x + showAllBox.width).toBeLessThanOrEqual(panelBox.x + panelBox.width + 1);
  await shot(page, "files/hide-technical-files");
  await splitter.dblclick();

  // Preference persists across page reloads.
  await page.reload();
  await expect(hideBox).toBeChecked();
  await expect(page.getByTestId("hidden-files-notice")).toContainText("2 files hidden");
  await expect(page.locator('[role="treeitem"][title="runs/etch-2026-10-01/trace.log"]')).toHaveCount(0);
  await expect(page.locator('[role="treeitem"][title="runs/etch-2026-10-01/params.json"]')).toBeVisible();

  // Name filter reports hidden matches and reveals them without changing the saved setting.
  await page.getByRole("button", { name: "Filter files" }).click();
  const searchbox = page.getByRole("searchbox", { name: "Filter files by name" });
  await searchbox.fill("trace");
  await expect(page.getByTestId("hidden-matches-notice")).toContainText("1 matching file is hidden");
  await expect(page.getByText("No file names match")).toHaveCount(0);
  await page.getByRole("button", { name: "Show matches" }).click();
  await expect(page.locator('[role="treeitem"][title="runs/etch-2026-10-01/trace.log"]')).toBeVisible();
  await expect(searchbox).toHaveValue("trace");
  await expect(hideBox).toBeChecked();
  await searchbox.press("Escape");
  await expect(searchbox).toHaveCount(0);
  await expect(hideBox).toBeChecked();
  await expect(page.locator('[role="treeitem"][title="runs/etch-2026-10-01/trace.log"]')).toHaveCount(0);

  // Creating a technical file or renaming a non-active file to a technical extension keeps it visible.
  await createFile("notes/debug.log");
  await page.locator(`[role="treeitem"][title="${REPORT}"]`).click();
  await expect(page.locator('[role="treeitem"][title="notes/debug.log"]')).toBeVisible();

  const readingList = page.locator('[role="treeitem"][title="notes/reading-list.md"]');
  await readingList.hover();
  await readingList.getByRole("button", { name: "Rename notes/reading-list.md" }).click();
  const renameBox = page.getByRole("textbox", { name: "New name for notes/reading-list.md" });
  await renameBox.fill("reading-list.log");
  await renameBox.press("Enter");
  await expect(page.locator('[role="treeitem"][title="notes/reading-list.log"]')).toBeVisible();

  if (process.env.E2E_MODE !== "live") {
    // Opening a hidden file from a chat citation reveals it and opens its collapsed parent folders.
    await page.getByRole("button", { name: "runs", exact: true }).click();
    await expect(page.getByRole("button", { name: "runs", exact: true })).toHaveAttribute("aria-expanded", "false");
    await send(page, "Please cite trace.log");
    const citedTrace = fileRef(page, "trace.log:1");
    await expect(citedTrace).toBeVisible(reply);
    await citedTrace.click();
    await expect(page.getByRole("tab", { name: /trace\.log/ })).toHaveAttribute("aria-selected", "true");
    await expect(page.getByRole("button", { name: "runs", exact: true })).toHaveAttribute("aria-expanded", "true");
    await expect(page.locator('[role="treeitem"][title="runs/etch-2026-10-01/trace.log"]')).toHaveAttribute(
      "aria-selected",
      "true",
    );
  }

  // Multi-file upload offers to show hidden files from the batch while opening the last file.
  await page.getByTestId("upload-input").setInputFiles([
    { name: "batch-a.jsonl", mimeType: "application/json", buffer: Buffer.from('{"a":1}\n') },
    { name: "batch-b.log", mimeType: "text/plain", buffer: Buffer.from("ok\n") },
    { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("hello\n") },
  ]);
  await expect(page.locator('[role="treeitem"][title="uploads/notes.txt"]')).toHaveAttribute("aria-selected", "true");
  await expect(page.locator('[role="treeitem"][title="uploads/batch-a.jsonl"]')).toHaveCount(0);
  await expect(page.locator('[role="treeitem"][title="uploads/batch-b.log"]')).toHaveCount(0);
  const uploadsNotice = page.getByTestId("hidden-uploads-notice");
  await expect(uploadsNotice).toContainText("2 uploaded files are hidden");
  await uploadsNotice.getByRole("button", { name: "Show uploaded files" }).click();
  await expect(page.locator('[role="treeitem"][title="uploads/batch-a.jsonl"]')).toBeVisible();
  await expect(page.locator('[role="treeitem"][title="uploads/batch-b.log"]')).toBeVisible();
  await expect(uploadsNotice).toHaveCount(0);

  // Show all turns off the filter and restores remaining hidden files.
  await page.getByRole("button", { name: "Show all" }).click();
  await expect(hideBox).not.toBeChecked();
  await expect(page.locator('[role="treeitem"][title=".places.json"]')).toBeVisible();
});

test("customize hidden files and folders", async ({ page }) => {
  await openHome(page);

  const createFile = async (path: string) => {
    await page.getByRole("button", { name: "New file", exact: true }).click();
    const box = page.getByRole("textbox", { name: "New file path" });
    await box.fill(path);
    await box.press("Enter");
    await expect(page.locator(`[role="treeitem"][title="${path}"]`)).toBeVisible();
  };

  await createFile("raw/metrics.csv");
  await createFile("notes/scratch.tmp");
  await createFile("tools/.mcp.json");
  await createFile("plugins/tidy/.claude-plugin/plugin.json");
  await page.locator(`[role="treeitem"][title="${REPORT}"]`).click();

  const hideBox = page.getByRole("checkbox", { name: "Hide technical files" });
  await hideBox.check();

  const openAppearance = async () => {
    const gear = page.getByTestId("settings-button");
    await gear.focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByTestId("settings-dialog");
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "Appearance" }).click();
    const appearance = page.getByTestId("settings-appearance");
    await expect(appearance).toBeVisible();
    return { dialog, settings: appearance.getByTestId("hide-rules-settings") };
  };

  const { dialog, settings } = await openAppearance();
  await expect(settings.getByRole("checkbox", { name: "Hide technical files in the Files sidebar" })).toBeChecked();

  await settings.getByLabel("Add file extension").fill(" .TMP ");
  await settings.getByLabel("Add file extension").press("Enter");
  await expect(settings.getByRole("button", { name: "Remove .tmp" })).toBeVisible();

  await settings.getByLabel("Add folder to hide").fill("raw");
  await settings.getByLabel("Add folder to hide").press("Enter");
  await expect(settings.getByRole("button", { name: "Remove raw" })).toBeVisible();
  await expect(settings.getByTestId("hide-rules-preview")).toContainText("Hides 2 files here");
  await shot(page, "files/hide-custom-list");

  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(page.getByTestId("settings-button")).toBeFocused();

  // Custom rules hide matching files and prune empty folders while keeping exceptions visible.
  await expect(page.locator('[role="treeitem"][title="raw/metrics.csv"]')).toHaveCount(0);
  await expect(page.locator('[role="treeitem"][title="notes/scratch.tmp"]')).toHaveCount(0);
  await expect(page.getByRole("button", { name: "raw", exact: true })).toHaveCount(0);
  await expect(page.locator('[role="treeitem"][title="tools/.mcp.json"]')).toBeVisible();
  await expect(page.locator('[role="treeitem"][title="plugins/tidy/.claude-plugin/plugin.json"]')).toBeVisible();
  await expect(page.getByTestId("hidden-files-notice")).toContainText("2 files hidden");

  // Reload and toggle off/on preserve custom rules independently from the toggle.
  await page.reload();
  await expect(hideBox).toBeChecked();
  await expect(page.locator('[role="treeitem"][title="raw/metrics.csv"]')).toHaveCount(0);
  await expect(page.locator('[role="treeitem"][title="notes/scratch.tmp"]')).toHaveCount(0);
  await hideBox.uncheck();
  await expect(page.locator('[role="treeitem"][title="raw/metrics.csv"]')).toBeVisible();
  await hideBox.check();
  await expect(page.locator('[role="treeitem"][title="raw/metrics.csv"]')).toHaveCount(0);

  // Name filter reports hidden matches under custom folder rules.
  await page.getByRole("button", { name: "Filter files" }).click();
  const searchbox = page.getByRole("searchbox", { name: "Filter files by name" });
  await searchbox.fill("metrics");
  await expect(page.getByTestId("hidden-matches-notice")).toContainText("1 matching file is hidden");
  await page.getByRole("button", { name: "Show matches" }).click();
  await expect(page.locator('[role="treeitem"][title="raw/metrics.csv"]')).toBeVisible();
  await searchbox.press("Escape");
  await expect(page.locator('[role="treeitem"][title="raw/metrics.csv"]')).toHaveCount(0);

  if (process.env.E2E_MODE !== "live") {
    // Opening a cited file in a custom hidden folder reveals the file and its folder.
    await send(page, "Please cite raw/metrics.csv");
    const cited = fileRef(page, "metrics.csv:1");
    await expect(cited).toBeVisible(reply);
    await cited.click();
    await expect(page.getByRole("tab", { name: /metrics\.csv/ })).toHaveAttribute("aria-selected", "true");
    await expect(page.locator('[role="treeitem"][title="raw/metrics.csv"]')).toHaveAttribute("aria-selected", "true");
  }

  // Single-file upload of a hidden file remains visible even after switching tabs.
  await page.getByTestId("upload-input").setInputFiles([
    { name: "single-hidden.tmp", mimeType: "text/plain", buffer: Buffer.from("temp\n") },
  ]);
  await expect(page.locator('[role="treeitem"][title="uploads/single-hidden.tmp"]')).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(page.getByTestId("hidden-uploads-notice")).toHaveCount(0);
  await page.locator(`[role="treeitem"][title="${REPORT}"]`).click();
  await expect(page.locator('[role="treeitem"][title="uploads/single-hidden.tmp"]')).toBeVisible();

  // Removing a chip keeps keyboard focus inside Settings so Escape still closes it.
  const second = await openAppearance();
  await second.settings.getByRole("button", { name: "Remove .tmp" }).click();
  await expect(second.settings.getByLabel("Add file extension")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(second.dialog).toHaveCount(0);
  await expect(page.getByTestId("settings-button")).toBeFocused();

  // Resetting custom entries asks for inline confirmation and restores defaults, keeping Escape working.
  const third = await openAppearance();
  await third.settings.getByRole("button", { name: "Reset to defaults" }).click();
  await expect(third.settings.getByText("Reset custom rules?")).toBeVisible();
  await expect(third.settings.getByRole("button", { name: "Confirm reset" })).toBeFocused();
  await third.settings.getByRole("button", { name: "Confirm reset" }).click();
  await expect(third.settings.getByRole("button", { name: "Remove .tmp" })).toHaveCount(0);
  await expect(third.settings.getByRole("button", { name: "Remove raw" })).toHaveCount(0);
  await expect(third.settings.getByTestId("hide-rules-preview")).toContainText("Hides 0 files here");
  await page.keyboard.press("Escape");
  await expect(third.dialog).toHaveCount(0);
  await expect(page.getByTestId("settings-button")).toBeFocused();

  await expect(page.locator('[role="treeitem"][title="raw/metrics.csv"]')).toBeVisible();
  await expect(page.locator('[role="treeitem"][title="notes/scratch.tmp"]')).toBeVisible();
});

test("hide a file type from the types found here", async ({ page }) => {
  await openHome(page);
  const row = (path: string) => page.locator(`[role="treeitem"][title="${path}"]`);
  const createFile = async (path: string) => {
    await page.getByRole("button", { name: "New file", exact: true }).click();
    const box = page.getByRole("textbox", { name: "New file path" });
    await box.fill(path);
    await box.press("Enter");
    await expect(row(path)).toBeVisible();
  };
  const openRules = async () => {
    await page.getByTestId("settings-button").click();
    await page.getByTestId("settings-dialog").getByRole("button", { name: "Appearance" }).click();
    return page.getByTestId("hide-rules-settings");
  };
  const closeSettings = async () => {
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("settings-dialog")).toHaveCount(0);
  };

  await createFile("notes/scratch.tmp");
  await row(REPORT).click();
  await page.getByRole("checkbox", { name: "Hide technical files" }).check();

  // The chip and the list of hidden extensions are the same rules.
  let rules = await openRules();
  const chip = () => rules.getByRole("button", { name: "Hide .tmp, 1 file here" });
  await expect(chip()).toHaveAttribute("aria-pressed", "false");
  await chip().click();
  await expect(chip()).toHaveAttribute("aria-pressed", "true");
  await expect(rules.getByRole("button", { name: "Remove .tmp" })).toBeVisible();
  await expect(rules.getByTestId("hide-rules-preview")).toContainText("Hides 1 file here");
  await chip().scrollIntoViewIfNeeded();
  await shot(page, "files/hide-file-type");
  await closeSettings();
  await expect(row("notes/scratch.tmp")).toHaveCount(0);

  // Its last file is hidden, also after a reload, and the chip is still there to bring it back.
  await page.reload();
  await expect(row(REPORT)).toBeVisible();
  await expect(row("notes/scratch.tmp")).toHaveCount(0);
  rules = await openRules();
  await expect(chip()).toHaveAttribute("aria-pressed", "true");

  // Pausing the extension rules shows on the chips; picking one turns them back on.
  const extensions = rules.getByRole("checkbox", { name: "Extensions" });
  await extensions.uncheck();
  await expect(chip()).toHaveAttribute("aria-pressed", "false");
  await chip().click();
  await expect(extensions).toBeChecked();
  await expect(chip()).toHaveAttribute("aria-pressed", "true");
  await chip().click();
  await expect(rules.getByRole("button", { name: "Remove .tmp" })).toHaveCount(0);
  await closeSettings();
  await expect(row("notes/scratch.tmp")).toBeVisible();

  // Hiding the type of the open file keeps that file listed until another one is opened.
  await row("notes/scratch.tmp").click();
  rules = await openRules();
  await chip().click();
  await closeSettings();
  await expect(row("notes/scratch.tmp")).toBeVisible();
  await row(REPORT).click();
  await expect(row("notes/scratch.tmp")).toHaveCount(0);
});

test("hide a folder from its row", async ({ page }) => {
  await openHome(page);
  const row = (path: string) => page.locator(`[role="treeitem"][title="${path}"]`);
  const createFile = async (path: string) => {
    await page.getByRole("button", { name: "New file", exact: true }).click();
    const box = page.getByRole("textbox", { name: "New file path" });
    await box.fill(path);
    await box.press("Enter");
    await expect(row(path)).toBeVisible();
  };
  const hide = async (folder: string) => {
    // The row's buttons show while the pointer is on it.
    const button = page.locator(`button[aria-label="Hide ${folder}"]`);
    await page.getByRole("tree").locator("div.group", { has: button }).hover();
    await button.click();
    return page.getByRole("dialog", { name: `Hide ${folder}?` });
  };
  const removeRule = async (rule: string) => {
    await page.getByTestId("settings-button").click();
    await page.getByTestId("settings-dialog").getByRole("button", { name: "Appearance" }).click();
    await page.getByRole("button", { name: `Remove ${rule}`, exact: true }).click();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("settings-dialog")).toHaveCount(0);
  };

  for (const path of ["trial/cache/a.csv", "old/trial/cache/b.csv", "trial/keep.csv"]) await createFile(path);
  await row(REPORT).click();
  const toggle = page.getByRole("checkbox", { name: "Hide technical files" });
  await expect(toggle).not.toBeChecked();

  // A nested folder: only that one unless asked otherwise. Cancelling changes nothing.
  let dialog = await hide("trial/cache");
  await expect(dialog.getByRole("radio", { name: /^Only trial\/cache \(1 file here/ })).toBeChecked();
  await expect(dialog.getByRole("radio", { name: /^Every folder named cache, .*2 files here/ })).not.toBeChecked();
  await expect(dialog).toContainText("“Hide technical files” turns on too");
  await shot(page, "files/hide-folder");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(row("trial/cache/a.csv")).toBeVisible();

  dialog = await hide("trial/cache");
  await dialog.getByRole("button", { name: "Hide", exact: true }).click();
  await expect(row("trial/cache/a.csv")).toHaveCount(0);
  await expect(row("old/trial/cache/b.csv")).toBeVisible();
  await expect(row("trial/keep.csv")).toBeVisible();
  await expect(toggle).toBeChecked();
  await expect(toggle).toBeFocused();

  // Undo takes back the rule and the switch it turned on.
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(row("trial/cache/a.csv")).toBeVisible();
  await expect(toggle).not.toBeChecked();

  // Undoing the first of two leaves the second hidden, though the first had turned hiding on.
  for (const folder of ["trial/cache", "old/trial/cache"]) {
    dialog = await hide(folder);
    await dialog.getByRole("button", { name: "Hide", exact: true }).click();
    await expect(dialog).toHaveCount(0);
  }
  await expect(page.getByRole("button", { name: "Undo" })).toHaveCount(2);
  await page.getByRole("button", { name: "Undo" }).first().click();
  await expect(row("trial/cache/a.csv")).toBeVisible();
  await expect(row("old/trial/cache/b.csv")).toHaveCount(0);
  await expect(toggle).toBeChecked();
  await removeRule("old/trial/cache");
  await toggle.uncheck();

  // By name it reaches every depth, and lasts across a reload.
  dialog = await hide("trial/cache");
  await dialog.getByRole("radio", { name: /^Every folder named cache/ }).check();
  await dialog.getByRole("button", { name: "Hide", exact: true }).click();
  await expect(row("trial/cache/a.csv")).toHaveCount(0);
  await expect(row("old/trial/cache/b.csv")).toHaveCount(0);
  await page.reload();
  await expect(row("trial/keep.csv")).toBeVisible();
  await expect(row("old/trial/cache/b.csv")).toHaveCount(0);

  if (process.env.E2E_MODE !== "live") {
    // A cited file in it shows, muted by its rule, and its folder doesn't offer to be hidden again.
    await send(page, "Please cite trial/cache/a.csv");
    const cited = fileRef(page, "a.csv:1");
    await expect(cited).toBeVisible(reply);
    await cited.click();
    await expect(row("trial/cache/a.csv")).toHaveAttribute("aria-selected", "true");
    await expect(page.getByRole("button", { name: "Hide trial/cache", exact: true })).toHaveCount(0);
    await row(REPORT).click();
  }

  // Removing the rule in Settings brings everything back.
  await removeRule("cache");
  await expect(row("trial/cache/a.csv")).toBeVisible();
  await expect(row("old/trial/cache/b.csv")).toBeVisible();

  // A folder at the top has only its name to go by. Its open file stays until another is opened.
  await row("trial/keep.csv").click();
  dialog = await hide("trial");
  await expect(dialog.getByRole("radio")).toHaveCount(0);
  await expect(dialog).toContainText("Every folder named trial, at any depth (3 files here)");
  await expect(dialog).toContainText("The file you have open stays in the list");
  await dialog.getByRole("button", { name: "Hide", exact: true }).click();
  await expect(row("trial/keep.csv")).toBeVisible();
  await expect(row("old/trial/cache/b.csv")).toHaveCount(0);
  await row(REPORT).click();
  await expect(row("trial/keep.csv")).toHaveCount(0);

  // Several files uploaded into a hidden folder are announced, and can be shown.
  const upload = (...names: string[]) =>
    page
      .getByTestId("upload-input")
      .setInputFiles(names.map((name) => ({ name, mimeType: "text/plain", buffer: Buffer.from("x\n") })));
  await upload("zero.txt");
  await expect(row("uploads/zero.txt")).toHaveAttribute("aria-selected", "true");
  dialog = await hide("uploads");
  await dialog.getByRole("button", { name: "Hide", exact: true }).click();
  await upload("one.txt", "two.txt");
  await expect(page.getByTestId("hidden-uploads-notice")).toContainText("1 uploaded file is hidden");
  await page.getByRole("button", { name: "Show uploaded files" }).click();
  await expect(row("uploads/one.txt")).toBeVisible();
});

test("IME confirmation keeps file creation and rename open", async ({ page }) => {
  await gotoReport(page);
  await page.getByRole("button", { name: "New file", exact: true }).click();
  const path = page.getByRole("textbox", { name: "New file path" });
  await path.fill("notes/測試.md");
  await path.dispatchEvent("keydown", { key: "Enter", isComposing: true });
  await expect(path).toBeFocused();
  await path.press("Enter");

  const row = page.getByRole("treeitem", { name: /測試\.md/ });
  await row.getByRole("button", { name: "Rename notes/測試.md" }).click();
  const name = page.getByRole("textbox", { name: "New name for notes/測試.md" });
  await name.fill("筆記.md");
  await name.dispatchEvent("keydown", { key: "Enter", keyCode: 229 });
  await name.dispatchEvent("keydown", { key: "Escape", isComposing: true });
  await expect(name).toBeFocused();
  await shot(page, "files/rename-ime");
  await name.press("Enter");
  await expect(page.getByRole("tab", { name: /筆記\.md/ })).toBeVisible();
});

test("rename a file", async ({ page }) => {
  const NOTES = "notes";
  await gotoReport(page);
  await page.getByRole("button", { name: "New file", exact: true }).click();
  await page.getByRole("textbox", { name: "New file path" }).press("Enter");
  await page.getByTestId("file-editor").fill("# Etch plan");
  const row = page.getByRole("treeitem", { name: /untitled-1\.md/ });
  await row.getByRole("button", { name: `Rename ${NOTES}/untitled-1.md` }).click();
  const input = page.getByRole("textbox", { name: `New name for ${NOTES}/untitled-1.md` });
  await expect(input).toBeFocused();
  await input.fill("etch-plan.md");
  await shot(page, "files/rename");
  await page.keyboard.press("Enter");
  const renamed = page.getByRole("treeitem", { name: /etch-plan\.md/ });
  await expect(renamed).toHaveAttribute("title", `${NOTES}/etch-plan.md`);
  await expect(page.getByRole("treeitem", { name: /untitled-1\.md/ })).toHaveCount(0);
  // The open tab follows the file.
  await expect(page.getByRole("tab", { name: /etch-plan\.md/ })).toBeVisible();
  await expect(page.getByTestId("file-preview")).toContainText("Etch plan");

  // A taken name is refused, and the file keeps its name.
  await page.getByRole("button", { name: "New file", exact: true }).click();
  await page.getByRole("textbox", { name: "New file path" }).press("Enter");
  const taken = (await page.getByRole("treeitem", { name: /untitled-\d+\.md/ }).innerText()).trim();
  await renamed.hover();
  await renamed.getByRole("button", { name: `Rename ${NOTES}/etch-plan.md` }).click();
  await page.getByRole("textbox", { name: `New name for ${NOTES}/etch-plan.md` }).fill(taken);
  await page.keyboard.press("Enter");
  await expect(page.getByRole("alert").filter({ hasText: `${taken} already exists here` })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(renamed).toBeVisible();
});

test("dark mode", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await openHome(page);
  await shot(page, "workspace/overview-dark");
  // Without login, the title bar keeps a direct theme toggle.
  const toggle = page.getByRole("button", { name: "Toggle theme" });
  await expect(toggle).toBeVisible();
  await expect(page.locator("html")).toHaveClass(/\bdark\b/);
  await toggle.click();
  await expect(page.locator("html")).not.toHaveClass(/\bdark\b/);
  await toggle.click();
  await expect(page.locator("html")).toHaveClass(/\bdark\b/);
});

test("settings: the gear at the bottom left gathers your own choices", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "light" });
  await openHome(page);
  await page.getByRole("button", { name: "Settings" }).click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  const sections = dialog.getByRole("navigation", { name: "Settings sections" });
  // Without login there is no account, and the Admin panel is for workspace owners.
  await expect(dialog.getByTestId("settings-account")).toContainText("Login is off");
  await expect(sections.getByRole("button", { name: "Workspace" })).toHaveCount(0);

  // Appearance: the theme is remembered across a reload, and Steps is the chat header's switch.
  await sections.getByRole("button", { name: "Appearance" }).click();
  const theme = dialog.getByRole("radiogroup", { name: "Theme" });
  await expect(theme.getByRole("radio", { name: "System" })).toHaveAttribute("aria-checked", "true");
  await dialog.getByRole("radiogroup", { name: "Agent steps" }).getByRole("radio", { name: "Detailed" }).click();
  await expect(page.getByTestId("steps-mode")).toHaveAttribute("aria-pressed", "true");
  await shot(page, "settings/appearance");
  await theme.getByRole("radio", { name: "Dark" }).click();
  await expect(page.locator("html")).toHaveClass(/\bdark\b/);

  // Skills: your mode for each one, the same as in the Plugins panel.
  await sections.getByRole("button", { name: "Skills and plugins" }).click();
  const tldr = dialog.locator('[data-testid="settings-skill"][data-skill="tldr"]');
  await tldr.getByRole("combobox", { name: "tldr mode for you" }).selectOption("off");
  await shot(page, "settings/skills");
  await dialog.getByRole("button", { name: "Open the Plugins panel" }).click();
  await expect(dialog).toHaveCount(0);
  const inPanel = page.getByTestId("skills-panel").locator('[data-skill="tldr"]').getByTestId("plugin-toggle");
  await expect(inPanel).toHaveAttribute("aria-checked", "false");
  await inPanel.click();
  await expect(inPanel).toHaveAttribute("aria-checked", "true");

  // Memory: the same mode as the Memory panel's.
  await page.getByRole("button", { name: "Settings" }).click();
  await sections.getByRole("button", { name: "Memory" }).click();
  await expect(dialog.getByTestId("settings-memory-mode")).toHaveValue("on");
  await shot(page, "settings/memory");

  // The keyboard stays in Settings: Tab and Shift+Tab go round it, and Escape returns to the gear.
  const inside = () => page.evaluate(() => !!document.activeElement?.closest('[data-testid="settings-dialog"]'));
  for (const key of [...Array(12).fill("Tab"), ...Array(12).fill("Shift+Tab")]) {
    await page.keyboard.press(key);
    expect(await inside(), `focus after ${key}`).toBe(true);
  }
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Settings" })).toBeFocused();

  // The theme and steps choices outlast a reload.
  await page.reload();
  await expect(page.locator("html")).toHaveClass(/\bdark\b/);
  await expect(page.getByTestId("steps-mode")).toHaveAttribute("aria-pressed", "true");
});

test("mobile layout", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Chat", exact: true })).toBeVisible();
  await expect(page.getByTestId("file-preview")).toBeVisible();
  await shot(page, "workspace/editor-phone");
  await page.getByRole("button", { name: "Files" }).last().click();
  await shot(page, "workspace/files-phone");
  // Tapping a file switches to the editor.
  await page.locator(`[role="treeitem"][title="${REPORT}"]`).click();
  await expect(page.getByTestId("file-preview")).toBeVisible();
  await page.getByRole("button", { name: "Chat", exact: true }).click();
  await expect(page.getByTestId("copilot-chat-textarea")).toBeVisible();
  await shot(page, "workspace/chat-phone");
  await page.getByRole("button", { name: "Chat history" }).click();
  await expect(page.getByTestId("chat-history")).toBeVisible();
  await shot(page, "workspace/chat-history-phone");
});

// The mock agent answers "read next" with references to notes/reading-list.md
// line 7 and uploads/sales.csv lines 3-4; real Claude words its answer freely.
const citesFiles = "Which book should I read next?";
const fileRef = (page: Page, text: string) => page.getByTestId("file-ref").filter({ hasText: text });

test("file references in answers open the cited lines", async ({ page }) => {
  test.skip(process.env.E2E_MODE === "live", "Needs the mock agent's canned answer.");
  await openHome(page);
  await send(page, citesFiles);
  // The link text stays readable in the sentence, with its source number beside it.
  const book = fileRef(page, "The Pragmatic Programmer");
  await expect(book).toBeVisible(reply);
  expect((await book.boundingBox())!.width).toBeGreaterThan(80);
  await expect(book.getByTestId("citation-number")).toHaveText("1");
  await book.click();

  // The preview switches to the file and highlights the cited table row.
  await expect(page.getByRole("tab", { name: /reading-list\.md/ })).toHaveAttribute("aria-selected", "true");
  const cited = page.getByTestId("file-preview").locator("[data-revealed]");
  await expect(cited).toHaveText(/The Pragmatic Programmer/);
  await expect(cited).toBeInViewport();
  await shot(page, "chat/file-reference");

  // The editor selects the same line.
  await page.getByRole("button", { name: "edit", exact: true }).click();
  const editor = page.getByTestId("file-editor");
  await expect(editor).toBeFocused();
  await expect
    .poll(() => editor.evaluate((t: HTMLTextAreaElement) => t.value.slice(t.selectionStart, t.selectionEnd)))
    .toBe("| The Pragmatic Programmer | Craft | Next |");

  // A range highlights each row it covers.
  await fileRef(page, "sales.csv:3-4").click();
  await expect(page.getByTestId("file-preview").locator("tr[data-revealed]")).toHaveText([/2026-08/, /2026-09/]);

  // The image-form Markdown for a workspace note is a citation too.
  await expect(fileRef(page, "welcome.md")).toHaveAccessibleName(/Open notes\/welcome\.md · Line 1/);
  await page.getByRole("button", { name: "Sources 3", exact: true }).click();
  const sources = page.getByTestId("chat-sources");
  await sources.getByRole("button", { name: /reading-list\.md/ }).click();
  await expect(sources.locator("pre")).toContainText("The Pragmatic Programmer");
  await sources.getByRole("button", { name: "Open in editor" }).click();
  await expect(page.getByRole("tab", { name: /reading-list\.md/ })).toHaveAttribute("aria-selected", "true");
});

test("file references on a phone show the editor", async ({ page }) => {
  test.skip(process.env.E2E_MODE === "live", "Needs the mock agent's canned answer.");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await page.getByRole("button", { name: "Files" }).last().click();
  // Uploads are a folder in the Files tree; there is no Uploads view.
  await page.getByRole("treeitem", { name: /sales\.csv/ }).click();
  // The CopilotKit inspector sometimes pops open over the editor toolbar on a phone.
  await page.getByRole("button", { name: "edit", exact: true }).dispatchEvent("click");
  await page.getByRole("button", { name: "Chat", exact: true }).click();
  await send(page, citesFiles);
  await fileRef(page, "sales.csv:3-4").click(reply);
  // Only possible once the editor pane is on screen.
  await expect(page.getByTestId("file-editor")).toBeFocused();
});

test("chat suggestions: first round follows what is open, then follow-ups", async ({ page }) => {
  await openHome(page);
  const chip = (name: string | RegExp) => page.getByTestId("copilot-suggestion").filter({ hasText: name });
  // The open report: summarize it or draft a note. Analyzing a run's report
  // and similar experiments need a run, which needs server storage (runs.spec.ts).
  await expect(chip("Summarize report.md")).toBeVisible();
  await expect(chip("Draft a note")).toBeVisible();
  await expect(chip("Analyze the report")).toHaveCount(0);
  await expect(chip("Search similar experiments")).toHaveCount(0);
  await shot(page, "chat/suggestions");

  // The summarize chip follows the open file.
  await page.getByRole("treeitem", { name: /effects\.csv/ }).click();
  await expect(chip("Summarize effects.csv")).toBeVisible();
  await chip("Draft a note").click();
  const input = page.getByTestId("copilot-chat-textarea");
  await expect(input).toHaveValue(/draft a short note at notes\/next-steps\.md/);
  await expect(page.getByTestId("copilot-user-message")).toHaveCount(0);
  await page.getByTestId("copilot-send-button").click();
  await expect(page.getByTestId("copilot-user-message")).toContainText("draft a short note at notes/next-steps.md");

  // After the reply, the suggester's follow-ups replace the first round
  // (the mock agent's canned ones without an API key).
  await expect(page.getByTestId("copilot-assistant-message").first()).toBeVisible(reply);
  await expect(page.getByTestId("copilot-suggestion").first()).toBeVisible(reply);
  await expect(chip("Draft a note")).toHaveCount(0);
  if (process.env.E2E_MODE !== "live") {
    await expect(chip("Check the evidence")).toBeVisible();
    await expect(page.getByTestId("copilot-suggestion")).toHaveCount(3);
    // No label is cut off: it has to be read before choosing.
    const clipped = await page.getByTestId("copilot-suggestion").locator("span").evaluateAll((labels) =>
      labels.filter((label) => label.scrollWidth > label.clientWidth).map((label) => label.textContent));
    expect(clipped).toEqual([]);
    await chip(/Compare which assumptions/).click();
    await expect(input).toHaveValue(/and point to the supporting lines\./);
    await page.setViewportSize({ width: 390, height: 844 });
    const prompts = page.getByTestId("copilot-suggestions");
    await expect(prompts).toBeVisible();
    const boxes = await prompts.locator("button").evaluateAll((buttons) => buttons.map((button) => button.getBoundingClientRect().top));
    expect(boxes[0]).toBe(boxes[1]);
    expect(boxes[2]).toBeGreaterThan(boxes[1]);
    const composer = await page.getByTestId("copilot-chat-input").boundingBox();
    const promptBox = await prompts.boundingBox();
    expect(composer!.y - (promptBox!.y + promptBox!.height)).toBeLessThan(45);
  }
  await shot(page, "chat/follow-ups");
});

test("chat composer uses the advertised model and stops a streamed reply", async ({ page, request }) => {
  test.skip(process.env.E2E_MODE === "live", "Uses the mock agent's slow response and captured run.");
  await page.route("**/api/chat/models", (route) => route.fulfill({ json: {
    default: "claude-sonnet-5", models: ["claude-sonnet-5", "claude-test-model"],
  } }));
  await openHome(page);
  const modelPicker = page.getByTestId("chat-model");
  await modelPicker.click();
  await expect(modelPicker).toBeFocused();
  await modelPicker.selectOption("claude-test-model");
  await send(page, "Preview a streamed response");
  const stop = page.getByRole("button", { name: "Stop generating", exact: true });
  await expect(stop).toBeVisible();
  await expect(modelPicker).toBeDisabled();
  const answer = page.getByTestId("copilot-assistant-message").last();
  await expect(answer).toContainText("mock agent");
  await expect(fileRef(page, "welcome.md")).toBeVisible();
  await expect(answer.getByRole("button", { name: "Sources 1", exact: true })).toHaveCount(0);
  await stop.click();
  await expect(page.getByRole("button", { name: "Send message", exact: true })).toBeVisible();
  await expect(answer).toContainText("mock agent");
  await expect(answer.getByRole("button", { name: "Sources 1", exact: true })).toBeVisible();
  await expect(answer.getByTestId("chat-turn-status")).toHaveAttribute("data-status", "stopped");
  await expect(answer.getByTestId("chat-turn-status")).toContainText("Generation stopped.");
  await expect(page.getByTestId("chat-turn-error")).toHaveCount(0);
  await expect(modelPicker).toBeEnabled();
  const lastRun = await (await request.get(`${process.env.LOCAL_AGENT_URL}/last-run`)).json();
  expect(lastRun.forwardedProps.knowledge_chatroom.model).toBe("claude-test-model");

  // Collapsing the chat pane gives the editor full width, and the title bar toggle reopens it intact.
  const chatPane = page.locator('[data-pane="chat"]');
  await page.getByTestId("toggle-chat-pane").click();
  await expect(chatPane).toBeHidden();
  await expect(page.getByTestId("toggle-chat-pane")).toHaveAttribute("aria-pressed", "false");
  await page.getByTestId("toggle-chat-pane").click();
  await expect(chatPane).toBeVisible();
  await expect(page.getByTestId("toggle-chat-pane")).toHaveAttribute("aria-pressed", "true");
  await expect(answer).toContainText("mock agent");
});

test("each chat run tells the agent who the user is and where (docs/integrate/remote-agent.md)", async ({ page, request }) => {
  test.skip(process.env.E2E_MODE === "live", "Reads the run input the mock agent kept.");
  await openHome(page);
  await page.getByRole("treeitem", { name: /effects\.csv/ }).click();
  await send(page, "What does this file show?");
  await expect(page.getByTestId("copilot-assistant-message").first()).toBeVisible(reply);

  // The mock agent keeps what the CopilotKit runtime sent it (e2e/mock-agent.mjs).
  const lastRun = await (await request.get(`${process.env.LOCAL_AGENT_URL}/last-run`)).json();
  expect(lastRun.forwardedProps.knowledge_chatroom).toEqual({
    version: 2,
    // No login here: the one local user, set by the server.
    user: { id: "local", email: null, name: null, signed_in: false },
    storage: "local",
    node: null,
    experiment: null,
    selected_path: `${RUN}/effects.csv`,
    tools: [],
  });
});

/** A short 440 Hz tone as a WAV file. */
function toneWav(seconds = 1, rate = 8000) {
  const samples = seconds * rate;
  const wav = Buffer.alloc(44 + samples * 2);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(36 + samples * 2, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++) wav.writeInt16LE(Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / rate)), 44 + i * 2);
  return wav;
}

test("paper search: the + menu, the Papers chip and paper cards", async ({ page, request }) => {
  await openHome(page);
  // The "+" menu groups MCP tool servers under its Plugins view.
  await page.getByTestId("copilot-add-menu-button").click();
  await expect(page.getByTestId("chat-add-menu")).toBeVisible();
  await expect(page.getByTestId("add-menu-slash")).toBeVisible();
  await shot(page, "chat/plus-menu");
  await page.getByTestId("add-menu-plugins").click();
  await expect(page.getByRole("menuitemcheckbox", { name: "Search papers" })).toBeVisible();
  await shot(page, "chat/plus-menu-papers");
  await page.getByRole("menuitemcheckbox", { name: "Search papers" }).click();
  await page.keyboard.press("Escape");
  const chip = page.locator('[data-tool-chip="papers"]');
  await expect(chip).toContainText("Papers");
  await page.getByTestId("copilot-chat-textarea").fill("Find the key papers on retrieval augmented generation");
  await page.mouse.move(0, 0);
  await shot(page, "chat/papers-chip");

  await page.getByTestId("copilot-send-button").click();
  const cards = page.getByTestId("paper-results");
  await expect(cards).toContainText("3 of 18,342 papers for “retrieval augmented generation”", reply);
  await expect(page.getByTestId("paper-card")).toHaveCount(3);
  await expect(page.getByTestId("paper-card").first()).toContainText("4,473 citations");
  await expect(page.getByTestId("copilot-assistant-message").last()).toContainText("The key paper is", reply);
  // Without server storage there is nowhere to save to; asking about one fills the message box.
  await expect(page.getByTestId("paper-save")).toHaveCount(0);
  await page.getByTestId("paper-ask").first().click();
  await expect(page.getByTestId("copilot-chat-textarea")).toHaveValue(/^Tell me more about \[Retrieval-Augmented Generation/);
  await shot(page, "chat/paper-cards");

  // The chip went out with the run, and stays on in this chat until it's turned off.
  const lastRun = await (await request.get(`${process.env.LOCAL_AGENT_URL}/last-run`)).json();
  expect(lastRun.forwardedProps.knowledge_chatroom.tools).toEqual(["papers"]);
  await page.getByRole("button", { name: "Turn off Search papers" }).click();
  await expect(chip).toHaveCount(0);
  await page.getByTestId("copilot-add-menu-button").click();
  await page.getByTestId("add-menu-plugins").click();
  await expect(page.getByRole("menuitemcheckbox", { name: "Search papers" })).toBeVisible();
  await page.getByRole("menuitemcheckbox", { name: "Search papers" }).click();
  await expect(chip).toBeVisible();
  // A new chat starts without chips.
  await page.getByRole("button", { name: "New chat" }).click();
  await expect(chip).toHaveCount(0);
});

test("Claude asks questions in a card, and the turn goes on with the answers", async ({ page }) => {
  await openHome(page);
  const question = `Ask me how to summarize this report ${Date.now()}`;
  await send(page, question);

  // The card waits for the user: one choice for the format, any for the sections.
  const card = page.getByTestId("question-card");
  await expect(card).toBeVisible(reply);
  await expect(card.getByTestId("question")).toHaveCount(2);
  const submit = card.getByRole("button", { name: "Send answers" });
  await expect(submit).toBeDisabled();
  await card.getByRole("radio", { name: /Markdown \(Recommended\)/ }).check();
  await expect(submit).toBeDisabled();
  await card.getByRole("checkbox", { name: "Findings" }).check();
  await card.getByRole("checkbox", { name: "Next steps" }).check();
  await card.getByRole("textbox", { name: "Your own answer to: Which sections should it cover?" }).fill("Open questions");
  await shot(page, "chat/question-card");
  await switchLanguage(page, "zh-TW");
  await expect(card.getByRole("button", { name: "送出答案" })).toBeEnabled();
  await expect(card.getByRole("checkbox", { name: "Findings" })).toBeChecked();
  await expect(card.getByPlaceholder("自行輸入答案").last()).toHaveValue("Open questions");
  await switchLanguage(page, "en");

  // Sent: the card folds into the answers and Claude's turn goes on with them.
  await submit.click();
  const answered = page.getByTestId("question-card-answered");
  await expect(answered).toContainText("Format");
  await expect(answered).toContainText("Markdown (Recommended)");
  await expect(answered).toContainText("Findings, Next steps, Open questions");
  await expect(card).toHaveCount(0);
  const answer = page.getByTestId("copilot-assistant-message").last();
  await expect(answer).toContainText("Going with Markdown (Recommended), covering Findings, Next steps, Open questions.", reply);
  await shot(page, "chat/question-answered");

  // Reopened from the history: the answers, not the open card.
  await expect(page.getByTestId("copilot-suggestion").first()).toBeVisible(reply);
  await page.reload();
  await expect(page.getByTestId("copilot-chat-textarea")).toBeVisible();
  await page.getByRole("button", { name: "Chat history" }).click();
  await page.getByTestId("chat-history").getByRole("option", { name: question }).click();
  await expect(page.getByTestId("question-card-answered")).toContainText("Findings, Next steps, Open questions", reply);
  await expect(page.getByTestId("question-card")).toHaveCount(0);

  // Skipped: Claude carries on with its own choice.
  await page.getByRole("button", { name: "New chat" }).click();
  await send(page, "Ask me before you write the summary");
  await page.getByTestId("question-card").getByRole("button", { name: "Skip" }).click();
  await expect(page.getByTestId("question-card-answered")).toContainText("You skipped");
  await expect(page.getByTestId("copilot-assistant-message").last()).toContainText("I'll use Markdown with every section", reply);
});

/** Whether `inner` lies inside `outer`, give or take a pixel. */
async function expectInside(inner: Locator, outer: Locator) {
  const [a, b] = await Promise.all([inner.boundingBox(), outer.boundingBox()]);
  if (!a || !b) throw new Error("An element to compare has no box.");
  expect(a.x).toBeGreaterThanOrEqual(b.x - 1);
  expect(a.x + a.width).toBeLessThanOrEqual(b.x + b.width + 1);
}

test("long choices and answers wrap inside the question card", async ({ page }) => {
  await openHome(page);
  await send(page, `Ask me which file to summarize ${Date.now()}`);
  const card = page.getByTestId("question-card");
  await expect(card).toBeVisible(reply);
  // Names that differ only at the end: both ends stay visible.
  for (const quarter of ["Q1", "Q2"]) {
    const label = card.getByText(`Quarterly_Financial_Report_Regional_Distribution_2026_${quarter}.pdf`);
    await expect(label).toBeVisible();
    await expectInside(label, card);
  }
  const own = `Annual_Consolidated_Statement_Including_All_Subsidiaries_And_Regions_${"X".repeat(40)}.pdf`;
  await card.getByRole("textbox", { name: "Your own answer to: Which report should I summarize?" }).fill(own);
  await card.getByRole("button", { name: "Send answers" }).click();
  const answered = page.getByTestId("question-card-answered");
  await expect(page.getByTestId("copilot-assistant-message").last()).toContainText("Summarizing", reply);
  const answer = answered.getByText(own);
  await expect(answer).toBeVisible();
  await expectInside(answer, answered);
});

test("an unanswered question card can still be answered after a reload", async ({ page }) => {
  await openHome(page);
  const question = `Ask me before summarizing ${Date.now()}`;
  await send(page, question);
  await expect(page.getByTestId("question-card")).toBeVisible(reply);

  await page.reload();
  await expect(page.getByTestId("copilot-chat-textarea")).toBeVisible();
  await page.getByRole("button", { name: "Chat history" }).click();
  await page.getByTestId("chat-history").getByRole("option", { name: question }).click();
  const card = page.getByTestId("question-card");
  await card.getByRole("radio", { name: /Plain text/ }).check(reply);
  await card.getByRole("checkbox", { name: "Method" }).check();
  await card.getByRole("button", { name: "Send answers" }).click();
  await expect(page.getByTestId("copilot-assistant-message").last()).toContainText("Going with Plain text, covering Method.", reply);
});

test("chat language follows Settings without replacing the thread or changing a prompt", async ({ page }) => {
  await openHome(page);
  const composer = page.getByTestId("copilot-chat-textarea");
  const prompt = await page.getByRole("button", { name: "Draft a note" }).getAttribute("title");
  expect(prompt).toBeTruthy();
  await switchLanguage(page, "zh-TW");
  await expect(composer).toHaveAttribute("placeholder", "輸入訊息…");
  await expect(page.getByRole("button", { name: "傳送訊息" })).toBeVisible();
  await page.getByRole("button", { name: "草擬筆記" }).click();
  await expect(composer).toHaveValue(prompt!);
  await composer.fill("/paper");
  await expect(page.getByRole("listbox", { name: "技能" })).toContainText("/paper-search");
  await composer.fill("");
  await switchLanguage(page, "en");

  await send(page, `Think it through: what should I read next? ${Date.now()}`);
  const summary = page.getByTestId("agent-steps-summary");
  await expect(summary).toContainText("4 steps", reply);
  await summary.click();
  await composer.fill("保留 draft {A}");
  await switchLanguage(page, "zh-TW");
  await expect(summary).toContainText("4 個步驟");
  await expect(page.getByTestId("agent-steps")).toContainText("已讀取 notes/reading-list.md");
  await expect(page.getByTestId("copilot-assistant-message").last()).toContainText("none of your notes cover it yet");
  await expect(composer).toHaveValue("保留 draft {A}");
  await shot(page, "chat/chat-zh-tw");
  await page.getByRole("button", { name: "對話紀錄" }).click();
  await expect(page.getByRole("listbox", { name: "你的對話" })).toBeVisible();
  await page.getByRole("button", { name: "對話紀錄" }).click();
  await switchLanguage(page, "ja");
  await expect(summary).toContainText("4 ステップ");
  await expect(page.getByTestId("agent-steps")).toContainText("notes/reading-list.md を読み取りました");
  await expect(composer).toHaveValue("保留 draft {A}");
  await shot(page, "chat/chat-ja");
  await page.getByRole("button", { name: "チャット履歴" }).click();
  await expect(page.getByRole("listbox", { name: "あなたのチャット" })).toBeVisible();
  await page.getByRole("button", { name: "チャット履歴" }).click();
  await switchLanguage(page, "en");
  await expect(summary).toContainText("4 steps");
  await expect(composer).toHaveValue("保留 draft {A}");
});

test("thinking and tool steps fold into one block per turn", async ({ page }) => {
  await openHome(page);
  const question = `Think it through: what should I read next? ${Date.now()}`;
  await send(page, question);

  // While it runs: one live status line, not a stack of tool cards.
  const steps = page.getByTestId("agent-steps");
  const summary = steps.getByTestId("agent-steps-summary");
  await expect(summary).toContainText("Reading notes/reading-list.md…", reply);
  await expect(steps).toHaveAttribute("data-live", "true");
  await expect(page.getByTestId("agent-step")).toHaveCount(0);
  await shot(page, "chat/steps-running", { settle: 0 });

  // Done: the block says how long it worked, and only the answer shows below it.
  await expect(summary).toHaveText(/^Worked for \d+s · 4 steps$/, reply);
  const answer = page.getByTestId("copilot-assistant-message").last();
  await expect(answer).toContainText("none of your notes cover it yet");
  await expect(page.getByText("Let me look at your reading list.")).toHaveCount(0);
  await expect(page.getByTestId("agent-step")).toHaveCount(0);
  await expect(page.getByTestId("copilot-suggestion").first()).toBeVisible(reply);
  await shot(page, "chat/steps-collapsed");

  // Opened: each step in plain words, and a step opens into its tool call.
  await summary.click();
  await expect(steps).toHaveAttribute("data-open", "true");
  const rows = page.getByTestId("agent-step");
  await expect(rows).toHaveCount(4);
  await expect(rows.nth(0)).toContainText(/^Thought for \d+s/);
  await expect(rows.nth(1)).toContainText("Read notes/reading-list.md");
  await expect(rows.nth(3)).toContainText("Searched your files for “Pragmatic Programmer”");
  await expect(page.getByTestId("agent-step-narration")).toContainText("Let me look at your reading list.");
  await rows.nth(1).getByRole("button").click();
  const details = rows.nth(1).getByTestId("agent-step-details");
  await expect(details).toContainText("mcp__copilotkit__read_file");
  await expect(details).toContainText("The Pragmatic Programmer (Next)");
  await rows.nth(0).getByRole("button").click();
  await expect(rows.nth(0)).toContainText("check the reading list first");
  await shot(page, "chat/steps-open");

  // Detailed mode, for developers: blocks start open with every step's details.
  await page.getByTestId("steps-mode").click();
  await expect(page.getByTestId("steps-mode")).toHaveAttribute("aria-pressed", "true");
  await summary.click();
  await expect(steps).toHaveAttribute("data-open", "false");

  // Reopened from the history after a reload: still timed, and in Detailed
  // mode (remembered) open with every tool call's details.
  await page.reload();
  await expect(page.getByTestId("copilot-chat-textarea")).toBeVisible();
  await page.getByRole("button", { name: "Chat history" }).click();
  await page.getByTestId("chat-history").getByRole("option", { name: question }).click();
  await expect(page.getByTestId("copilot-assistant-message").last()).toContainText("none of your notes cover it yet", reply);
  await expect(summary).toHaveText(/^Worked for \d+s · 4 steps$/);
  await expect(steps).toHaveAttribute("data-open", "true");
  await expect(page.getByTestId("agent-step-details")).toHaveCount(2);
  await shot(page, "chat/steps-detailed");

  // Back to compact for the other screens.
  await page.getByTestId("steps-mode").click();
  await expect(page.getByTestId("agent-step")).toHaveCount(0);
});

test("detailed mode only expands the latest turn's steps block", async ({ page }) => {
  await openHome(page);
  await page.getByTestId("steps-mode").click();
  await expect(page.getByTestId("steps-mode")).toHaveAttribute("aria-pressed", "true");

  const firstQuestion = `Think it through: turn one ${Date.now()}`;
  await send(page, firstQuestion);
  const steps = page.getByTestId("agent-steps");
  await expect(steps).toHaveCount(1, reply);
  await expect(steps.nth(0).getByTestId("agent-steps-summary")).toHaveText(/^Worked for \d+s · 4 steps$/, reply);
  await expect(steps.nth(0)).toHaveAttribute("data-open", "true");

  // Second turn with steps: turn 1 collapses, turn 2 opens.
  await send(page, `Think it through: turn two ${Date.now()}`);
  await expect(steps).toHaveCount(2, reply);
  await expect(steps.nth(1).getByTestId("agent-steps-summary")).toHaveText(/^Worked for \d+s · 4 steps$/, reply);
  await expect(steps.nth(0)).toHaveAttribute("data-open", "false");
  await expect(steps.nth(1)).toHaveAttribute("data-open", "true");

  // Manually opening turn 1 keeps it open across a third turn, while turn 2 collapses.
  await steps.nth(0).getByTestId("agent-steps-summary").click();
  await expect(steps.nth(0)).toHaveAttribute("data-open", "true");
  await send(page, `Think it through: turn three ${Date.now()}`);
  await expect(steps).toHaveCount(3, reply);
  await expect(steps.nth(2).getByTestId("agent-steps-summary")).toHaveText(/^Worked for \d+s · 4 steps$/, reply);
  await expect(steps.nth(0)).toHaveAttribute("data-open", "true");
  await expect(steps.nth(1)).toHaveAttribute("data-open", "false");
  await expect(steps.nth(2)).toHaveAttribute("data-open", "true");

  // Reopened from history: only the latest turn starts open.
  await page.reload();
  await expect(page.getByTestId("copilot-chat-textarea")).toBeVisible();
  await page.getByRole("button", { name: "Chat history" }).click();
  await page.getByTestId("chat-history").getByRole("option", { name: firstQuestion }).click();
  await expect(steps).toHaveCount(3, reply);
  await expect(steps.nth(0)).toHaveAttribute("data-open", "false");
  await expect(steps.nth(1)).toHaveAttribute("data-open", "false");
  await expect(steps.nth(2)).toHaveAttribute("data-open", "true");

  // A follow-up turn without steps collapses the previous turn's block too.
  await send(page, "Thanks for checking!");
  await expect(page.getByTestId("copilot-assistant-message").last()).toContainText("I'm a mock agent", reply);
  await expect(steps).toHaveCount(3);
  await expect(steps.nth(2)).toHaveAttribute("data-open", "false");

  // Back to compact for the other screens.
  await page.getByTestId("steps-mode").click();
  await expect(page.getByTestId("steps-mode")).toHaveAttribute("aria-pressed", "false");
});

test("wide previews size to the editor and scroll tables locally", async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  await gotoReport(page);
  const preview = page.getByTestId("file-preview");
  expect(await preview.evaluate((el) => el.clientWidth)).toBeGreaterThan(1000);
  await expect(preview).toHaveCSS("padding-left", "24px");
  await page.setViewportSize({ width: 2560, height: 1080 });
  await expect(preview).toHaveCSS("padding-left", "40px");
  await expect(preview).toHaveCSS("max-width", "1440px");

  const fields = Array.from({ length: 30 }, (_, i) => "measurement_" + i);
  for (const name of ["wide.csv", "wide.tsv", "wide.md"]) {
    const sep = name.endsWith(".csv") ? "," : name.endsWith(".tsv") ? "\t" : "|";
    const header = fields.join(sep);
    const divider = sep === "|" ? fields.map(() => "---").join(sep) + "\n" : "";
    await page.getByTestId("upload-input").setInputFiles({
      name, mimeType: "text/plain", buffer: Buffer.from(header + "\n" + divider + header),
    });
    await expect(page.getByRole("tab", { name: new RegExp(name) })).toHaveAttribute("aria-selected", "true");
    const table = preview.getByRole("table");
    await expect(table).toBeVisible();
    if (sep !== "|") {
      expect(await preview.evaluate((el) => el.clientWidth === el.parentElement!.clientWidth)).toBe(true);
      await expect(table.locator('tr[data-line="2"]')).toBeVisible();
    }
    for (const width of [1920, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(preview).toHaveCSS("padding-left", width === 390 ? "16px" : "24px");
      expect(await preview.evaluate((el) => el.parentElement!.scrollWidth === el.parentElement!.clientWidth)).toBe(true);
      await table.getByRole("cell").last().scrollIntoViewIfNeeded();
      await expect(table.getByRole("cell").last()).toBeInViewport();
    }
    await page.setViewportSize({ width: 2560, height: 1080 });
  }
  await shot(page, "files/preview-wide-table");
});

test("narrow preview is remembered in this browser", async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  await gotoReport(page);
  const preview = page.getByTestId("file-preview");
  await page.getByRole("button", { name: "Use narrow preview" }).click();
  await expect(preview).toHaveCSS("max-width", "768px");
  await page.reload();
  const widen = page.getByRole("button", { name: "Use wide preview" });
  await expect(widen).toHaveAttribute("aria-pressed", "false");
  await expect(preview).toHaveCSS("max-width", "768px");
  await shot(page, "files/preview-narrow");
  await widen.click();
  await expect(preview).toHaveCSS("max-width", "1440px");
  await page.getByRole("button", { name: "edit", exact: true }).click();
  await expect(page.getByRole("button", { name: "Use narrow preview" })).toHaveCount(0);
});

test("preview images, code, HTML, tables, audio and other files", async ({ page }) => {
  await gotoReport(page);
  // A real PNG: a capture of the report that is open.
  const png = await page.getByTestId("file-preview").screenshot();
  await page.getByTestId("upload-input").setInputFiles([
    { name: "etch-report.png", mimeType: "image/png", buffer: png },
    { name: "fit.py", mimeType: "text/x-python", buffer: Buffer.from("import numpy as np\n\n\ndef etch_rate(power: float, pressure: float) -> float:\n    \"\"\"Fitted rate in nm/min.\"\"\"\n    return 12.5 + 0.8 * power - 0.05 * pressure ** 2\n\n\nprint(etch_rate(300, 40))\n") },
    { name: "summary.html", mimeType: "text/html", buffer: Buffer.from("<h1 style=\"font-family:sans-serif\">Etch summary</h1><p>Rate rose with <b>power</b>.</p><script>document.body.append('scripts ran'); try { void window.parent.document.title; document.body.append(' parent leaked'); } catch {}</script>") },
    { name: "rates.tsv", mimeType: "text/tab-separated-values", buffer: Buffer.from("run\tpower\trate\nA\t200\t171\nB\t300\t252\n") },
    { name: "chamber-tone.wav", mimeType: "audio/wav", buffer: toneWav() },
    { name: "photo.heic", mimeType: "image/heic", buffer: Buffer.from("not an image the browser can show") },
    { name: "raw-data.zip", mimeType: "application/zip", buffer: Buffer.from("PK") },
  ]);
  const openFile = (name: string) => page.getByRole("treeitem", { name: new RegExp(name.replace(".", "\\.")) }).click();

  await openFile("etch-report.png");
  await expect(page.getByTestId("image-size")).toContainText("×");
  await shot(page, "files/preview-image");

  await openFile("fit.py");
  await expect(page.getByTestId("code-preview")).toContainText("def etch_rate");
  await shot(page, "files/preview-code");

  await openFile("summary.html");
  const html = page.frameLocator('[data-testid="html-preview"]');
  await expect(html.getByRole("heading", { name: "Etch summary" })).toBeVisible();
  // Opaque-origin sandbox: the page's own scripts run, but parent/app access is blocked.
  await expect(html.locator("body")).toContainText("scripts ran");
  await expect(html.locator("body")).not.toContainText("parent leaked");
  await shot(page, "files/preview-html");

  // Workspace files download from the editor toolbar and from the file tree.
  const [editorDownload] = await Promise.all([
    page.waitForEvent("download"),
    page.getByTestId("download-active-file").click(),
  ]);
  expect(editorDownload.suggestedFilename()).toBe("summary.html");

  await openFile("rates.tsv");
  await expect(page.getByTestId("file-preview").getByRole("cell", { name: "252" })).toBeVisible();
  const [treeDownload] = await Promise.all([
    page.waitForEvent("download"),
    page.getByTestId("side-panel").getByRole("button", { name: "Download uploads/rates.tsv" }).click(),
  ]);
  expect(treeDownload.suggestedFilename()).toBe("rates.tsv");

  await openFile("chamber-tone.wav");
  await expect(page.getByTestId("audio-preview")).toBeVisible();
  await shot(page, "files/preview-audio");

  await openFile("photo.heic");
  await expect(page.getByTestId("preview-error")).toContainText("Couldn't show this image");
  await shot(page, "files/preview-image-unsupported");

  await openFile("raw-data.zip");
  await expect(page.getByRole("link", { name: "Download" })).toBeVisible();
});

test("files loading", async ({ page }) => {
  // Storage that hasn't answered yet: the workspace waits for it instead of
  // showing this browser's files first and swapping them for the server's.
  await page.route(/\/api\/files([/?]|$)/, () => {});
  await page.goto("/");
  await expect(page.getByTestId("files-loading")).toBeVisible();
  await expect(page.getByTestId("file-loading")).toBeVisible();
  await expect(page.getByRole("treeitem", { name: /welcome\.md/ })).toHaveCount(0);
  await shot(page, "files/list-loading");
});

test("a file loads when it is opened", async ({ page }) => {
  // Server storage that lists a note right away but is slow to send it: the
  // list shows at once, and the note says it's loading until it arrives.
  const info = {
    path: "notes/big-note.md", kind: "note", mime: "text/markdown", size: 12,
    sha256: "a".repeat(64), updatedAt: new Date().toISOString(), author: "user",
  };
  let send = () => {};
  const sent = new Promise<void>((resolve) => { send = resolve; });
  await page.route(/\/api\/(files|nodes|experiments|proposals)([/?]|$)/, async (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.has("watch")) return; // The change stream stays quiet.
    if (url.pathname === "/api/nodes") return route.fulfill({ json: { types: [], rootRole: "owner", nodes: [] } });
    if (url.pathname === "/api/experiments") return route.fulfill({ json: { experiments: [] } });
    if (url.pathname === "/api/proposals") return route.fulfill({ json: { proposals: [] } });
    if (url.pathname === "/api/files") return route.fulfill({ json: { files: [info] } });
    await sent;
    return route.fulfill({ body: "# Big note\n\nAll here now.", contentType: "text/markdown" });
  });
  await page.goto("/");
  await page.getByRole("treeitem", { name: /big-note\.md/ }).click();
  await expect(page.getByTestId("file-loading")).toContainText("Loading big-note.md");
  await shot(page, "files/file-loading");
  send();
  await expect(page.getByTestId("file-preview")).toContainText("All here now.");
});

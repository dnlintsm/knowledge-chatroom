import { readFileSync, readdirSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { renderToStaticMarkup } from "react-dom/server";
import { HelpArticle } from "../../apps/web/src/components/help/help-article";
import { helpOutline, helpText, shownLabel } from "../../apps/web/src/help/markdown";
import {
  HELP_LANGUAGES,
  HELP_PAGES,
  NO_WORKSPACE_HELP,
  SIGN_IN_HELP,
  helpHref,
  helpLanguage,
  pickedLanguage,
} from "../../apps/web/src/help/pages";
import en from "../../apps/web/src/i18n/en.json";
import ja from "../../apps/web/src/i18n/ja.json";
import zhTW from "../../apps/web/src/i18n/zh-TW.json";

const read = (language: string, page: string) => readFileSync(`apps/web/src/help/${language}/${page}.md`, "utf8");
const manual = HELP_LANGUAGES.flatMap((language) =>
  HELP_PAGES.map((page) => ({ language, page, name: `${language}/${page}.md`, text: read(language, page) })),
);
const names = (text: string) => [...text.matchAll(/\{ui:([^}]+)\}/g)].map((match) => match[1]).sort();
const links = (text: string) => [...text.matchAll(/\]\(([^)]+)\)/g)].map((match) => match[1]);
/** A page's text by section: what comes before the first heading, then each heading's. */
const parts = (text: string) => text.split(/^(?=## )/m);

test("every language has the same help pages", () => {
  for (const language of HELP_LANGUAGES) {
    expect(readdirSync(`apps/web/src/help/${language}`).sort(), language).toEqual(HELP_PAGES.map((page) => `${page}.md`).sort());
  }
});

test("a help page has a title, a first paragraph and an id of its own on each section", () => {
  for (const { name, text } of manual) {
    const { title, summary, sections } = helpOutline(text);
    expect(text, name).toMatch(/^# \S/);
    expect(title, name).not.toContain("#");
    expect(summary, name).not.toMatch(/^[#\-\d]/);
    expect(sections.length, `${name}: a heading without {#id}`).toBe(text.match(/^#{2,} /gm)?.length);
    expect(new Set(sections.map(({ id }) => id)).size, `${name}: an id used twice`).toBe(sections.length);
  }
});

test("translations have the same sections in the same order, with the same links and button names", () => {
  for (const { page, name, text } of manual.filter(({ language }) => language !== "en")) {
    const source = read("en", page);
    expect(helpOutline(text).sections.map(({ id }) => id), name).toEqual(helpOutline(source).sections.map(({ id }) => id));
    const [mine, theirs] = [parts(text), parts(source)];
    theirs.forEach((part, i) => {
      expect(names(mine[i]), `${name}: button names in part ${i}`).toEqual(names(part));
      expect(links(mine[i]), `${name}: links in part ${i}`).toEqual(links(part));
    });
  }
});

test("every link in the help pages opens a page and section that exist", () => {
  const targets = new Set(HELP_PAGES.flatMap((page) => [helpHref(page), ...helpOutline(read("en", page)).sections.map(({ id }) => helpHref(page, null, id))]));
  for (const { name, text } of manual) {
    for (const link of links(text)) {
      const [, page, section] = /^([\w-]+)\.md(?:#([\w-]+))?$/.exec(link) ?? [];
      expect([...targets], `${name}: ${link}`).toContain(helpHref(page as (typeof HELP_PAGES)[number], null, section));
    }
  }
  // The app's own links into the manual.
  for (const link of [SIGN_IN_HELP, NO_WORKSPACE_HELP]) expect([...targets]).toContain(link);
});

test("every button name in the help pages is a message that needs only the assistant's name", () => {
  const catalog = en as Record<string, Record<string, string>>;
  for (const { name, text } of manual) {
    expect(text.replace(/\{(?:ui:[\w-]+\.[\w-]+|assistant|#[a-z0-9-]+)\}/g, ""), `${name}: braces the page would show as they are`).not.toMatch(/[{}]/);
    for (const key of names(text)) {
      const [namespace, message] = key.split(".");
      expect(catalog[namespace]?.[message], `${name}: ${key}`).toBeTruthy();
      expect(catalog[namespace][message].replaceAll("{assistantName}", ""), `${name}: ${key}`).not.toMatch(/[{}<>]/);
    }
  }
});

test("the list of deleted runs is called what the help pages call it, before its count", () => {
  for (const { files, experiments } of [en, zhTW, ja]) {
    expect(experiments.recentlyDeleted.replace(/\s*[(（]\{count\}[)）]$/, "")).toBe(files.recentlyDeleted);
  }
});

test("the manual follows the interface's language, a picked one wins, and one it isn't written in reads English", () => {
  expect(helpLanguage(null, "zh-TW")).toBe("zh-TW");
  expect(helpLanguage(null, "ja")).toBe("en");
  expect(helpLanguage("zh-TW", "ja")).toBe("zh-TW");
  expect(pickedLanguage("zh-TW")).toBe("zh-TW");
  for (const query of [undefined, "ja", "xx", "", ["en", "zh-TW"]]) expect(pickedLanguage(query)).toBeNull();
  expect(helpHref("troubleshooting", "en", "report")).toBe("/help/troubleshooting?lang=en#report");
});

test("a label is capitalized as on the screen, but not the assistant's configured name", () => {
  expect(shownLabel("files", "iLab")).toBe("Files");
  expect(shownLabel("iLab sees", "iLab")).toBe("iLab sees");
  expect(shownLabel("lab assistant 可看到", "lab assistant")).toBe("lab assistant 可看到");
});

test("English prose keeps the button names of an interface language without a manual", () => {
  const html = renderToStaticMarkup(
    <HelpArticle
      markdown={"# Ask {assistant}\n\nFirst.\n\n## Send {ui:reports.send} {#send}\n\nChoose {ui:reports.send}. [More](troubleshooting.md#report)."}
      labels={{ "reports.send": "送信 <b>" }}
      assistantName="Iris"
      labelLanguage="ja"
      picked="en"
    />,
  );
  expect(html).toContain("Ask Iris");
  expect(html).toMatch(/<h2[^>]*id="send"/);
  expect(html).not.toContain("{");
  expect(html).toMatch(/Choose <[^>]*lang="ja"[^>]*>送信 &lt;b&gt;</);
  expect(html).toContain('href="/help/troubleshooting?lang=en#report"');
  expect(helpText("Ask {assistant}: {ui:reports.send}", { "reports.send": "送信" }, "Iris")).toBe("Ask Iris: 送信");
});

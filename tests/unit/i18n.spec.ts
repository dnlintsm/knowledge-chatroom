import { expect, test } from "@playwright/test";
import IntlMessageFormat from "intl-messageformat";
import en from "../../apps/web/src/i18n/en.json";
import ja from "../../apps/web/src/i18n/ja.json";
import zh from "../../apps/web/src/i18n/zh-TW.json";
import { resolveLocale, type Locale } from "../../apps/web/src/i18n/locale";
import { withFallback } from "../../apps/web/src/i18n/messages";

// Every language but English, which is the source. A new language must be added here.
const translations: Record<Exclude<Locale, "en">, { [NS in keyof typeof en]: Record<string, string> }> = { "zh-TW": zh, ja };

test("a valid browser choice wins over the deployment default", () => {
  expect(resolveLocale()).toBe("en");
  expect(resolveLocale("en", "zh-TW")).toBe("en");
  expect(resolveLocale("zh-TW", "en")).toBe("zh-TW");
  expect(resolveLocale("zh-Hans", "zh-TW")).toBe("zh-TW");
  expect(resolveLocale("ja", "zh-TW")).toBe("ja");
  expect(resolveLocale(undefined, "ja")).toBe("ja");
  expect(resolveLocale("__proto__", "constructor")).toBe("en");
});

test("a missing translation falls back per key within a namespace", () => {
  const messages = withFallback(en, { settings: { title: "設定" } });
  expect(messages.settings.title).toBe("設定");
  expect(messages.settings.appearance).toBe("Appearance");
  expect(messages.plugins).toEqual(en.plugins);
});

// Check every ICU branch, including placeholders that only occur in a plural option.
function argumentsOf(message: string) {
  const names = new Set<string>();
  const visit = (nodes: ReturnType<IntlMessageFormat["getAst"]>) => {
    for (const node of nodes) {
      if (node.type !== 0 && "value" in node) names.add(node.value);
      if ("options" in node) Object.values(node.options).forEach((option) => visit(option.value));
      if ("children" in node) visit(node.children);
    }
  };
  visit(new IntlMessageFormat(message).getAst());
  return [...names].sort();
}

for (const [locale, catalog] of Object.entries(translations)) {
  test(`the ${locale} catalog covers the same keys and ICU arguments as English`, () => {
    expect(Object.keys(catalog).sort()).toEqual(Object.keys(en).sort());
    for (const ns of Object.keys(en) as (keyof typeof en)[]) {
      const source: Record<string, string> = en[ns];
      expect(Object.keys(catalog[ns]).sort()).toEqual(Object.keys(source).sort());
      for (const [key, translation] of Object.entries(catalog[ns])) {
        expect(translation.trim(), `${ns}.${key}`).not.toBe("");
        expect(argumentsOf(translation), `${ns}.${key}`).toEqual(argumentsOf(source[key]));
      }
    }
  });
}

test("pending rows pluralize the file count without translating the author", () => {
  const format = (message: string, locale: string) => {
    const row = new IntlMessageFormat(message, locale);
    return [0, 1, 2].map((count) => row.format({ count, author: "A" }));
  };
  expect(format(en.plugins.pendingFiles, "en")).toEqual(["A · 0 files", "A · 1 file", "A · 2 files"]);
  expect(format(zh.plugins.pendingFiles, "zh-TW")).toEqual(["A · 0 個檔案", "A · 1 個檔案", "A · 2 個檔案"]);
  expect(format(ja.plugins.pendingFiles, "ja")).toEqual(["A · 0 個のファイル", "A · 1 個のファイル", "A · 2 個のファイル"]);
});

test("withdrawal messages use local punctuation only when a reason is present", () => {
  const format = (message: string, locale: string) => {
    const text = new IntlMessageFormat(message, locale);
    return [
      text.format({ hasReason: "no", reason: "" }),
      text.format({ hasReason: "yes", reason: "v1 {test}" }),
    ];
  };
  expect(format(en.plugins.yankedHint, "en")).toEqual([
    "Its publisher withdrew this version",
    "Its publisher withdrew this version: v1 {test}",
  ]);
  expect(format(zh.plugins.yankedHint, "zh-TW")).toEqual([
    "發布者已撤回此版本",
    "發布者已撤回此版本：v1 {test}",
  ]);
  expect(format(ja.plugins.yankedHint, "ja")).toEqual([
    "公開者がこのバージョンの公開を停止しました",
    "公開者がこのバージョンの公開を停止しました：v1 {test}",
  ]);
  expect(format(en.plugins.withdrawn, "en")).toEqual([
    "This version was yanked. It still works. Update or remove it.",
    "This version was yanked: v1 {test}. It still works. Update or remove it.",
  ]);
  expect(format(zh.plugins.withdrawn, "zh-TW")).toEqual([
    "此版本已撤回。目前仍可使用，請更新或移除。",
    "此版本已撤回：v1 {test}。目前仍可使用，請更新或移除。",
  ]);
});

test("review messages distinguish one file from multiple changes in each locale", () => {
  for (const [locale, catalog] of [["en", en], ["zh-TW", zh]] as const) {
    const review = new IntlMessageFormat(catalog.studio.review, locale);
    expect([1, 2].map((count) => review.format({ count }))).toEqual(
      locale === "en"
        ? ["1 file change needs review.", "2 file changes need review."]
        : ["此技能有 1 個待簽核檔案變更。", "此技能有 2 個待簽核檔案變更。"],
    );
    const conflict = new IntlMessageFormat(catalog.entry.changed, locale);
    expect(conflict.format({ path: "notes/{batch}.md" })).toContain("notes/{batch}.md");
  }
});

test("a Japanese agent step names its file or search, or reads as a whole without one", () => {
  const say = (message: string, value?: string) =>
    new IntlMessageFormat(message, "ja").format({ named: value ? "yes" : "no", value: value ?? "" });
  expect(say(ja.chat.done_read_file, "notes/a.md")).toBe("notes/a.md を読み取りました");
  expect(say(ja.chat.done_read_file)).toBe("ファイルを読み取りました");
  expect(say(ja.chat.done_search_papers, "ALD")).toBe("論文を「ALD」で検索しました");
  expect(say(ja.chat.done_search_papers)).toBe("論文を検索しました");
});

test("chat history uses the chosen language for recent and older timestamps", async () => {
  const { ago } = await import("../../apps/web/src/lib/utils");
  const relative = new Intl.RelativeTimeFormat("zh-TW", { numeric: "auto" });
  expect(ago(null, relative, zh.chat.now)).toBe("—");
  expect(ago(new Date().toISOString(), relative, zh.chat.now)).toBe("剛剛");
  expect(ago(new Date(Date.now() - 120_000).toISOString(), relative, zh.chat.now)).toBe("2 分鐘前");
});

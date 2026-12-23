import { expect, test } from "@playwright/test";
import { NextIntlClientProvider } from "next-intl";
import { renderToStaticMarkup } from "react-dom/server";
import IntlMessageFormat from "intl-messageformat";
import { PieChart } from "../../apps/web/src/components/generative-ui/charts/pie-chart";
import { BarChart } from "../../apps/web/src/components/generative-ui/charts/bar-chart";
import { importDestination, personLabel, versionWriter } from "../../apps/web/src/components/workspace/fallback-labels";
import { fileError } from "../../apps/web/src/components/workspace/file-error";
import { newFilePath } from "../../apps/web/src/components/workspace/file-tree";
import { FileChangedError } from "../../apps/web/src/components/workspace/types";
import { fileMessage, sameText, useShowText, type ShownText } from "../../apps/web/src/i18n/message-ref";
import { withFallback, type Messages } from "../../apps/web/src/i18n/messages";
import en from "../../apps/web/src/i18n/en.json";
import zh from "../../apps/web/src/i18n/zh-TW.json";

const catalogs = { en, "zh-TW": withFallback(en, zh) as Messages } as const;
type Locale = keyof typeof catalogs;

function say<N extends keyof Messages>(locale: Locale, ns: N) {
  return (key: keyof Messages[N] & string, values?: Record<string, string | number>) =>
    String(new IntlMessageFormat((catalogs[locale][ns] as Record<string, string>)[key], locale).format(values));
}

function inLocale(locale: Locale, node: React.ReactNode) {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale={locale} messages={catalogs[locale]} timeZone="UTC">
      {node}
    </NextIntlClientProvider>,
  );
}

function Shown({ text }: { text: ShownText }) {
  return <>{useShowText()(text)}</>;
}

test("a kept message renders in whichever language is current", () => {
  const ref: ShownText = { ns: "files", key: "restored", values: { title: "Etch {A}" } };
  expect(inLocale("en", <Shown text={ref} />)).toBe(say("en", "files")("restored", { title: "Etch {A}" }));
  expect(inLocale("zh-TW", <Shown text={ref} />)).toBe(say("zh-TW", "files")("restored", { title: "Etch {A}" }));
  // Diagnostics stay as received.
  expect(inLocale("zh-TW", <Shown text="rules API answered 502" />)).toBe("rules API answered 502");
});

test("composed text is rebuilt with the current translator", () => {
  const composed: ShownText = { ns: "experiments", render: (t) => t("deletionTime", { value: t("numberedRun", { number: 3 }) }) };
  expect(inLocale("en", <Shown text={composed} />)).toContain("Run 3");
  expect(inLocale("zh-TW", <Shown text={composed} />)).toContain("第 3 次執行");
});

test("notices with the same message and arguments replace each other", () => {
  expect(sameText({ ns: "files", key: "refreshFailed" }, { ns: "files", key: "refreshFailed" })).toBe(true);
  expect(sameText({ ns: "files", key: "restored", values: { title: "a" } }, { ns: "files", key: "restored", values: { title: "b" } })).toBe(false);
  // Composed text can't be compared by value: only the same notice is the same.
  const composed: ShownText = { ns: "files", render: () => "x" };
  expect(sameText(composed, composed)).toBe(true);
  expect(sameText(composed, { ns: "files", render: () => "x" })).toBe(false);
});

test("file errors and path checks can keep the key and arguments for later", () => {
  const path = "筆記/a.md";
  expect(fileError(fileMessage, new FileChangedError(path, null, "raw"))).toEqual({ key: "fileChanged", values: { path } });
  expect(newFilePath(fileMessage, "", new Set())).toEqual({ error: { key: "emptyPath" } });
  expect(newFilePath(fileMessage, "a", new Set(["a.md"]))).toEqual({ error: { key: "alreadyExists", values: { path: "a.md" } } });
});

test("missing names and destinations use the catalog in both languages", () => {
  for (const locale of ["en", "zh-TW"] as const) {
    const access = say(locale, "access");
    const experiments = say(locale, "experiments");
    const files = say(locale, "files");
    expect(personLabel(access, { name: null, email: null, subject: null })).toBe(catalogs[locale].access.unnamedMember);
    expect(personLabel(access, { name: "", email: "alice@example.com" })).toBe("alice@example.com");
    const people = new Map([["u1", "Alice"], ["u2", null]]);
    expect(versionWriter(experiments, { author: "user", authorId: "u1" }, people, "Claude")).toBe("Alice");
    expect(versionWriter(experiments, { author: "user", authorId: "u2" }, people, "Claude")).toBe(catalogs[locale].experiments.someoneInline);
    expect(versionWriter(experiments, { author: "user", authorId: null }, people, "Claude")).toBe(catalogs[locale].experiments.someoneInline);
    expect(versionWriter(experiments, { author: "agent" }, people, "Claude")).toBe("Claude");
    const places = [{ id: "n1", label: "Etch / Loop" }];
    expect(importDestination(files, "", "", places)).toBe(catalogs[locale].files.importRoot);
    expect(importDestination(files, "n1", "", places)).toBe("Etch / Loop");
    expect(importDestination(files, "gone", "", places)).toBe(catalogs[locale].files.importThere);
  }
  expect(catalogs["zh-TW"].files.importThere).not.toBe(en.files.importThere);
});

test("charts translate their own text and format numbers in the interface language", () => {
  const data = [{ label: "Lot A", value: 1234.5 }, { label: "Lot B", value: 3703.5 }];
  const english = inLocale("en", <PieChart title="Yield" description="By lot" data={data} />);
  expect(english).toContain("1,234.5");
  expect(english).toContain("25%");
  expect(english).toContain("Lot A");
  // A locale with other separators shows the chart follows the provider, not the runtime default.
  const german = renderToStaticMarkup(
    <NextIntlClientProvider locale={"de" as never} messages={en} timeZone="UTC">
      <PieChart title="Yield" description="By lot" data={data} />
    </NextIntlClientProvider>,
  );
  expect(german).toContain("1.234,5");
  const chinese = inLocale("zh-TW", <PieChart title="良率" description="依批次" data={data} />);
  expect(chinese).toContain("Lot A");
  expect(chinese).toContain("25%");

  // Small values keep their digits instead of rounding to 0.
  const tiny = inLocale("en", <PieChart title="Leak rate" description="" data={[{ label: "A", value: 0.00002 }, { label: "B", value: 0.00004 }]} />);
  expect(tiny).toContain("0.00002");
  expect(tiny).toContain("0.00004");

  for (const Chart of [PieChart, BarChart]) {
    expect(inLocale("en", <Chart title="Yield" description="" data={[]} />)).toContain(en.chat.chartNoData);
    expect(inLocale("zh-TW", <Chart title="良率" description="" data={[]} />)).toContain(zh.chat.chartNoData);
  }
});

import { getLocale } from "next-intl/server";
import { createTranslator } from "next-intl";
import { languages } from "@/i18n/locale";
import { loadMessages, type Messages } from "@/i18n/messages";
import { assistantNameFrom } from "@/lib/assistant-name";
import { HELP_CONTENT } from "./content";
import { helpOutline, helpText, type HelpLabels } from "./markdown";
import { HELP_PAGES, helpLanguage, pickedLanguage, type HelpPageId } from "./pages";

/**
 * What a help page shows this reader. The text and the page around it are in the
 * manual's language; button names are in the interface's, as on their screen.
 */
export async function helpReader(query: string | string[] | undefined) {
  const ui = await getLocale();
  const picked = pickedLanguage(query);
  const language = helpLanguage(picked, ui);
  const [uiMessages, messages] = await Promise.all([loadMessages(ui), loadMessages(language)]);
  const assistantName = assistantNameFrom(process.env.ASSISTANT_NAME);

  const labels: HelpLabels = {};
  const outlines = Object.fromEntries(
    HELP_PAGES.map((page) => {
      const outline = helpOutline(HELP_CONTENT[language][page]);
      for (const key of outline.labels) labels[key] ??= label(key);
      return [page, outline];
    }),
  ) as Record<HelpPageId, ReturnType<typeof helpOutline>>;
  function label(key: string) {
    const [namespace, name] = key.split(".") as [keyof Messages, string];
    const t = createTranslator({ locale: ui, messages: uiMessages, namespace }) as unknown as (
      key: string,
      values: Record<string, string>,
    ) => string;
    const text = t(name, { assistantName });
    // Some buttons are lower case in the catalog and capitalized by their style.
    return text.charAt(0).toUpperCase() + text.slice(1);
  }

  return {
    language,
    picked,
    ui,
    /** The interface language by its own name, when it isn't the manual's. */
    otherLanguage: ui === language ? null : languages[ui],
    /** Whether they read English only because the manual isn't in their language. */
    fallback: !picked && ui !== language,
    assistantName,
    labels,
    t: createTranslator({ locale: language, messages, namespace: "help" }),
    markdown: (page: HelpPageId) => HELP_CONTENT[language][page],
    pages: HELP_PAGES.map((id) => ({
      id,
      title: helpText(outlines[id].title, labels, assistantName),
      summary: helpText(outlines[id].summary, labels, assistantName),
      sections: outlines[id].sections.map((s) => ({ ...s, title: helpText(s.title, labels, assistantName) })),
    })),
  };
}

export type HelpReader = Awaited<ReturnType<typeof helpReader>>;

import type { Locale } from "../i18n/locale";

/** The languages the manual is written in. An interface language missing here reads it in English. */
export const HELP_LANGUAGES = ["en", "zh-TW"] as const satisfies readonly Locale[];
export type HelpLanguage = (typeof HELP_LANGUAGES)[number];

/** The manual's pages, in reading order: `<language>/<page>.md` beside this file, at /help/<page>. */
export const HELP_PAGES = ["first-10-minutes", "work-on-files", "troubleshooting"] as const;
export type HelpPageId = (typeof HELP_PAGES)[number];

export const isHelpPage = (value: string): value is HelpPageId => (HELP_PAGES as readonly string[]).includes(value);

const isHelpLanguage = (value: unknown): value is HelpLanguage => (HELP_LANGUAGES as readonly unknown[]).includes(value);

/** The language the reader picked in the manual (`?lang=`), or null when they picked none. */
export const pickedLanguage = (query: string | string[] | undefined): HelpLanguage | null =>
  isHelpLanguage(query) ? query : null;

/** The language to show the manual in: the one picked, else the interface's, else English. */
export const helpLanguage = (picked: HelpLanguage | null, ui: string): HelpLanguage =>
  picked ?? (isHelpLanguage(ui) ? ui : "en");

/**
 * The address of a help page, or of the list of pages. A picked language stays in
 * the address, so it follows the reader from page to page and changes nothing
 * about the interface.
 */
export function helpHref(page: HelpPageId | null, picked: HelpLanguage | null = null, section = ""): string {
  return `/help${page ? `/${page}` : ""}${picked ? `?lang=${picked}` : ""}${section ? `#${section}` : ""}`;
}

/** Where someone who can't sign in is sent: this page needs no sign-in. */
export const SIGN_IN_HELP = helpHref("troubleshooting", null, "cant-sign-in");
/** Where someone who belongs to no workspace is sent. */
export const NO_WORKSPACE_HELP = helpHref("troubleshooting", null, "no-workspace");

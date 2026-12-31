import enFirst from "./en/first-10-minutes.md";
import enTroubleshooting from "./en/troubleshooting.md";
import enFiles from "./en/work-on-files.md";
import zhFirst from "./zh-TW/first-10-minutes.md";
import zhTroubleshooting from "./zh-TW/troubleshooting.md";
import zhFiles from "./zh-TW/work-on-files.md";
import type { HelpLanguage, HelpPageId } from "./pages";

/** The manual's Markdown, part of the build: a page needs no file, service or request of its own. */
export const HELP_CONTENT: Record<HelpLanguage, Record<HelpPageId, string>> = {
  en: { "first-10-minutes": enFirst, "work-on-files": enFiles, troubleshooting: enTroubleshooting },
  "zh-TW": { "first-10-minutes": zhFirst, "work-on-files": zhFiles, troubleshooting: zhTroubleshooting },
};

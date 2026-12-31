import Link from "next/link";
import type { ReactNode } from "react";
import { languages } from "@/i18n/locale";
import { HELP_LANGUAGES, helpHref, type HelpPageId } from "@/help/pages";
import type { HelpReader } from "@/help/reader";
import { cn } from "@/lib/utils";
import { HelpLanguageSwitch } from "./help-language";

/** What surrounds every help page: the way back to the app, the manual's language and the list of pages. */
export function HelpFrame({ reader, page, children }: { reader: HelpReader; page: HelpPageId | null; children: ReactNode }) {
  const { t, language, picked, otherLanguage, fallback, pages } = reader;
  const list = (
    <ul className="space-y-1">
      {pages.map(({ id, title, sections }) => (
        <li key={id}>
          <Link
            href={helpHref(id, picked)}
            aria-current={id === page ? "page" : undefined}
            className={cn(
              "block rounded px-2 py-1 hover:bg-[var(--secondary)]",
              id === page ? "font-semibold" : "text-[var(--muted-foreground)]",
            )}
          >
            {title}
          </Link>
          {id === page && (
            <ul className="mb-2 ml-2 border-l border-[var(--border)] pl-1">
              {sections.map((section) => (
                <li key={section.id}>
                  <a
                    href={`#${section.id}`}
                    className="block rounded px-2 py-1 text-xs text-[var(--muted-foreground)] hover:bg-[var(--secondary)] hover:text-[var(--foreground)]"
                  >
                    {section.title}
                  </a>
                </li>
              ))}
            </ul>
          )}
        </li>
      ))}
    </ul>
  );
  return (
    <main
      lang={language}
      data-testid="help-page"
      className="min-h-screen bg-[var(--background)] px-6 pb-6 text-[var(--foreground)] max-sm:px-4"
    >
      <div className="mx-auto max-w-5xl">
        {/* Stays in reach: switching language from the middle of a page keeps the reader's place. */}
        <header className="sticky top-0 z-10 mb-6 flex h-16 items-center gap-4 border-b border-[var(--border)] bg-[var(--background)]">
          <Link href={helpHref(null, picked)} className="text-lg font-semibold">
            {t("title")}
          </Link>
          <a href="/" className="text-xs text-[var(--muted-foreground)] hover:text-[var(--foreground)]">
            {t("openApp")}
          </a>
          <div className="ml-auto">
            <HelpLanguageSwitch
              label={t("language")}
              options={HELP_LANGUAGES.map((option) => ({
                language: option,
                name: languages[option],
                href: helpHref(page, option),
                current: option === language,
              }))}
            />
          </div>
        </header>
        {otherLanguage && (
          <p data-testid="help-language-note" className="mb-5 rounded-lg bg-surface-raised px-3 py-2 text-xs text-[var(--muted-foreground)]">
            {fallback && `${t("notWritten", { language: otherLanguage })} `}
            {t("buttonNames", { language: otherLanguage })}
          </p>
        )}
        <div className="gap-10 text-sm md:grid md:grid-cols-[14rem_minmax(0,1fr)]">
          {page && (
            <>
              <details className="mb-5 rounded-lg border border-[var(--border)] px-3 py-2 md:hidden">
                <summary className="cursor-pointer font-medium">{t("contents")}</summary>
                <nav aria-label={t("contents")} className="mt-2">{list}</nav>
              </details>
              <nav aria-label={t("contents")} className="sticky top-20 hidden max-h-[calc(100vh-6rem)] self-start overflow-y-auto md:block">
                {list}
              </nav>
            </>
          )}
          <div className={cn("min-w-0 max-w-2xl pb-[20vh]", !page && "md:col-span-2")}>{children}</div>
        </div>
      </div>
    </main>
  );
}

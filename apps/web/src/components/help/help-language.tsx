"use client";

import type { MouseEvent } from "react";
import { cn } from "@/lib/utils";

/**
 * The section being read: the one the address names while it is in view, else the
 * last one to reach the top third of the window. None at the start of the page.
 */
function currentSection(): string {
  if (window.scrollY === 0) return "";
  const named = document.getElementById(decodeURIComponent(window.location.hash.slice(1)));
  if (named) {
    const { top } = named.getBoundingClientRect();
    if (top >= 0 && top < window.innerHeight) return named.id;
  }
  const passed = [...document.querySelectorAll("article h2[id]")].filter((h) => h.getBoundingClientRect().top < window.innerHeight / 3);
  return passed.at(-1)?.id ?? "";
}

/**
 * The manual's own language switch. These are links that name the language, so
 * the interface's language, which a cookie keeps, stays as it is. Section ids are
 * the same in every language, which keeps the reader's place.
 */
export function HelpLanguageSwitch({ label, options }: {
  label: string;
  options: { language: string; name: string; href: string; current: boolean }[];
}) {
  const keepPlace = (event: MouseEvent<HTMLAnchorElement>) => {
    event.currentTarget.hash = currentSection();
  };
  return (
    <nav aria-label={label} className="flex rounded-md border border-[var(--border)] p-0.5 text-xs">
      {options.map(({ language, name, href, current }) => (
        <a
          key={language}
          href={href}
          lang={language}
          hrefLang={language}
          aria-current={current ? "true" : undefined}
          onClick={keepPlace}
          className={cn(
            "rounded px-2 py-1",
            current ? "bg-[var(--secondary)] font-medium" : "text-[var(--muted-foreground)] hover:text-[var(--foreground)]",
          )}
        >
          {name}
        </a>
      ))}
    </nav>
  );
}

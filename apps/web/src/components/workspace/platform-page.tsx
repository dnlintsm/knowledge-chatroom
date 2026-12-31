"use client";

import { createContext, useCallback, useContext, useMemo, type ReactNode } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { ArrowLeft } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { usePlatformStanding } from "@/hooks/use-platform-standing";
import { platformFetch, type PlatformAnswer, type PlatformInit } from "@/lib/platform";
import { cn } from "@/lib/utils";
import { workspacePath } from "@/lib/workspace-choice";
import { DEFAULT_SLUG } from "@/lib/workspace-request";

const SECTIONS = [
  { id: "workspaces", href: "/platform" },
  { id: "announcements", href: "/platform/announcements" },
  { id: "reports", href: "/platform/reports" },
  { id: "admins", href: "/platform/admins" },
  { id: "activity", href: "/platform/activity" },
] as const;

type PlatformApi = <T>(path: string, init?: PlatformInit) => Promise<PlatformAnswer<T>>;

const ApiContext = createContext<PlatformApi>(platformFetch);

/** Requests to /platform from inside the page: a refused one hides the section until the page has checked who it is for. */
export const usePlatformApi = () => useContext(ApiContext);

/**
 * The page for whoever runs the deployment (docs/specs/workspaces.md, "Platform
 * admins"): its sections, one address each. Only platform admins see them. The
 * page asks again when the tab is looked at. A refused request takes the section
 * and what it loaded off the page at once, until an answer says they still are one.
 */
export function PlatformPage({
  section,
  children,
}: {
  section: (typeof SECTIONS)[number]["id"];
  children: ReactNode;
}) {
  const t = useTranslations("platform");
  const { standing, failed, answered, refresh } = usePlatformStanding();
  const api = useCallback<PlatformApi>(
    async (path, init) => {
      const answer = await platformFetch<never>(path, init);
      answered(answer.status);
      // A report was handled or deleted, so fewer may be new.
      if (init?.method && path.startsWith("/reports/") && answer.status < 300 && answer.status > 0) void refresh();
      return answer;
    },
    [answered, refresh],
  );
  const message = useMemo(() => {
    if (standing) return standing.admin ? null : t("refused");
    if (failed === null) return null;
    return failed === 401 ? t("signedOut") : t("unavailable");
  }, [standing, failed, t]);

  return (
    <main
      data-testid="platform-page"
      className="min-h-screen bg-[var(--background)] px-6 py-8 text-[var(--foreground)] max-sm:px-4"
    >
      <div className="mx-auto max-w-5xl">
        <a
          href={workspacePath(DEFAULT_SLUG)}
          className="mb-4 inline-flex items-center gap-1 text-xs text-[var(--muted-foreground)] hover:text-[var(--foreground)]"
        >
          <ArrowLeft className="size-3.5" /> {t("back")}
        </a>
        <h1 className="mb-3 text-lg font-semibold">{t("title")}</h1>
        {message !== null && (
          <p role="alert" className="text-sm text-[var(--muted-foreground)]">
            {message}
          </p>
        )}
        {!standing && failed === null && <p className="text-sm text-[var(--muted-foreground)]">{t("loading")}</p>}
        {standing?.admin && (
          <ApiContext.Provider value={api}>
            <nav
              aria-label={t("sections")}
              className="mb-5 flex gap-1 overflow-x-auto border-b border-[var(--border)] text-sm"
            >
              {SECTIONS.map(({ id, href }) => (
                <Link
                  key={id}
                  href={href}
                  aria-current={id === section ? "page" : undefined}
                  className={cn(
                    "-mb-px shrink-0 border-b-2 px-3 py-2",
                    id === section
                      ? "border-[var(--primary)] font-medium"
                      : "border-transparent text-[var(--muted-foreground)] hover:text-[var(--foreground)]",
                  )}
                >
                  {t(id)}
                  {id === "reports" && !!standing.newReports && (
                    <Badge className="ml-1.5 px-1.5" title={t("newReports", { count: standing.newReports })}>
                      {standing.newReports}
                    </Badge>
                  )}
                </Link>
              ))}
            </nav>
            {children}
          </ApiContext.Provider>
        )}
      </div>
    </main>
  );
}

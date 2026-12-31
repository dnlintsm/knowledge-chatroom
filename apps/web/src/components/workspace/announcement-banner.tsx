"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { ChevronLeft, ChevronRight, ExternalLink, Megaphone, Wrench, X } from "lucide-react";

import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { useWorkspaceFormat } from "@/i18n/use-workspace-format";
import {
  nextEnd,
  roundKey,
  toShow,
  type Announcement,
  type AnnouncementList,
} from "@/lib/announcements";
import { announcementsChanged } from "@/lib/signal";
import { cn } from "@/lib/utils";
import { apiFetch } from "./server-files";
import { useWorkspace } from "./store";

// The longest a timer can wait; a later end is waited for in steps.
const MAX_WAIT = 2 ** 31 - 1;
// How long after a close that didn't reach the server it is tried again.
const RETRY_CLOSE_MS = 5_000;

/**
 * The announcements to show this person now, and how to close one. Asked for
 * when the workspace opens, when an event says they changed, when the event
 * stream connects and when the tab is looked at. A failed request says nothing:
 * the app works without them. A close that failed is sent once more, with the
 * next request or a little later; if that fails too, the banner comes back, so
 * the reader can close it again.
 */
function useAnnouncements(): { shown: Announcement[]; close: (a: Announcement) => Promise<void> } {
  const { storageMode } = useWorkspace();
  const onServer = storageMode === "server";
  // `ahead` is how far the server's clock is ahead of this browser's.
  const [list, setList] = useState<{ all: Announcement[]; ahead: number }>({ all: [], ahead: 0 });
  const [closedHere, setClosedHere] = useState<ReadonlySet<string>>(new Set());
  const [now, setNow] = useState(() => Date.now());
  const asked = useRef(0);
  // Closes that failed once and are still to be tried again.
  const unsent = useRef<Announcement[]>([]);
  const retry = useRef<ReturnType<typeof setTimeout>>(undefined);

  /** Asks for the list, or closes one, which answers with it too; whether the server did it. */
  const ask = useCallback(async (path: string, init?: RequestInit): Promise<boolean> => {
    const mine = ++asked.current;
    try {
      const res = await apiFetch(`/api/announcements${path}`, { cache: "no-store", ...init });
      if (!res.ok) return false;
      const answer = (await res.json()) as AnnouncementList;
      // A later request makes this answer out of date.
      if (mine !== asked.current) return true;
      setList({ all: answer.announcements, ahead: Date.parse(answer.now) - Date.now() });
      setNow(Date.now());
      return true;
    } catch {
      return false; // The next event, or looking at the tab, asks again.
    }
  }, []);

  const send = useCallback(
    (a: Announcement) =>
      ask(`/${encodeURIComponent(a.id)}/dismiss`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ round: a.round }),
      }),
    [ask],
  );

  const refresh = useCallback(async () => {
    clearTimeout(retry.current);
    const again = unsent.current;
    unsent.current = [];
    for (const a of again) {
      if (await send(a)) continue;
      setClosedHere((before) => new Set([...before].filter((key) => key !== roundKey(a))));
    }
    await ask("");
  }, [ask, send]);

  useEffect(() => {
    if (!onServer) return;
    const requests = asked;
    const again = () => void refresh();
    const looked = () => document.visibilityState === "visible" && again();
    again();
    const unsubscribe = announcementsChanged.on(again);
    window.addEventListener("focus", looked);
    document.addEventListener("visibilitychange", looked);
    return () => {
      requests.current++;
      clearTimeout(retry.current);
      unsubscribe();
      window.removeEventListener("focus", looked);
      document.removeEventListener("visibilitychange", looked);
    };
  }, [onServer, refresh]);

  const { all, ahead } = list;
  const end = nextEnd(all, now + ahead);
  useEffect(() => {
    if (end === null) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.min(Math.max(end - ahead - Date.now(), 0) + 1, MAX_WAIT));
    return () => clearTimeout(timer);
  }, [end, ahead, now]);

  const close = async (a: Announcement) => {
    setClosedHere((before) => new Set(before).add(roundKey(a)));
    if (await send(a)) return;
    unsent.current.push(a);
    clearTimeout(retry.current);
    retry.current = setTimeout(() => void refresh(), RETRY_CLOSE_MS);
  };
  return { shown: toShow(all, now + ahead, closedHere), close };
}

/**
 * What the platform admins are telling everyone, in a row above the title bar:
 * one at a time, with a way to step through several. Closing one closes it for
 * this person everywhere. Takes no room when there is nothing to say.
 */
export function AnnouncementBanner({ className }: { className?: string }) {
  const t = useTranslations("announcements");
  const { shown, close } = useAnnouncements();
  // The one stepped to, and which was first then: when another comes first, such as
  // maintenance published since, that one shows.
  const [at, setAt] = useState<{ id: string; first: string } | null>(null);
  const first = shown.length ? roundKey(shown[0]) : null;
  const index = Math.max(0, at?.first === first ? shown.findIndex((a) => a.id === at?.id) : 0);
  const current = shown[index];
  const step = (by: number) => setAt({ id: shown[(index + by + shown.length) % shown.length].id, first: first! });

  return (
    // Always there, so a screen reader hears one that appears later, when it has nothing else to say.
    <div aria-live="polite" className="shrink-0">
      {current && (
        <AnnouncementRow announcement={current} className={className}>
          {shown.length > 1 && (
            <div className="flex shrink-0 items-center text-caption text-[var(--muted-foreground)]">
              <IconButton aria-label={t("previous")} title={t("previous")} onClick={() => step(-1)}>
                <ChevronLeft />
              </IconButton>
              <span className="tabular-nums">{t("position", { index: index + 1, count: shown.length })}</span>
              <IconButton aria-label={t("next")} title={t("next")} onClick={() => step(1)}>
                <ChevronRight />
              </IconButton>
            </div>
          )}
          <IconButton
            aria-label={t("close")}
            title={t("close")}
            onClick={() => {
              setAt(null);
              void close(current);
            }}
          >
            <X />
          </IconButton>
        </AnnouncementRow>
      )}
    </div>
  );
}

/** One announcement as readers see it, also the preview in the admin's form; `children` are its controls. */
export function AnnouncementRow({
  announcement: a,
  className,
  children,
}: {
  announcement: Pick<Announcement, "kind" | "text" | "link" | "startsAt" | "endsAt">;
  className?: string;
  children?: ReactNode;
}) {
  const t = useTranslations("announcements");
  const fmt = useWorkspaceFormat();
  const text = useRef<HTMLParagraphElement>(null);
  // The text shown whole: stepping to another one starts at two lines again.
  const [opened, setOpened] = useState<string | null>(null);
  const open = opened === a.text;
  const [cut, setCut] = useState(false);

  // Whether two lines are too few, which changes with the width.
  useLayoutEffect(() => {
    const box = text.current;
    if (!box || open) return;
    const measure = () => setCut(box.scrollHeight > box.clientHeight + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    return () => observer.disconnect();
  }, [a.text, open]);

  const maintenance = a.kind === "maintenance";
  const Icon = maintenance ? Wrench : Megaphone;
  return (
    <section
      aria-label={t("announcement")}
      data-testid="announcement"
      className={cn(
        "flex items-start gap-2 border-b border-[var(--border)] py-1 pl-4 text-body",
        maintenance ? "bg-amber-500/15" : "bg-brand-tint",
        className,
      )}
    >
      <Icon
        aria-hidden
        className={cn("mt-1.5 size-4 shrink-0", maintenance ? "text-amber-800 dark:text-amber-300" : "text-brand-text")}
      />
      <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-3 py-1">
        {/* The admin's own words: text, never read as Markdown or HTML. */}
        <p ref={text} className={cn("min-w-0 wrap-anywhere", !open && "max-sm:line-clamp-2")}>
          {maintenance && (
            <span className="font-semibold">
              {t("maintenance")}
              {a.startsAt && a.endsAt && <> · {fmt.range(a.startsAt, a.endsAt)}</>}
              {" · "}
            </span>
          )}
          {a.text}
        </p>
        {(cut || open) && (
          <Button
            type="button"
            variant="quiet"
            size="xs"
            aria-expanded={open}
            className="-ml-1.75 text-[var(--foreground)] underline sm:hidden"
            onClick={() => setOpened(open ? null : a.text)}
          >
            {open ? t("less") : t("more")}
          </Button>
        )}
        {a.link && /^https:/i.test(a.link) && (
          <a
            href={a.link}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex shrink-0 items-center gap-1 rounded-sm font-medium underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring)]"
          >
            {t("readMore")}
            <ExternalLink aria-hidden className="size-3" />
            <span className="sr-only">{t("newTab")}</span>
          </a>
        )}
      </div>
      {children}
    </section>
  );
}

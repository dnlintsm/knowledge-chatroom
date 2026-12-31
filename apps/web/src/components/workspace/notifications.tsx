"use client";

import { useCallback, useEffect, useRef, useState, type MouseEvent } from "react";
import { useTranslations } from "next-intl";
import { useCopilotChatConfiguration } from "@copilotkit/react-core/v2";
import { Bell, FileCheck, FileX, MessagesSquare } from "lucide-react";

import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { PopoverPanel } from "@/components/ui/popover-panel";
import { Spinner } from "@/components/ui/spinner";
import { useWorkspaceFormat } from "@/i18n/use-workspace-format";
import {
  badge,
  hrefOf,
  markedRead,
  MAX_PAGE,
  PAGE,
  placeOf,
  seen,
  toMark,
  type Notification,
  type NotificationPage,
} from "@/lib/notifications";
import { notificationsChanged } from "@/lib/signal";
import { cn } from "@/lib/utils";
import { useAssistantName } from "./assistant-name";
import { useCurrentWorkspace } from "./current-workspace";
import { leaveUnopenedLink, setUnopenedLink } from "./link-access";
import { apiFetch } from "./server-files";
import { showSharedChat } from "./shared-chats";
import { useWorkspace } from "./store";
import { useWorkbench } from "./workbench";
import { useLeave } from "./workspace-switcher";

interface Listed {
  lines: Notification[];
  unread: number;
  more: boolean;
}

/**
 * The user's notifications: the newest lines, as many as they asked to see,
 * and how many are unread in all. Asked for when the workspace opens, when an
 * event says they changed, when the event stream connects and when the tab is
 * looked at. Every answer replaces the whole list, so a line that is gone, or
 * that something was added to, is right on every page.
 */
function useNotifications() {
  const [list, setList] = useState<Listed | null>(null);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(false);
  const wanted = useRef(PAGE);
  // Only the latest request's answer counts.
  const asked = useRef(0);

  const refresh = useCallback(async () => {
    const mine = ++asked.current;
    setLoading(true);
    try {
      const lines = new Map<string, Notification>();
      let page: NotificationPage;
      let cursor: string | null = null;
      do {
        const query = new URLSearchParams({ limit: String(Math.min(wanted.current - lines.size, MAX_PAGE)) });
        if (cursor) query.set("cursor", cursor);
        const res = await apiFetch(`/api/notifications?${query}`, { cache: "no-store" });
        if (mine !== asked.current) return;
        if (!res.ok) throw new Error(`notifications: ${res.status}`);
        page = (await res.json()) as NotificationPage;
        if (mine !== asked.current) return;
        for (const line of page.notifications) lines.set(line.id, line);
        cursor = page.nextCursor;
      } while (cursor && lines.size < wanted.current);
      setList({ lines: [...lines.values()], unread: page.unread, more: cursor !== null });
      setFailed(false);
    } catch {
      // What was there stays; the next event, or looking at the tab, asks again.
      if (mine === asked.current) setFailed(true);
    }
    if (mine === asked.current) setLoading(false);
  }, []);

  const showMore = useCallback(() => {
    wanted.current += PAGE;
    return refresh();
  }, [refresh]);

  const showFirst = useCallback(() => {
    wanted.current = PAGE;
    return refresh();
  }, [refresh]);

  /** Marks what is on screen of `lines`; `leaving` when the page goes meanwhile. */
  const markRead = useCallback(
    async (lines: Notification[], leaving = false) => {
      const marked = lines.filter((n) => !n.read);
      if (!marked.length) return;
      asked.current++; // An answer on its way still has them unread.
      setList((l) => l && { ...l, lines: markedRead(l.lines, marked), unread: Math.max(0, l.unread - marked.length) });
      try {
        await apiFetch("/api/notifications/read", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(seen(marked)),
          keepalive: leaving,
        });
      } catch {
        // They come back unread with the list.
      }
      await refresh();
    },
    [refresh],
  );

  useEffect(() => {
    const requests = asked;
    const again = () => void refresh();
    const looked = () => document.visibilityState === "visible" && again();
    again();
    const unsubscribe = notificationsChanged.on(again);
    window.addEventListener("focus", looked);
    document.addEventListener("visibilitychange", looked);
    return () => {
      requests.current++;
      unsubscribe();
      window.removeEventListener("focus", looked);
      document.removeEventListener("visibilitychange", looked);
    };
  }, [refresh]);

  return { list, failed, loading, refresh, showMore, showFirst, markRead };
}

/**
 * What happened that involves you, from every workspace you are in: a bell with
 * the number of unread lines, and the list under it. Needs people, so it shows
 * only with login, and the server, which keeps them.
 */
export function NotificationsBell() {
  const { account, storageMode } = useWorkspace();
  if (!account.login || !account.user || storageMode !== "server") return null;
  return <BellAndPanel />;
}

function BellAndPanel() {
  const t = useTranslations("notifications");
  const [open, setOpen] = useState(false);
  const { list, failed, loading, refresh, showMore, showFirst, markRead } = useNotifications();
  const follow = useFollow(markRead);
  const body = useRef<HTMLDivElement>(null);
  const unread = list?.unread ?? 0;
  const label = t("label", { count: unread });
  const mark = toMark(list?.lines ?? [], unread);

  return (
    <>
      <PopoverPanel
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (next) void showFirst();
        }}
        label={t("title")}
        trigger={(props) => (
          <IconButton {...props} aria-label={label} title={label} className="relative hover:bg-[var(--secondary)]">
            <Bell />
            {unread > 0 && (
              <span
                aria-hidden
                className="absolute -right-0.5 -top-0.5 min-w-4 rounded-full bg-brand px-1 text-center text-[10px] font-semibold leading-4 text-brand-foreground"
              >
                {badge(unread)}
              </span>
            )}
          </IconButton>
        )}
      >
        <div className="flex min-h-11 shrink-0 items-center justify-between gap-2 border-b border-[var(--border)] px-3">
          <h2 className="text-title font-semibold">{t("title")}</h2>
          {mark.lines.length > 0 && (
            <Button
              type="button"
              variant="quiet"
              size="xs"
              onClick={() => {
                // The button goes with the unread lines; the focus stays in the panel.
                body.current?.focus();
                void markRead(mark.lines);
              }}
            >
              {mark.all ? t("markAll") : t("markThese", { count: mark.lines.length })}
            </Button>
          )}
        </div>
        <div ref={body} tabIndex={-1} aria-busy={loading} className="min-h-0 flex-1 overflow-auto outline-none">
          {failed && (
            <div role="alert" className="flex items-center justify-between gap-2 px-3 py-3 text-body">
              {t("failed")}
              <Button type="button" variant="outline" size="xs" onClick={() => void refresh()} disabled={loading}>
                {t("retry")}
              </Button>
            </div>
          )}
          {!list && !failed && (
            <p role="status" className="flex items-center gap-2 px-3 py-6 text-body text-[var(--muted-foreground)]">
              <Spinner size="sm" /> {t("loading")}
            </p>
          )}
          {list && !list.lines.length && !failed && (
            <div className="px-6 py-8 text-center text-body">
              <p className="font-medium">{t("empty")}</p>
              <p className="mt-1 text-[var(--muted-foreground)]">{t("emptyHint")}</p>
            </div>
          )}
          {list && list.lines.length > 0 && (
            <ul>
              {list.lines.map((n) => (
                <NotificationLine
                  key={n.id}
                  notification={n}
                  onFollow={(event) => {
                    if (follow.line(event, n)) setOpen(false);
                  }}
                />
              ))}
            </ul>
          )}
          {list?.more && (
            <div className="p-2 text-center">
              <Button type="button" variant="quiet" size="xs" onClick={() => void showMore()} disabled={loading}>
                {t("more")}
              </Button>
            </div>
          )}
        </div>
      </PopoverPanel>
      {follow.prompt}
    </>
  );
}

/**
 * Opening what a line is about, which marks it read. In this workspace it opens
 * in place. Another workspace is another page: with edits that haven't saved
 * the user is asked first, and staying leaves the line unread.
 */
function useFollow(markRead: (lines: Notification[], leaving?: boolean) => Promise<void>) {
  const workspace = useCurrentWorkspace();
  const { visit } = useWorkspace();
  const { panes, sidebar } = useWorkbench();
  const setDrawerOpen = useCopilotChatConfiguration()?.setDrawerOpen;
  const leavingFor = useRef<Notification | null>(null);
  const go = useCallback(
    (href: string) => {
      if (leavingFor.current) void markRead([leavingFor.current], true);
      window.location.assign(href);
    },
    [markRead],
  );
  const { leave, prompt } = useLeave(go);

  const openHere = async (n: Notification) => {
    if (n.sharedChat) {
      setDrawerOpen?.(false); // The chat history would cover it.
      showSharedChat(n.sharedChat.id);
      panes.show("chat");
      return;
    }
    const link = placeOf(n);
    const came = await visit(link);
    if (came === "there") {
      leaveUnopenedLink();
      if (link.file === null) sidebar.show("files");
    } else if (came === "gone") {
      setUnopenedLink(link.file === null ? { kind: "node", id: link.node ?? "" } : { kind: "file", id: link.file });
      panes.show("editor");
    }
  };

  /** Whether the click was handled here, rather than by the browser (a new tab). */
  const line = (event: MouseEvent, n: Notification): boolean => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
      // The right button only opens the browser's menu.
      if (event.button < 2) void markRead([n]);
      return false;
    }
    event.preventDefault();
    if (n.workspace.id === workspace?.id) {
      void markRead([n]);
      void openHere(n);
    } else {
      leavingFor.current = n;
      leave(hrefOf(n));
    }
    return true;
  };
  return { line, prompt };
}

function NotificationLine({
  notification: n,
  onFollow,
}: {
  notification: Notification;
  onFollow: (event: MouseEvent) => void;
}) {
  const t = useTranslations("notifications");
  const assistantName = useAssistantName();
  const format = useWorkspaceFormat();
  const here = useCurrentWorkspace()?.id === n.workspace.id;
  const name = n.by?.name || t("someone");
  const Icon = n.kind === "chat_share" ? MessagesSquare : n.proposal?.decision === "accepted" ? FileCheck : FileX;
  const parts = {
    b: (chunks: React.ReactNode) => <strong className="font-semibold">{chunks}</strong>,
    file: (chunks: React.ReactNode) => <span className="font-[family-name:var(--font-code)] text-label">{chunks}</span>,
  };
  const text = n.proposal
    ? t.rich(
        n.proposal.author === "agent"
          ? n.proposal.decision === "accepted" ? "acceptedAgent" : "rejectedAgent"
          : n.proposal.decision,
        { name, path: n.proposal.path, assistantName, ...parts },
      )
    : n.sharedChat?.title
      ? t.rich("sharedChat", { name, title: n.sharedChat.title, ...parts })
      : t.rich("sharedUntitled", { name, ...parts });
  const about = [
    !here && n.workspace.name,
    n.proposal?.node && t("inNode", { node: n.proposal.node.name }),
    n.events > 1 && t("times", { count: n.events }),
  ].filter(Boolean);

  return (
    <li className="border-b border-[var(--border)] last:border-b-0">
      <a
        href={hrefOf(n)}
        onClick={onFollow}
        onAuxClick={onFollow}
        className={cn(
          "flex gap-2.5 px-3 py-2.5 text-body hover:bg-[var(--secondary)] focus-visible:bg-[var(--secondary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--ring)]",
          n.read && "text-[var(--muted-foreground)]",
        )}
      >
        <Icon aria-hidden className="mt-0.5 size-4 shrink-0 text-[var(--muted-foreground)]" />
        <span className="min-w-0 flex-1">
          {!n.read && <span className="sr-only">{t("unread")} </span>}
          <span className="line-clamp-3 break-words">{text}</span>
          <span className="mt-0.5 block break-words text-caption text-[var(--muted-foreground)]">
            {about.map((part, i) => (
              <span key={i}>{part} · </span>
            ))}
            <time dateTime={n.at} title={format.when(n.at)}>{format.since(n.at)}</time>
          </span>
        </span>
        {!n.read && <span aria-hidden className="mt-1.5 size-2 shrink-0 rounded-full bg-brand" />}
      </a>
    </li>
  );
}

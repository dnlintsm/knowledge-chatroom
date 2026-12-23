"use client";

import { useLocale, useTranslations } from "next-intl";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Archive, ArchiveRestore, Check, Pencil, Trash2, X } from "lucide-react";
import { useCopilotChatConfiguration } from "@copilotkit/react-core/v2";
import { Button } from "@/components/ui/button";
import { ago, cn } from "@/lib/utils";
import { apiFetch } from "./server-files";

/**
 * The user's past chats, kept on the server per user: open one to
 * carry on where it left off, rename, archive or delete it. Reads the
 * runtime's thread routes, which this app answers from its own chat store
 * (src/lib/chat-routes.ts); they have the same shape with CopilotKit
 * Intelligence. CopilotKit's own threads drawer only lists threads with
 * Intelligence, so this takes its place.
 */

interface Thread {
  id: string;
  name: string | null;
  archived: boolean;
  updatedAt: string;
  lastRunAt?: string;
}

const RUNTIME = "/api/copilotkit";
const AGENT = "default";

async function call(path: string, init?: RequestInit) {
  // apiFetch: a session that ended sends the browser to sign in.
  const res = await apiFetch(`${RUNTIME}${path}`, {
    ...init,
    headers: init?.body ? { "Content-Type": "application/json" } : undefined,
  });
  if (!res.ok) throw new Error(`Chat history answered ${res.status}`);
  return res;
}

export function ChatHistory({ onOpen }: { onOpen: () => void }) {
  const t = useTranslations("chat");
  const locale = useLocale();
  const relative = useMemo(() => new Intl.RelativeTimeFormat(locale, { numeric: "auto" }), [locale]);
  const config = useCopilotChatConfiguration();
  const activeId = config?.threadId;
  const [threads, setThreads] = useState<Thread[] | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [error, setError] = useState<"loadFailed" | "changeFailed" | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);
  const [deleting, setDeleting] = useState<Thread | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);

  /** The first page, or with `cursor` the next one added below. */
  const load = useCallback(async (cursor?: string) => {
    try {
      const query = new URLSearchParams({ agentId: AGENT, limit: "100" });
      if (showArchived) query.set("includeArchived", "true");
      if (cursor) query.set("cursor", cursor);
      const page = (await (await call(`/threads?${query}`)).json()) as { threads: Thread[]; nextCursor: string | null };
      setThreads((shown) => (cursor ? [...(shown ?? []), ...page.threads] : page.threads));
      setNextCursor(page.nextCursor);
      setError(null);
    } catch {
      setError("loadFailed");
    }
  }, [showArchived]);

  useEffect(() => {
    void load();
  }, [load]);

  const change = async (action: () => Promise<unknown>) => {
    try {
      await action();
    } catch {
      setError("changeFailed");
    }
    await load();
  };
  const rename = (id: string, name: string) =>
    change(() => call(`/threads/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify({ agentId: AGENT, name }) }));
  const setArchived = (id: string, archived: boolean) =>
    change(() => call(`/threads/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify({ agentId: AGENT, archived }) }));
  const confirmRemove = async (thread: Thread) => {
    setDeleteBusy(true);
    try {
      await change(async () => {
        await call(`/threads/${encodeURIComponent(thread.id)}`, { method: "DELETE", body: JSON.stringify({ agentId: AGENT }) });
        if (thread.id === activeId) config?.startNewThread();
      });
    } finally {
      setDeleteBusy(false);
      setDeleting(null);
    }
  };

  const iconButton =
    "flex size-6 shrink-0 items-center justify-center rounded text-[var(--muted-foreground)] hover:bg-[var(--secondary)] hover:text-[var(--foreground)] cursor-pointer";

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center justify-between px-3 py-2 text-xs text-[var(--muted-foreground)]">
        <span className="font-semibold uppercase tracking-wider">{t("chats")}</span>
        <label className="flex cursor-pointer items-center gap-1.5">
          <input
            type="checkbox"
            checked={showArchived}
            onChange={(e) => setShowArchived(e.target.checked)}
            data-testid="chat-history-archived"
          />
          {t("archived")}
        </label>
      </div>
      {error && <p className="px-3 pb-2 text-xs text-[var(--destructive)]">{t(error)}</p>}
      {threads === null && !error && <p className="px-3 text-sm text-[var(--muted-foreground)]">{t("loading")}</p>}
      {threads?.length === 0 && (
        <p className="px-3 text-sm text-[var(--muted-foreground)]">
          {t("empty")}
        </p>
      )}
      <ul role="listbox" aria-label={t("chats")} className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-2">
        {threads?.map((thread) => {
          const time = ago(thread.lastRunAt ?? thread.updatedAt, relative, t("now"));
          const name = thread.name ?? t("untitled");
          const active = thread.id === activeId;
          if (renaming?.id === thread.id) {
            return (
              <li key={thread.id} className="flex items-center gap-1 rounded px-1.5 py-1">
                <form
                  className="flex min-w-0 flex-1 items-center gap-1"
                  onSubmit={(e) => {
                    e.preventDefault();
                    setRenaming(null);
                    void rename(thread.id, renaming.name);
                  }}
                >
                  <input
                    autoFocus
                    aria-label={t("name")}
                    value={renaming.name}
                    onChange={(e) => setRenaming({ id: thread.id, name: e.target.value })}
                    onKeyDown={(e) => e.key === "Escape" && setRenaming(null)}
                    className="min-w-0 flex-1 rounded border border-[var(--border)] bg-[var(--background)] px-1.5 py-0.5 text-sm"
                  />
                  <button type="submit" title={t("saveName")} aria-label={t("saveName")} className={iconButton}>
                    <Check className="size-3.5" />
                  </button>
                  <button type="button" title={t("cancel")} aria-label={t("cancel")} onClick={() => setRenaming(null)} className={iconButton}>
                    <X className="size-3.5" />
                  </button>
                </form>
              </li>
            );
          }
          return (
            <li
              key={thread.id}
              role="option"
              aria-selected={active}
              aria-label={name}
              tabIndex={0}
              data-testid="chat-history-item"
              onClick={() => {
                config?.setActiveThreadId(thread.id, { explicit: true });
                onOpen();
              }}
              onKeyDown={(e) => {
                if (e.target !== e.currentTarget || (e.key !== "Enter" && e.key !== " ")) return;
                e.preventDefault();
                config?.setActiveThreadId(thread.id, { explicit: true });
                onOpen();
              }}
              className={cn(
                "group flex cursor-pointer items-center gap-2 rounded px-1.5 py-1.5 hover:bg-[var(--secondary)]",
                active && "bg-[var(--secondary)]",
              )}
            >
              <span className="min-w-0 flex-1">
                <span className={cn("block truncate text-sm", thread.archived && "text-[var(--muted-foreground)]")}>
                  {name}
                </span>
                <span className="block text-[11px] text-[var(--muted-foreground)]">
                  {thread.archived ? t("archivedAt", { time }) : time}
                </span>
              </span>
              <span
                className="flex gap-0.5 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100"
                onClick={(e) => e.stopPropagation()}
              >
                <button type="button" title={t("rename")} aria-label={t("renameNamed", { name })} onClick={() => setRenaming({ id: thread.id, name: thread.name ?? "" })} className={iconButton}>
                  <Pencil className="size-3.5" />
                </button>
                <button
                  type="button"
                  title={thread.archived ? t("unarchive") : t("archive")}
                  aria-label={t(thread.archived ? "unarchiveNamed" : "archiveNamed", { name })}
                  onClick={() => void setArchived(thread.id, !thread.archived)}
                  className={iconButton}
                >
                  {thread.archived ? <ArchiveRestore className="size-3.5" /> : <Archive className="size-3.5" />}
                </button>
                <button type="button" title={t("delete")} aria-label={t("deleteNamed", { name })} onClick={() => setDeleting(thread)} className={iconButton}>
                  <Trash2 className="size-3.5" />
                </button>
              </span>
            </li>
          );
        })}
        {nextCursor && (
          <li className="px-1.5 py-1">
            <button
              type="button"
              onClick={() => void load(nextCursor)}
              className="text-xs text-[var(--muted-foreground)] underline hover:text-[var(--foreground)] cursor-pointer"
            >
              {t("older")}
            </button>
          </li>
        )}
      </ul>
      {deleting && (
        <ChatDeleteDialog
          name={deleting.name ?? t("untitled")}
          busy={deleteBusy}
          onCancel={() => setDeleting(null)}
          onConfirm={() => void confirmRemove(deleting)}
        />
      )}
    </div>
  );
}

const FOCUSABLE =
  'a[href], button:not([disabled]), select:not([disabled]), input:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** Tab and Shift+Tab wrap inside the modal instead of leaving for the workspace behind it. */
function keepFocusInside(event: KeyboardEvent<HTMLDialogElement>) {
  if (event.key !== "Tab") return;
  const items = [...event.currentTarget.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.getClientRects().length > 0);
  if (!items.length) return;
  const first = items[0];
  const last = items[items.length - 1];
  const active = document.activeElement;
  if (event.shiftKey && (active === first || active === event.currentTarget)) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && active === last) {
    event.preventDefault();
    first.focus();
  }
}

/** Native modal delete confirmation: keeps background inert, traps Tab, closes on Escape/backdrop, returns focus. */
function ChatDeleteDialog({
  name,
  busy,
  onCancel,
  onConfirm,
}: {
  name: string;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const t = useTranslations("chat");
  const entry = useTranslations("entry");
  const titleId = useId();
  const box = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const dialog = box.current;
    if (dialog && !dialog.open) dialog.showModal();
    return () => {
      dialog?.close();
      previous?.focus?.();
    };
  }, []);

  return (
    <dialog
      ref={box}
      aria-labelledby={titleId}
      data-testid="chat-delete-dialog"
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onCancel();
      }}
      onKeyDown={keepFocusInside}
      onMouseDown={(event) => event.target === event.currentTarget && !busy && onCancel()}
      className="mx-auto mt-[12vh] w-[calc(100%-2rem)] max-w-md rounded-lg border border-[var(--border)] bg-[var(--background)] p-4 text-[var(--foreground)] shadow-xl outline-none backdrop:bg-black/30"
    >
      <header className="mb-3 flex items-center justify-between">
        <h2 id={titleId} className="text-sm font-semibold">{t("deleteTitle")}</h2>
        <button
          type="button"
          aria-label={entry("close")}
          disabled={busy}
          onClick={onCancel}
          className="flex size-6 items-center justify-center rounded text-[var(--muted-foreground)] hover:bg-[var(--secondary)] cursor-pointer disabled:opacity-50"
        >
          <X className="size-4" />
        </button>
      </header>
      <div className="space-y-4 text-sm">
        <p className="text-[var(--muted-foreground)]">
          {t("confirmDelete", { name })}
        </p>
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={onCancel}>
            {t("cancel")}
          </Button>
          <Button
            type="button"
            variant="destructive"
            size="sm"
            disabled={busy}
            data-testid="chat-delete-confirm"
            onClick={onConfirm}
          >
            {t("delete")}
          </Button>
        </div>
      </div>
    </dialog>
  );
}

"use client";

import { useTranslations } from "next-intl";
import { useCallback, useEffect, useState, type ComponentProps } from "react";
import { ArrowLeft, ChevronRight, Lock, MessagesSquare, Paperclip } from "lucide-react";
import { defaultRehypePlugins, Streamdown } from "streamdown";
import { useWorkspaceFormat } from "@/i18n/use-workspace-format";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { stepLabel } from "./agent-steps";
import type { ChatTranslator } from "./chat-translate";
import { useAssistantName } from "./assistant-name";
import { AnswerLink, BrandMark } from "./chat-answer";
import { imagesAsLinks } from "./comment-markdown";
import { parseFileRef, rootRelativeLinks } from "./file-refs";
import { SharedChatRequestError, getSharedChat, listSharedChats, showSharedChat, type SharedChat, type SharedChatMessage } from "./shared-chats";

/**
 * A chat someone shared, read-only, in place of the user's own conversation;
 * and the list of them in the chat history. The share dialog's preview shows
 * the messages the same way (chat-share-dialog.tsx).
 */

// Someone else's chat is untrusted: like a comment, it shows no raw HTML and
// loads no image. Its file links open the reader's own files, if they can.
const { sanitize, harden } = defaultRehypePlugins;
const REHYPE_PLUGINS = [sanitize, imagesAsLinks, rootRelativeLinks, harden];

/** In the preview, a file link is only its text: opening the file would be behind the dialog. */
function PreviewLink({ href, className, children, node: _node, ...props }: ComponentProps<"a"> & { node?: unknown }) {
  return parseFileRef(href) ? (
    <span className="text-brand-text underline decoration-current/40 underline-offset-2 wrap-anywhere">{children}</span>
  ) : (
    <a {...props} href={href} target="_blank" rel="noreferrer noopener" className={cn("wrap-anywhere font-medium text-primary underline", className)}>
      {children}
    </a>
  );
}

/** A step's label. The usual one says "your files", which here are the owner's. */
const sharedStep = (t: ChatTranslator, name: string) =>
  name.split("__").at(-1) === "search_files" ? t("sharedSearchedFiles") : stepLabel(t, name, {}, "done");

const READING = { a: AnswerLink };
const PREVIEW = { a: PreviewLink };

export function SharedMessages({ messages, preview = false }: { messages: SharedChatMessage[]; preview?: boolean }) {
  const t = useTranslations("chat");
  const assistantName = useAssistantName();
  return (
    <ol className="grid gap-5">
      {messages.map((message, i) =>
        message.role === "user" ? (
          <li key={i} data-testid="shared-question" className="grid justify-items-end gap-1">
            {message.text && (
              <p className="max-w-[90%] rounded-[.875rem_.875rem_.25rem_.875rem] bg-brand-tint px-3 py-2 whitespace-pre-wrap wrap-anywhere">
                {message.text}
              </p>
            )}
            {message.attachments > 0 && (
              <span className="flex items-center gap-1 text-caption text-[var(--muted-foreground)]">
                <Paperclip aria-hidden="true" className="size-3" /> {t("sharedAttachments", { count: message.attachments })}
              </span>
            )}
          </li>
        ) : (
          <li key={i} data-testid="shared-answer" className="min-w-0">
            <div className="mb-2 flex items-center gap-2 text-body font-semibold">
              <BrandMark icon={MessagesSquare} /> {assistantName}
            </div>
            {message.steps.length > 0 && (
              <details className="group/steps mb-2 text-label text-[var(--muted-foreground)]">
                <summary className="flex w-fit cursor-pointer list-none items-center gap-1 rounded hover:text-[var(--foreground)] [&::-webkit-details-marker]:hidden">
                  <ChevronRight aria-hidden="true" className="size-3.5 transition-transform group-open/steps:rotate-90" />
                  {t("steps", { total: message.steps.length })}
                </summary>
                <ul className="mt-1 grid gap-0.5 border-s border-[var(--border)] ps-3 ms-1.5">
                  {message.steps.map((step, n) => <li key={n}>{sharedStep(t, step)}</li>)}
                </ul>
              </details>
            )}
            {message.text ? (
              <div className="cpk:prose cpk:max-w-full cpk:break-words cpk:dark:prose-invert min-w-0 wrap-anywhere!">
                {/* Keyed by the text, as in comment-markdown.tsx. */}
                <Streamdown key={message.text} mode="static" rehypePlugins={REHYPE_PLUGINS} components={preview ? PREVIEW : READING}>
                  {message.text}
                </Streamdown>
              </div>
            ) : (
              <p className="text-[var(--muted-foreground)]">{t("sharedNoAnswer")}</p>
            )}
          </li>
        ),
      )}
    </ol>
  );
}

type Loaded = { chat: SharedChat; messages: SharedChatMessage[] };

/** One shared chat. Give it `key={id}`: it reads its copy once, so a reload shows a newer one. */
export function SharedChatView({ id }: { id: string }) {
  const t = useTranslations("chat");
  const fmt = useWorkspaceFormat();
  const [shown, setShown] = useState<Loaded | "loading" | "gone" | "failed">("loading");

  const load = useCallback(async () => {
    setShown("loading");
    try {
      setShown(await getSharedChat(id));
    } catch (err) {
      setShown(err instanceof SharedChatRequestError && err.status === 404 ? "gone" : "failed");
    }
  }, [id]);
  useEffect(() => {
    void load();
  }, [load]);

  const back = (
    <Button type="button" variant="quiet" size="xs" onClick={() => showSharedChat(null)}>
      <ArrowLeft aria-hidden="true" /> {t("sharedBack")}
    </Button>
  );

  if (shown === "loading") {
    return <div role="status" aria-label={t("loading")} className="grid h-full place-items-center"><Spinner /></div>;
  }
  if (shown === "gone" || shown === "failed") {
    return (
      <div role="region" aria-label={t(shown === "gone" ? "sharedGone" : "sharedFailed")} data-testid="shared-chat-unavailable"
        className="grid justify-items-center gap-2 px-6 pt-[18%] text-center text-body text-[var(--muted-foreground)]">
        <Lock aria-hidden="true" className="size-5" />
        <h2 className="text-title font-semibold text-[var(--foreground)]">{t(shown === "gone" ? "sharedGone" : "sharedFailed")}</h2>
        {shown === "gone" && <p>{t("sharedGoneHint")}</p>}
        {shown === "failed" && <Button type="button" variant="outline" size="sm" onClick={() => void load()}>{t("sharedRetry")}</Button>}
        {back}
      </div>
    );
  }
  const title = shown.chat.title ?? t("untitled");
  return (
    <article aria-label={title} data-testid="shared-chat" className="flex h-full flex-col">
      <header className="shrink-0 border-b border-[var(--border)] bg-surface-raised px-4 py-2.5">
        <h2 className="truncate text-title font-semibold" title={title}>{title}</h2>
        <p className="text-label text-[var(--muted-foreground)]" title={fmt.when(shown.chat.updatedAt)}>
          {t("sharedBy", { name: shown.chat.owner.name ?? t("sharedSomeone"), time: fmt.since(shown.chat.updatedAt) })}
        </p>
        <div className="-ms-1.75 mt-1">{back}</div>
      </header>
      {/* Focusable, so the keyboard can scroll it. */}
      <div tabIndex={0} className="min-h-0 flex-1 overflow-y-auto px-4 py-4 text-sm focus-visible:outline-2 focus-visible:-outline-offset-2">
        <SharedMessages messages={shown.messages} />
      </div>
    </article>
  );
}

/** The chats others share with the user, in the chat history. */
export function SharedWithMe({ onOpen }: { onOpen: () => void }) {
  const t = useTranslations("chat");
  const fmt = useWorkspaceFormat();
  const [chats, setChats] = useState<SharedChat[] | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  const load = useCallback(async (cursor?: string) => {
    try {
      const page = await listSharedChats(cursor);
      setChats((shown) => (cursor ? [...(shown ?? []), ...page.chats] : page.chats));
      setNextCursor(page.nextCursor);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-2">
      {failed && <p role="alert" className="px-1.5 pb-2 text-label">{t("loadFailed")}</p>}
      {chats === null && !failed && <p className="px-1.5 text-sm text-[var(--muted-foreground)]">{t("loading")}</p>}
      {chats?.length === 0 && <p className="px-1.5 text-sm text-[var(--muted-foreground)]">{t("sharedEmpty")}</p>}
      <ul aria-label={t("sharedWithMe")}>
        {chats?.map((chat) => (
          <li key={chat.id}>
            <button
              type="button"
              data-testid="shared-chat-item"
              onClick={() => {
                showSharedChat(chat.id);
                onOpen();
              }}
              className="block w-full cursor-pointer rounded px-1.5 py-1.5 text-start hover:bg-[var(--secondary)]"
            >
              <span className="block truncate text-sm">{chat.title ?? t("untitled")}</span>
              <span className="block truncate text-caption text-[var(--muted-foreground)]">
                {chat.owner.name ?? t("sharedSomeone")} · {fmt.since(chat.updatedAt)}
              </span>
            </button>
          </li>
        ))}
      </ul>
      {nextCursor && (
        <button type="button" onClick={() => void load(nextCursor)}
          className="cursor-pointer px-1.5 py-1 text-label text-[var(--muted-foreground)] underline hover:text-[var(--foreground)]">
          {t("older")}
        </button>
      )}
    </div>
  );
}

"use client";

import { useTranslations } from "next-intl";
import { useCallback, useContext, useEffect, useId, useState } from "react";
import { Check, Copy, Share2, TriangleAlert, User, Users, X } from "lucide-react";
import { useAgent, useCopilotChatConfiguration, UseAgentUpdate } from "@copilotkit/react-core/v2";
import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { Input } from "@/components/ui/input";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { useAssistantName } from "./assistant-name";
import { personLabel } from "./fallback-labels";
import { SharedMessages } from "./shared-chat-view";
import {
  KeepsChatsContext,
  SharedChatRequestError,
  audienceOf,
  canShareChats,
  principalLabels,
  readChatShare,
  sameAudience,
  setChatShare,
  sharedChatLink,
  sharedPrincipals,
  stopSharingChat,
  type ChatCopy,
  type ChatShare,
  type ChatSharePreview,
  type Principal,
} from "./shared-chats";
import { access, type Group, type Person } from "./sharing";
import { useWorkspace } from "./store";

export function useCanShareChats(): boolean {
  const { account, storageMode } = useWorkspace();
  const keepsChats = useContext(KeepsChatsContext);
  return canShareChats({ login: account.login, storageMode, keepsChats });
}

/** Shares the open chat, once it has an answer. */
export function ShareChatButton() {
  const t = useTranslations("chat");
  const canShare = useCanShareChats();
  const threadId = useCopilotChatConfiguration()?.threadId;
  const { agent } = useAgent({ updates: [UseAgentUpdate.OnMessagesChanged, UseAgentUpdate.OnRunStatusChanged] });
  const [open, setOpen] = useState(false);
  if (!canShare || !threadId) return null;
  const ready = !agent.isRunning && agent.messages.some((m) => m.role === "assistant");
  return (
    <>
      <IconButton
        title={t(ready ? "shareChat" : "shareNotYet")}
        aria-label={t("shareChat")}
        aria-haspopup="dialog"
        disabled={!ready}
        className="disabled:opacity-45"
        onClick={() => setOpen(true)}
      >
        <Share2 />
      </IconButton>
      {open && <ChatShareDialog chatId={threadId} onClose={() => setOpen(false)} />}
    </>
  );
}

type Directory = { people: Person[]; groups: Group[] };
const NO_ONE: Directory = { people: [], groups: [] };

/** Everyone the user can share with: the workspace's groups and its other people. */
async function readDirectory(): Promise<Directory> {
  const [{ users }, { groups }, { me }] = await Promise.all([
    access<{ users: Person[] }>("/users"),
    access<{ groups: Group[] }>("/groups"),
    access<{ me: { id: string } | null }>(""),
  ]);
  return { people: users.filter((p) => p.id !== me?.id), groups };
}

type Message = { text: string } | { key: "shareChanged" | "shareStopped" | "shareSaved" | "shareUpdated" };

/**
 * Shares a read-only copy of one of the user's chats: who gets it, and exactly
 * what they see. A copy is only made of the preview on screen: when the chat
 * or its share changed meanwhile, the server refuses and this shows the new one.
 * Nothing is given to anyone until both the share and the directory are read:
 * without the directory, groups of the same name read alike, and without the
 * share, who has it already isn't known. Stopping needs only the share.
 */
export function ChatShareDialog({ chatId, onClose }: { chatId: string; onClose: () => void }) {
  const t = useTranslations("chat");
  const ui = useTranslations("access");
  const assistantName = useAssistantName();
  const titleId = useId();
  const [share, setShare] = useState<ChatShare | null>(null);
  const [preview, setPreview] = useState<ChatSharePreview | null>(null);
  const [copy, setCopy] = useState<ChatCopy | null>(null);
  const [notSaved, setNotSaved] = useState(false);
  const [directory, setDirectory] = useState<Directory | null>(null);
  const [unread, setUnread] = useState<{ share?: string; directory?: boolean }>({});
  const [chosen, setChosen] = useState<Principal[]>([]);
  const [pick, setPick] = useState<Principal | "">("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Message | null>(null);
  const [done, setDone] = useState<Message | null>(null);
  /** The link the clipboard got. Sharing again after stopping makes another. */
  const [copied, setCopied] = useState<string | null>(null);

  const fail = useCallback((err: unknown) => setError({ text: err instanceof Error ? err.message : String(err) }), []);

  const loadShare = useCallback(() => {
    // Locks the dialog again, as the answer replaces who is chosen.
    setPreview(null);
    setUnread((u) => ({ ...u, share: undefined }));
    readChatShare(chatId).then(
      (now) => {
        setShare(now.share);
        setPreview(now.preview);
        setCopy(now.copy);
        setChosen(sharedPrincipals(now.share));
      },
      (err) => {
        if (err instanceof SharedChatRequestError && err.status === 404) setNotSaved(true);
        else setUnread((u) => ({ ...u, share: err instanceof Error ? err.message : String(err) }));
      },
    );
  }, [chatId]);
  const loadDirectory = useCallback(() => {
    setDirectory(null);
    setUnread((u) => ({ ...u, directory: undefined }));
    readDirectory().then(setDirectory, () => setUnread((u) => ({ ...u, directory: true })));
  }, []);
  useEffect(() => {
    loadShare();
    loadDirectory();
  }, [loadShare, loadDirectory]);

  const { people, groups } = directory ?? NO_ONE;
  const listed: Principal[] = [...people.map((p) => `user:${p.id}` as const), ...groups.map((g) => `group:${g.id}` as const)];
  // One the share names but the directory doesn't was made or deleted between
  // the two reads: either may be the old one, so both are read again.
  const outdated = preview !== null && directory !== null && !sharedPrincipals(share).every((p) => listed.includes(p));
  const ready = preview !== null && directory !== null && !outdated;

  // Someone picked but not added yet counts: Share with a name showing means them.
  const audience = pick ? [...chosen, pick] : chosen;
  const stale = share !== null && preview !== null && share.version !== preview.version;
  const changed = share !== null && !sameAudience(audience, sharedPrincipals(share));

  const run = async (action: () => Promise<Message>) => {
    setBusy(true);
    setError(null);
    setDone(null);
    try {
      setDone(await action());
    } catch (err) {
      if (!(err instanceof SharedChatRequestError && [400, 404, 409].includes(err.status))) return fail(err);
      // The chat or its share may have moved on: show what is there now, to look
      // at again. A 400 can be that too: someone it was shared with left, or a
      // group was deleted, which takes them off the share.
      try {
        const [now, list] = await Promise.all([readChatShare(chatId), readDirectory().catch(() => null)]);
        const moved = now.share?.id !== share?.id || now.share?.revision !== share?.revision;
        if (err.status === 400 && !moved) return fail(err);
        if (moved) {
          setChosen(sharedPrincipals(now.share));
          setPick("");
          setDirectory(list);
          setUnread({ directory: list === null });
        }
        setShare(now.share);
        setPreview(now.preview);
        setCopy(now.copy);
        setError({ key: "shareChanged" });
      } catch (again) {
        fail(again);
      }
    } finally {
      setBusy(false);
    }
  };
  /** `renew` makes a new copy, of the preview; without it people get the stored one. */
  const save = (renew: boolean) =>
    run(async () => {
      const saved = await setChatShare(chatId, {
        replaces: share,
        version: renew && preview ? preview.version : null,
        ...audienceOf(audience),
      });
      setShare(saved);
      if (renew) setCopy(preview);
      setChosen(sharedPrincipals(saved));
      setPick("");
      return { key: share && renew ? "shareUpdated" : "shareSaved" };
    });
  const stop = () =>
    run(async () => {
      await stopSharingChat(chatId);
      setShare(null);
      setCopy(null);
      setChosen([]);
      setPick("");
      return { key: "shareStopped" };
    });

  const names = principalLabels(people, groups, {
    person: (p) => personLabel(ui, p),
    group: (path) => ui("groupChoice", { name: path }),
  });
  const nameOf = (principal: Principal) =>
    names.get(principal) ?? ui(principal.startsWith("group:") ? "unknownGroup" : "unknownUser");
  const choices = listed.filter((p) => !chosen.includes(p));
  const add = () => {
    if (!pick) return;
    setChosen(audience);
    setPick("");
  };
  const link = share && sharedChatLink(share.id);
  const say = (message: Message) => ("text" in message ? message.text : t(message.key));

  return (
    <ModalDialog aria-labelledby={titleId} data-testid="chat-share-dialog" dismissible={!busy} onClose={onClose}
      className="mt-[6vh] w-[calc(100%-2rem)] max-w-xl">
      <div className="grid max-h-[88vh] gap-3 overflow-y-auto p-4 text-body">
        <header className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <h2 id={titleId} className="text-title font-semibold">{t("shareChat")}</h2>
            <p className="text-[var(--muted-foreground)]">{t("shareHint")}</p>
          </div>
          <IconButton aria-label={ui("close")} disabled={busy} onClick={onClose}><X /></IconButton>
        </header>

        {notSaved ? <p>{t("shareNotSaved")}</p> : (
          <>
            {(unread.share !== undefined || unread.directory || (outdated && !busy)) ? (
              <div role="alert" className="flex items-center gap-2">
                <TriangleAlert aria-hidden="true" className="size-4 shrink-0 text-[var(--destructive)]" />
                <p className="min-w-0 flex-1">{unread.share ?? t("shareNoDirectory")}</p>
                <Button type="button" variant="outline" size="sm"
                  onClick={() => {
                    if (unread.share !== undefined || outdated) loadShare();
                    if (unread.directory || outdated) loadDirectory();
                  }}>
                  {t("sharedRetry")}
                </Button>
              </div>
            ) : !ready && <p role="status" className="text-[var(--muted-foreground)]">{t("loading")}</p>}
            {ready && chosen.length > 0 && (
              <ul aria-label={ui("peopleWithAccess")} className="divide-y divide-[var(--border)]">
                {chosen.map((principal) => {
                  const Icon = principal.startsWith("group:") ? Users : User;
                  const name = nameOf(principal);
                  return (
                    <li key={principal} className="flex items-center gap-2 py-1">
                      <Icon aria-hidden="true" className="size-4 shrink-0 text-[var(--muted-foreground)]" />
                      <span className="min-w-0 flex-1 wrap-anywhere">{name}</span>
                      <IconButton aria-label={ui("removeValue", { value: name })} disabled={busy}
                        onClick={() => setChosen(chosen.filter((p) => p !== principal))}>
                        <X />
                      </IconButton>
                    </li>
                  );
                })}
              </ul>
            )}
            <form
              className="flex items-center gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                add();
              }}
            >
              <select aria-label={ui("personOrGroup")} value={pick} disabled={busy || !ready} title={pick ? nameOf(pick) : undefined}
                onChange={(e) => setPick(e.target.value as Principal | "")}
                className="h-8 min-w-0 flex-1 rounded border border-[var(--border)] bg-[var(--background)] px-2 text-sm disabled:opacity-50">
                <option value="">{ui("addAPersonOrGroup")}</option>
                {choices.map((p) => <option key={p} value={p}>{nameOf(p)}</option>)}
              </select>
              <Button type="submit" variant="outline" size="sm" disabled={!pick || busy || !ready}>{t("shareAdd")}</Button>
            </form>
            {link && (
              <div className="flex items-center gap-2">
                {/* Shown as text too: copying needs https, which a server on a local network may not have. */}
                <Input readOnly aria-label={t("shareLink")} value={link} onFocus={(e) => e.target.select()} className="h-8 min-w-0 flex-1" />
                <Button type="button" variant="outline" size="sm"
                  onClick={() => {
                    navigator.clipboard?.writeText(link).then(() => setCopied(link), () => {});
                  }}>
                  {copied === link ? <Check aria-hidden="true" className="size-3.5" /> : <Copy aria-hidden="true" className="size-3.5" />}
                  {t(copied === link ? "shareCopied" : "shareCopy")}
                </Button>
              </div>
            )}

            <p className="flex items-start gap-2 rounded-md bg-surface-raised px-3 py-2">
              <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-amber-500" />
              {t("shareWarning", { assistantName })}
            </p>
            {stale && copy && <CopyPreview label={t("shareSeen")} copy={copy} testId="chat-share-copy" />}
            {stale && (
              <div className="flex items-center gap-2 rounded-md border border-[var(--border)] px-3 py-2" data-testid="chat-share-stale">
                <p className="min-w-0 flex-1">{t("shareStale")}</p>
                <Button type="button" variant="outline" size="sm" disabled={busy || !ready || !audience.length || !preview.messages.length}
                  onClick={() => void save(true)}>
                  {t("shareUpdate")}
                </Button>
              </div>
            )}
            <CopyPreview label={t(stale ? "shareUpdatePreview" : share ? "shareSeen" : "sharePreview")} copy={preview}
              failed={unread.share !== undefined} testId="chat-share-preview" />
          </>
        )}

        {error && (
          <p role="alert" className="flex items-start gap-2">
            <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-[var(--destructive)]" /> {say(error)}
          </p>
        )}
        <footer className="flex flex-wrap items-center justify-end gap-2">
          <p role="status" className="min-w-0 flex-1 text-[var(--muted-foreground)]">
            {done ? say(done) : share && !audience.length ? t("shareNobody") : ""}
          </p>
          {share && (
            <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void stop()}>{t("shareStop")}</Button>
          )}
          {!notSaved && (
            <Button type="button" size="sm" onClick={() => void save(!share)}
              disabled={busy || !ready || !audience.length || (share ? !changed : !preview.messages.length)}>
              {t(share ? "shareSave" : "share")}
            </Button>
          )}
        </footer>
      </div>
    </ModalDialog>
  );
}

/** A copy as the people it is for see it; null while it loads. */
function CopyPreview({ label, copy, failed = false, testId }: { label: string; copy: ChatCopy | null; failed?: boolean; testId: string }) {
  const t = useTranslations("chat");
  return (
    <section aria-label={label} className="min-w-0">
      <h3 className="mb-1 text-label font-medium text-[var(--muted-foreground)]">{label}</h3>
      <div tabIndex={0} data-testid={testId}
        className="max-h-[36vh] min-h-24 overflow-y-auto rounded-md border border-[var(--border)] p-3 text-sm focus-visible:outline-2 focus-visible:-outline-offset-2">
        {!copy ? !failed && <p className="text-[var(--muted-foreground)]">{t("loading")}</p> : (
          <>
            <p className="mb-3 font-semibold wrap-anywhere">{copy.title ?? t("untitled")}</p>
            {copy.messages.length ? <SharedMessages messages={copy.messages} preview /> : <p>{t("shareNothing")}</p>}
          </>
        )}
      </div>
    </section>
  );
}

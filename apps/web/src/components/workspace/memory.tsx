"use client";

import { useWorkspaceFormat } from "@/i18n/use-workspace-format";
import { useLocale, useTranslations } from "next-intl";
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { Archive, Bot, Brain, Check, Download, EyeOff, History, Inbox, Plus, RotateCcw, Trash2, Undo2, X } from "lucide-react";
import { useAgent, useCopilotChatConfiguration } from "@copilotkit/react-core/v2";
import { buttonVariants } from "@/components/ui/button";
import { PopoverMenu, PopoverMenuItem, closePopoverMenu } from "@/components/ui/popover-menu";
import { assistantPossessive } from "@/lib/assistant-name";
import { cn } from "@/lib/utils";
import { useAssistantName } from "./assistant-name";
import { ImportMemory, InstalledPacks, PACKS, PackBrowser } from "./memory-packs";
import { SharedNoteEditor, SharedSection, ShareCopy } from "./shared-memory";
import { useWorkspace } from "./store";
import { MEMORY_TAB } from "./types";
import { useWorkbench } from "./workbench";
import { workspaceUrl } from "@/lib/workspace-request";
import { apiFetch } from "./server-files";
import type { components } from "@knowledge-chatroom/contracts/generated/storage-api";

/** The API's shapes, generated from packages/contracts/openapi/storage.yaml. */
type Schema = components["schemas"];

/**
 * Personalized memory: notes Claude keeps about you across chats,
 * that only you can see.
 * - the Memory view of the side panel lists your notes, sets memory on, ask
 *   first or off for you, and exports them; it also holds the inbox (changes
 *   Claude proposed, to accept or reject) and Claude's recent changes, with
 *   Undo; a note opens in the middle pane to edit, with its versions;
 * - under the chat input, a line says which notes Claude read or changed in
 *   the current turn (the agent sends a "memory" event for each), with Undo
 *   for its changes, and makes the chat incognito: no memory read or saved.
 * The API server keeps the notes (/api/memory); it needs MEMORY=on and
 * server storage, and without them memory doesn't show at all.
 */

export type MemoryType = Schema["MemoryType"];

export type MemorySummary = Schema["MemorySummary"];

export type MemoryNote = Schema["MemoryNote"];

export type MemoryVersion = Schema["MemoryVersion"];

/** A change Claude proposed, waiting for you. */
export type InboxItem = Schema["InboxItem"];

/** One of Claude's changes, in the activity list. */
export type MemoryActivity = Schema["MemoryActivity"];

/** A note Claude read, changed or proposed a change to in this turn (the agent's "memory" event). */
export type MemoryEvent = Schema["MemoryEvent"] & {
  /** Set here, not by the API, once the user undid it. */
  undone?: boolean;
};

export type SharedScope = Schema["SharedScope"];
export type SharedMode = Schema["SharedMode"];

/** Where a shared note lives. */
export type SharedPlace = Schema["SharedPlace"];

/** A note shared with you: by your workspace, a knowledge node or a group. */
export type SharedSummary = Schema["SharedSummary"];

export type SharedNote = Schema["SharedNote"];

export type SharedVersion = Schema["SharedVersion"];

/** A change to shared memory waiting for its editors. */
export type SharedProposal = Schema["SharedProposal"];

/** A place you can share a copy of a note to. */
export type SharedTarget = Schema["SharedTargetPlace"];

/** A memory pack installed in a place you read (step 4). */
export type PackInstall = Schema["PackInstall"];

/** In the editor, a shared note is `shared:<id>`. */
export const sharedSelection = (id: string) => `shared:${id}`;

export interface MemoryInput {
  description: string;
  type: MemoryType;
  body: string;
}

export const TYPES: { type: MemoryType; label: string }[] = [
  { type: "preference", label: "Preference" },
  { type: "profile", label: "Profile" },
  { type: "project", label: "Project" },
  { type: "feedback", label: "Feedback" },
  { type: "reference", label: "Reference" },
];


/** In the editor, a note not saved yet. */
export const NEW_NOTE = "";

interface Turn {
  running: boolean;
  events: MemoryEvent[];
}

export type MemoryMode = Schema["MemoryMode"];

interface Memory {
  status: "loading" | "ready" | "unavailable";
  /** For you, in all chats: on (Claude changes notes, with Undo), ask (changes wait in the inbox) or off. */
  mode: MemoryMode;
  /** This chat is incognito: Claude neither reads nor saves memory in it. */
  incognito: boolean;
  /** The outside embedding API's host that searching notes sends their text to; null when it stays on the server. */
  searchSentTo: string | null;
  notes: MemorySummary[];
  /** Changes Claude proposed, waiting for you. */
  inbox: InboxItem[];
  accept: (id: string) => Promise<void>;
  reject: (id: string) => Promise<void>;
  /** Claude's recent changes; loads them. */
  activity: () => Promise<MemoryActivity[]>;
  /** Undoes one of Claude's changes, by its id. */
  undoChange: (id: string) => Promise<void>;
  /** The note open in the editor; NEW_NOTE for a new one; null for none. */
  selected: string | null;
  /** Opens a note (or a new one) in the middle pane. */
  openNote: (name: string) => void;
  reload: () => Promise<void>;
  setMode: (mode: MemoryMode) => Promise<void>;
  setIncognito: (incognito: boolean) => Promise<void>;
  detail: (name: string) => Promise<{ note: MemoryNote; versions: MemoryVersion[] }>;
  save: (name: string, input: MemoryInput, create?: boolean) => Promise<MemoryNote>;
  remove: (name: string) => Promise<void>;
  archive: (name: string, archived: boolean) => Promise<void>;
  restore: (name: string, version: number) => Promise<void>;
  /** Undoes one of Claude's changes in this turn. */
  undo: (event: MemoryEvent) => Promise<void>;
  turn: Turn;
  /** Shared memory (step 3): notes you read, proposals, where you can share. */
  shared: SharedSummary[];
  sharedProposals: SharedProposal[];
  targets: SharedTarget[];
  sharedDetail: (id: string) => Promise<{ note: SharedNote; versions: SharedVersion[] }>;
  /** Shares a copy; a proposal when you can't edit the place. */
  shareCopy: (
    target: Pick<SharedPlace, "scope" | "nodeId" | "groupId">,
    name: string,
    input: MemoryInput,
  ) => Promise<{ note: SharedNote | null; proposal: SharedProposal | null }>;
  updateShared: (id: string, input: MemoryInput, version: number) => Promise<SharedNote>;
  removeShared: (id: string) => Promise<void>;
  /** null clears yours, back to everyone's; `everyone` sets theirs (editors). */
  setSharedMode: (id: string, mode: SharedMode | null, everyone: boolean) => Promise<void>;
  decideShared: (id: string, decision: "accept" | "reject" | "withdraw") => Promise<void>;
  /** Memory packs installed in places you read (step 4). */
  installs: PackInstall[];
}

const MemoryContext = createContext<Memory | null>(null);

export function useMemory(): Memory {
  const memory = useContext(MemoryContext);
  if (!memory) throw new Error("useMemory needs a MemoryProvider");
  return memory;
}

/** The answer's JSON, or an Error with the server's message. */
export async function call<T>(url: string, init?: RequestInit): Promise<T> {
  // apiFetch: a session that ended sends the browser to sign in.
  const res = await apiFetch(url, { cache: "no-store", ...init });
  const body = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new Error(body.error ?? `Request failed (${res.status})`);
  return body as T;
}

export const json = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

const noteUrl = (name: string, action = "") =>
  `/api/memory/notes/${encodeURIComponent(name)}${action ? `/${action}` : ""}`;

export function MemoryProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<Memory["status"]>("loading");
  const [mode, setModeState] = useState<Memory["mode"]>("on");
  const [incognito, setIncognitoState] = useState(false);
  const [searchSentTo, setSearchSentTo] = useState<string | null>(null);
  const [notes, setNotes] = useState<MemorySummary[]>([]);
  const [inbox, setInbox] = useState<InboxItem[]>([]);
  const [shared, setShared] = useState<SharedSummary[]>([]);
  const [sharedProposals, setSharedProposals] = useState<SharedProposal[]>([]);
  const [targets, setTargets] = useState<SharedTarget[]>([]);
  const [installs, setInstalls] = useState<PackInstall[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const threadId = useCopilotChatConfiguration()?.threadId;
  const { editor } = useWorkbench();
  // The knowledge node you're in: you can share a copy there.
  const nodeId = useWorkspace().node;

  const reload = useCallback(async () => {
    try {
      const query = new URLSearchParams();
      if (threadId) query.set("thread", threadId);
      if (nodeId) query.set("node", nodeId);
      const data = await call<Schema["MemoryOverview"]>(`/api/memory${query.size ? `?${query}` : ""}`);
      setModeState(data.mode);
      setIncognitoState(data.incognito);
      setSearchSentTo(data.searchSentTo ?? null);
      setNotes(data.notes);
      setInbox(data.inbox);
      setShared(data.shared);
      setSharedProposals(data.sharedProposals);
      setTargets(data.targets);
      setInstalls(data.installs);
      setStatus("ready");
    } catch {
      setStatus("unavailable");
    }
  }, [threadId, nodeId]);

  useEffect(() => void reload(), [reload]);

  const openNote = useCallback(
    (name: string) => {
      setSelected(name);
      editor.open(MEMORY_TAB);
    },
    [editor],
  );

  // Privacy switches show as set only once the server has them, so the UI
  // never claims memory is off while a run could still use it.
  const setMode = useCallback(
    async (next: Memory["mode"]) => {
      try {
        const saved = await call<{ mode: Memory["mode"] }>(`/api/memory/settings`, json("PUT", { mode: next }));
        setModeState(saved.mode);
      } catch {
        await reload();
      }
    },
    [reload],
  );

  const setIncognito = useCallback(
    async (next: boolean) => {
      if (!threadId) return;
      try {
        const saved = await call<{ incognito: boolean }>(`/api/memory/settings`, json("PUT", { thread: threadId, incognito: next }));
        setIncognitoState(saved.incognito);
      } catch {
        await reload();
      }
    },
    [reload, threadId],
  );

  const detail = useCallback(
    (name: string) => call<{ note: MemoryNote; versions: MemoryVersion[] }>(noteUrl(name)),
    [],
  );

  const save = useCallback(
    async (name: string, input: MemoryInput, create = false) => {
      const { note } = await call<{ note: MemoryNote }>(`${noteUrl(name)}${create ? "?create=1" : ""}`, json("PUT", input));
      await reload();
      return note;
    },
    [reload],
  );

  const remove = useCallback(
    async (name: string) => {
      await call(noteUrl(name), { method: "DELETE" });
      setSelected((s) => (s === name ? null : s));
      await reload();
    },
    [reload],
  );

  const archive = useCallback(
    async (name: string, archived: boolean) => {
      await call(noteUrl(name, "archive"), json("POST", { archived }));
      await reload();
    },
    [reload],
  );

  const restore = useCallback(
    async (name: string, version: number) => {
      await call(noteUrl(name, "restore"), json("POST", { version }));
      await reload();
    },
    [reload],
  );

  const decide = useCallback(
    async (id: string, action: "accept" | "reject") => {
      try {
        await call(`/api/memory/inbox/${encodeURIComponent(id)}/${action}`, { method: "POST" });
      } finally {
        await reload();
      }
    },
    [reload],
  );
  const accept = useCallback((id: string) => decide(id, "accept"), [decide]);
  const reject = useCallback((id: string) => decide(id, "reject"), [decide]);

  const activity = useCallback(
    async () => (await call<{ activity: MemoryActivity[] }>("/api/memory/activity")).activity,
    [],
  );

  const undoChange = useCallback(
    async (id: string) => {
      try {
        await call(`/api/memory/events/${encodeURIComponent(id)}/undo`, { method: "POST" });
      } finally {
        await reload();
      }
    },
    [reload],
  );

  // What the current turn read and changed, from the agent's "memory" events.
  const { agent } = useAgent();
  const [turn, setTurn] = useState<Turn>({ running: false, events: [] });
  useEffect(() => setTurn({ running: false, events: [] }), [threadId]);
  useEffect(() => {
    const sub = agent.subscribe({
      onRunStartedEvent: () => setTurn({ running: true, events: [] }),
      onCustomEvent: ({ event }) => {
        if (event.name !== "memory") return;
        const change = event.value as MemoryEvent;
        setTurn((t) => ({ ...t, events: [...t.events, change] }));
        if (change.kind !== "read") void reload();
      },
      onRunFinalized: () => setTurn((t) => ({ ...t, running: false })),
    });
    return () => sub.unsubscribe();
  }, [agent, reload]);

  const undo = useCallback(
    async (event: MemoryEvent) => {
      await call(`/api/memory/events/${encodeURIComponent(event.id)}/undo`, { method: "POST" });
      setTurn((t) => ({ ...t, events: t.events.map((e) => (e.id === event.id ? { ...e, undone: true } : e)) }));
      await reload();
    },
    [reload],
  );

  const sharedUrl = (id: string, action = "") => `/api/memory/shared/${encodeURIComponent(id)}${action ? `/${action}` : ""}`;
  const sharedDetail = useCallback(
    (id: string) => call<{ note: SharedNote; versions: SharedVersion[] }>(sharedUrl(id)),
    [],
  );
  const shareCopy = useCallback(
    async (target: Pick<SharedPlace, "scope" | "nodeId" | "groupId">, name: string, input: MemoryInput) => {
      const made = await call<{ note: SharedNote | null; proposal: SharedProposal | null }>(
        "/api/memory/shared",
        json("POST", { ...target, name, ...input }),
      );
      await reload();
      return made;
    },
    [reload],
  );
  const updateShared = useCallback(
    async (id: string, input: MemoryInput, version: number) => {
      const { note } = await call<{ note: SharedNote }>(sharedUrl(id), json("PUT", { ...input, version }));
      await reload();
      return note;
    },
    [reload],
  );
  const removeShared = useCallback(
    async (id: string) => {
      await call(sharedUrl(id), { method: "DELETE" });
      setSelected((s) => (s === sharedSelection(id) ? null : s));
      await reload();
    },
    [reload],
  );
  const setSharedMode = useCallback(
    async (id: string, next: SharedMode | null, everyone: boolean) => {
      try {
        await call(sharedUrl(id, "mode"), json("PUT", { mode: next, everyone }));
      } finally {
        await reload();
      }
    },
    [reload],
  );
  const decideShared = useCallback(
    async (id: string, decision: "accept" | "reject" | "withdraw") => {
      try {
        await call(`/api/memory/shared/proposals/${encodeURIComponent(id)}/${decision}`, { method: "POST" });
      } finally {
        await reload();
      }
    },
    [reload],
  );

  const value = useMemo(
    () => ({
      status, mode, incognito, searchSentTo, notes, inbox, accept, reject, activity, undoChange, selected, openNote, reload,
      setMode, setIncognito, detail, save, remove, archive, restore, undo, turn,
      shared, sharedProposals, targets, sharedDetail, shareCopy, updateShared, removeShared, setSharedMode, decideShared,
      installs,
    }),
    [
      status, mode, incognito, searchSentTo, notes, inbox, accept, reject, activity, undoChange, selected, openNote, reload,
      setMode, setIncognito, detail, save, remove, archive, restore, undo, turn,
      shared, sharedProposals, targets, sharedDetail, shareCopy, updateShared, removeShared, setSharedMode, decideShared,
      installs,
    ],
  );
  return <MemoryContext.Provider value={value}>{children}</MemoryContext.Provider>;
}



const STALE_DAYS = 60;
const isStale = (note: MemorySummary) =>
  !note.archived && Date.now() - Date.parse(note.lastUsedAt ?? note.updatedAt) > STALE_DAYS * 86_400_000;


function InboxRow({ item }: { item: InboxItem }) {
  const ui = useTranslations("notes");
  const { accept, reject } = useMemory();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const act = (fn: (id: string) => Promise<void>) => {
    setBusy(true);
    setError(null);
    fn(item.id)
      .catch((err: Error) => setError(err.message))
      .finally(() => setBusy(false));
  };
  return (
    <div data-testid="memory-inbox-item" data-memory={item.name} className="border-b border-[var(--border)] px-3 py-2 last:border-b-0">
      <div className="flex items-center gap-1.5">
        <span className="rounded bg-violet-100 px-1.5 text-[10px] uppercase tracking-wide text-violet-900 dark:bg-violet-950 dark:text-violet-200">
          {ui(`op_${item.op}`)}
        </span>
        <span className="min-w-0 flex-1 truncate font-medium">{item.name}</span>
        <button
          type="button"
          disabled={busy}
          title={ui("accept")}
          aria-label={ui("acceptNamedNote", { name: item.name })}
          onClick={() => act(accept)}
          className="flex size-6 items-center justify-center rounded text-green-700 hover:bg-[var(--secondary)] cursor-pointer"
        >
          <Check className="size-4" />
        </button>
        <button
          type="button"
          disabled={busy}
          title={ui("reject")}
          aria-label={ui("rejectNamedNote", { name: item.name })}
          onClick={() => act(reject)}
          className="flex size-6 items-center justify-center rounded text-red-600 hover:bg-[var(--secondary)] cursor-pointer"
        >
          <X className="size-4" />
        </button>
      </div>
      {item.description && <p className="mt-0.5 text-xs">{item.description}</p>}
      <p className="mt-0.5 text-xs text-[var(--muted-foreground)]">
        {item.reason ?? (item.source === "learn" ? ui("fromAPastChat") : item.source === "import" ? ui("imported") : ui("fromAChat"))}
      </p>
      {item.body && (
        <details className="mt-1 text-xs">
          <summary className="cursor-pointer text-[var(--muted-foreground)]">{ui("note")}</summary>
          <pre className="mt-1 whitespace-pre-wrap rounded bg-[var(--secondary)] p-1.5">{item.body}</pre>
        </details>
      )}
      {error && <p role="alert" className="mt-1 text-xs text-red-600">{error}</p>}
    </div>
  );
}

// The activity list holds changes; the API's type also allows the two kinds a chat shows.

/** Claude's recent changes, with Undo while each is the note's latest. */
function ActivityList() {
  const fmt = useWorkspaceFormat();
  const ui = useTranslations("notes");
  const { activity, undoChange, notes } = useMemory();
  const assistantName = useAssistantName();
  const [items, setItems] = useState<MemoryActivity[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Reloads when the notes change (the assistant saved, you undid).
  const stamp = notes.map((n) => `${n.name}:${n.version}:${n.archived}`).join("|");
  useEffect(() => {
    let live = true;
    activity()
      .then((list) => live && setItems(list))
      .catch(() => live && setItems([]));
    return () => {
      live = false;
    };
  }, [activity, stamp]);
  if (!items) return <p className="px-3 py-1 text-xs text-[var(--muted-foreground)]">{ui("loading")}</p>;
  if (!items.length) return <p className="px-3 py-1 text-xs text-[var(--muted-foreground)]">{ui("noChangesBy")} {assistantName} {ui("yet")}</p>;
  return (
    <div data-testid="memory-activity">
      {error && <p role="alert" className="px-3 text-xs text-red-600">{error}</p>}
      {items.map((item) => (
        <div key={item.id} data-testid="memory-activity-item" className="flex items-center gap-1.5 px-3 py-1 text-xs">
          <span className={cn("min-w-0 flex-1 truncate", item.undone && "line-through opacity-60")}>
            <span className="font-medium">{item.name}</span> {ui(`activity_${item.kind}`)} {ui(`source_${item.source}`)} ·{" "}
            {fmt.when(item.at)}
          </span>
          {item.undoable && (
            <button
              type="button"
              title={ui("undoThisChange")}
              aria-label={ui("undo", { name: item.name })}
              onClick={() => {
                setError(null);
                undoChange(item.id).catch((err: Error) => setError(err.message));
              }}
              className="rounded p-0.5 hover:bg-[var(--secondary)] cursor-pointer"
            >
              <Undo2 className="size-3" />
            </button>
          )}
        </div>
      ))}
    </div>
  );
}

function NoteRow({ note }: { note: MemorySummary }) {
  const ui = useTranslations("notes");
  const { selected, openNote } = useMemory();
  const assistantName = useAssistantName();
  return (
    <button
      type="button"
      data-testid="memory-row"
      data-memory={note.name}
      aria-current={selected === note.name}
      onClick={() => openNote(note.name)}
      className={cn(
        "flex w-full flex-col gap-0.5 border-b border-[var(--border)] px-3 py-2 text-left last:border-b-0 hover:bg-[var(--secondary)] cursor-pointer",
        selected === note.name && "bg-[var(--secondary)]",
      )}
    >
      <span className="flex items-center gap-1.5">
        <Brain className="size-3.5 shrink-0 text-violet-500" />
        <span className="min-w-0 flex-1 truncate font-medium">{note.name}</span>
        {isStale(note) && (
          <span title={ui("staleNoteHint")} className="text-[10px] text-amber-600">
            {ui("stale")}
          </span>
        )}
        {note.updatedBy === "agent" && (
          <span title={ui("changedItLast", { assistantName })}>
            <Bot className="size-3.5 text-[var(--muted-foreground)]" />
          </span>
        )}
        <span className="shrink-0 rounded bg-[var(--secondary)] px-1.5 text-[10px] uppercase tracking-wide text-[var(--muted-foreground)]">
          {ui(note.type)}
        </span>
      </span>
      <span className="line-clamp-2 text-xs text-[var(--muted-foreground)]">{note.description}</span>
    </button>
  );
}

/** The Memory view of the side panel. */
export function MemoryPanel() {
  const locale = useLocale();
  const ui = useTranslations("notes");
  const { status, mode, searchSentTo, notes, inbox, setMode, openNote, reload } = useMemory();
  const assistantName = useAssistantName();
  const [showArchived, setShowArchived] = useState(false);
  const [showActivity, setShowActivity] = useState(false);
  // The assistant also learns from past chats in the background: catch up when the
  // panel opens and when you come back to the tab.
  useEffect(() => {
    void reload();
    const onVisible = () => document.visibilityState === "visible" && void reload();
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [reload]);
  if (status === "loading") return <p className="px-3 py-2 text-[var(--muted-foreground)]">{ui("loadingMemory")}</p>;
  if (status === "unavailable") {
    return <p className="px-3 py-2 text-[var(--muted-foreground)]">{ui("memoryIsnTAvailableOnThis")}</p>;
  }
  const active = notes.filter((n) => !n.archived);
  const archived = notes.filter((n) => n.archived);
  return (
    <div data-testid="memory-panel" className="flex flex-col">
      <div className="flex items-center gap-2 px-3 pb-2">
        <label className="flex flex-1 items-center gap-2 text-xs">
          {ui("memory")}
          <select
            data-testid="memory-mode"
            value={mode}
            onChange={(e) => void setMode(e.target.value as MemoryMode)}
            className="rounded border border-[var(--border)] bg-[var(--background)] px-1 py-0.5 text-xs"
          >
            <option value="on">{ui("on")}</option>
            <option value="ask">{ui("askFirst")}</option>
            <option value="off">{ui("off")}</option>
          </select>
        </label>
        <button
          type="button"
          title={ui("newMemory")}
          aria-label={ui("newMemory")}
          onClick={() => openNote(NEW_NOTE)}
          className="flex size-7 items-center justify-center rounded text-[var(--muted-foreground)] hover:bg-[var(--secondary)] hover:text-[var(--foreground)] cursor-pointer"
        >
          <Plus className="size-4" />
        </button>
        <a
          href={workspaceUrl("/api/memory/export")}
          download="memory.zip"
          title={ui("exportAsZip")}
          aria-label={ui("exportMemory")}
          className="flex size-7 items-center justify-center rounded text-[var(--muted-foreground)] hover:bg-[var(--secondary)] hover:text-[var(--foreground)]"
        >
          <Download className="size-4" />
        </a>
      </div>
      <p className="px-3 pb-2 text-xs text-[var(--muted-foreground)]">
        {mode === "off"
          ? ui("memoryIsOffDoesnTRead", { assistantName })
          : ui("notesKeepsAboutYouAcrossChats", { assistantName, value: mode === "ask" ? ui("reviewReminder", { who: locale === "en" ? assistantPossessive(assistantName) : assistantName }) : "" })}
      </p>
      {searchSentTo && mode !== "off" && (
        <p data-testid="memory-search-sent" className="px-3 pb-2 text-xs text-[var(--muted-foreground)]">
          {ui("when")} {assistantName} {ui("searchesYourNotesByMeaningTheir")} {searchSentTo}{ui("theEmbeddingServiceThisDeploymentUses")}
        </p>
      )}
      {inbox.length > 0 && (
        <section aria-label={ui("forReview")} className="mb-2 border-y border-[var(--border)] bg-[var(--secondary)]/40">
          <h3 className="flex items-center gap-1.5 px-3 pt-2 text-xs font-semibold">
            <Inbox className="size-3.5 text-violet-500" /> {ui("reviewCount", { count: inbox.length })}
          </h3>
          {inbox.map((item) => (
            <InboxRow key={item.id} item={item} />
          ))}
        </section>
      )}
      {active.length === 0 && (
        <p className="px-3 py-2 text-[var(--muted-foreground)]">
          {ui("noMemoriesYetTell")} {assistantName} {ui("rememberThatOrAddOneWith")}
        </p>
      )}
      {active.map((note) => (
        <NoteRow key={note.name} note={note} />
      ))}
      {archived.length > 0 && (
        <>
          <button
            type="button"
            aria-expanded={showArchived}
            onClick={() => setShowArchived((s) => !s)}
            className="mt-2 flex items-center gap-1.5 px-3 py-1.5 text-xs text-[var(--muted-foreground)] hover:text-[var(--foreground)] cursor-pointer"
          >
            <Archive className="size-3.5" /> {ui("archived", { count: archived.length })}
          </button>
          {showArchived && archived.map((note) => <NoteRow key={note.name} note={note} />)}
        </>
      )}
      <ImportMemory />
      <SharedSection />
      <InstalledPacks />
      <button
        type="button"
        aria-expanded={showActivity}
        onClick={() => setShowActivity((s) => !s)}
        className="mt-2 flex items-center gap-1.5 px-3 py-1.5 text-xs text-[var(--muted-foreground)] hover:text-[var(--foreground)] cursor-pointer"
      >
        <History className="size-3.5" /> {ui("recentChangesBy")} {assistantName}
      </button>
      {showActivity && <ActivityList />}
    </div>
  );
}

export const field =
  "w-full rounded border border-[var(--border)] bg-[var(--background)] px-2 py-1 text-sm focus:outline-none focus:ring-2 focus:ring-[var(--ring)]";

/** The middle pane's Memory tab: one note to read and edit, with its versions. */
export function MemoryEditor() {
  const ui = useTranslations("notes");
  const { selected, status } = useMemory();
  if (status !== "ready" || selected === null) {
    return (
      <div className="flex h-full items-center justify-center p-8 text-sm text-[var(--muted-foreground)]">
        {ui("pickAMemoryInTheMemory")}
      </div>
    );
  }
  if (selected === PACKS) return <PackBrowser />;
  if (selected.startsWith("shared:")) return <SharedNoteEditor key={selected} id={selected.slice("shared:".length)} />;
  return <NoteEditor key={selected} name={selected} />;
}

function NoteEditor({ name }: { name: string }) {
  const fmt = useWorkspaceFormat();
  const locale = useLocale();
  const ui = useTranslations("notes");
  const { detail, save, remove, archive, restore, openNote, notes } = useMemory();
  const assistantName = useAssistantName();
  const creating = name === NEW_NOTE;
  const [note, setNote] = useState<MemoryNote | null>(null);
  const [versions, setVersions] = useState<MemoryVersion[]>([]);
  const [draft, setDraft] = useState<MemoryInput & { name: string }>({ name: "", description: "", type: "preference", body: "" });
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [viewing, setViewing] = useState<number | null>(null);
  // Reloads when Claude (or another tab) changes the note.
  const listed = notes.find((n) => n.name === name);
  const stamp = listed ? `${listed.version}:${listed.archived}` : "";

  useEffect(() => {
    if (creating) return;
    let live = true;
    detail(name)
      .then((d) => {
        if (!live) return;
        setNote(d.note);
        setVersions(d.versions);
        setDraft({ name: d.note.name, description: d.note.description, type: d.note.type, body: d.note.body });
        setError(null);
      })
      .catch((err: Error) => live && setError(err.message));
    return () => {
      live = false;
    };
  }, [creating, detail, name, stamp]);

  const changed =
    creating || !note || draft.description !== note.description || draft.type !== note.type || draft.body !== note.body;

  const run = async (fn: () => Promise<unknown>) => {
    setSaving(true);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const onSave = () =>
    run(async () => {
      const target = creating ? draft.name.trim() : name;
      const saved = await save(target, { description: draft.description, type: draft.type, body: draft.body }, creating);
      if (creating) openNote(saved.name);
    });

  if (!creating && !note) {
    return <div className="p-6 text-sm text-[var(--muted-foreground)]">{error ?? ui("loading")}</div>;
  }
  const shown = viewing === null ? null : versions.find((v) => v.version === viewing);

  return (
    <div data-testid="memory-editor" className="mx-auto flex max-w-3xl flex-col gap-3 p-6">
      <div className="flex items-center gap-2">
        <Brain className="size-5 text-violet-500" />
        {creating ? (
          <input
            aria-label={ui("name")}
            placeholder={ui("nameEGWritingStyle")}
            value={draft.name}
            onChange={(e) => setDraft({ ...draft, name: e.target.value })}
            className={cn(field, "max-w-xs font-medium")}
          />
        ) : (
          <h2 className="text-lg font-semibold">{name}</h2>
        )}
        {note?.archived && (
          <span className="rounded bg-[var(--secondary)] px-1.5 text-xs text-[var(--muted-foreground)]">{ui("archivedTab")}</span>
        )}
      </div>
      {note && (
        <p className="text-xs text-[var(--muted-foreground)]">
          {ui("version")} {note.version} · {note.updatedBy === "agent" ? assistantName : ui("you")} · {fmt.when(note.updatedAt)}
          {note.lastUsedAt && ui("lastReadIt", { assistantName, value: fmt.when(note.lastUsedAt) })}
        </p>
      )}
      <label className="flex flex-col gap-1 text-xs font-medium">
        {ui("indexDescription", { who: locale === "en" ? assistantPossessive(assistantName) : assistantName })}
        <input
          aria-label={ui("description")}
          value={draft.description}
          onChange={(e) => setDraft({ ...draft, description: e.target.value })}
          className={field}
        />
      </label>
      <label className="flex flex-col gap-1 text-xs font-medium">
        {ui("type")}
        <select
          aria-label={ui("type")}
          value={draft.type}
          onChange={(e) => setDraft({ ...draft, type: e.target.value as MemoryType })}
          className={cn(field, "max-w-xs")}
        >
          {TYPES.map((t) => (
            <option key={t.type} value={t.type}>
              {ui(t.type)}: {ui(`${t.type}Hint`, { assistantName })}
            </option>
          ))}
        </select>
      </label>
      <label className="flex flex-col gap-1 text-xs font-medium">
        {ui("note")}
        <textarea
          aria-label={ui("note")}
          value={draft.body}
          rows={10}
          onChange={(e) => setDraft({ ...draft, body: e.target.value })}
          className={cn(field, "font-mono text-[13px]")}
        />
      </label>
      {error && (
        <p role="alert" className="rounded bg-red-50 px-2 py-1.5 text-xs text-red-700 dark:bg-red-950 dark:text-red-300">
          {error}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={!changed || saving}
          onClick={() => void onSave()}
          className="rounded bg-[var(--primary)] px-3 py-1.5 text-sm text-[var(--primary-foreground)] disabled:opacity-50 cursor-pointer"
        >
          {note?.archived ? ui("saveAndBringBack") : ui("save")}
        </button>
        {note && (
          <button
            type="button"
            disabled={saving}
            onClick={() => void run(() => archive(name, !note.archived))}
            className="flex items-center gap-1 rounded border border-[var(--border)] px-3 py-1.5 text-sm hover:bg-[var(--secondary)] cursor-pointer"
          >
            <Archive className="size-3.5" /> {note.archived ? ui("bringBack") : ui("archive")}
          </button>
        )}
        {note && (
          <button
            type="button"
            disabled={saving}
            onClick={() => {
              if (window.confirm(ui("deleteTheMemoryAndAllIts", { name }))) {
                void run(() => remove(name));
              }
            }}
            className="ml-auto flex items-center gap-1 rounded px-3 py-1.5 text-sm text-red-600 hover:bg-red-50 dark:hover:bg-red-950 cursor-pointer"
          >
            <Trash2 className="size-3.5" /> {ui("delete")}
          </button>
        )}
      </div>
      {note && !note.archived && <ShareCopy note={note} />}
      {versions.length > 1 && (
        <section aria-label={ui("versions")} className="mt-2 border-t border-[var(--border)] pt-3">
          <h3 className="mb-1 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-[var(--muted-foreground)]">
            <History className="size-3.5" /> {ui("versions")}
          </h3>
          {versions.map((v) => (
            <div key={v.version} data-testid="memory-version" className="flex items-center gap-2 py-1 text-xs">
              <button
                type="button"
                aria-pressed={viewing === v.version}
                onClick={() => setViewing(viewing === v.version ? null : v.version)}
                className="flex-1 text-left hover:underline cursor-pointer"
              >
                {ui("v")}{v.version} · {v.changedBy === "agent" ? assistantName : ui("you")} · {fmt.when(v.createdAt)}
              </button>
              {note && v.version !== note.version && (
                <button
                  type="button"
                  onClick={() => void run(() => restore(name, v.version))}
                  className="flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-[var(--secondary)] cursor-pointer"
                >
                  <RotateCcw className="size-3" /> {ui("restore")}
                </button>
              )}
            </div>
          ))}
          {shown && (
            <pre className="mt-2 whitespace-pre-wrap rounded bg-[var(--secondary)] p-2 text-xs">
              {shown.description}
              {"\n\n"}
              {shown.body}
            </pre>
          )}
        </section>
      )}
    </div>
  );
}

export function ChatMemoryControl() {
  const t = useTranslations("chat");
  const { status, mode, incognito, setIncognito } = useMemory();
  const { sidebar } = useWorkbench();
  if (status !== "ready") return null;
  const label = mode === "off" ? t("off") : incognito ? t("incognito") : mode === "ask" ? t("askMemory") : t("on");
  return (
    <PopoverMenu className="me-auto" data-testid="memory-status"
      triggerClassName={buttonVariants({ variant: "quiet", size: "xs" })}
      trigger={<><Brain aria-hidden="true" /><span>{t("memory", { label })}</span></>}>
      {mode !== "off" && (
        <PopoverMenuItem data-testid="memory-incognito" aria-pressed={incognito}
          onClick={(event) => {
            closePopoverMenu(event.currentTarget);
            void setIncognito(!incognito);
          }}>
          <EyeOff aria-hidden="true" /> {incognito ? t("resume") : t("pause")}
        </PopoverMenuItem>
      )}
      <PopoverMenuItem onClick={(event) => {
        closePopoverMenu(event.currentTarget);
        sidebar.show("memory");
      }}><Brain aria-hidden="true" /> {t("manage")}</PopoverMenuItem>
    </PopoverMenu>
  );
}

/** What Claude read or changed in the current turn, with links and Undo for changes. */
export function ChatMemoryActivity({ reads = false }: { reads?: boolean }) {
  const t = useTranslations("chat");
  const { status, turn, undo, openNote } = useMemory();
  const { sidebar } = useWorkbench();
  const [failed, setFailed] = useState<string | null>(null);
  if (status !== "ready") return null;
  // One chip per note: its latest change, else that Claude read it.
  const byNote = new Map<string, MemoryEvent>();
  for (const event of turn.events) {
    // A shared note can share its name with one of yours.
    const key = event.shared ? `shared:${event.shared.id || event.name}` : event.name;
    const seen = byNote.get(key);
    if (!seen || event.kind !== "read") byNote.set(key, event);
  }
  const chips = [...byNote.values()].filter((event) => (event.kind === "read") === reads);
  if (chips.length === 0) return null;
  return (
    <div className="mt-1.5 flex flex-wrap items-center gap-1.5 rounded-lg bg-surface-raised px-2 py-1.5 text-label text-[var(--muted-foreground)]">
      <Brain className="size-3.5 shrink-0 text-violet-500" aria-hidden="true" />
      {chips.map((event) => (
          <span
            key={event.shared ? `shared:${event.shared.id || event.name}` : event.name}
            data-testid="memory-chip"
            data-kind={event.kind}
            className={cn(
              "flex items-center gap-1 rounded-full px-2 py-0.5",
              event.kind === "read" ? "bg-[var(--secondary)]" : "bg-violet-100 text-violet-900 dark:bg-violet-950 dark:text-violet-200",
              event.undone && "line-through opacity-60",
            )}
          >
            <button
              type="button"
              title={
                event.kind === "propose"
                  ? event.shared
                    ? t("proposed", { label: event.shared.label })
                    : t("waiting")
                  : event.shared
                    ? t("shared", { label: event.shared.label, description: event.description })
                    : event.description
              }
              onClick={() =>
                event.kind === "propose"
                  ? sidebar.show("memory")
                  : openNote(event.shared?.id ? sharedSelection(event.shared.id) : event.name)
              }
              className="cursor-pointer hover:underline"
            >
              {event.name}
            </button>
            <span className="opacity-70">· {t(`memory_${event.kind}`)}</span>
            {event.kind !== "read" && event.kind !== "propose" && !event.undone && (
              <button
                type="button"
                data-testid="memory-undo"
                title={t("undo")}
                aria-label={t("undoNamed", { name: event.name })}
                onClick={() =>
                  void undo(event).then(
                    () => setFailed(null),
                    (err: Error) => setFailed(err.message),
                  )
                }
                className="rounded p-0.5 hover:bg-violet-200 dark:hover:bg-violet-900 cursor-pointer"
              >
                <Undo2 className="size-3" />
              </button>
            )}
          </span>
      ))}
      {failed && <span role="alert" className="text-red-600">{failed}</span>}
    </div>
  );
}

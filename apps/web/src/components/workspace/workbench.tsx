"use client";

import { useTranslations } from "next-intl";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { CircleAlert, CircleCheck, Info, X } from "lucide-react";
import { useCopilotChatConfiguration } from "@copilotkit/react-core/v2";
import { placeFromSearch, searchWithoutPlace } from "@/lib/place-link";
import { cn } from "@/lib/utils";
import { sameText, useShowText, type ShownText } from "@/i18n/message-ref";
import type { LineRange } from "./file-refs";
import {
  DEFAULT_LAYOUT,
  isPaneOpen,
  persistedLayout,
  reduceLayout,
  type Layout,
  type LayoutCommand,
  type PaneId,
  type ResizablePane,
  type SidebarView,
} from "./layout";
import { enteredExperiment, linkedSearch, opensOnDiscussion } from "./discussion";
import { leaveUnopenedLink, setUnopenedLink, useUnopenedLink } from "./link-access";
import { hasListScope, writeListScope } from "./list-scope";
import { experimentFromSearch, findReport, hasLegacyExperiment, listScopeFromSearch, searchWithExperiment } from "./runs";
import { useHydrated, useWorkspace } from "./store";
import { showSharedChat, useSharedChatId } from "./shared-chats";
import { EXPERIMENT_TAB, type TabId } from "./types";

/**
 * The workbench contract: the one typed API that moves panes, opens files,
 * drives the chat and shows notices. Title bar buttons, the icon rail, the
 * phone pane switcher, file references in answers, actions and Claude all go
 * through it; nothing else changes pane layout state (see layout.ts).
 */
export interface Workbench {
  /** Current layout as shown, read-only; change it through the commands below. */
  layout: Layout;
  panes: {
    isOpen(pane: PaneId): boolean;
    /** Opens the pane; on phones also switches to it. */
    show(pane: PaneId): void;
    hide(pane: PaneId): void;
    toggle(pane: PaneId): void;
    resize(pane: ResizablePane, width: number): void;
    resetSize(pane: ResizablePane): void;
  };
  sidebar: {
    view: SidebarView;
    /** An icon rail click: picking the view already shown collapses the pane. */
    select(view: SidebarView): void;
    show(view: SidebarView): void;
  };
  editor: {
    setPreviewWidth(width: Layout["previewWidth"]): void;
    /** Opens a file (or a built-in tab) in the middle pane, at `lines` if given. */
    open(tab: TabId, lines?: LineRange): void;
  };
  chat: {
    /** Starts a new, empty conversation and shows the chat. */
    newThread(): void;
    /** Shows the chat and puts the cursor in its input. */
    focus(): void;
  };
  /** Shows a notice for a few seconds; `action` adds a button to it (Undo), which also dismisses it.
   * Pass app text as a catalog message so an open notice follows a language change.
   * A string is shown as received, for diagnostics such as API errors. */
  notify(message: ShownText, level?: NoticeLevel, action?: NoticeAction): void;
}

export type NoticeLevel = "info" | "success" | "warning" | "error";

export interface NoticeAction {
  label: ShownText;
  run(): void;
}

interface Notice {
  id: number;
  message: ShownText;
  level: NoticeLevel;
  action?: NoticeAction;
}

const LAYOUT_KEY = "knowledge-chatroom.layout.v1";
const NOTICE_MS = 5_000;
/** A notice with a button stays longer, so there is time to reach it. */
const ACTION_NOTICE_MS = 8_000;
export const CHAT_INPUT_SELECTOR = '[data-pane="chat"] textarea';

const WorkbenchContext = createContext<Workbench | null>(null);

export function WorkbenchProvider({ children }: { children: ReactNode }) {
  const ws = useWorkspace();
  const chatConfig = useCopilotChatConfiguration();
  const [layout, setLayout] = useState(DEFAULT_LAYOUT);
  const apply = useCallback(
    (command: LayoutCommand) => setLayout((l) => reduceLayout(l, command)),
    [],
  );

  useEffect(() => {
    try {
      const raw = window.localStorage.getItem(LAYOUT_KEY);
      if (raw) apply({ type: "restore", saved: JSON.parse(raw) });
    } catch {
      // Storage may be unavailable; retain the in-memory layout.
    }
  }, [apply]);
  const hydrated = useHydrated();
  const saved = JSON.stringify(persistedLayout(layout));
  useEffect(() => {
    if (!hydrated) return;
    try {
      window.localStorage.setItem(LAYOUT_KEY, saved);
    } catch {
      // Storage may be unavailable; retain the in-memory layout.
    }
  }, [saved, hydrated]);

  // Opening a file from anywhere (even the one already open, or one Claude
  // wrote) shows the editor on phones. This happens during render, not in an
  // effect, so the editor is already visible when it scrolls to cited lines.
  const [shownOpens, setShownOpens] = useState(ws.openCount);
  if (ws.openCount !== shownOpens) {
    setShownOpens(ws.openCount);
    apply({ type: "show", pane: "editor" });
  }

  const [notices, setNotices] = useState<Notice[]>([]);
  const nextNotice = useRef(0);
  const dismiss = useCallback((id: number) => setNotices((n) => n.filter((x) => x.id !== id)), []);
  const notify = useCallback(
    (message: ShownText, level: NoticeLevel = "info", action?: NoticeAction) => {
      const id = ++nextNotice.current;
      setNotices((n) => [...n.filter((x) => !sameText(x.message, message)), { id, message, level, action }]);
      setTimeout(() => dismiss(id), action ? ACTION_NOTICE_MS : NOTICE_MS);
    },
    [dismiss],
  );

  // The run (experiment) the user is in is in the URL as ?experiment_id=<id>,
  // so links open it and back/forward move between runs. The store opens a
  // linked one on load; a link to one that isn't there (or that you can't
  // see) shows the no-access page once the workspace has loaded, and stays in
  // the URL until you go somewhere else (link-access.ts).
  const { open, files, active, storageMode, enterNode, enterExperiment } = ws;
  const experimentId = ws.experiment?.id ?? null;
  const experimentNode = ws.experiment?.nodeId ?? null;
  const urlChecked = useRef(false);
  // Where back/forward is taking the workspace (undefined: nowhere). Entering
  // a place takes a moment, so a second back can come before the first one
  // lands; until the last one does, the URL already says where to be.
  const popTarget = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (storageMode === "loading") return;
    const linked = experimentFromSearch(window.location.search);
    const { pathname, search, hash } = window.location;
    const go = (how: "push" | "replace") => {
      const url = pathname + searchWithExperiment(search, experimentId) + hash;
      if (how === "push") window.history.pushState(null, "", url);
      else window.history.replaceState(null, "", url);
    };
    if (!urlChecked.current) {
      urlChecked.current = true;
      if (linked && linked !== experimentId) {
        setUnopenedLink({ kind: "experiment", id: linked });
        // An old ?experiment= link is still rewritten, keeping what it names.
        if (hasLegacyExperiment(search)) {
          window.history.replaceState(null, "", pathname + searchWithExperiment(search, linked) + hash);
        }
        return;
      }
      // Old ?experiment= and ?run= links are rewritten to ?experiment_id=.
      if (linked !== experimentId || hasLegacyExperiment(search)) go("replace");
      return;
    }
    if (popTarget.current !== undefined) {
      if (popTarget.current !== experimentId) return;
      popTarget.current = undefined;
      // Back or forward again while this one landed: follow the URL.
      if (linked !== experimentId) followUrl.current();
      return;
    }
    if (linked !== experimentId) go("push");
  }, [storageMode, experimentId]);
  // The experiment list's scope is in the URL too. A page opened on a
  // node without one starts the list there, as before; otherwise it shows
  // every experiment. Only on load: later moves set it on purpose. A link to
  // the list on a node you can't see (it is in the tree once storage has
  // loaded) shows the no-access page, unless the link opens an Experiment.
  const node = ws.node;
  const nodes = ws.nodes;
  const scopeChecked = useRef(false);
  // The query the page was opened with: by now the URL may name the place
  // this browser was last in.
  const openedWith = useRef(typeof window === "undefined" ? "" : window.location.search);
  useEffect(() => {
    if (storageMode !== "server" || scopeChecked.current) return;
    scopeChecked.current = true;
    const listed = listScopeFromSearch(openedWith.current)?.node ?? null;
    if (listed !== null && !experimentFromSearch(openedWith.current) && !nodes.some((n) => n.id === listed)) {
      setUnopenedLink({ kind: "node", id: listed });
    }
    if (!hasListScope() && !experimentId && node !== null) writeListScope({ node, descendants: true });
  }, [storageMode, experimentId, node, nodes]);
  // A link to a place and a file in it (place-link.ts): the store has gone to
  // the place by now, if you can open it. Once opened it is out of the URL, so
  // a reload stays where you went since.
  const placeChecked = useRef(false);
  useEffect(() => {
    if (storageMode !== "server" || placeChecked.current) return;
    placeChecked.current = true;
    const link = placeFromSearch(openedWith.current);
    if (!link || experimentFromSearch(openedWith.current)) return;
    if (link.file !== null) {
      if (link.node !== node || !files.some((f) => f.path === link.file)) {
        setUnopenedLink({ kind: "file", id: link.file });
        return;
      }
      open(link.file);
    } else if (link.node !== node) {
      setUnopenedLink({ kind: "node", id: link.node! });
      return;
    }
    const { pathname, search, hash } = window.location;
    window.history.replaceState(window.history.state, "", pathname + searchWithoutPlace(search) + hash);
  }, [storageMode, node, files, open]);
  // Going anywhere else leaves a link you couldn't open: opening a file or
  // tab (even the one shown), or another place.
  const unopened = useUnopenedLink();
  const openCount = ws.openCount;
  const shownWhere = useRef<string | null>(null);
  useEffect(() => {
    const here = JSON.stringify([active, openCount, experimentId, node]);
    if (!unopened) {
      shownWhere.current = null;
      return;
    }
    if (shownWhere.current === null) shownWhere.current = here;
    else if (shownWhere.current !== here) leaveUnopenedLink();
  }, [unopened, active, openCount, experimentId, node]);
  useEffect(() => () => setUnopenedLink(null), []);
  const followUrl = useRef(() => {});
  useEffect(() => {
    const onPop = () => {
      const linked = experimentFromSearch(window.location.search);
      if (linked === experimentId && popTarget.current === undefined) return;
      popTarget.current = linked;
      if (linked) {
        void enterExperiment(linked).then((ok) => {
          if (ok || popTarget.current !== linked) return;
          popTarget.current = undefined;
          // Back to a link you can't open (any more): its no-access page again.
          setUnopenedLink({ kind: "experiment", id: linked });
        });
      } else {
        void enterNode(experimentNode);
      }
    };
    followUrl.current = onPop;
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [experimentId, experimentNode, enterExperiment, enterNode]);

  // Entering a run (a pick, a link, back/forward) opens its report, unless a
  // file of it is already open (this browser's tabs for the place came back),
  // or it was entered to show one of its Runs or threads: then its panel opens.
  // Waits for the files, as the report may not have loaded yet.
  const shownReportFor = useRef<string | null>(null);
  useEffect(() => {
    if (!experimentId) {
      shownReportFor.current = null;
      return;
    }
    enteredExperiment(experimentId);
    if (shownReportFor.current === experimentId || storageMode === "loading" || !files.length) return;
    shownReportFor.current = experimentId;
    if (opensOnDiscussion(experimentId, linkedSearch(experimentId, window.location.search))) {
      if (active !== EXPERIMENT_TAB) open(EXPERIMENT_TAB);
      return;
    }
    const report = findReport(files.map((f) => f.path));
    const fileOpen = active !== null && files.some((f) => f.path === active);
    if (report && !fileOpen && (active === null || active === EXPERIMENT_TAB)) open(report);
  }, [experimentId, files, active, open, storageMode]);

  // A link to a shared chat shows it, also where the chat was hidden.
  const sharedChat = useSharedChatId();
  useEffect(() => {
    if (sharedChat) apply({ type: "show", pane: "chat" });
  }, [sharedChat, apply]);

  const startNewThread = chatConfig?.startNewThread;
  const setDrawerOpen = chatConfig?.setDrawerOpen;
  const focusChat = useCallback(() => {
    // Back to the conversation if the pane was showing the chat history or a shared chat.
    setDrawerOpen?.(false);
    showSharedChat(null);
    apply({ type: "show", pane: "chat" });
    // After the pane renders, also when it was hidden until now.
    requestAnimationFrame(() =>
      document.querySelector<HTMLTextAreaElement>(CHAT_INPUT_SELECTOR)?.focus(),
    );
  }, [apply, setDrawerOpen]);

  const value = useMemo<Workbench>(() => {
    return {
      layout,
      panes: {
        isOpen: (pane) => isPaneOpen(layout, pane),
        show: (pane) => apply({ type: "show", pane }),
        hide: (pane) => apply({ type: "hide", pane }),
        toggle: (pane) => apply({ type: "toggle", pane }),
        resize: (pane, width) => apply({ type: "resize", pane, width }),
        resetSize: (pane) => apply({ type: "resetSize", pane }),
      },
      sidebar: {
        view: layout.view,
        select: (view) => apply({ type: "selectView", view }),
        show: (view) => apply({ type: "showView", view }),
      },
      editor: { open, setPreviewWidth: (width) => apply({ type: "setPreviewWidth", width }) },
      chat: {
        newThread: () => {
          startNewThread?.();
          focusChat();
        },
        focus: focusChat,
      },
      notify,
    };
  }, [layout, apply, open, startNewThread, focusChat, notify]);

  return (
    <WorkbenchContext.Provider value={value}>
      {children}
      <Notices notices={notices} onDismiss={dismiss} />
    </WorkbenchContext.Provider>
  );
}

export function useWorkbench() {
  const ctx = useContext(WorkbenchContext);
  if (!ctx) throw new Error("useWorkbench must be used inside <WorkbenchProvider>");
  return ctx;
}

const NOTICE_ICONS = { info: Info, success: CircleCheck, warning: CircleAlert, error: CircleAlert };

function Notices({ notices, onDismiss }: { notices: Notice[]; onDismiss: (id: number) => void }) {
  const ui = useTranslations("files");
  const show = useShowText();
  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="notices"
      className="pointer-events-none fixed right-4 bottom-4 z-50 flex w-[min(360px,calc(100vw-2rem))] flex-col gap-2 max-lg:bottom-20"
    >
      {notices.map(({ id, message, level, action }) => {
        const Icon = NOTICE_ICONS[level];
        return (
          <div
            key={id}
            data-level={level}
            className="pointer-events-auto flex items-start gap-2 rounded-md border border-[var(--border)] bg-[var(--card)] px-3 py-2 text-[13px] text-[var(--foreground)] shadow-md"
          >
            <Icon
              className={cn(
                "mt-0.5 size-4 shrink-0",
                level === "error" && "text-[var(--destructive)]",
                level === "warning" && "text-amber-500",
                level === "success" && "text-emerald-500",
                level === "info" && "text-[var(--muted-foreground)]",
              )}
            />
            <span className="min-w-0 flex-1">{show(message)}</span>
            {action && (
              <button
                type="button"
                onClick={() => {
                  onDismiss(id);
                  action.run();
                }}
                className="shrink-0 rounded px-1 font-medium text-brand-text hover:underline cursor-pointer"
              >
                {show(action.label)}
              </button>
            )}
            <button
              type="button"
              aria-label={ui("dismiss")}
              onClick={() => onDismiss(id)}
              className="flex size-5 shrink-0 items-center justify-center rounded text-[var(--muted-foreground)] hover:text-[var(--foreground)] cursor-pointer"
            >
              <X className="size-3.5" />
            </button>
          </div>
        );
      })}
    </div>
  );
}

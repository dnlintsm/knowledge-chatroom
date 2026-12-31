"use client";

import { useTranslations } from "next-intl";
import { useRef } from "react";
import {
  ChevronRight,
  CloudAlert,
  CloudCheck,
  FileDiff,
  FlaskConical,
  FolderTree,
  HardDrive,
  MessagesSquare,
  Moon,
  PanelRightClose,
  PanelRightOpen,
  PanelsTopLeft,
  Sun,
} from "lucide-react";
import { useTheme } from "@/hooks/use-theme";
import { IconButton } from "@/components/ui/icon-button";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { ActionsProvider } from "./actions";
import { AdminButton } from "./admin";
import { AnnouncementBanner } from "./announcement-banner";
import { useWorkspaceAgent } from "./agent-bridge";
import { StepsModeProvider } from "./agent-steps-view";
import { HideFilesProvider } from "./hide-rules-settings";
import { useChatSuggestions } from "./use-chat-suggestions";
import { NotificationsBell } from "./notifications";
import { ChatPane } from "./chat-pane";
import { ChatModelProvider } from "./chat-model";
import { EditorPane } from "./editor-pane";
import { ActivityBar, SidePanel } from "./sidebar";
import { AccountMenu, ShareButton } from "./sharing";
import { LockMark, TakeoverNotice } from "./restricted-access";
import { MemoryProvider } from "./memory";
import { SkillsProvider } from "./skills";
import { SkillStudioProvider } from "./skill-studio";
import { ToolMenuProvider } from "./tool-menu";
import { Splitter } from "./splitter";
import { useListScope } from "./list-scope";
import { ALL_EXPERIMENTS } from "./runs";
import { useWorkspace, WorkspaceProvider } from "./store";
import { EXPERIMENT_TAB, REVIEW_TAB } from "./types";
import { useWorkbench, WorkbenchProvider } from "./workbench";
import { useCurrentWorkspace } from "./current-workspace";
import { WorkspaceSwitcher } from "./workspace-switcher";
import { DEFAULT_SLUG } from "@/lib/workspace-request";

export { WorkspaceProvider, useWorkspace };
export { useWorkbench, type Workbench } from "./workbench";

/**
 * IDE-style workspace: icon rail + side panel (files, skills, uploads,
 * artifacts) | editor/preview | Claude chat (with its history). Side and chat panes resize
 * by dragging, and both can collapse to give the editor more room; sizes are remembered.
 * Below 1024px one pane shows at a time with a bottom switcher. All of it is
 * driven through the workbench contract (workbench.tsx).
 */
export function Workspace() {
  return (
    <WorkbenchProvider>
      <ActionsProvider>
        <SkillsProvider>
          <SkillStudioProvider>
            <MemoryProvider>
              <ToolMenuProvider>
                <StepsModeProvider>
                  <HideFilesProvider>
                    <ChatModelProvider><WorkspaceLayout /></ChatModelProvider>
                  </HideFilesProvider>
                </StepsModeProvider>
              </ToolMenuProvider>
            </MemoryProvider>
          </SkillStudioProvider>
        </SkillsProvider>
      </ActionsProvider>
    </WorkbenchProvider>
  );
}

function WorkspaceLayout() {
  const ui = useTranslations("files");
  const t = useTranslations("chat");
  useWorkspaceAgent();
  useChatSuggestions();
  const { layout, panes, sidebar } = useWorkbench();
  const dragStart = useRef(0);
  const { mobilePane } = layout;

  return (
    <div className="flex h-dvh w-full flex-col overflow-hidden bg-[var(--background)] text-[var(--foreground)]">
      <AnnouncementBanner className={INSPECTOR_SHOWN ? "pr-24" : "pr-2"} />
      <TitleBar />
      <div className="flex min-h-0 flex-1">
        <div
          data-pane="explorer"
          className={cn(
            "flex shrink-0",
            mobilePane === "explorer" ? "max-lg:flex-1" : "max-lg:hidden",
          )}
        >
          <ActivityBar view={sidebar.view} panelOpen={layout.sideOpen} onSelect={sidebar.select} />
          {/* Always shown on phones, where this is the whole Files pane. */}
          <div
            style={{ width: layout.sideWidth }}
            className={cn("min-w-0 max-lg:!w-auto max-lg:flex-1", !layout.sideOpen && "lg:hidden")}
          >
            <SidePanel view={sidebar.view} />
          </div>
        </div>
        {layout.sideOpen && (
          <Splitter
            label={ui("resizeSidebar")}
            onDragStart={() => (dragStart.current = layout.sideWidth)}
            onDrag={(dx) => panes.resize("explorer", dragStart.current + dx)}
            onReset={() => panes.resetSize("explorer")}
          />
        )}

        <div data-pane="editor" className={cn("min-w-0 flex-1", mobilePane !== "editor" && "max-lg:hidden")}>
          <EditorPane />
        </div>

        {layout.chatOpen && (
          <Splitter
            label={t("resize")}
            onDragStart={() => (dragStart.current = layout.chatWidth)}
            onDrag={(dx) => panes.resize("chat", dragStart.current - dx)}
            onReset={() => panes.resetSize("chat")}
          />
        )}
        <div
          data-pane="chat"
          style={{ width: layout.chatWidth }}
          className={cn(
            "min-w-0 shrink-0",
            mobilePane === "chat" ? "max-lg:!w-auto max-lg:flex-1" : "max-lg:hidden",
            !layout.chatOpen && "lg:hidden",
          )}
        >
          <ChatPane />
        </div>
      </div>
      <MobileSwitcher />
    </div>
  );
}

const INSPECTOR_SHOWN = process.env.NODE_ENV === "development";

function TitleBar() {
  const { account } = useWorkspace();
  return (
    // In development, right padding leaves room for the CopilotKit inspector
    // button pinned top-right; CopilotKit shows it only there (on localhost), so
    // elsewhere the title bar's buttons sit at the right edge.
    <header className={cn("flex h-10 shrink-0 items-center gap-2 border-b border-[var(--border)] pl-4", INSPECTOR_SHOWN ? "pr-24" : "pr-2")}>
      <HomeLink />
      <StorageStatus />
      <PlaceBreadcrumb />
      <div className="ml-auto flex items-center gap-0.5">
        <ShareButton />
        <AdminButton />
        <ChatPaneToggle />
        <NotificationsBell />
        {account.login && account.user ? <AccountMenu /> : <ThemeToggle />}
      </div>
    </header>
  );
}

/** Desktop toggle in the title bar so the chat pane can be collapsed and reopened. */
function ChatPaneToggle() {
  const t = useTranslations("chat");
  const { layout, panes } = useWorkbench();
  const label = layout.chatOpen ? t("hideChat") : t("showChat");
  return (
    <IconButton
      data-testid="toggle-chat-pane"
      title={label}
      aria-label={label}
      aria-pressed={layout.chatOpen}
      className="max-lg:hidden"
      onClick={() => panes.toggle("chat")}
    >
      {layout.chatOpen ? <PanelRightClose /> : <PanelRightOpen />}
    </IconButton>
  );
}

/** Shown in the title bar only when login is off and AccountMenu isn't rendered. */
function ThemeToggle() {
  const ui = useTranslations("files");
  const { setTheme } = useTheme();
  return (
    <button
      type="button"
      aria-label={ui("toggleTheme")}
      title={ui("toggleTheme")}
      onClick={() =>
        setTheme(document.documentElement.classList.contains("dark") ? "light" : "dark")
      }
      className="flex size-7 items-center justify-center rounded text-[var(--muted-foreground)] hover:bg-[var(--secondary)] hover:text-[var(--foreground)] cursor-pointer"
    >
      <Sun className="size-4 dark:hidden" />
      <Moon className="hidden size-4 dark:block" />
    </button>
  );
}

/**
 * The app name, which goes home: the workspace root with the Experiments view,
 * which there lists every experiment. Leaving a run changes the URL, so Back returns to
 * it. Open tabs and chats stay as they are. A real link to the workspace's
 * page (/w/<slug>), so a middle-click or Ctrl-click opens a new tab.
 */
function HomeLink() {
  const ui = useTranslations("files");
  const workspace = useCurrentWorkspace();
  const { sidebar } = useWorkbench();
  const { enterNode } = useWorkspace();
  const [, setListScope] = useListScope();
  return (
    <a
      href={`/w/${encodeURIComponent(workspace?.slug ?? DEFAULT_SLUG)}`}
      title={ui("homeAllExperiments")}
      onClick={(e) => {
        if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        setListScope(ALL_EXPERIMENTS);
        void enterNode(null);
        sidebar.show("runs");
      }}
      className="-ml-1.5 flex shrink-0 items-center gap-2 rounded px-1.5 py-0.5 hover:bg-[var(--secondary)]"
    >
      <span className="size-2.5 rounded-full bg-[image:var(--cpk-ambient-gradient)]" />
      <span className="text-sm font-bold tracking-tight">{ui("knowledgeChatroom")}</span>
    </a>
  );
}

/** Where files are saved, and whether the last save failed. */
function StorageStatus() {
  const ui = useTranslations("files");
  const { storageMode, syncError, storageDown } = useWorkspace();
  if (storageMode === "loading" && storageDown) {
    return (
      <span
        role="status"
        title={ui("theStorageServerIsnTAnswering")}
        className="ml-2 flex items-center gap-1 text-xs text-red-500"
      >
        <CloudAlert className="size-3.5" />
        <span className="max-sm:hidden">{ui("storageUnreachable")}</span>
      </span>
    );
  }
  if (storageMode === "loading") {
    return (
      <span role="status" className="ml-2 flex items-center gap-1.5 text-xs text-[var(--muted-foreground)]">
        <Spinner size="sm" />
        <span className="max-sm:hidden">{ui("loadingFileList")}</span>
      </span>
    );
  }
  const [Icon, label, title] = syncError
    ? [CloudAlert, ui("notSaved"), syncError]
    : storageMode === "server"
      ? [CloudCheck, ui("saved"), ui("filesAreSavedOnTheServer")]
      : [HardDrive, ui("thisBrowser"), ui("noStorageServerSoFilesAre")];
  return (
    <span
      title={title}
      role="status"
      className={cn(
        "ml-2 flex items-center gap-1 text-xs",
        syncError ? "text-red-500" : "text-[var(--muted-foreground)]",
      )}
    >
      <Icon className="size-3.5" />
      <span className="max-sm:hidden">{label}</span>
    </span>
  );
}

/**
 * Where in the knowledge tree the workspace is; each step goes back there.
 * Its root is the workspace switcher when the server has workspaces.
 */
function PlaceBreadcrumb() {
  const ui = useTranslations("files");
  const { storageMode, lineage, experiment, enterNode, proposals, node } = useWorkspace();
  const workspace = useCurrentWorkspace();
  const { editor } = useWorkbench();
  const [listScope, setListScope] = useListScope();
  if (storageMode !== "server") return null;
  // A step back to a node also points the experiment list there.
  const goTo = (id: string | null) => {
    setListScope(id === null ? ALL_EXPERIMENTS : { node: id, descendants: listScope.descendants });
    void enterNode(id);
  };
  const toReview = experiment ? 0 : proposals.filter((p) => p.node === node && p.canDecide).length;
  // With workspaces, the root is the switcher, named after the workspace.
  const switcher = workspace !== null;
  const steps = [
    ...(switcher ? [] : [{ id: null as string | null, name: ui("workspace"), restricted: false, go: () => goTo(null) }]),
    ...lineage.map((n) => ({ id: n.id, name: n.name, restricted: n.restricted, go: () => goTo(n.id) })),
    ...(experiment
      ? [{ id: `x:${experiment.id}`, name: experiment.title, restricted: false, go: () => editor.open(EXPERIMENT_TAB) }]
      : []),
  ];
  return (
    <nav aria-label={ui("location")} className="ml-3 flex min-w-0 items-center gap-1 text-xs text-[var(--muted-foreground)]">
      {switcher && (
        <span className={cn("flex min-w-0 items-center gap-1", steps.length > 0 && "max-sm:hidden")}>
          <WorkspaceSwitcher onRoot={() => goTo(null)} current={steps.length === 0} />
        </span>
      )}
      {steps.map((step, i) => {
        const last = i === steps.length - 1;
        return (
          <span key={step.id ?? "root"} className={cn("flex min-w-0 items-center gap-1", !last && "max-sm:hidden")}>
            {(i > 0 || switcher) && <ChevronRight className="size-3 shrink-0" />}
            <button
              type="button"
              aria-current={last ? "location" : undefined}
              onClick={step.go}
              className={cn(
                "flex min-w-0 items-center gap-1 rounded px-1 hover:bg-[var(--secondary)] hover:text-[var(--foreground)] cursor-pointer",
                last && "text-[var(--foreground)]",
              )}
            >
              {experiment && last && <FlaskConical className="size-3 shrink-0" />}
              <span className="truncate">{step.name}</span>
              {step.restricted && <LockMark />}
            </button>
          </span>
        );
      })}
      <TakeoverNotice lineage={lineage} />
      {toReview > 0 && (
        <button
          type="button"
          onClick={() => editor.open(REVIEW_TAB)}
          className="ml-2 flex shrink-0 items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-amber-800 hover:bg-amber-500/25 cursor-pointer dark:text-amber-300"
        >
          <FileDiff className="size-3" />
          {toReview} {ui("toReview")}
        </button>
      )}
    </nav>
  );
}

function MobileSwitcher() {
  const ui = useTranslations("files");
  const t = useTranslations("chat");
  const { layout, panes } = useWorkbench();
  const pane = layout.mobilePane;
  const items = [
    { id: "explorer" as const, label: ui("files"), icon: FolderTree },
    { id: "editor" as const, label: ui("editor"), icon: PanelsTopLeft },
    { id: "chat" as const, label: t("chat"), icon: MessagesSquare },
  ];
  return (
    <nav aria-label={ui("panes")} className="flex shrink-0 border-t border-[var(--border)] bg-[var(--secondary)] lg:hidden">
      {items.map(({ id, label, icon: Icon }) => (
        <button
          key={id}
          type="button"
          aria-pressed={pane === id}
          onClick={() => panes.show(id)}
          className={cn(
            "flex flex-1 flex-col items-center gap-0.5 py-2 text-[11px] cursor-pointer",
            pane === id ? "text-[var(--foreground)]" : "text-[var(--muted-foreground)]",
          )}
        >
          <Icon className="size-5" />
          {label}
        </button>
      ))}
    </nav>
  );
}

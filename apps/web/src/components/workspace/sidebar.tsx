"use client";

import { useTranslations } from "next-intl";

import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from "react";
import {
  Bot,
  Brain,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  CircleQuestionMark,
  Download,
  EyeOff,
  Files,
  FilePlus,
  FlaskConical,
  ListFilter,
  Network,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Table2,
  Puzzle,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { Checkbox } from "@/components/ui/checkbox";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { Spinner } from "@/components/ui/spinner";
import { helpHref } from "@/help/pages";
import { cn } from "@/lib/utils";
import { ActionsBlock } from "./actions";
import { useAssistantName } from "./assistant-name";
import { downloadWorkspaceFile } from "./download";
import { FileIcon } from "./file-icon";
import { HideFolderDialog } from "./hide-folder-dialog";
import { ImportFolderDialog } from "./import-folder-dialog";
import {
  ancestorFolders,
  buildTree,
  filterFiles,
  filterWithHidden,
  folderOf,
  folderPaths,
  isHiddenByRules,
  matchesFolderRule,
  newFilePath,
  partitionTechnicalFiles,
  type Folder,
} from "./file-tree";
import { useCurrentWorkspace } from "./current-workspace";
import { useHideFiles } from "./hide-rules-settings";
import { KnowledgeTree } from "./knowledge-tree";
import {
  persistCollapsedFolders,
  readCollapsedFolders,
  savedState,
} from "./local-persistence";
import { experimentPlace, type PlaceId } from "./server-files";
import type { SidebarView } from "./layout";
import { usePlaceName, StateBadge, StatusBadge } from "./experiment-panel";
import { useListScope } from "./list-scope";
import { ALL_EXPERIMENTS, experimentsIn, shownScope, type ListScope } from "./runs";
import { RecentlyDeleted } from "./recently-deleted";
import { SearchPanel } from "./search-panel";
import { MemoryPanel, useMemory } from "./memory";
import { ReportButton } from "./report-button";
import { SettingsButton } from "./settings";
import { SkillsPanel } from "./skills";
import { useWorkspace } from "./store";
import { fileError } from "./file-error";
import { fileMessage, type FileMessage } from "@/i18n/message-ref";
import { uploadFiles } from "./upload";
import { useWorkbench } from "./workbench";
import {
  EXPERIMENT_TAB,
  fileName,
  FileExistsError,
  isBuiltInTab,
  NEW_SKILL_TAB,
  RUNS_TAB,
  type WorkspaceFile,
} from "./types";

export type { SidebarView };

const VIEWS: { id: SidebarView; label: "files" | "search" | "plugins" | "memory"; icon: typeof Files }[] = [
  { id: "files", label: "files", icon: Files },
  { id: "search", label: "search", icon: Search },
  { id: "skills", label: "plugins", icon: Puzzle },
  { id: "memory", label: "memory", icon: Brain },
];

/**
 * Where you are in the workspace: the knowledge tree and its experiments.
 * They open from the place switcher at the top of the Files view, not the rail.
 */
const PLACE_VIEWS: { id: SidebarView; label: "knowledge" | "experiments" }[] = [
  { id: "knowledge", label: "knowledge" },
  { id: "runs", label: "experiments" },
];
const isPlaceView = (view: SidebarView) => PLACE_VIEWS.some((v) => v.id === view);

/** VS Code-style icon rail. Clicking the active view collapses the panel. */
export function ActivityBar({
  view,
  panelOpen,
  onSelect,
}: {
  view: SidebarView;
  panelOpen: boolean;
  onSelect: (view: SidebarView) => void;
}) {
  const ui = useTranslations("files");
  const t = useTranslations("plugins");
  const help = useTranslations("help");
  // Memory shows only where the server has it (MEMORY=on with storage).
  const memory = useMemory().status !== "unavailable";
  return (
    <nav
      aria-label={ui("sidebarViews")}
      className="flex flex-col items-center gap-1 py-2 border-r border-[var(--border)] bg-[var(--secondary)]"
    >
      {VIEWS.filter(({ id }) => id !== "memory" || memory).map(({ id, label, icon: Icon }) => {
        const title = id === "skills" ? t("title") : ui(label);
        const active = panelOpen && view === id;
        return (
          <button
            key={id}
            type="button"
            title={title}
            aria-label={title}
            aria-pressed={active}
            onClick={() => onSelect(id)}
            className={cn(
              "relative flex size-10 items-center justify-center rounded-md transition-colors cursor-pointer",
              active
                ? "text-[var(--foreground)] bg-[var(--card)] shadow-sm"
                : "text-[var(--muted-foreground)] hover:text-[var(--foreground)]",
            )}
          >
            <Icon className="size-5" />
          </button>
        );
      })}
      <div className="mt-auto flex flex-col gap-1">
        <a
          href={helpHref(null)}
          target="_blank"
          rel="noopener"
          title={help("title")}
          aria-label={help("newTab")}
          data-testid="help-button"
          className="flex size-10 items-center justify-center rounded-md text-[var(--muted-foreground)] transition-colors hover:text-[var(--foreground)]"
        >
          <CircleQuestionMark className="size-5" />
        </a>
        <ReportButton view={view} />
        <SettingsButton />
      </div>
    </nav>
  );
}

export function SidePanel({ view }: { view: SidebarView }) {
  const ui = useTranslations("files");
  const t = useTranslations("plugins");
  const { files, write, canEdit: mayEdit, rootRole, storageMode } = useWorkspace();
  const assistantName = useAssistantName();
  const { editor, notify } = useWorkbench();
  const { open } = editor;
  // Until storage answers, the files here may be this browser's copy rather
  // than the server's, so the panel waits instead of showing one, then the other.
  const loading = storageMode === "loading" && view !== "search" && view !== "memory";
  const canEdit = mayEdit && !loading;
  const canDraftSkill = !loading && (storageMode === "local" || rootRole !== null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const explorer = useExplorer();

  const upload = async (list: FileList | null) => {
    const written = await uploadFiles(list, write, (path) =>
      notify({ ns: "files", key: "isBeingRenamedSoTheUpload", values: { path } }, "warning"),
    );
    if (written.length) {
      open(written[written.length - 1]);
      explorer.uploaded(written);
    }
  };

  const newSkill = () => {
    open(NEW_SKILL_TAB);
  };

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragging(false);
    void upload(e.dataTransfer.files);
  };

  const label = [...VIEWS, ...PLACE_VIEWS].find((v) => v.id === view)!.label;
  const title = view === "skills" ? t("title") : ui(label);
  const placeView = isPlaceView(view);
  const fileTools = view === "files" && !loading;
  // Viewers see the files but get no controls that change them.
  const actions: ReactNode = (
    <>
      {canEdit && view === "files" && (
        <IconButton label={ui("newFile")} onClick={() => explorer.startNewFile()}>
          <FilePlus className="size-4" />
        </IconButton>
      )}
      {canEdit && view === "files" && (
        <IconButton label={ui("uploadFiles")} onClick={() => inputRef.current?.click()}>
          <Upload className="size-4" />
        </IconButton>
      )}
      {canDraftSkill && view === "skills" && (
        <IconButton label={t("new")} onClick={newSkill}>
          <FilePlus className="size-4" />
        </IconButton>
      )}
      {fileTools && <ExplorerTools explorer={explorer} />}
    </>
  );

  return (
    <section
      aria-label={title}
      data-testid="side-panel"
      className={cn(
        "flex h-full min-h-0 flex-col bg-[var(--background)]",
        dragging && "ring-2 ring-inset ring-[var(--ring)]",
      )}
      onDragOver={(e) => {
        if (view === "search" || view === "runs" || view === "memory" || !canEdit) return;
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={onDrop}
    >
      {placeView ? (
        <PlaceViewsHeader view={view} />
      ) : (
        <header className="flex h-10 shrink-0 items-center justify-between gap-2 px-3 text-[11px] font-semibold uppercase tracking-wider text-[var(--muted-foreground)]">
          <span className="min-w-0 truncate">{title}</span>
          <div role="toolbar" aria-label={view === "skills" ? t("actions") : ui("actions", { title })} className="flex shrink-0 items-center normal-case">
            {actions}
          </div>
        </header>
      )}
      {view === "files" && !loading && <PlaceSwitcher />}
      <input
        ref={inputRef}
        type="file"
        multiple
        hidden
        data-testid="upload-input"
        onChange={(e) => {
          void upload(e.target.files);
          e.target.value = "";
        }}
      />
      <div className="min-h-0 flex-1 overflow-y-auto pb-4 text-[13px]">
        {loading ? (
          <FilesLoading />
        ) : (
          <>
            {view === "files" && <FilesView explorer={explorer} canEdit={canEdit} />}
            {view === "runs" && <RunList />}
            {view === "search" && <SearchPanel />}
            {view === "knowledge" && <KnowledgeTree />}
            {view === "skills" && (
              <SkillsPanel
                fallback={
                  <FlatList
                    files={files.filter((f) => f.kind === "skill")}
                    label={(f) => f.path.split("/")[1] ?? fileName(f.path)}
                    empty={t("empty", { assistantName })}
                  />
                }
              />
            )}
            {view === "memory" && <MemoryPanel />}
          </>
        )}
      </div>
      {view === "files" && !loading && <ActionsBlock />}
    </section>
  );
}

/**
 * The top of the Files view: where you are (the knowledge-tree path, or the
 * workspace at its root). It opens the knowledge tree and its experiments,
 * which replace the file tree until you go back. Needs server storage.
 */
function PlaceSwitcher() {
  const ui = useTranslations("files");
  const { storageMode, lineage } = useWorkspace();
  const workspace = useCurrentWorkspace();
  const { sidebar } = useWorkbench();
  if (storageMode !== "server") return null;
  const steps = lineage.length ? lineage.map((n) => n.name) : [workspace?.name ?? ui("workspace")];
  return (
    <div className="shrink-0 px-2 pb-1.5">
      <button
        type="button"
        data-testid="place-switcher"
        aria-label={ui("place", { value: steps.join(" › ") })}
        title={ui("knowledgeTreeAndExperiments")}
        onClick={() => sidebar.show("knowledge")}
        className="flex h-7.5 w-full cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--card)] px-2 text-start text-label text-[var(--muted-foreground)] hover:border-brand pointer-coarse:h-10"
      >
        <Network aria-hidden="true" className="size-3.5 shrink-0" />
        <span className="min-w-0 flex-1 truncate">
          {steps.map((name, i) => (
            <span key={i}>
              {i > 0 && <span className="mx-1 opacity-60">›</span>}
              {i === steps.length - 1 ? <b className="font-semibold text-[var(--foreground)]">{name}</b> : name}
            </span>
          ))}
        </span>
        <ChevronDown aria-hidden="true" className="size-3.5 shrink-0" />
      </button>
    </div>
  );
}

/** The knowledge tree and experiments: a way back to Files and a switch between the two. */
function PlaceViewsHeader({ view }: { view: SidebarView }) {
  const ui = useTranslations("files");
  const { sidebar } = useWorkbench();
  return (
    <header className="shrink-0 px-2 pt-1.5">
      <button
        type="button"
        onClick={() => sidebar.show("files")}
        className="flex h-7 cursor-pointer items-center gap-1 rounded px-1 text-[11px] font-semibold uppercase tracking-wider text-[var(--muted-foreground)] hover:bg-[var(--secondary)] hover:text-[var(--foreground)]"
      >
        <ChevronLeft aria-hidden="true" className="size-3.5" /> {ui("backToFiles")}
      </button>
      <SegmentedControl aria-label={ui("placeViews")} className="mt-1 mb-2">
        {PLACE_VIEWS.map(({ id, label }) => (
          <SegmentedControlItem key={id} selected={view === id} onClick={() => sidebar.show(id)}>
            {id === "knowledge" ? <Network /> : <FlaskConical />}
            {ui(label)}
          </SegmentedControlItem>
        ))}
      </SegmentedControl>
    </header>
  );
}

/** Placeholder rows while the workspace asks storage for its files. */
function FilesLoading() {
  const ui = useTranslations("files");
  return (
    <div role="status" aria-live="polite" data-testid="files-loading" className="px-3 py-2">
      <div className="flex items-center gap-2 text-[var(--muted-foreground)]">
        <Spinner size="sm" />
        {ui("loadingFiles")}
      </div>
      <div aria-hidden className="mt-3 space-y-2.5">
        {[70, 55, 80, 45, 65].map((width, i) => (
          <div key={i} className="flex animate-pulse items-center gap-2" style={{ paddingLeft: i % 2 ? 16 : 0 }}>
            <span className="size-4 shrink-0 rounded bg-[var(--muted)]" />
            <span className="h-3 rounded bg-[var(--muted)]" style={{ width: `${width}%` }} />
          </div>
        ))}
      </div>
    </div>
  );
}

function IconButton({
  label,
  onClick,
  pressed,
  disabled,
  children,
}: {
  label: string;
  onClick: () => void;
  pressed?: boolean;
  disabled?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "flex size-6 items-center justify-center rounded text-[var(--muted-foreground)] cursor-pointer",
        "hover:bg-[var(--secondary)] hover:text-[var(--foreground)]",
        "disabled:cursor-default disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-[var(--muted-foreground)]",
        pressed && "bg-[var(--secondary)] text-[var(--foreground)]",
      )}
    >
      {children}
    </button>
  );
}

function FileRow({
  file,
  label,
  depth = 0,
  muted = false,
  onRenamed,
}: {
  file: WorkspaceFile;
  label?: string;
  depth?: number;
  muted?: boolean;
  onRenamed?: (from: string, to: string) => void;
}) {
  const ui = useTranslations("files");
  const { active, loadFile, remove, rename, canEdit, node, experiment } = useWorkspace();
  const placeRef = useRef<PlaceId>(experiment ? experimentPlace(experiment.id) : node);
  placeRef.current = experiment ? experimentPlace(experiment.id) : node;
  const assistantName = useAssistantName();
  const { editor, notify } = useWorkbench();
  const { open } = editor;
  const [renaming, setRenaming] = useState(false);
  const [error, setError] = useState<FileMessage | null>(null);
  const selected = active === file.path;
  const name = fileName(file.path);
  const submit = async (next: string) => {
    const trimmed = next.trim();
    if (!trimmed || trimmed === name) {
      setRenaming(false);
      setError(null);
      return;
    }
    if (trimmed.includes("/")) {
      setError(fileMessage("aNameCanTContain"));
      return;
    }
    const folder = file.path.slice(0, file.path.length - name.length);
    try {
      const moved = await rename(file.path, folder + trimmed);
      setRenaming(false);
      setError(null);
      onRenamed?.(file.path, moved.path);
    } catch (err) {
      setError(
        err instanceof FileExistsError
          ? fileMessage("alreadyExistsHere", { trimmed })
          : fileError(fileMessage, err),
      );
    }
  };
  const actionClass = cn(
    "size-5 items-center justify-center rounded text-[var(--muted-foreground)] cursor-pointer",
    // Shown on the open file and touch devices too, where hover is unavailable.
    selected ? "flex" : "hidden group-hover:flex group-focus-within:flex hover-none:flex",
  );
  if (renaming) {
    return (
      <div style={{ paddingLeft: 12 + depth * 12 }} className="pr-2">
        <div className="flex h-7 items-center gap-1.5">
          <FileIcon file={file} />
          <RenameInput
            initial={name}
            label={ui("newNameFor", { path: file.path })}
            onSubmit={(value) => void submit(value)}
            onCancel={() => {
              setRenaming(false);
              setError(null);
            }}
          />
        </div>
        {error && (
          <p role="alert" className="pb-1 text-[12px] text-[var(--destructive)]">
            {ui(error.key, error.values)}
          </p>
        )}
      </div>
    );
  }
  return (
    <div
      role="treeitem"
      aria-selected={selected}
      tabIndex={0}
      onClick={() => open(file.path)}
      onKeyDown={(e) => e.key === "Enter" && e.target === e.currentTarget && open(file.path)}
      title={file.path}
      style={{ paddingLeft: 12 + depth * 12 }}
      className={cn(
        "group flex h-7 cursor-pointer items-center gap-1.5 pr-2",
        selected ? "bg-[var(--accent)] text-[var(--accent-foreground)]" : "hover:bg-[var(--secondary)]",
      )}
    >
      <FileIcon file={file} />
      <span className={cn("min-w-0 flex-1 truncate", !selected && muted && "text-[var(--muted-foreground)]")}>
        {label ?? name}
      </span>
      {file.author === "agent" && (
        <Bot className="size-3.5 shrink-0 text-[var(--muted-foreground)]" aria-label={ui("writtenBy", { assistantName })} />
      )}
      <button
        type="button"
        aria-label={ui("downloadPath", { path: file.path })}
        title={ui("download")}
        onClick={(e) => {
          e.stopPropagation();
          void downloadWorkspaceFile(file, loadFile, () => placeRef.current).catch((err) =>
            notify(err instanceof Error ? err.message : String(err), "error"),
          );
        }}
        className={cn(actionClass, "hover:text-[var(--foreground)]")}
      >
        <Download className="size-3.5" />
      </button>
      {canEdit && (
        <button
          type="button"
          aria-label={ui("rename", { path: file.path })}
          title={ui("renameAction")}
          onClick={(e) => {
            e.stopPropagation();
            setRenaming(true);
          }}
          className={cn(actionClass, "hover:text-[var(--foreground)]")}
        >
          <Pencil className="size-3.5" />
        </button>
      )}
      {canEdit && (
        <button
          type="button"
          aria-label={ui("delete", { path: file.path })}
          title={ui("deleteAction")}
          onClick={(e) => {
            e.stopPropagation();
            if (window.confirm(ui("confirmDeletePath", { path: file.path }))) remove(file.path);
          }}
          className={cn(actionClass, "hover:text-[var(--destructive)]")}
        >
          <Trash2 className="size-3.5" />
        </button>
      )}
    </div>
  );
}

function RenameInput({
  initial,
  label,
  onSubmit,
  onCancel,
}: {
  initial: string;
  label: string;
  onSubmit: (name: string) => void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(initial);
  return (
    <input
      autoFocus
      aria-label={label}
      value={value}
      onChange={(e) => setValue(e.target.value)}
      // Select the name without its extension, as file managers do.
      onFocus={(e) => {
        const dot = initial.lastIndexOf(".");
        e.currentTarget.setSelectionRange(0, dot > 0 ? dot : initial.length);
      }}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (e.key === "Enter") onSubmit(value);
        if (e.key === "Escape") onCancel();
      }}
      onBlur={onCancel}
      className="h-6 min-w-0 flex-1 rounded border border-[var(--ring)] bg-[var(--background)] px-1.5 text-[13px] outline-none"
    />
  );
}

function FlatList({
  files,
  empty,
  label,
}: {
  files: WorkspaceFile[];
  empty: string;
  label?: (f: WorkspaceFile) => string;
}) {
  if (!files.length) return <p className="px-3 py-2 text-[var(--muted-foreground)]">{empty}</p>;
  return (
    <div role="tree">
      {[...files]
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .map((f) => (
          <FileRow key={f.path} file={f} label={label?.(f)} />
        ))}
    </div>
  );
}

const NO_FOLDERS = new Set<string>();

/** Reading localStorage itself throws when the browser blocks site storage. */
function localStorageOrNull() {
  try {
    return savedState();
  } catch {
    return null;
  }
}

/**
 * Which folders are collapsed in this place's file tree, remembered in this
 * browser so switching views or reloading keeps them as the user left them.
 */
function useCollapsedFolders() {
  const { node, experiment } = useWorkspace();
  const place: PlaceId = experiment ? experimentPlace(experiment.id) : node;
  const [saved, setSaved] = useState<{ place: PlaceId; paths: Set<string> } | null>(null);
  useEffect(() => {
    const storage = localStorageOrNull();
    setSaved({ place, paths: new Set(storage ? readCollapsedFolders(storage, place) : []) });
  }, [place]);
  const collapsed = saved?.place === place ? saved.paths : NO_FOLDERS;
  const set = (next: Set<string>) => {
    setSaved({ place, paths: next });
    const storage = localStorageOrNull();
    if (storage) persistCollapsedFolders(storage, place, [...next]);
  };
  const toggle = (path: string) => {
    const next = new Set(collapsed);
    if (next.has(path)) next.delete(path);
    else next.add(path);
    set(next);
  };
  /** Opens these folders (e.g. the ones a file is in). */
  const expand = (paths: string[]) => {
    if (!paths.some((p) => collapsed.has(p))) return;
    set(new Set([...collapsed].filter((p) => !paths.includes(p))));
  };
  return { collapsed, toggle, expand, set };
}

type CollapsedFolders = ReturnType<typeof useCollapsedFolders>;

/**
 * State behind the Files view's toolbar: folders, technical-file hiding,
 * the name filter, the new-file box, and requests to reveal a file.
 */
function useExplorer() {
  const { files, active, openCount, reveal: focusReveal, node, experiment, refresh, storageMode } = useWorkspace();
  const { notify } = useWorkbench();
  const folders = useCollapsedFolders();
  const {
    hideTechnical,
    setHideTechnical,
    rules: hideRules,
    revision: hideRevision,
  } = useHideFiles();
  const place: PlaceId = experiment ? experimentPlace(experiment.id) : node;
  const activePath = active && !isBuiltInTab(active) ? active : null;

  // Files the user just created, renamed, or explicitly revealed from an upload
  // stay visible in the tree for this place until hiding is toggled off.
  const [revealedState, setRevealedState] = useState<{ place: PlaceId; paths: Set<string> }>({
    place,
    paths: NO_FOLDERS,
  });
  const revealedPaths = useMemo(
    () => (revealedState.place === place ? revealedState.paths : NO_FOLDERS),
    [revealedState, place],
  );

  // Ancestor folders temporarily opened to reveal a cited or externally opened
  // file without altering the user's persisted collapsed folders.
  const [tempOpenState, setTempOpenState] = useState<{ place: PlaceId; forPath: string | null; paths: Set<string> }>({
    place,
    forPath: null,
    paths: NO_FOLDERS,
  });
  const tempOpenFolders = useMemo(
    () => (tempOpenState.place === place && tempOpenState.forPath === activePath ? tempOpenState.paths : NO_FOLDERS),
    [tempOpenState, place, activePath],
  );

  const [uploadedBatch, setUploadedBatch] = useState<{ place: PlaceId; paths: string[] } | null>(null);
  const [hiddenMatchesState, setHiddenMatchesState] = useState<{ place: PlaceId; show: boolean }>({
    place,
    show: false,
  });
  const showHiddenMatches = hiddenMatchesState.place === place ? hiddenMatchesState.show : false;

  const [filterOpen, setFilterOpen] = useState(false);
  const [query, setQueryState] = useState("");
  /** The new-file box, with what it starts with; null when closed. */
  const [newFile, setNewFile] = useState<string | null>(null);
  const [reveal, setReveal] = useState<{ path: string; at: number; focus?: boolean } | null>(null);
  const revealed = useCallback(() => setReveal(null), []);
  const [refreshing, setRefreshing] = useState(false);
  const justActedPathRef = useRef<string | null>(null);

  const prevOpenRef = useRef({ place, openCount });
  useEffect(() => {
    const prev = prevOpenRef.current;
    prevOpenRef.current = { place, openCount };
    if (prev.place !== place || prev.openCount === openCount) return;
    if (!activePath) return;
    const isCitation = focusReveal?.path === activePath;
    if (justActedPathRef.current === activePath && !isCitation) {
      justActedPathRef.current = null;
      return;
    }
    justActedPathRef.current = null;
    if (!isCitation && !(hideTechnical && isHiddenByRules(activePath, hideRules))) return;
    const ancestors = ancestorFolders(activePath);
    if (ancestors.length) {
      setTempOpenState({ place, forPath: activePath, paths: new Set(ancestors) });
    }
    // Never steal focus from the editor when opening from a chat citation or search hit.
    setReveal({ path: activePath, at: Date.now(), focus: false });
  }, [place, openCount, activePath, focusReveal, hideTechnical, hideRules]);

  const effectiveCollapsed = useMemo(
    () =>
      tempOpenFolders.size
        ? new Set([...folders.collapsed].filter((p) => !tempOpenFolders.has(p)))
        : folders.collapsed,
    [folders.collapsed, tempOpenFolders],
  );
  const effectiveFolders: CollapsedFolders = {
    collapsed: effectiveCollapsed,
    expand: folders.expand,
    toggle(path: string) {
      if (tempOpenFolders.has(path)) {
        setTempOpenState((prev) => {
          if (prev.place !== place || prev.forPath !== activePath || !prev.paths.has(path)) return prev;
          const next = new Set(prev.paths);
          next.delete(path);
          return { ...prev, paths: next };
        });
        if (!folders.collapsed.has(path)) folders.toggle(path);
        return;
      }
      folders.toggle(path);
    },
    set(next: Set<string>) {
      setTempOpenState({ place, forPath: null, paths: NO_FOLDERS });
      folders.set(next);
    },
  };

  const { visible: visibleFiles, hiddenCount } = useMemo(
    () =>
      partitionTechnicalFiles(files, {
        hide: hideTechnical,
        rules: hideRules,
        revealed: revealedPaths,
        active: activePath,
      }),
    [files, hideTechnical, hideRules, revealedPaths, activePath],
  );
  const tree = useMemo(() => buildTree(visibleFiles), [visibleFiles]);
  const allFolders = useMemo(() => folderPaths(tree), [tree]);

  const hiddenUploaded = useMemo(() => {
    if (!hideTechnical || !uploadedBatch || uploadedBatch.place !== place) return [];
    const present = new Set(files.map((f) => f.path));
    return uploadedBatch.paths.filter(
      (p) => present.has(p) && isHiddenByRules(p, hideRules) && p !== activePath && !revealedPaths.has(p),
    );
  }, [hideTechnical, hideRules, uploadedBatch, place, files, activePath, revealedPaths]);

  const allCollapsed = allFolders.length > 0 && allFolders.every((p) => effectiveCollapsed.has(p));
  const filtering = filterOpen && query.trim() !== "";

  const resetSessionReveals = useCallback(() => {
    setRevealedState({ place, paths: NO_FOLDERS });
    setUploadedBatch(null);
    setTempOpenState((prev) =>
      prev.place === place && activePath && prev.forPath === activePath
        ? prev
        : { place, forPath: null, paths: NO_FOLDERS },
    );
    setHiddenMatchesState({ place, show: false });
  }, [place, activePath]);

  const prevHideRevisionRef = useRef(hideRevision);
  useEffect(() => {
    if (prevHideRevisionRef.current === hideRevision) return;
    prevHideRevisionRef.current = hideRevision;
    resetSessionReveals();
  }, [hideRevision, resetSessionReveals]);

  const setQuery = useCallback(
    (next: string) => {
      setQueryState(next);
      if (!next.trim()) setHiddenMatchesState({ place, show: false });
    },
    [place],
  );

  return {
    folders: effectiveFolders,
    files,
    visibleFiles,
    hiddenCount,
    hideTechnical,
    setHideTechnical,
    hideRules,
    showHiddenMatches,
    revealFilterMatches() {
      setHiddenMatchesState({ place, show: true });
    },
    hiddenUploaded,
    showUploadedFiles() {
      if (!hiddenUploaded.length || !uploadedBatch || uploadedBatch.place !== place) return;
      const hiddenInBatch = uploadedBatch.paths.filter((p) => isHiddenByRules(p, hideRules));
      setRevealedState((prev) => {
        const next = new Set(prev.place === place ? prev.paths : []);
        for (const p of hiddenInBatch) next.add(p);
        return { place, paths: next };
      });
      folders.expand(hiddenInBatch.flatMap(ancestorFolders));
      setUploadedBatch(null);
    },
    filterOpen,
    query,
    filtering,
    setQuery,
    newFile,
    reveal,
    refreshing,
    allCollapsed,
    revealed,
    hasFolders: allFolders.length > 0,
    canRefresh: storageMode === "server",
    toggleAll() {
      effectiveFolders.set(allCollapsed ? new Set() : new Set(allFolders));
    },
    toggleFilter() {
      if (filterOpen) setQueryState("");
      setHiddenMatchesState({ place, show: false });
      setFilterOpen(!filterOpen);
    },
    closeFilter() {
      setQueryState("");
      setHiddenMatchesState({ place, show: false });
      setFilterOpen(false);
    },
    /** Opens the new-file box in `folder` ("a/b/"), or notes/ by default. */
    startNewFile(folder = "notes/") {
      const taken = new Set(files.map((f) => f.path));
      let n = 1;
      while (taken.has(`${folder}untitled-${n}.md`)) n++;
      setNewFile(`${folder}untitled-${n}.md`);
      // The box goes in the tree, which a filter may be hiding (or emptying).
      if (filtering) setQuery("");
      if (folder) folders.expand(ancestorFolders(`${folder}x`));
    },
    cancelNewFile() {
      setNewFile(null);
    },
    /** After the new-file box made `path`: show it in the tree. */
    created(path: string) {
      setNewFile(null);
      if (filtering && !filterFiles([{ path }], query).length) setQuery("");
      setRevealedState((prev) => {
        const next = new Set(prev.place === place ? prev.paths : []);
        next.add(path);
        return { place, paths: next };
      });
      folders.expand(ancestorFolders(path));
      justActedPathRef.current = path;
      setReveal({ path, at: Date.now() });
    },
    /** Keeps a file visible and focused if renamed to a hidden path. */
    renamed(from: string, to: string) {
      setRevealedState((prev) => {
        const next = new Set(prev.place === place ? prev.paths : []);
        next.delete(from);
        next.add(to);
        return { place, paths: next };
      });
      folders.expand(ancestorFolders(to));
      setReveal({ path: to, at: Date.now() });
    },
    /** Keeps single-file uploads visible like created files; prompts for batches. */
    uploaded(written: string[]) {
      if (!written.length) return;
      const last = written[written.length - 1];
      folders.expand(ancestorFolders(last));
      justActedPathRef.current = last;
      if (written.length === 1) {
        setRevealedState((prev) => {
          const next = new Set(prev.place === place ? prev.paths : []);
          next.add(last);
          return { place, paths: next };
        });
        setUploadedBatch(null);
      } else {
        setUploadedBatch({ place, paths: written });
      }
      setReveal({ path: last, at: Date.now(), focus: false });
    },
    async refresh() {
      setRefreshing(true);
      try {
        await refresh();
      } catch (error) {
        console.error("[workspace] file refresh failed", error);
        notify({ ns: "files", key: "refreshFailed" }, "error");
      } finally {
        setRefreshing(false);
      }
    },
  };
}

type Explorer = ReturnType<typeof useExplorer>;

/** The Files view's toolbar buttons that don't change files (viewers get them too). */
function ExplorerTools({ explorer }: { explorer: Explorer }) {
  const ui = useTranslations("files");
  return (
    <>
      <IconButton
        label={explorer.filterOpen ? ui("closeFilter") : ui("filterFiles")}
        pressed={explorer.filterOpen}
        onClick={explorer.toggleFilter}
      >
        <ListFilter className="size-4" />
      </IconButton>
      {explorer.canRefresh && (
        <IconButton
          label={explorer.refreshing ? ui("refreshingFiles") : ui("refreshFiles")}
          disabled={explorer.refreshing}
          onClick={() => void explorer.refresh()}
        >
          <RefreshCw className={cn("size-4", explorer.refreshing && "animate-spin")} />
        </IconButton>
      )}
      <IconButton
        label={explorer.allCollapsed ? ui("expandAllFolders") : ui("collapseAllFolders")}
        disabled={!explorer.hasFolders}
        onClick={explorer.toggleAll}
      >
        {explorer.allCollapsed ? <ChevronsUpDown className="size-4" /> : <ChevronsDownUp className="size-4" />}
      </IconButton>
    </>
  );
}

/** The Files view: the hide toggle, filter and new-file boxes, then the tree. */
function FilesView({ explorer, canEdit }: { explorer: Explorer; canEdit: boolean }) {
  const ui = useTranslations("files");
  const { storageMode, experiment, node, placeRole } = useWorkspace();
  // A folder of a node, or of the root, becomes an Experiment; one inside an Experiment doesn't.
  const canImport = storageMode === "server" && !experiment && placeRole !== null;
  const [importing, setImporting] = useState<{ node: string | null; folder: string } | null>(null);
  const [hidingFolder, setHidingFolder] = useState<string | null>(null);
  const hideToggle = useRef<HTMLButtonElement>(null);
  const { shown, totalMatches, hiddenMatches } = useMemo(
    () =>
      explorer.filtering
        ? filterWithHidden(explorer.files, explorer.visibleFiles, explorer.query, explorer.showHiddenMatches)
        : { shown: explorer.visibleFiles, totalMatches: explorer.visibleFiles.length, hiddenMatches: 0 },
    [explorer.filtering, explorer.files, explorer.visibleFiles, explorer.query, explorer.showHiddenMatches],
  );
  const hiddenMatchesNotice = hiddenMatches > 0 && (
    <p
      data-testid="hidden-matches-notice"
      className="flex flex-wrap items-center gap-x-1 px-3 py-2 text-[12px] leading-snug text-[var(--muted-foreground)]"
    >
      <span>
        {ui("matchesHidden", { count: hiddenMatches })}
      </span>
      <span aria-hidden="true">·</span>
      <button
        type="button"
        onClick={explorer.revealFilterMatches}
        className="cursor-pointer rounded font-medium text-brand-text hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring)] pointer-coarse:py-1"
      >
        {ui("showMatches")}
      </button>
    </p>
  );
  return (
    <>
      <div className="px-3 pb-1.5">
        <div className="flex min-h-8 items-center gap-1.5 pointer-coarse:min-h-10">
          <Checkbox
            ref={hideToggle}
            id="hide-technical-files"
            checked={explorer.hideTechnical}
            onCheckedChange={(checked) => explorer.setHideTechnical(checked === true)}
            className="size-4 rounded pointer-coarse:size-5"
          />
          <label
            htmlFor="hide-technical-files"
            className="min-w-0 flex-1 cursor-pointer select-none text-[12px] leading-snug text-[var(--muted-foreground)] hover:text-[var(--foreground)]"
          >
            {ui("hideTechnicalFiles")}
          </label>
        </div>
        <div aria-live="polite" className="text-[12px] text-[var(--muted-foreground)]">
          {explorer.hideTechnical && explorer.hiddenCount > 0 && (
            <p data-testid="hidden-files-notice" className="mt-0.5 flex flex-wrap items-center gap-x-1 leading-snug">
              <span>
                {ui("filesHidden", { count: explorer.hiddenCount })}
              </span>
              <span aria-hidden="true">·</span>
              <button
                type="button"
                onClick={() => explorer.setHideTechnical(false)}
                className="cursor-pointer rounded font-medium text-brand-text hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring)] pointer-coarse:py-1"
              >
                {ui("showAll")}
              </button>
            </p>
          )}
        </div>
        {explorer.hiddenUploaded.length > 0 && (
          <p
            data-testid="hidden-uploads-notice"
            className="mt-1 flex flex-wrap items-center gap-x-1 text-[12px] leading-snug text-[var(--muted-foreground)]"
          >
            <span>
              {ui("uploadsHidden", { count: explorer.hiddenUploaded.length })}
            </span>
            <span aria-hidden="true">·</span>
            <button
              type="button"
              onClick={explorer.showUploadedFiles}
              className="cursor-pointer rounded font-medium text-brand-text hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring)] pointer-coarse:py-1"
            >
              {ui("showUploadedFiles")}
            </button>
          </p>
        )}
      </div>
      {explorer.filterOpen && (
        <div className="flex h-8 items-center gap-1 px-3 pb-1">
          <input
            autoFocus
            // A plain box (not type=search) so browsers don't add a second clear button.
            role="searchbox"
            aria-label={ui("filterFilesByName")}
            placeholder={ui("filterByName")}
            value={explorer.query}
            onChange={(e) => explorer.setQuery(e.target.value)}
            onKeyDown={(e) => e.key === "Escape" && explorer.closeFilter()}
            className="h-6 min-w-0 flex-1 rounded border border-[var(--border)] bg-[var(--background)] px-1.5 text-[13px] outline-none focus:border-[var(--ring)]"
          />
          {explorer.query && (
            <button
              type="button"
              aria-label={ui("clearFilter")}
              title={ui("clearFilter")}
              onClick={() => explorer.setQuery("")}
              className="flex size-5 items-center justify-center rounded text-[var(--muted-foreground)] hover:text-[var(--foreground)] cursor-pointer"
            >
              <X className="size-3.5" />
            </button>
          )}
        </div>
      )}
      {explorer.filtering && totalMatches === 0 ? (
        <p className="px-3 py-2 text-[var(--muted-foreground)]">{ui("noFileNamesMatch", { query: explorer.query.trim() })}</p>
      ) : explorer.filtering && !shown.length ? (
        hiddenMatchesNotice
      ) : !explorer.filtering && !shown.length && explorer.hiddenCount > 0 && explorer.newFile === null ? (
        <p className="px-3 py-2 text-[var(--muted-foreground)]">{ui("onlyHiddenFilesAreHere")}</p>
      ) : (
        <>
          <FileTreeView
            files={shown}
            folders={explorer.folders}
            // Matches show wherever they are, inside collapsed folders too.
            allOpen={explorer.filtering}
            reveal={explorer.reveal}
            onRevealed={explorer.revealed}
            onRenamed={explorer.renamed}
            isMuted={(path) => explorer.hideTechnical && isHiddenByRules(path, explorer.hideRules)}
            onNewFileIn={canEdit ? (folder) => explorer.startNewFile(`${folder}/`) : undefined}
            // A folder still shown under a rule (for its open file) is hidden already.
            onHideFolder={setHidingFolder}
            canHideFolder={(folder) =>
              !(
                explorer.hideTechnical &&
                explorer.hideRules.hideFolders &&
                explorer.hideRules.folders.some((rule) => matchesFolderRule(`${folder}/`, rule))
              )
            }
            onImportFolder={canImport ? (folder) => setImporting({ node, folder }) : undefined}
            newFile={
              explorer.newFile !== null && canEdit
                ? {
                    folder: folderOf(explorer.newFile).replace(/\/$/, ""),
                    input: (depth) => (
                      <NewFileInput
                        key={explorer.newFile}
                        initial={explorer.newFile!}
                        depth={depth}
                        onDone={explorer.created}
                        onCancel={explorer.cancelNewFile}
                      />
                    ),
                  }
                : null
            }
          />
          {explorer.filtering && hiddenMatchesNotice}
        </>
      )}
      {hidingFolder !== null && (
        <HideFolderDialog
          folder={hidingFolder}
          onClose={(hidden) => {
            setHidingFolder(null);
            // The row that opened it is gone: go on from the switch that brings it back.
            if (hidden) requestAnimationFrame(() => hideToggle.current?.focus());
          }}
        />
      )}
      {importing && (
        <ImportFolderDialog node={importing.node} folder={importing.folder} onClose={() => setImporting(null)} />
      )}
    </>
  );
}

/** Inline box for a new file's path; Enter creates and opens it, Escape cancels. */
function NewFileInput({
  initial,
  depth,
  onDone,
  onCancel,
}: {
  initial: string;
  depth: number;
  onDone: (path: string) => void;
  onCancel: () => void;
}) {
  const ui = useTranslations("files");
  const { files, create, node, experiment } = useWorkspace();
  const { open } = useWorkbench().editor;
  // Where the user is now, read after the save, which may outlast a move.
  const place = useRef<PlaceId>(null);
  place.current = experiment ? experimentPlace(experiment.id) : node;
  const [value, setValue] = useState(initial);
  const [error, setError] = useState<FileMessage | null>(null);
  // Leaving the box cancels it, except while it creates the file.
  const busy = useRef(false);
  const submit = async () => {
    if (busy.current) return;
    const checked = newFilePath(fileMessage, value, new Set(files.map((f) => f.path)));
    if ("error" in checked) {
      setError(checked.error);
      return;
    }
    busy.current = true;
    try {
      const at = place.current;
      const file = await create(checked.path, "");
      // Moved elsewhere meanwhile: the file is saved where it was made, not here.
      if (place.current !== at) {
        onCancel();
        return;
      }
      onDone(file.path);
      open(file.path);
    } catch (err) {
      setError(fileError(fileMessage, err));
    } finally {
      busy.current = false;
    }
  };
  return (
    <div style={{ paddingLeft: 12 + depth * 12 }} className="pr-2">
      <div className="flex h-7 items-center gap-1.5">
        <FilePlus className="size-4 shrink-0 text-[var(--muted-foreground)]" />
        <input
          autoFocus
          aria-label={ui("newFilePath")}
          title={ui("typeAPathFoldersInIt")}
          value={value}
          onChange={(e) => {
            setValue(e.target.value);
            setError(null);
          }}
          // Select the name without its folder and extension, ready to type over.
          onFocus={(e) => {
            const start = folderOf(initial).length;
            const dot = initial.lastIndexOf(".");
            e.currentTarget.setSelectionRange(start, dot > start ? dot : initial.length);
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (e.key === "Enter") void submit();
            if (e.key === "Escape") onCancel();
          }}
          onBlur={() => !busy.current && onCancel()}
          className="h-6 min-w-0 flex-1 rounded border border-[var(--ring)] bg-[var(--background)] px-1.5 text-[13px] outline-none"
        />
      </div>
      {error && (
        <p role="alert" className="pb-1 pl-5 text-[12px] text-[var(--destructive)]">
          {ui(error.key, error.values)}
        </p>
      )}
    </div>
  );
}

/** The place's files as a folder tree (also nested in the knowledge tree). */
export function FileTree({ files, depth = 0 }: { files: WorkspaceFile[]; depth?: number }) {
  const folders = useCollapsedFolders();
  return <FileTreeView files={files} depth={depth} folders={folders} />;
}

function FileTreeView({
  files,
  depth: start = 0,
  folders: { collapsed, toggle },
  allOpen = false,
  reveal = null,
  onRevealed,
  onRenamed,
  isMuted,
  onNewFileIn,
  onHideFolder,
  canHideFolder,
  onImportFolder,
  newFile = null,
}: {
  files: WorkspaceFile[];
  depth?: number;
  folders: CollapsedFolders;
  /** Shows every folder open without changing what's remembered. */
  allOpen?: boolean;
  /** Scrolls to (and optionally focuses) this file once its row is shown. */
  reveal?: { path: string; at: number; focus?: boolean } | null;
  onRevealed?: () => void;
  onRenamed?: (from: string, to: string) => void;
  isMuted?: (path: string) => boolean;
  /** Adds a "new file here" button to each folder. */
  onNewFileIn?: (folder: string) => void;
  /** Adds a "Hide this folder" button to each folder `canHideFolder` allows. */
  onHideFolder?: (folder: string) => void;
  canHideFolder?: (folder: string) => boolean;
  /** Adds an "Import as Experiment" button to each folder. */
  onImportFolder?: (folder: string) => void;
  /** The new-file box, shown first in its folder (at the top when that isn't here yet). */
  newFile?: { folder: string; input: (depth: number) => ReactNode } | null;
}) {
  const ui = useTranslations("files");
  const tree = useMemo(() => buildTree(files), [files]);
  const newFileAt = useMemo(
    () => (newFile && folderPaths(tree).includes(newFile.folder) ? newFile.folder : ""),
    [newFile, tree],
  );
  const ref = useRef<HTMLDivElement>(null);

  // Once per request, as soon as the row is there: the folders it opened, or
  // the file just created, may only show in a later render. The request is
  // then dropped, so a later remount of the tree doesn't take focus again.
  useEffect(() => {
    if (!reveal) return;
    const row = [...(ref.current?.querySelectorAll<HTMLElement>('[role="treeitem"]') ?? [])].find(
      (el) => el.title === reveal.path,
    );
    if (!row) return;
    onRevealed?.();
    row.scrollIntoView({ block: "nearest" });
    if (reveal.focus !== false) row.focus({ preventScroll: true });
  }, [reveal, collapsed, tree, onRevealed]);

  const render = (folder: Folder, depth: number): ReactNode => (
    <>
      {newFile && newFileAt === folder.path && newFile.input(depth)}
      {folder.folders.map((sub) => {
        const isOpen = allOpen || !collapsed.has(sub.path);
        const Chevron = isOpen ? ChevronDown : ChevronRight;
        return (
          <div key={sub.path} role="group">
            <div className="group flex h-7 items-center pr-2 hover:bg-[var(--secondary)]">
              <button
                type="button"
                aria-expanded={isOpen}
                onClick={() => toggle(sub.path)}
                style={{ paddingLeft: 8 + depth * 12 }}
                className="flex h-full min-w-0 flex-1 items-center gap-1 text-left font-medium cursor-pointer"
              >
                <Chevron className="size-4 shrink-0 text-[var(--muted-foreground)]" />
                <span className="truncate">{sub.name}</span>
              </button>
              {onNewFileIn && (
                <button
                  type="button"
                  aria-label={ui("newFileIn", { path: sub.path })}
                  title={ui("newFileInThisFolder")}
                  onClick={() => onNewFileIn(sub.path)}
                  className="hidden size-5 shrink-0 items-center justify-center rounded text-[var(--muted-foreground)] hover:text-[var(--foreground)] group-hover:flex group-focus-within:flex cursor-pointer"
                >
                  <Plus className="size-3.5" />
                </button>
              )}
              {onImportFolder && (
                <button
                  type="button"
                  aria-label={ui("importAsExperiment", { path: sub.path })}
                  title={ui("importExperimentAction")}
                  onClick={() => onImportFolder(sub.path)}
                  className="hidden size-5 shrink-0 items-center justify-center rounded text-[var(--muted-foreground)] hover:text-[var(--foreground)] group-hover:flex group-focus-within:flex cursor-pointer"
                >
                  <FlaskConical className="size-3.5" />
                </button>
              )}
              {onHideFolder && canHideFolder?.(sub.path) !== false && (
                <button
                  type="button"
                  aria-label={ui("hideFolder", { path: sub.path })}
                  title={ui("hideThisFolder")}
                  onClick={() => onHideFolder(sub.path)}
                  className="hidden size-5 shrink-0 items-center justify-center rounded text-[var(--muted-foreground)] hover:text-[var(--foreground)] group-hover:flex group-focus-within:flex cursor-pointer"
                >
                  <EyeOff className="size-3.5" />
                </button>
              )}
            </div>
            {isOpen && render(sub, depth + 1)}
          </div>
        );
      })}
      {folder.files.map((f) => (
        <FileRow key={f.path} file={f} depth={depth} muted={isMuted?.(f.path)} onRenamed={onRenamed} />
      ))}
    </>
  );

  // Nested in the knowledge tree, this is a group inside that tree.
  return (
    <div ref={ref} role={start ? "group" : "tree"}>
      {render(tree, start)}
    </div>
  );
}

/**
 * Experiments view: every experiment here and below (all of them at the
 * workspace root), newest first; picking one moves into it and opens its report.
 */
function RunList() {
  const placeName = usePlaceName();
  const ui = useTranslations("files");
  const ws = useWorkspace();
  const assistantName = useAssistantName();
  const { editor, notify } = useWorkbench();
  const [adding, setAdding] = useState(false);
  const [listScope, setListScope] = useListScope();
  if (ws.storageMode !== "server") {
    return (
      <p className="px-3 py-2 text-[var(--muted-foreground)]">
        {ui("experimentsNeedServerStorageSetDATABASE")}
      </p>
    );
  }
  // The list shows its own scope, not where the user is: opening an
  // experiment from it leaves it as it was. New ones still start where you are.
  const scope = shownScope(listScope, ws.nodes);
  const runs = experimentsIn(ws.experiments, ws.nodes, scope);
  // You can start one wherever you can see the files.
  const role = ws.node === null ? ws.rootRole : (ws.nodes.find((n) => n.id === ws.node)?.role ?? null);
  const here = placeName(ws.nodes, ws.node);
  const start = async (title: string) => {
    try {
      await ws.createExperiment(ws.node, title);
      setAdding(false);
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), "error");
    }
  };
  return (
    <div>
      <div className="flex items-center gap-1 px-3 pb-1 text-xs text-[var(--muted-foreground)]">
        <ScopeChip scope={scope} onChange={setListScope} />
        {ws.experiment?.access === "writer" && (
          <IconButton label={ui("addFilesTo", { title: ws.experiment.title })} onClick={() => editor.open(EXPERIMENT_TAB)}>
            <Upload className="size-4" />
          </IconButton>
        )}
        {runs.length > 0 && (
          <IconButton label={ui("compareExperiments")} onClick={() => editor.open(RUNS_TAB)}>
            <Table2 className="size-4" />
          </IconButton>
        )}
        {role && (
          <IconButton label={ui("newExperimentIn", { here })} onClick={() => setAdding(true)}>
            <Plus className="size-4" />
          </IconButton>
        )}
      </div>
      {scope.node !== null && (
        <label className="flex items-center gap-1.5 px-3 pb-1 text-xs text-[var(--muted-foreground)]">
          <input
            type="checkbox"
            checked={scope.descendants}
            onChange={(e) => setListScope({ ...scope, descendants: e.target.checked })}
          />
          {ui("includeSubLevels")}
        </label>
      )}
      {adding && <RunTitleInput onSubmit={(t) => void start(t)} onCancel={() => setAdding(false)} />}
      {runs.length ? (
        <ul aria-label={ui("experiments")} data-testid="run-list">
          {runs.map((e) => (
            <RunRow
              key={e.id}
              title={e.title}
              detail={[scope.node === e.nodeId ? null : placeName(ws.nodes, e.nodeId), e.mine ? null : e.maintainerName]
                .filter(Boolean)
                .join(" · ")}
              badges={
                <>
                  <StateBadge state={e.state} />
                  <StatusBadge status={e.status} />
                </>
              }
              current={ws.experiment?.id === e.id}
              onPick={() => void ws.enterExperiment(e.id)}
            />
          ))}
        </ul>
      ) : (
        !adding && (
          <p className="px-3 py-2 text-[var(--muted-foreground)]">
            {ui("noExperiments", { scope: scope.node === null ? "all" : "here", assistantName })}
          </p>
        )
      )}
      <RecentlyDeleted />
    </div>
  );
}

/**
 * What the experiment list shows: every experiment, or a node's, as a chip
 * whose ✕ goes back to all of them.
 */
function ScopeChip({ scope, onChange }: { scope: ListScope; onChange: (scope: ListScope, keepAll?: boolean) => void }) {
  const placeName = usePlaceName();
  const ui = useTranslations("files");
  const ws = useWorkspace();
  if (scope.node === null) {
    return (
      <span data-testid="list-scope" className="min-w-0 flex-1 truncate">
        {ui("allExperiments")}
      </span>
    );
  }
  const name = placeName(ws.nodes, scope.node);
  return (
    <span className="flex min-w-0 flex-1">
      <span
        data-testid="list-scope"
        className="flex min-w-0 items-center gap-1 rounded-full bg-[var(--secondary)] py-0.5 pr-0.5 pl-2 text-[var(--foreground)]"
      >
        <span className="truncate">
          {ui("in")} {name}
          {scope.descendants ? ui("includingSubLevels") : ""}
        </span>
        <button
          type="button"
          aria-label={ui("showAllExperiments")}
          title={ui("showAllExperiments")}
          onClick={() => onChange(ALL_EXPERIMENTS, true)}
          className="flex size-4 shrink-0 items-center justify-center rounded-full hover:bg-[var(--background)] cursor-pointer"
        >
          <X className="size-3" />
        </button>
      </span>
    </span>
  );
}

function RunTitleInput({ onSubmit, onCancel }: { onSubmit: (title: string) => void; onCancel: () => void }) {
  const ui = useTranslations("files");
  const [value, setValue] = useState("");
  return (
    <div className="flex h-7 items-center px-3">
      <input
        autoFocus
        aria-label={ui("newExperimentTitle")}
        placeholder={ui("newExperimentTitle")}
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key === "Enter" && value.trim()) onSubmit(value);
          if (e.key === "Escape") onCancel();
        }}
        onBlur={onCancel}
        className="h-6 w-full rounded border border-[var(--ring)] bg-[var(--background)] px-1.5 text-[13px] outline-none"
      />
    </div>
  );
}

function RunRow({
  title,
  detail,
  badges,
  current,
  onPick,
}: {
  title: string;
  detail: string;
  badges: ReactNode;
  current: boolean;
  onPick: () => void;
}) {
  const ui = useTranslations("files");
  return (
    <li>
      <button
        type="button"
        aria-current={current ? "true" : undefined}
        title={ui("open", { title })}
        onClick={onPick}
        className={cn(
          "flex w-full items-start gap-2 px-3 py-1.5 text-left cursor-pointer",
          current ? "bg-[var(--accent)] text-[var(--accent-foreground)]" : "hover:bg-[var(--secondary)]",
        )}
      >
        <FlaskConical className="mt-0.5 size-4 shrink-0 text-[var(--muted-foreground)]" />
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-1.5">
            <span className="truncate font-medium">{title}</span>
            {badges}
          </span>
          {detail && <span className="block truncate text-xs text-[var(--muted-foreground)]">{detail}</span>}
        </span>
      </button>
    </li>
  );
}

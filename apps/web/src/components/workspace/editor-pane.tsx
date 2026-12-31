"use client";

import { useWorkspaceFormat } from "@/i18n/use-workspace-format";
import { useTranslations } from "next-intl";

import { useEffect, useRef, useState } from "react";
import { Bot, Brain, Code, Download, Eye, FileDiff, FlaskConical, ListOrdered, Lock, Pencil, Puzzle, Sparkles, Store, Table2, TriangleAlert, X } from "lucide-react";
import { defaultRehypePlugins, defaultRemarkPlugins, Streamdown } from "streamdown";
import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { useAssistantName } from "./assistant-name";
import { parseCsv } from "./csv";
import { downloadWorkspaceFile } from "./download";
import { ExperimentPanel, usePlaceName, RunsPanel } from "./experiment-panel";
import { FileIcon } from "./file-icon";
import { leaveUnopenedLink, noAccessText, useUnopenedLink, type UnopenedLink } from "./link-access";
import { useListScope } from "./list-scope";
import { Centered, CodePreview, HtmlPreview, MediaPreview, NoPreview, PreviewWidthButton } from "./file-previews";
import { SimilarityPanel } from "./similarity-panel";
import { MemoryEditor } from "./memory";
import { fileError } from "./file-error";
import { fileMessage, type FileMessage } from "@/i18n/message-ref";
import { readOnlyReason } from "./read-only";
import { Diff, ReviewPanel } from "./review-panel";
import { hasRole } from "./roles";
import { ALL_EXPERIMENTS } from "./runs";
import { blocksForLines, lineOffsets, localImagesOnly, remarkSoftBreaks, sourceLines, type LineRange } from "./file-refs";
import { PluginInspector } from "./plugin-inspector";
import { PluginStudio } from "./plugin-studio";
import { PluginHubTab } from "./skill-hub";
import { useSkills } from "./skills";
import { SkillStudio } from "./skill-studio";
import { experimentPlace, type PlaceId } from "./server-files";
import { useWorkspace } from "./store";
import { useWorkbench } from "./workbench";
import {
  EXPERIMENT_TAB,
  extension,
  fileName,
  isBuiltInTab,
  isMarkdown,
  isPluginStudioTab,
  isPluginTab,
  isSkillTab,
  MEMORY_TAB,
  PLUGIN_HUB_TAB,
  pluginIdFromTab,
  pluginStudioIdFromTab,
  previewKind,
  REVIEW_TAB,
  RUNS_TAB,
  SIMILARITY_TAB,
  skillNameFromTab,
  type WorkspaceFile,
} from "./types";

const BUILT_IN_TABS = {
  [EXPERIMENT_TAB]: { label: "experiment", icon: FlaskConical },
  [REVIEW_TAB]: { label: "proposedChanges", icon: FileDiff },
  [RUNS_TAB]: { label: "experiments", icon: Table2 },
  [SIMILARITY_TAB]: { label: "similarity", icon: ListOrdered },
  [MEMORY_TAB]: { label: "memory", icon: Brain },
} as const;

type Mode = "preview" | "edit";

// Streamdown's defaults, with images from other servers turned into links before its
// harden step, the last of them.
const { harden, ...beforeHarden } = defaultRehypePlugins;
const SKILL_REMARK_PLUGINS = [...Object.values(defaultRemarkPlugins), remarkSoftBreaks];
const PREVIEW_REHYPE_PLUGINS = [...Object.values(beforeHarden), localImagesOnly, harden, sourceLines];

// Text files with a rendered view besides the editor.
const RENDERED = new Set(["markdown", "table", "html", "code"]);

function canPreview(file: WorkspaceFile) {
  return RENDERED.has(previewKind(file));
}

export function EditorPane() {
  const fmt = useWorkspaceFormat();
  const placeName = usePlaceName();
  const ui = useTranslations("files");
  const plugins = useTranslations("plugins");
  const studio = useTranslations("studio");
  const ws = useWorkspace();
  const { plugins: pluginList } = useSkills();
  const { notify } = useWorkbench();
  const assistantName = useAssistantName();
  const { tabs, active, activeFile, getFile, loadFile, open, close, canEdit, proposals, node, experiment, storageMode } = ws;
  const unopened = useUnopenedLink();
  const [downloading, setDownloading] = useState(false);
  // Why this place's files can't change, when they can't.
  const reason = canEdit
    ? null
    : readOnlyReason(ui, {
        experiment,
        placeRole: ws.placeRole,
        placeName: placeName(ws.nodes, node),
        canRerun: hasRole(node === null ? ws.rootRole : (ws.nodes.find((n) => n.id === node)?.role ?? null), "viewer"),
      });
  // Changes proposed to the open file, waiting for review.
  const pending = activeFile && !experiment
    ? proposals.filter((p) => p.node === node && p.path === activeFile.path)
    : [];
  // Remembered per file; empty files start in edit mode so new notes are typeable.
  const [modes, setModes] = useState<Record<string, Mode>>({});
  const tabsRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    tabsRef.current
      ?.querySelector('[aria-selected="true"]')
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [active]);
  const mode: Mode | null =
    activeFile && canPreview(activeFile)
      ? (modes[activeFile.path] ?? (activeFile.content || activeFile.unloaded || !canEdit ? "preview" : "edit"))
      : null;

  const placeRef = useRef<PlaceId>(experiment ? experimentPlace(experiment.id) : node);
  placeRef.current = experiment ? experimentPlace(experiment.id) : node;

  const downloadActive = async () => {
    if (!activeFile || downloading) return;
    setDownloading(true);
    try {
      await downloadWorkspaceFile(activeFile, loadFile, () => placeRef.current);
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setDownloading(false);
    }
  };

  return (
    <section aria-label={ui("editor")} className="flex h-full min-h-0 min-w-0 flex-col bg-[var(--background)]">
      <div className="flex h-10 shrink-0 items-stretch border-b border-[var(--border)] bg-[var(--secondary)]">
        <div ref={tabsRef} role="tablist" className="flex min-w-0 flex-1 overflow-x-auto">
          {tabs.map((tab) => {
            const skillTabName = isSkillTab(tab) ? skillNameFromTab(tab) : null;
            const pluginStudioId = isPluginStudioTab(tab) ? pluginStudioIdFromTab(tab) : null;
            const pluginTabId = isPluginTab(tab) ? pluginIdFromTab(tab) : null;
            const builtIn =
              tab === PLUGIN_HUB_TAB
                ? { label: plugins("browse"), icon: Store }
                : pluginStudioId !== null
                  ? (() => {
                      if (!pluginStudioId) {
                        return { label: studio("newPlugin"), icon: Puzzle };
                      }
                      const found = pluginList.find((p) => p.id === pluginStudioId);
                      const fallbackName = pluginStudioId.includes(":")
                        ? pluginStudioId.slice(pluginStudioId.indexOf(":") + 1)
                        : pluginStudioId;
                      return { label: `${found?.title ?? fallbackName} (${studio("studioShort")})`, icon: Puzzle };
                    })()
                  : pluginTabId !== null
                    ? (() => {
                        if (pluginTabId.startsWith("skill:")) {
                          return { label: `/${pluginTabId.slice("skill:".length)}`, icon: Sparkles };
                        }
                        const found = pluginList.find((p) => p.id === pluginTabId);
                        const fallbackName = pluginTabId.includes(":")
                          ? pluginTabId.slice(pluginTabId.indexOf(":") + 1)
                          : pluginTabId;
                        return { label: found?.title ?? fallbackName, icon: Puzzle };
                      })()
                    : skillTabName !== null
                      ? { label: skillTabName ? `/${skillTabName}` : plugins("new"), icon: Sparkles }
                      : isBuiltInTab(tab)
                        ? { ...BUILT_IN_TABS[tab], label: ui(BUILT_IN_TABS[tab].label) }
                        : null;
            const file = builtIn ? null : getFile(tab);
            const selected = tab === active;
            return (
              <div
                key={tab}
                role="tab"
                aria-selected={selected}
                tabIndex={0}
                title={builtIn?.label ?? tab}
                onClick={() => open(tab)}
                onKeyDown={(e) => e.key === "Enter" && open(tab)}
                onAuxClick={(e) => e.button === 1 && close(tab)}
                className={cn(
                  "group flex shrink-0 cursor-pointer items-center gap-1.5 border-r border-[var(--border)] pl-3 pr-1.5 text-[13px]",
                  selected
                    ? "bg-[var(--background)] text-[var(--foreground)] shadow-[inset_0_2px_0_var(--cpk-lilac-400)]"
                    : "text-[var(--muted-foreground)] hover:text-[var(--foreground)]",
                )}
              >
                {builtIn ? (
                  <builtIn.icon className="size-3.5" />
                ) : file ? (
                  <FileIcon file={file} className="size-3.5" />
                ) : null}
                <span className="max-w-[180px] truncate">{builtIn?.label ?? fileName(tab)}</span>
                <button
                  type="button"
                  aria-label={studio("closeTab")}
                  onClick={(e) => {
                    e.stopPropagation();
                    close(tab);
                  }}
                  className={cn(
                    "flex size-5 items-center justify-center rounded hover:bg-[var(--muted)] cursor-pointer",
                    selected ? "opacity-100" : "opacity-0 group-hover:opacity-100",
                  )}
                >
                  <X className="size-3.5" />
                </button>
              </div>
            );
          })}
        </div>
      </div>

      {activeFile && !unopened && (
        <div className="flex h-9 shrink-0 items-center gap-3 border-b border-[var(--border)] px-4 text-xs text-[var(--muted-foreground)]">
          <span className="truncate font-[family-name:var(--font-code)]">{activeFile.path}</span>
          {activeFile.author === "agent" && (
            <span className="flex items-center gap-1 rounded-full bg-[var(--accent)] px-2 py-0.5 text-[var(--accent-foreground)]">
              <Bot className="size-3" /> {ui("writtenBy", { assistantName })}
            </span>
          )}
          {!canEdit && (
            <span
              data-testid="read-only-badge"
              title={reason?.detail}
              className="flex min-w-0 items-center gap-1 rounded-full border border-[var(--border)] px-2 py-0.5"
            >
              <Lock className="size-3 shrink-0" /> <span className="truncate">{reason?.label ?? ui("readOnly")}</span>
            </span>
          )}
          {pending.length > 0 && (
            <button
              type="button"
              onClick={() => open(REVIEW_TAB)}
              className="flex shrink-0 items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-amber-800 hover:bg-amber-500/25 cursor-pointer dark:text-amber-300"
            >
              <FileDiff className="size-3" />
              {pending.length === 1 && pending[0].author === "agent"
                ? ui("agentReview", { assistantName })
                : ui("proposedChangesReview", { count: pending.length })}
            </button>
          )}
          <span className="ml-auto shrink-0 max-sm:hidden">
            {fmt.when(activeFile.updatedAt)}
          </span>
          <IconButton
            data-testid="download-active-file"
            aria-label={ui("downloadPath", { path: activeFile.path })}
            title={ui("download")}
            disabled={downloading}
            onClick={() => void downloadActive()}
          >
            <Download />
          </IconButton>
          {mode === "preview" && previewKind(activeFile) !== "html" && (
            <PreviewWidthButton />
          )}
          {mode && (
            <div role="group" aria-label={ui("viewMode")} className="flex shrink-0 rounded-md border border-[var(--border)] p-0.5">
              {(["preview", "edit"] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  aria-pressed={mode === m}
                  onClick={() => setModes((s) => ({ ...s, [activeFile.path]: m }))}
                  className={cn(
                    "flex items-center gap-1 rounded px-2 py-0.5 capitalize cursor-pointer",
                    mode === m && "bg-[var(--secondary)] text-[var(--foreground)]",
                  )}
                >
                  {m === "preview" ? (
                    <Eye className="size-3" />
                  ) : canEdit ? (
                    <Pencil className="size-3" />
                  ) : (
                    <Code className="size-3" />
                  )}
                  {ui(m === "edit" && !canEdit ? "source" : m === "edit" ? "editMode" : "preview")}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {activeFile && !unopened && ws.conflicts.includes(activeFile.path) && (
        <SaveConflict key={activeFile.path} file={activeFile} />
      )}

      <div className="@container min-h-0 flex-1 overflow-auto">
        {unopened ? (
          <LinkNoAccess link={unopened} />
        ) : active === EXPERIMENT_TAB ? (
          <ExperimentPanel />
        ) : active === REVIEW_TAB ? (
          <ReviewPanel />
        ) : active === SIMILARITY_TAB ? (
          <SimilarityPanel key={ws.node} />
        ) : active === RUNS_TAB ? (
          <RunsPanel />
        ) : active === MEMORY_TAB ? (
          <MemoryEditor />
        ) : active === PLUGIN_HUB_TAB ? (
          <PluginHubTab />
        ) : pluginStudioIdFromTab(active) !== null ? (
          <PluginStudio key={active!} pluginId={pluginStudioIdFromTab(active)!} />
        ) : pluginIdFromTab(active) !== null ? (
          <PluginInspector key={active!} pluginId={pluginIdFromTab(active)!} />
        ) : skillNameFromTab(active) !== null ? (
          <SkillStudio key={active!} skillName={skillNameFromTab(active)!} />
        ) : storageMode === "loading" ? (
          <FileLoading label={ws.storageDown ? ui("waitingForTheStorageServer") : undefined} />
        ) : activeFile?.unloaded ? (
          <UnloadedFile key={activeFile.path} path={activeFile.path} />
        ) : activeFile ? (
          <FileView key={activeFile.path} file={activeFile} mode={mode} />
        ) : (
          <EmptyState />
        )}
      </div>
    </section>
  );
}

/**
 * Shown over a file whose save the server refused because someone else saved
 * (or deleted) it while it was being edited here. Nothing more
 * is sent for the file until the user picks a version; both stay in its history.
 */
function SaveConflict({ file }: { file: WorkspaceFile }) {
  const ui = useTranslations("files");
  const { resolveConflict, theirVersion } = useWorkspace();
  // undefined: not asked for (or still loading); null: the file was deleted there.
  const [theirs, setTheirs] = useState<string | null | undefined>(undefined);
  const [comparing, setComparing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<FileMessage | null>(null);

  const attempt = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (err) {
      setError(fileError(fileMessage, err));
    } finally {
      setBusy(false);
    }
  };
  const compare = () => {
    if (comparing) return setComparing(false);
    setComparing(true);
    setTheirs(undefined);
    void attempt(async () => setTheirs(await theirVersion(file.path)));
  };
  const button =
    "flex h-7 items-center rounded-md border px-2 cursor-pointer disabled:cursor-default disabled:opacity-50";

  return (
    <div
      role="alert"
      data-testid="save-conflict"
      className="shrink-0 border-b border-amber-500/40 bg-amber-500/10 text-xs"
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-4 py-2">
        <TriangleAlert className="size-3.5 shrink-0 text-amber-700 dark:text-amber-400" />
        <span className="min-w-0 flex-1 basis-64">
          {ui("someoneElseChangedThisFileWhile")}
        </span>
        <span className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            aria-pressed={comparing}
            onClick={compare}
            className={cn(button, "border-[var(--border)] bg-[var(--background)] hover:bg-[var(--secondary)]")}
          >
            {comparing ? ui("hideComparison") : ui("compare")}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void attempt(() => resolveConflict(file.path, "theirs"))}
            className={cn(button, "border-[var(--border)] bg-[var(--background)] hover:bg-[var(--secondary)]")}
          >
            {ui("useTheirs")}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void attempt(() => resolveConflict(file.path, "mine"))}
            className={cn(button, "border-transparent bg-[var(--primary)] text-[var(--primary-foreground)] hover:opacity-90")}
          >
            {ui("keepMine")}
          </button>
        </span>
      </div>
      {error && <p className="px-4 pb-2 text-red-500">{ui(error.key, error.values)}</p>}
      {comparing && !error && (
        <div data-testid="save-conflict-diff" className="max-h-64 overflow-auto border-t border-amber-500/40 bg-[var(--background)]">
          {theirs === undefined ? (
            <p className="px-4 py-2 text-[var(--muted-foreground)]">{ui("loadingTheirVersion")}</p>
          ) : theirs === null ? (
            <p className="px-4 py-2 text-[var(--muted-foreground)]">
              {ui("theFileWasDeletedKeepMine")}
            </p>
          ) : (
            <>
              <p className="px-4 pt-2 text-[var(--muted-foreground)]">
                {ui("fromTheirVersionToYoursRed")}
              </p>
              <Diff before={theirs} after={file.content} />
            </>
          )}
        </div>
      )}
    </div>
  );
}

function FileView({ file, mode }: { file: WorkspaceFile; mode: Mode | null }) {
  const ui = useTranslations("files");
  const { write, setSelection, reveal, canEdit } = useWorkspace();
  const { layout } = useWorkbench();
  const previewRef = useRef<HTMLElement>(null);
  const editorRef = useRef<HTMLTextAreaElement>(null);
  const lines = reveal?.path === file.path ? reveal.lines : null;

  // Lines a chat reference points at (file-refs.ts): highlighted in the preview,
  // selected in the editor. Switching modes shows them again in the new view.
  useEffect(() => {
    if (!lines) return;
    if (previewRef.current) return highlightLines(previewRef.current, lines);
    if (editorRef.current) selectLines(editorRef.current, lines);
  }, [lines, mode]);

  const captureSelection = () => setSelection(window.getSelection()?.toString().trim() ?? "");

  const kind = previewKind(file);
  if (kind === "image" || kind === "pdf" || kind === "audio" || kind === "video") {
    return <MediaPreview file={file} kind={kind} />;
  }
  if (kind === "none") return <NoPreview file={file} />;
  if (mode === "preview" && kind === "html") return <HtmlPreview file={file} />;

  if (mode === "preview") {
    return (
      <article
        ref={previewRef}
        data-testid="file-preview"
        onMouseUp={captureSelection}
        onKeyUp={captureSelection}
        className={cn(
          "mx-auto w-full px-4 py-8 text-[15px] leading-relaxed @min-[640px]:px-6 @min-[1400px]:px-10",
          layout.previewWidth === "narrow" ? "max-w-3xl" : kind === "markdown" && "max-w-[1440px]",
        )}
      >
        {kind === "markdown" ? (
          <Markdown text={file.content} skill={fileName(file.path) === "SKILL.md"} />
        ) : kind === "code" ? (
          <CodePreview file={file} />
        ) : (
          <div className="overflow-x-auto">
            <CsvTable text={file.content} separator={extension(file.path) === "tsv" ? "\t" : ","} />
          </div>
        )}
      </article>
    );
  }

  return (
    <textarea
      ref={editorRef}
      data-testid="file-editor"
      aria-label={ui("edit", { path: file.path })}
      value={file.content}
      readOnly={file.moving || !canEdit}
      spellCheck={isMarkdown(file)}
      autoFocus={!file.content && canEdit}
      placeholder={canEdit ? ui("startTyping") : ""}
      onChange={(e) => {
        if (!file.moving && canEdit) write(file.path, e.target.value);
      }}
      onSelect={(e) => {
        const t = e.currentTarget;
        setSelection(t.value.slice(t.selectionStart, t.selectionEnd).trim());
      }}
      className="block h-full w-full resize-none bg-transparent px-8 py-6 font-[family-name:var(--font-code)] text-[13px] leading-6 outline-none"
    />
  );
}

/** Markdown with YAML front matter (as in SKILL.md) shown as a metadata card. */
function Markdown({ text, skill }: { text: string; skill: boolean }) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  const frontMatter = match?.[0] ?? "";
  const meta = match?.[1]
    .split(/\r?\n/)
    .map((line) => /^([\w-]+):\s*(.*)$/.exec(line))
    .filter((m): m is RegExpExecArray => Boolean(m));
  return (
    <>
      {meta && meta.length > 0 && (
        <dl
          data-line={1}
          data-line-end={frontMatter.trimEnd().split(/\r?\n/).length}
          className="mb-6 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 rounded-lg border border-[var(--border)] bg-[var(--secondary)] px-4 py-3 text-sm"
        >
          {meta.map(([, key, value]) => (
            <div key={key} className="contents">
              <dt className="font-[family-name:var(--font-code)] text-[var(--muted-foreground)]">{key}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      )}
      {/* Static mode parses the whole text at once, so source positions are file
          lines; blanking the front matter (not cutting it) keeps them that way. */}
      <Streamdown
        mode="static"
        remarkPlugins={skill ? SKILL_REMARK_PLUGINS : undefined}
        rehypePlugins={PREVIEW_REHYPE_PLUGINS}
      >
        {frontMatter.replace(/[^\r\n]/g, "") + text.slice(frontMatter.length)}
      </Streamdown>
    </>
  );
}

function CsvTable({ text, separator }: { text: string; separator: string }) {
  const [head, ...body] = parseCsv(text, separator);
  return (
    <table className="w-full border-collapse text-sm">
      <thead>
        <tr data-line={head?.lines.start} data-line-end={head?.lines.end}>
          {head?.cells.map((cell, i) => (
            <th key={i} className="border-b-2 border-[var(--border)] px-3 py-2 text-left font-semibold">
              {cell}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {body.map((row, r) => (
          <tr key={r} data-line={row.lines.start} data-line-end={row.lines.end}>
            {row.cells.map((cell, i) => (
              <td key={i} className="whitespace-pre-line border-b border-[var(--border)] px-3 py-2">
                {cell}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/**
 * Marks the preview blocks `lines` came from and centers the first; returns the undo.
 * Highlighted code renders after a moment, so this waits for its lines to appear.
 */
function highlightLines(root: HTMLElement, lines: LineRange) {
  let undo = () => {};
  const apply = () => {
    // Each line of a code preview is a block of its own.
    root.querySelectorAll<HTMLElement>('[data-testid="code-preview"] code > span').forEach((el, i) => {
      el.dataset.line = el.dataset.lineEnd = String(i + 1);
    });
    const blocks = Array.from(root.querySelectorAll<HTMLElement>("[data-line]"));
    if (blocks.length === 0) return false;
    const spans = blocks.map((el) => ({ start: Number(el.dataset.line), end: Number(el.dataset.lineEnd) }));
    const hits = blocksForLines(spans, lines).map((i) => blocks[i]);
    hits.forEach((el) => (el.dataset.revealed = ""));
    hits[0]?.scrollIntoView({ block: "center" });
    undo = () => hits.forEach((el) => delete el.dataset.revealed);
    return true;
  };
  if (apply()) return () => undo();
  const observer = new MutationObserver(() => apply() && observer.disconnect());
  observer.observe(root, { childList: true, subtree: true });
  return () => {
    observer.disconnect();
    undo();
  };
}

/** Selects `lines` in the editor and scrolls them a third of the way down. */
function selectLines(textarea: HTMLTextAreaElement, lines: LineRange) {
  const range = lineOffsets(textarea.value, lines);
  if (!range) return;
  textarea.focus({ preventScroll: true });
  textarea.setSelectionRange(...range);
  textarea.scrollTop = lineTop(textarea, range[0]) - textarea.clientHeight / 3;
}

const MIRRORED_STYLES = [
  "fontFamily", "fontSize", "fontStyle", "fontWeight", "letterSpacing", "lineHeight",
  "tabSize", "wordSpacing", "paddingTop", "paddingRight", "paddingLeft",
] as const;

/** How far below the top of the textarea's content the line holding `index` starts, wrapping included. */
function lineTop(textarea: HTMLTextAreaElement, index: number) {
  const style = getComputedStyle(textarea);
  const mirror = document.createElement("div");
  for (const prop of MIRRORED_STYLES) mirror.style[prop] = style[prop];
  Object.assign(mirror.style, {
    position: "absolute",
    visibility: "hidden",
    boxSizing: "border-box",
    width: `${textarea.clientWidth}px`,
    whiteSpace: "pre-wrap",
    overflowWrap: "break-word",
  });
  mirror.textContent = textarea.value.slice(0, index);
  const marker = mirror.appendChild(document.createElement("span"));
  marker.textContent = "\u200b";
  document.body.append(mirror);
  const top = marker.offsetTop;
  mirror.remove();
  return top;
}

/** Shown instead of this browser's copy of a file until storage has answered. */
function FileLoading({ label }: { label?: string }) {
  const ui = useTranslations("files");
  return (
    <Centered>
      <div role="status" data-testid="file-loading" className="flex items-center gap-2">
        <Spinner size="sm" />
        {label ?? ui("loadingFiles")}
      </div>
    </Centered>
  );
}

/** A file only listed so far: fetches its content, which then replaces this. */
function UnloadedFile({ path }: { path: string }) {
  const ui = useTranslations("files");
  const { loadFile } = useWorkspace();
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    loadFile(path).catch((err: unknown) => {
      console.error("[workspace] file failed to load:", err);
      if (live) setError(path);
    });
    return () => {
      live = false;
    };
  }, [loadFile, path, attempt]);
  if (!error) return <FileLoading label={ui("loading", { value: fileName(path) })} />;
  return (
    <Centered>
      <p className="mb-2">{ui("couldnTLoad", { value: fileName(error) })}</p>
      <button
        type="button"
        onClick={() => {
          setError(null);
          setAttempt((n) => n + 1);
        }}
        className="rounded-md border border-[var(--border)] px-3 py-1 text-[var(--foreground)] hover:bg-[var(--secondary)] cursor-pointer"
      >
        {ui("tryAgain")}
      </button>
    </Centered>
  );
}

/**
 * A link you can't open (link-access.ts): one page for "doesn't exist" and
 * "isn't shared with you", like the workspace's own (app/w/[slug]/page.tsx),
 * naming nothing about what the link points at. Home goes to the workspace's
 * root with every experiment listed.
 */
function LinkNoAccess({ link }: { link: UnopenedLink }) {
  const ui = useTranslations("files");
  const { enterNode } = useWorkspace();
  const { sidebar } = useWorkbench();
  const [, setListScope] = useListScope();
  const text = noAccessText(link);
  const title = ui(text.title);
  return (
    <Centered>
      <div data-testid="link-no-access" role="region" aria-label={title}>
        <Lock className="mx-auto mb-3 size-5" aria-hidden />
        <h2 className="mb-1 text-base font-semibold text-[var(--foreground)]">{title}</h2>
        <p className="mb-4">{ui(text.detail)}</p>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => {
            leaveUnopenedLink();
            setListScope(ALL_EXPERIMENTS);
            void enterNode(null);
            sidebar.show("runs");
          }}
        >
          {ui("goToTheWorkspaceHome")}
        </Button>
      </div>
    </Centered>
  );
}

function EmptyState() {
  const ui = useTranslations("files");
  const assistantName = useAssistantName();
  return (
    <Centered>
      <p className="mb-1 text-base font-semibold text-[var(--foreground)]">{ui("noFileOpen")}</p>
      {ui("emptyEditor", { assistantName })}
    </Centered>
  );
}

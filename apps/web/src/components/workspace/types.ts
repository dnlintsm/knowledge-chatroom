/**
 * Workspace model: a flat list of files keyed by path. The top-level folder of
 * a path decides what kind of item it is, which the left rail groups by.
 *
 * Files use optional agent-backed storage, with a browser-local fallback
 * (see store.tsx and docs/architecture/overview.md).
 */

import { extension, isTextFile as isTextContent, mimeForPath } from "@knowledge-chatroom/contracts/files";
import type { LocalFile } from "@knowledge-chatroom/contracts/storage-contract";

/**
 * A workspace file. With server storage, a text file is only listed until it
 * is opened (or otherwise needed): it is `unloaded`, with empty content, until
 * the store fetches it (store.tsx).
 */
export type WorkspaceFile = LocalFile & {
  unloaded?: true;
  /** Being renamed: held still until the server has moved it (store.tsx). Never saved. */
  moving?: true;
};
export { extension, KIND_FOLDERS, kindForPath, mimeForPath, type FileKind } from "@knowledge-chatroom/contracts/files";

/** An edit, rename or delete of a file while it is being renamed. */
export class FileMovingError extends Error {
  constructor(readonly path: string) {
    super(`${path} is being renamed; try again in a moment`);
    this.name = "FileMovingError";
  }
}

/** A write or rename refused after access changed. */
export class FileAccessDeniedError extends Error {
  constructor(readonly path: string) {
    super(`You can't change files here (${path})`);
    this.name = "FileAccessDeniedError";
  }
}

/** A create-only write to a path that already has a file. */
export class FileExistsError extends Error {
  constructor(readonly path: string) {
    super(`${path} already exists`);
    this.name = "FileExistsError";
  }
}

/**
 * A save that named the version it replaces, when the server holds another one
 * by now: someone else saved (or deleted) the file meanwhile.
 */
export class FileChangedError extends Error {
  /** `sha256`: the server's version now; null when the file is gone there. */
  constructor(
    readonly path: string,
    readonly sha256: string | null,
    message = `${path} changed on the server since it was opened here`,
  ) {
    super(message);
    this.name = "FileChangedError";
  }
}

/** A tab in the middle pane: a file path, or one of the built-in tabs below. */
export type TabId = string;
/** The current experiment's hypothesis, params and results. */
export const EXPERIMENT_TAB: TabId = "::experiment";
/** Proposed changes to this place's files, waiting for review. */
export const REVIEW_TAB: TabId = "::review";
/** The runs here and below, side by side. */
export const RUNS_TAB: TabId = "::runs";
export const SIMILARITY_TAB: TabId = "::similarity";
/** One of your memory notes, to read and edit (memory.tsx). */
export const MEMORY_TAB: TabId = "::memory";
/** Skill Studio tab: blank onboarding (::skill) or a specific skill (::skill:<name>). */
export const NEW_SKILL_TAB: TabId = "::skill";
export const skillTab = (name: string): TabId => `::skill:${name}`;
export const isSkillTab = (tab: TabId): boolean =>
  tab === NEW_SKILL_TAB || tab.startsWith("::skill:");
export const skillNameFromTab = (tab: TabId | null): string | null =>
  tab === NEW_SKILL_TAB
    ? ""
    : tab && tab.startsWith("::skill:")
      ? tab.slice("::skill:".length)
      : null;
/** Plugin Hub browser tab in the center editor pane. */
export const PLUGIN_HUB_TAB: TabId = "::plugin-hub";
/** Plugin Studio tab: new plugin package (::plugin-studio) or a specific plugin (::plugin-studio:<pluginId>). */
export const NEW_PLUGIN_TAB: TabId = "::plugin-studio";
export const pluginStudioTab = (id: string): TabId => `::plugin-studio:${id}`;
export const isPluginStudioTab = (tab: TabId): boolean =>
  tab === NEW_PLUGIN_TAB || tab.startsWith("::plugin-studio:");
export const pluginStudioIdFromTab = (tab: TabId | null): string | null =>
  tab === NEW_PLUGIN_TAB
    ? ""
    : tab && tab.startsWith("::plugin-studio:")
      ? tab.slice("::plugin-studio:".length)
      : null;
/** Plugin Inspector tab in the center editor pane (::plugin:<pluginId> or ::plugin:skill:<name>). */
export const pluginTab = (id: string): TabId => `::plugin:${id}`;
export const isPluginTab = (tab: TabId): boolean => tab.startsWith("::plugin:");
export const pluginIdFromTab = (tab: TabId | null): string | null =>
  tab && tab.startsWith("::plugin:") ? tab.slice("::plugin:".length) : null;
/** Tabs that aren't files. */
export const isBuiltInTab = (tab: TabId) =>
  tab === EXPERIMENT_TAB ||
  tab === REVIEW_TAB ||
  tab === RUNS_TAB ||
  tab === SIMILARITY_TAB ||
  tab === MEMORY_TAB ||
  tab === PLUGIN_HUB_TAB ||
  isPluginStudioTab(tab) ||
  isSkillTab(tab) ||
  isPluginTab(tab);

export function fileName(path: string) {
  return path.split("/").pop() ?? path;
}

export function isTextFile(file: Pick<WorkspaceFile, "mime" | "path">) {
  // UI image previews retain data/HTTP URLs; SVG text remains readable by the agent.
  return isTextContent(file.path, file.mime, false);
}

export function isMarkdown(file: Pick<WorkspaceFile, "mime" | "path">) {
  return file.mime === "text/markdown" || ["md", "markdown"].includes(extension(file.path));
}

/** How the editor pane shows a file. */
export type PreviewKind =
  | "markdown" | "table" | "html" | "code" | "text"
  | "image" | "pdf" | "audio" | "video" | "none";

// Extensions whose preview is highlighted source; others that are text stay plain.
const CODE_LANGUAGES: Record<string, string> = {
  ts: "ts", tsx: "tsx", mts: "ts", cts: "ts", js: "js", jsx: "jsx", mjs: "js", cjs: "js",
  py: "py", json: "json", jsonl: "jsonl", ipynb: "json", yaml: "yaml", yml: "yaml",
  toml: "toml", xml: "xml", css: "css", scss: "scss", less: "less", sql: "sql",
  sh: "sh", bash: "sh", zsh: "sh", ps1: "powershell", bat: "bat", vue: "vue",
  svelte: "svelte", graphql: "graphql", go: "go", rs: "rust", java: "java", kt: "kotlin",
  c: "c", h: "c", cpp: "cpp", hpp: "cpp", cc: "cpp", cs: "csharp", rb: "ruby", php: "php",
  swift: "swift", scala: "scala", r: "r", lua: "lua", pl: "perl", tex: "latex", rst: "rst",
  ini: "ini", cfg: "ini", conf: "ini", env: "dotenv", log: "log",
};

/** The highlighting language for a code file, or null when it isn't code. */
export function codeLanguage(path: string): string | null {
  return CODE_LANGUAGES[extension(path)] ?? null;
}

/**
 * Picks the preview from the file's type. Files stored before their extension
 * had a known type are `application/octet-stream`, so the extension decides then.
 */
export function previewKind(file: Pick<WorkspaceFile, "mime" | "path">): PreviewKind {
  const ext = extension(file.path);
  if (isTextFile(file)) {
    if (isMarkdown(file)) return "markdown";
    if (ext === "csv" || ext === "tsv") return "table";
    if (ext === "html" || ext === "htm" || file.mime === "text/html") return "html";
    return codeLanguage(file.path) ? "code" : "text";
  }
  const mime = !file.mime || file.mime === "application/octet-stream" ? mimeForPath(file.path) : file.mime;
  if (mime === "application/pdf") return "pdf";
  const top = mime.split("/")[0];
  return top === "image" || top === "audio" || top === "video" ? top : "none";
}

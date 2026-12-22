import type { FileTranslator } from "../../i18n/messages";
import { extension, normalizePath } from "@knowledge-chatroom/contracts/files";
import type { WorkspaceFile } from "./types";

/** Pure helpers behind the Files view's tree and its toolbar. */

export interface Folder {
  name: string;
  path: string;
  folders: Folder[];
  files: WorkspaceFile[];
}

export interface HideRules {
  /** Hide dotfiles/dotfolders, keeping `.mcp.json` and `.claude-plugin/...` visible. */
  hideDotfiles: boolean;
  /** Whether the `extensions` list is applied. */
  hideExtensions: boolean;
  /** Whether the `folders` list is applied. */
  hideFolders: boolean;
  /** Lowercase single-part extensions without leading dot (e.g. "jsonl", "log", "tmp"). */
  extensions: string[];
  /**
   * Case-sensitive folder rules without leading/trailing slashes:
   * - Plain name without `/` matches a folder segment at any depth (e.g. "raw").
   * - Path with `/` matches as a prefix from the place root (e.g. "runs/cache").
   */
  folders: string[];
}

export const DEFAULT_HIDE_RULES: HideRules = {
  hideDotfiles: true,
  hideExtensions: true,
  hideFolders: true,
  extensions: ["jsonl", "log"],
  folders: [],
};

export const MAX_HIDE_RULE_ENTRIES = 50;
export const MAX_HIDE_EXTENSION_LENGTH = 32;
export const MAX_HIDE_FOLDER_LENGTH = 128;

export function cloneDefaultHideRules(): HideRules {
  return {
    hideDotfiles: DEFAULT_HIDE_RULES.hideDotfiles,
    hideExtensions: DEFAULT_HIDE_RULES.hideExtensions,
    hideFolders: DEFAULT_HIDE_RULES.hideFolders,
    extensions: [...DEFAULT_HIDE_RULES.extensions],
    folders: [...DEFAULT_HIDE_RULES.folders],
  };
}

function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export type HideRuleError =
  | "emptyExtension"
  | "multipleExtensions"
  | "invalidExtension"
  | "longExtension"
  | "emptyFolder"
  | "longFolder"
  | "controlCharacter"
  | "relativeSegment";

/** Normalizes a single-part extension rule, stripping leading dots and lowercasing. */
export function normalizeHideExtension(raw: string): { value: string } | { error: HideRuleError } {
  const stripped = raw.trim().replace(/^\.+/, "");
  if (!stripped) return { error: "emptyExtension" };
  if (stripped.includes(".")) return { error: "multipleExtensions" };
  if (/\s|[\\/]/.test(stripped) || hasControlChar(stripped)) {
    return { error: "invalidExtension" };
  }
  if (stripped.length > MAX_HIDE_EXTENSION_LENGTH) {
    return { error: "longExtension" };
  }
  return { value: stripped.toLowerCase() };
}

/**
 * Normalizes a folder rule (name or root-relative prefix), preserving case and
 * rejecting empty strings, `.` / `..` segments, and control characters.
 */
export function normalizeHideFolder(raw: string): { value: string } | { error: HideRuleError } {
  const cleaned = raw.trim().replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/+|\/+$/g, "");
  if (!cleaned) return { error: "emptyFolder" };
  if (cleaned.length > MAX_HIDE_FOLDER_LENGTH) {
    return { error: "longFolder" };
  }
  if (hasControlChar(cleaned)) {
    return { error: "controlCharacter" };
  }
  const segments = cleaned.split("/");
  if (segments.some((s) => !s || s === "." || s === "..")) {
    return { error: "relativeSegment" };
  }
  return { value: cleaned };
}

function normalizeRuleList(
  raw: unknown,
  normalize: (entry: string) => { value: string } | { error: string },
  fallback: string[],
): string[] {
  if (!Array.isArray(raw)) return [...fallback];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const normalized = normalize(item);
    if ("error" in normalized || seen.has(normalized.value)) continue;
    seen.add(normalized.value);
    out.push(normalized.value);
    if (out.length >= MAX_HIDE_RULE_ENTRIES) break;
  }
  return out;
}

/** Validates parsed JSON field by field, falling back per invalid field. */
export function sanitizeHideRules(raw: unknown): HideRules {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return cloneDefaultHideRules();
  const obj = raw as Record<string, unknown>;
  return {
    hideDotfiles: typeof obj.hideDotfiles === "boolean" ? obj.hideDotfiles : DEFAULT_HIDE_RULES.hideDotfiles,
    hideExtensions: typeof obj.hideExtensions === "boolean" ? obj.hideExtensions : DEFAULT_HIDE_RULES.hideExtensions,
    hideFolders: typeof obj.hideFolders === "boolean" ? obj.hideFolders : DEFAULT_HIDE_RULES.hideFolders,
    extensions: normalizeRuleList(obj.extensions, normalizeHideExtension, DEFAULT_HIDE_RULES.extensions),
    folders: normalizeRuleList(obj.folders, normalizeHideFolder, DEFAULT_HIDE_RULES.folders),
  };
}

export function isDefaultHideRules(rules: HideRules): boolean {
  return (
    rules.hideDotfiles === DEFAULT_HIDE_RULES.hideDotfiles &&
    rules.hideExtensions === DEFAULT_HIDE_RULES.hideExtensions &&
    rules.hideFolders === DEFAULT_HIDE_RULES.hideFolders &&
    rules.folders.length === 0 &&
    rules.extensions.length === DEFAULT_HIDE_RULES.extensions.length &&
    DEFAULT_HIDE_RULES.extensions.every((ext) => rules.extensions.includes(ext)) &&
    rules.extensions.every((ext) => DEFAULT_HIDE_RULES.extensions.includes(ext))
  );
}

/** True when the user added custom folders or non-default extensions. */
export function hasCustomHideEntries(rules: HideRules): boolean {
  return (
    rules.folders.length > 0 ||
    rules.extensions.some((ext) => !DEFAULT_HIDE_RULES.extensions.includes(ext))
  );
}

/**
 * Checks whether `path` matches the active hide rules. Keeps `.mcp.json` and
 * `.claude-plugin/...` visible when `hideDotfiles` is on.
 */
export function isHiddenByRules(path: string, rules: HideRules): boolean {
  if (rules.hideExtensions) {
    const ext = extension(path);
    if (ext && rules.extensions.includes(ext)) return true;
  }
  const segments = path.split("/");
  if (
    rules.hideDotfiles &&
    segments.some(
      (segment, index) =>
        segment.startsWith(".") &&
        !(segment === ".claude-plugin" && index < segments.length - 1) &&
        !(segment === ".mcp.json" && index === segments.length - 1),
    )
  ) {
    return true;
  }
  return rules.hideFolders && rules.folders.some((rule) => matchesFolderRule(path, rule));
}

/**
 * The extensions a rule could hide among `files`, the most common first, with
 * how many files each rule hides. Given every file of the place, a type stays
 * listed while it is hidden.
 */
export function extensionsIn(files: Pick<WorkspaceFile, "path">[]): { extension: string; count: number }[] {
  const counts = new Map<string, number>();
  const types = new Set<string>();
  for (const { path } of files) {
    const ext = extension(path);
    const normalized = normalizeHideExtension(ext);
    if ("error" in normalized || normalized.value !== ext) continue;
    counts.set(ext, (counts.get(ext) ?? 0) + 1);
    // `.gitignore` alone makes no type "gitignore", but a rule for `dev.env` hides `.env` too.
    if (path.split("/").pop()!.lastIndexOf(".") > 0) types.add(ext);
  }
  return [...types]
    .map((ext) => ({ extension: ext, count: counts.get(ext)! }))
    .sort((a, b) => b.count - a.count || a.extension.localeCompare(b.extension));
}

/** The folder rules that hide `folder`: only its own path when it is nested, then its name at any depth. */
export function folderRulesFor(folder: string): string[] {
  const name = folder.split("/").pop()!;
  return name === folder ? [name] : [folder, name];
}

/** Whether a folder rule alone hides `path`. */
export function matchesFolderRule(path: string, rule: string): boolean {
  return rule.includes("/") ? path.startsWith(`${rule}/`) : path.split("/").slice(0, -1).includes(rule);
}

/**
 * Takes back a folder rule that turned `before` into `after`. While the rules
 * are still `after`, all of it goes, and the switches it turned on can go back
 * too (`untouched`). Once they changed, only the rule goes: what was hidden
 * since needs those switches on.
 */
export function undoFolderRule(
  now: HideRules,
  rule: string,
  before: HideRules,
  after: HideRules,
): { rules: HideRules; untouched: boolean } {
  const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((item, i) => item === b[i]);
  const untouched =
    now.hideDotfiles === after.hideDotfiles &&
    now.hideExtensions === after.hideExtensions &&
    now.hideFolders === after.hideFolders &&
    sameList(now.extensions, after.extensions) &&
    sameList(now.folders, after.folders);
  if (untouched) return { rules: before, untouched };
  if (before.folders.includes(rule)) return { rules: now, untouched };
  return { rules: { ...now, folders: now.folders.filter((item) => item !== rule) }, untouched };
}

/** Default technical-file rule check (`.jsonl`, `.log`, internal dotfiles). */
export function isTechnicalFile(path: string): boolean {
  return isHiddenByRules(path, DEFAULT_HIDE_RULES);
}

/**
 * Splits `files` into visible entries and a hidden count when `hide` is on,
 * keeping the active file and any explicitly revealed paths in the tree.
 */
export function partitionTechnicalFiles<T extends Pick<WorkspaceFile, "path">>(
  files: T[],
  options?: { hide?: boolean; rules?: HideRules; revealed?: ReadonlySet<string>; active?: string | null },
): { visible: T[]; hiddenCount: number } {
  if (!options?.hide) return { visible: files, hiddenCount: 0 };
  const rules = options.rules ?? DEFAULT_HIDE_RULES;
  const visible = files.filter(
    (file) =>
      !isHiddenByRules(file.path, rules) ||
      file.path === options.active ||
      Boolean(options.revealed?.has(file.path)),
  );
  return { visible, hiddenCount: files.length - visible.length };
}

/** Folders come from the files' paths; there are no empty folders. */
export function buildTree(files: WorkspaceFile[]): Folder {
  const root: Folder = { name: "", path: "", folders: [], files: [] };
  for (const file of files) {
    const parts = file.path.split("/");
    let node = root;
    for (const part of parts.slice(0, -1)) {
      const path = node.path ? `${node.path}/${part}` : part;
      let next = node.folders.find((f) => f.name === part);
      if (!next) {
        next = { name: part, path, folders: [], files: [] };
        node.folders.push(next);
      }
      node = next;
    }
    node.files.push(file);
  }
  const sort = (f: Folder) => {
    f.folders.sort((a, b) => a.name.localeCompare(b.name));
    f.files.sort((a, b) => a.path.localeCompare(b.path));
    f.folders.forEach(sort);
  };
  sort(root);
  return root;
}

/** Every folder path under `folder`, parents before children. */
export function folderPaths(folder: Folder): string[] {
  return folder.folders.flatMap((sub) => [sub.path, ...folderPaths(sub)]);
}

/** The folders a file sits in, outermost first: "a/b/c.md" → ["a", "a/b"]. */
export function ancestorFolders(path: string): string[] {
  const parts = path.split("/").slice(0, -1);
  return parts.map((_, i) => parts.slice(0, i + 1).join("/"));
}

/** The folder a file is in, with a trailing slash ("" at the top level). */
export function folderOf(path: string | null | undefined): string {
  if (!path) return "";
  const slash = path.lastIndexOf("/");
  return slash < 0 ? "" : path.slice(0, slash + 1);
}

/**
 * Files whose path contains every word of `query`, ignoring case; all of
 * them for a blank query. "run report" finds runs/etch/report.md.
 */
export function filterFiles<T extends Pick<WorkspaceFile, "path">>(files: T[], query: string): T[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return files;
  return files.filter((f) => {
    const path = f.path.toLowerCase();
    return words.every((w) => path.includes(w));
  });
}

/**
 * Runs the name filter against both all files and visible files so the UI can
 * distinguish zero matches from matches that are currently hidden.
 */
export function filterWithHidden<T extends Pick<WorkspaceFile, "path">>(
  allFiles: T[],
  visibleFiles: T[],
  query: string,
  showHiddenMatches = false,
): { shown: T[]; totalMatches: number; hiddenMatches: number } {
  const allMatches = filterFiles(allFiles, query);
  const visibleMatches = filterFiles(visibleFiles, query);
  const hiddenMatches = allMatches.length - visibleMatches.length;
  return {
    shown: showHiddenMatches ? allMatches : visibleMatches,
    totalMatches: allMatches.length,
    hiddenMatches: showHiddenMatches ? 0 : hiddenMatches,
  };
}

/**
 * The path typed into the new-file box, cleaned up, or a message saying
 * what's wrong with it. A name without an extension becomes a .md note.
 */
export function newFilePath<R>(
  t: FileTranslator<R>,
  input: string,
  taken: ReadonlySet<string>,
): { path: string } | { error: R } {
  if (!input.trim()) return { error: t("emptyPath") };
  if (input.trim().endsWith("/")) return { error: t("missingFilename") };
  let path: string;
  try {
    path = normalizePath(input);
  } catch {
    return { error: t("invalidFilename") };
  }
  const name = path.slice(path.lastIndexOf("/") + 1);
  if (!name.includes(".")) path += ".md";
  if (taken.has(path)) return { error: t("alreadyExists", { path }) };
  // A file can't sit where a file already is, e.g. notes.md/x.md.
  const clash = ancestorFolders(path).find((folder) => taken.has(folder));
  if (clash) return { error: t("fileAncestor", { path: clash }) };
  return { path };
}

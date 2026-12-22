import { test, expect } from "@playwright/test";
import { files } from "./file-messages";
import {
  ancestorFolders,
  buildTree,
  cloneDefaultHideRules,
  DEFAULT_HIDE_RULES,
  filterFiles,
  filterWithHidden,
  folderOf,
  folderPaths,
  hasCustomHideEntries,
  isDefaultHideRules,
  isHiddenByRules,
  isTechnicalFile,
  MAX_HIDE_EXTENSION_LENGTH,
  MAX_HIDE_FOLDER_LENGTH,
  MAX_HIDE_RULE_ENTRIES,
  newFilePath,
  normalizeHideExtension,
  normalizeHideFolder,
  extensionsIn,
  folderRulesFor,
  matchesFolderRule,
  partitionTechnicalFiles,
  sanitizeHideRules,
  undoFolderRule,
} from "../../apps/web/src/components/workspace/file-tree";
import type { WorkspaceFile } from "../../apps/web/src/components/workspace/types";

const file = (path: string): WorkspaceFile => ({
  path,
  content: "",
  kind: "note",
  mime: "text/markdown",
  author: "user",
  updatedAt: 0,
});

const FILES = ["welcome.md", "notes/a.md", "runs/etch/report.md", "runs/etch/data/raw.csv", "skills/x/SKILL.md"].map(file);

test("folder paths list every folder, parents first", () => {
  expect(folderPaths(buildTree(FILES))).toEqual(["notes", "runs", "runs/etch", "runs/etch/data", "skills", "skills/x"]);
  expect(folderPaths(buildTree([file("top.md")]))).toEqual([]);
});

test("a file's ancestor folders and own folder", () => {
  expect(ancestorFolders("runs/etch/data/raw.csv")).toEqual(["runs", "runs/etch", "runs/etch/data"]);
  expect(ancestorFolders("welcome.md")).toEqual([]);
  expect(folderOf("runs/etch/report.md")).toBe("runs/etch/");
  expect(folderOf("welcome.md")).toBe("");
  expect(folderOf(null)).toBe("");
});

test("the name filter matches every word anywhere in the path, ignoring case", () => {
  expect(filterFiles(FILES, "").map((f) => f.path)).toEqual(FILES.map((f) => f.path));
  expect(filterFiles(FILES, "  ").length).toBe(FILES.length);
  expect(filterFiles(FILES, "REPORT").map((f) => f.path)).toEqual(["runs/etch/report.md"]);
  expect(filterFiles(FILES, "etch csv").map((f) => f.path)).toEqual(["runs/etch/data/raw.csv"]);
  expect(filterFiles(FILES, "etch nothing")).toEqual([]);
});

test("new file paths are cleaned up, get .md without an extension, and refuse clashes", () => {
  const taken = new Set(FILES.map((f) => f.path));
  expect(newFilePath(files, "notes/b.md", taken)).toEqual({ path: "notes/b.md" });
  expect(newFilePath(files, "  /notes//plan ", taken)).toEqual({ path: "notes/plan.md" });
  expect(newFilePath(files, "new/folder/data.csv", taken)).toEqual({ path: "new/folder/data.csv" });
  expect(newFilePath(files, "notes/a", taken)).toEqual({ error: "notes/a.md already exists" });
  expect(newFilePath(files, "welcome.md/x.md", taken)).toEqual({ error: "welcome.md is a file, not a folder" });
  expect(newFilePath(files, "", taken)).toEqual({ error: "Type a file name" });
  expect(newFilePath(files, "notes/", taken)).toEqual({ error: "Add a file name after the folder" });
  expect(newFilePath(files, "../x.md", taken)).toEqual({ error: "That isn't a valid file name" });
});

test("technical file detection hides logs, jsonl, and internal dotfiles while keeping params, plugin manifests, and mcp configs visible", () => {
  for (const hidden of [
    "events.jsonl",
    "runs/etch/trace.log",
    "runs/etch/TRACE.LOG",
    ".workspace-manifest.json",
    ".places.json",
    ".DS_Store",
    ".claude/settings.json",
    "runs/.cache/x.txt",
    ".mcp.json/x",
    ".claude-plugin",
  ]) {
    expect(isTechnicalFile(hidden), hidden).toBe(true);
  }
  for (const visible of [
    "params.json",
    "runs/etch/params.json",
    "plugins/tidy/.claude-plugin/plugin.json",
    "tools/.mcp.json",
    "plugins/tidy/.mcp.json",
    ".mcp.json",
    "notes/a.md",
  ]) {
    expect(isTechnicalFile(visible), visible).toBe(false);
  }
});

test("partitionTechnicalFiles hides technical files when enabled, prunes empty folders, and keeps active/revealed paths", () => {
  const mixed = [
    ...FILES,
    file("runs/etch/trace.log"),
    file(".places.json"),
    file(".internal/events.jsonl"),
    file("runs/etch/params.json"),
  ];
  expect(partitionTechnicalFiles(mixed)).toEqual({ visible: mixed, hiddenCount: 0 });
  expect(partitionTechnicalFiles(mixed, { hide: false })).toEqual({ visible: mixed, hiddenCount: 0 });

  const hidden = partitionTechnicalFiles(mixed, { hide: true });
  expect(hidden.hiddenCount).toBe(3);
  expect(hidden.visible.map((f) => f.path)).toEqual([...FILES.map((f) => f.path), "runs/etch/params.json"]);
  expect(folderPaths(buildTree(hidden.visible))).not.toContain(".internal");

  const kept = partitionTechnicalFiles(mixed, {
    hide: true,
    active: "runs/etch/trace.log",
    revealed: new Set([".internal/events.jsonl"]),
  });
  expect(kept.hiddenCount).toBe(1);
  expect(kept.visible.map((f) => f.path)).toContain("runs/etch/trace.log");
  expect(kept.visible.map((f) => f.path)).toContain(".internal/events.jsonl");
  expect(folderPaths(buildTree(kept.visible))).toContain(".internal");
});

test("filterWithHidden separates zero matches from hidden-only and mixed matches", () => {
  const all = [
    file("notes/guide.md"),
    file("runs/etch/params.json"),
    file("runs/etch/trace.log"),
    file(".places.json"),
    file("uploads/trace.jsonl"),
  ];
  const { visible } = partitionTechnicalFiles(all, { hide: true });

  expect(filterWithHidden(all, visible, "missing")).toEqual({
    shown: [],
    totalMatches: 0,
    hiddenMatches: 0,
  });

  expect(filterWithHidden(all, visible, "trace")).toEqual({
    shown: [],
    totalMatches: 2,
    hiddenMatches: 2,
  });

  const revealed = filterWithHidden(all, visible, "trace", true);
  expect(revealed.shown.map((f) => f.path)).toEqual(["runs/etch/trace.log", "uploads/trace.jsonl"]);
  expect(revealed.totalMatches).toBe(2);
  expect(revealed.hiddenMatches).toBe(0);

  const mixed = filterWithHidden(all, visible, "json");
  expect(mixed.shown.map((f) => f.path)).toEqual(["runs/etch/params.json"]);
  expect(mixed.totalMatches).toBe(3);
  expect(mixed.hiddenMatches).toBe(2);

  const mixedAll = filterWithHidden(all, visible, "json", true);
  expect(mixedAll.shown.map((f) => f.path)).toEqual(["runs/etch/params.json", ".places.json", "uploads/trace.jsonl"]);
  expect(mixedAll.hiddenMatches).toBe(0);
});

test("extension and folder hide rule normalization trims, cleans, and rejects unsafe inputs", () => {
  expect(normalizeHideExtension(" .TMP ")).toEqual({ value: "tmp" });
  expect(normalizeHideExtension("..JSON")).toEqual({ value: "json" });
  expect("error" in normalizeHideExtension("")).toBe(true);
  expect("error" in normalizeHideExtension("...")).toBe(true);
  expect("error" in normalizeHideExtension("tar.gz")).toBe(true);
  expect("error" in normalizeHideExtension("a b")).toBe(true);
  expect("error" in normalizeHideExtension("a/b")).toBe(true);
  expect("error" in normalizeHideExtension("a\nb")).toBe(true);
  expect("error" in normalizeHideExtension("a".repeat(MAX_HIDE_EXTENSION_LENGTH + 1))).toBe(true);

  expect(normalizeHideFolder(" /raw/ ")).toEqual({ value: "raw" });
  expect(normalizeHideFolder("runs\\cache//")).toEqual({ value: "runs/cache" });
  expect(normalizeHideFolder("Raw")).toEqual({ value: "Raw" });
  expect("error" in normalizeHideFolder("")).toBe(true);
  expect("error" in normalizeHideFolder("/")).toBe(true);
  expect("error" in normalizeHideFolder(".")).toBe(true);
  expect("error" in normalizeHideFolder("..")).toBe(true);
  expect("error" in normalizeHideFolder("runs/../cache")).toBe(true);
  const ctrlErr = normalizeHideFolder("runs/\u0000cache");
  expect(ctrlErr).toEqual({ error: "controlCharacter" });
  expect("error" in normalizeHideFolder("runs\x00cache")).toBe(true);
  expect("error" in normalizeHideFolder("a".repeat(MAX_HIDE_FOLDER_LENGTH + 1))).toBe(true);
});

test("isHiddenByRules matches folder names at any depth, prefixes from root, and keeps dotfile exceptions", () => {
  const rules = {
    hideDotfiles: true,
    hideExtensions: true,
    hideFolders: true,
    extensions: ["jsonl", "log", "tmp"],
    folders: ["raw", "runs/cache"],
  };

  // Extension rules
  expect(isHiddenByRules("notes/scratch.TMP", rules)).toBe(true);
  expect(isHiddenByRules("notes/keep.md", rules)).toBe(false);

  // Plain folder name matches at any depth, case-sensitively, never a file of the same name
  expect(isHiddenByRules("raw/metrics.csv", rules)).toBe(true);
  expect(isHiddenByRules("runs/etch/raw/data.csv", rules)).toBe(true);
  expect(isHiddenByRules("Raw/metrics.csv", rules)).toBe(false);
  expect(isHiddenByRules("raw", rules)).toBe(false);

  // Prefix rule with / matches only from place root, never nested or sibling prefixes
  expect(isHiddenByRules("runs/cache/index.bin", rules)).toBe(true);
  expect(isHiddenByRules("other/runs/cache/index.bin", rules)).toBe(false);
  expect(isHiddenByRules("runs/cache-2/index.bin", rules)).toBe(false);
  expect(isHiddenByRules("runs/cache", rules)).toBe(false);

  // Exceptions survive custom extensions/folders
  expect(isHiddenByRules("tools/.mcp.json", rules)).toBe(false);
  expect(isHiddenByRules("plugins/tidy/.claude-plugin/plugin.json", rules)).toBe(false);
  expect(isHiddenByRules(".places.json", rules)).toBe(true);

  // Turning off each category toggle pauses only that category
  const noDotfiles = { ...rules, hideDotfiles: false };
  expect(isHiddenByRules(".places.json", noDotfiles)).toBe(false);
  expect(isHiddenByRules("raw/metrics.csv", noDotfiles)).toBe(true);
  expect(isHiddenByRules("notes/scratch.tmp", noDotfiles)).toBe(true);

  const noExtensions = { ...rules, hideExtensions: false };
  expect(isHiddenByRules("notes/scratch.tmp", noExtensions)).toBe(false);
  expect(isHiddenByRules("raw/metrics.csv", noExtensions)).toBe(true);
  expect(isHiddenByRules(".places.json", noExtensions)).toBe(true);

  const noFolders = { ...rules, hideFolders: false };
  expect(isHiddenByRules("raw/metrics.csv", noFolders)).toBe(false);
  expect(isHiddenByRules("runs/cache/index.bin", noFolders)).toBe(false);
  expect(isHiddenByRules("notes/scratch.tmp", noFolders)).toBe(true);

  const files = [
    file("notes/keep.md"),
    file("notes/scratch.tmp"),
    file("raw/metrics.csv"),
    file("tools/.mcp.json"),
  ];
  const partitioned = partitionTechnicalFiles(files, { hide: true, rules });
  expect(partitioned.hiddenCount).toBe(2);
  expect(partitioned.visible.map((f) => f.path)).toEqual(["notes/keep.md", "tools/.mcp.json"]);
});

test("extensionsIn lists the types a rule can hide, the most common first, none for a dotfile alone", () => {
  const files = [
    file("b.TMP"),
    file("a/b.tmp"),
    file("notes/a.md"),
    file("x.csv"),
    file("README"),
    file(".gitignore"),
    file("tools/.ENV"),
    file("odd.t mp"),
    file("trailing."),
  ];
  expect(extensionsIn(files)).toEqual([
    { extension: "tmp", count: 2 },
    { extension: "csv", count: 1 },
    { extension: "md", count: 1 },
  ]);
  expect(extensionsIn([])).toEqual([]);
});

test("a type's count is the files its rule hides, dotfiles of that name too", () => {
  const files = [file(".env"), file("dev.env"), file("tools/.ENV"), file("notes/a.md")];
  const types = extensionsIn(files);
  expect(types).toEqual([
    { extension: "env", count: 3 },
    { extension: "md", count: 1 },
  ]);
  for (const { extension, count } of types) {
    const rules = { ...DEFAULT_HIDE_RULES, hideDotfiles: false, extensions: [extension] };
    expect(files.filter((f) => isHiddenByRules(f.path, rules)), extension).toHaveLength(count);
  }
});

test("a folder's rules are its own path when nested, and its name at any depth", () => {
  expect(folderRulesFor("raw")).toEqual(["raw"]);
  expect(folderRulesFor("runs/cache")).toEqual(["runs/cache", "cache"]);
  expect(matchesFolderRule("runs/cache/a.bin", "runs/cache")).toBe(true);
  expect(matchesFolderRule("old/runs/cache/a.bin", "runs/cache")).toBe(false);
  expect(matchesFolderRule("old/runs/cache/a.bin", "cache")).toBe(true);
  expect(matchesFolderRule("runs/cache", "cache")).toBe(false);
});

test("undoing a folder rule restores the switches only while no rule changed since", () => {
  const before = { ...DEFAULT_HIDE_RULES, hideFolders: false };
  const after = { ...before, hideFolders: true, folders: ["raw"] };
  expect(undoFolderRule({ ...after, folders: ["raw"] }, "raw", before, after)).toEqual({
    rules: before,
    untouched: true,
  });

  // A folder hidden since keeps folder rules on.
  const later = { ...after, folders: ["raw", "cache"] };
  expect(undoFolderRule(later, "raw", before, after)).toEqual({
    rules: { ...later, folders: ["cache"] },
    untouched: false,
  });
  // So does a file type.
  const typed = { ...after, extensions: [...after.extensions, "tmp"] };
  expect(undoFolderRule(typed, "raw", before, after)).toEqual({ rules: { ...typed, folders: [] }, untouched: false });

  // A rule that was listed before, with folder rules off, stays listed.
  const listed = { ...before, folders: ["raw"] };
  expect(undoFolderRule(later, "raw", listed, after).rules).toEqual(later);
});

test("sanitizeHideRules falls back per field, deduplicates, caps lengths, and detects defaults", () => {
  expect(sanitizeHideRules(null)).toEqual(DEFAULT_HIDE_RULES);
  expect(sanitizeHideRules([])).toEqual(DEFAULT_HIDE_RULES);

  // Invalid booleans and folders fall back independently while valid extensions survive
  expect(sanitizeHideRules({ hideDotfiles: "yes", hideExtensions: "no", extensions: [" .TMP ", "tmp", "tar.gz"], folders: 42 })).toEqual({
    hideDotfiles: true,
    hideExtensions: true,
    hideFolders: true,
    extensions: ["tmp"],
    folders: [],
  });

  // Explicit empty extensions array and false category flags are preserved
  expect(sanitizeHideRules({ hideDotfiles: false, hideExtensions: false, hideFolders: false, extensions: [], folders: ["/raw/", "raw", "../bad"] })).toEqual({
    hideDotfiles: false,
    hideExtensions: false,
    hideFolders: false,
    extensions: [],
    folders: ["raw"],
  });

  const many = Array.from({ length: MAX_HIDE_RULE_ENTRIES + 10 }, (_, i) => `ext${i}`);
  expect(sanitizeHideRules({ extensions: many }).extensions).toHaveLength(MAX_HIDE_RULE_ENTRIES);

  expect(isDefaultHideRules(cloneDefaultHideRules())).toBe(true);
  expect(isDefaultHideRules({ hideDotfiles: true, hideExtensions: true, hideFolders: true, extensions: ["log", "jsonl"], folders: [] })).toBe(true);
  expect(isDefaultHideRules({ hideDotfiles: false, hideExtensions: true, hideFolders: true, extensions: ["jsonl", "log"], folders: [] })).toBe(false);
  expect(isDefaultHideRules({ hideDotfiles: true, hideExtensions: false, hideFolders: true, extensions: ["jsonl", "log"], folders: [] })).toBe(false);
  expect(hasCustomHideEntries(cloneDefaultHideRules())).toBe(false);
  expect(hasCustomHideEntries({ hideDotfiles: false, hideExtensions: false, hideFolders: false, extensions: ["log"], folders: [] })).toBe(false);
  expect(hasCustomHideEntries({ hideDotfiles: true, hideExtensions: true, hideFolders: true, extensions: ["jsonl", "log", "tmp"], folders: [] })).toBe(true);
  expect(hasCustomHideEntries({ hideDotfiles: true, hideExtensions: true, hideFolders: true, extensions: ["jsonl", "log"], folders: ["raw"] })).toBe(true);
});

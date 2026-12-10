import { test, expect } from "@playwright/test";
import {
  ancestorFolders,
  buildTree,
  filterFiles,
  filterWithHidden,
  folderOf,
  folderPaths,
  isTechnicalFile,
  newFilePath,
  partitionTechnicalFiles,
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
  expect(newFilePath("notes/b.md", taken)).toEqual({ path: "notes/b.md" });
  expect(newFilePath("  /notes//plan ", taken)).toEqual({ path: "notes/plan.md" });
  expect(newFilePath("new/folder/data.csv", taken)).toEqual({ path: "new/folder/data.csv" });
  expect(newFilePath("notes/a", taken)).toEqual({ error: "notes/a.md already exists" });
  expect(newFilePath("welcome.md/x.md", taken)).toEqual({ error: "welcome.md is a file, not a folder" });
  expect(newFilePath("", taken)).toEqual({ error: "Type a file name" });
  expect(newFilePath("notes/", taken)).toEqual({ error: "Add a file name after the folder" });
  expect(newFilePath("../x.md", taken)).toEqual({ error: "That isn't a valid file name" });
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

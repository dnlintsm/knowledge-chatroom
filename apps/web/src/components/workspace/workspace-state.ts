import { parseLocalFile } from "@knowledge-chatroom/contracts/storage-contract";
import type { TabId, WorkspaceFile } from "./types";

export interface PersistedWorkspace {
  files: WorkspaceFile[];
  tabs: TabId[];
  active: TabId | null;
}

export type WorkspaceAction =
  | { type: "upsert"; file: WorkspaceFile }
  | { type: "remove"; path: string }
  | { type: "rename"; from: string; file: WorkspaceFile }
  | { type: "open"; tab: TabId }
  | { type: "close"; tab: TabId };

/** File/tab transitions, independent of storage, network and React effects. */
export function reduceWorkspace(state: PersistedWorkspace, action: WorkspaceAction): PersistedWorkspace {
  switch (action.type) {
    case "upsert":
      return {
        ...state,
        files: state.files.some((file) => file.path === action.file.path)
          ? state.files.map((file) => file.path === action.file.path ? action.file : file)
          : [...state.files, action.file],
      };
    case "remove": {
      const tabs = state.tabs.filter((tab) => tab !== action.path);
      return {
        files: state.files.filter((file) => file.path !== action.path),
        tabs,
        active: state.active === action.path ? (tabs[tabs.length - 1] ?? null) : state.active,
      };
    }
    case "rename": {
      const to = action.file.path;
      const tabs = state.tabs.filter((tab) => tab !== to).map((tab) => (tab === action.from ? to : tab));
      return {
        files: [
          ...state.files.filter((file) => file.path !== action.from && file.path !== to),
          action.file,
        ],
        tabs,
        active: state.active === action.from ? to : state.active,
      };
    }
    case "open":
      return {
        ...state,
        tabs: state.tabs.includes(action.tab) ? state.tabs : [...state.tabs, action.tab],
        active: action.tab,
      };
    case "close": {
      const index = state.tabs.indexOf(action.tab);
      const tabs = state.tabs.filter((tab) => tab !== action.tab);
      return {
        ...state,
        tabs,
        active: state.active === action.tab
          ? (tabs[Math.min(index, tabs.length - 1)] ?? null)
          : state.active,
      };
    }
  }
}

/** Saved tabs the app no longer has: the starter's task board. */
const RETIRED_TABS = new Set<TabId>(["::tasks"]);

export function parseTabState(value: unknown): Pick<PersistedWorkspace, "tabs" | "active"> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const item = value as Record<string, unknown>;
  if (!Array.isArray(item.tabs) || !item.tabs.every((tab) => typeof tab === "string" && tab.length) ||
      !(item.active === null || (typeof item.active === "string" && item.active.length))) return null;
  const tabs = item.tabs.filter((tab) => !RETIRED_TABS.has(tab));
  const active = item.active as string | null;
  return { tabs, active: active !== null && RETIRED_TABS.has(active) ? (tabs[tabs.length - 1] ?? null) : active };
}

export function parsePersistedWorkspace(value: unknown): PersistedWorkspace | null {
  const ui = parseTabState(value);
  if (!ui) return null;
  const item = value as Record<string, unknown>;
  if (!Array.isArray(item.files)) return null;
  try { return { ...ui, files: item.files.map(parseLocalFile) }; }
  catch { return null; }
}

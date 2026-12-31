"use client";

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
import { parseWorkspaceEvent } from "@knowledge-chatroom/contracts/storage-contract";
import { placeFromSearch, type PlaceLink } from "@/lib/place-link";
import { announcementsChanged, notificationsChanged } from "@/lib/signal";
import { announceCommentEvent } from "./discussion";
import { announceRunEvent, rerunRun } from "./run-records";
import { DEFAULT_SLUG, workspaceUrl } from "@/lib/workspace-request";
import { normalizePath } from "@knowledge-chatroom/contracts/files";
export { normalizePath } from "@knowledge-chatroom/contracts/files";
import type { LineRange } from "./file-refs";
import type { Reveal } from "./file-focus";
export type { Reveal } from "./file-focus";
import { useFileFocus } from "./use-file-focus";
import { experimentFromSearch } from "./runs";
import { usePlaceNavigation } from "./use-place-navigation";
import { importFolder as importServerFolder, type FolderImport, type FolderImportRequest } from "./folder-import";
import { useCurrentWorkspace } from "./current-workspace";
import { useWorkspaceCatalog } from "./use-workspace-catalog";
import { lineageOf, resolvePlaceContext } from "./workspace-context";
export { lineageOf } from "./workspace-context";
import { useAssistantName } from "./assistant-name";
import { SaveScheduler, type SaveConflict, type StorageMode } from "./save-scheduler";
import { DEFAULT_OPEN, seedFiles } from "./seed";
import { reduceWorkspace, type PersistedWorkspace as Persisted } from "./workspace-state";
import { NODE_KEY, SERVER_SEEDED_KEY, readPlaceUi, restoreWorkspace, persistWorkspace, savedState } from "./local-persistence";
import {
  createServerExperiment,
  rerunServerExperiment,
  createServerNode,
  decideProposal as decideServerProposal,
  addServerRunInputs,
  deleteServerExperiment,
  restoreServerExperiment,
  deleteServerFile,
  deleteServerNode,
  changeServerExperimentPeople,
  eventPlace,
  experimentOf,
  experimentPlace,
  getAccount,
  listedServerFile,
  listServerFiles,
  loadServerFile,
  loadServerText,
  promoteExperiment,
  putServerFile,
  renameServerFile,
  renameServerNode,
  serverFileExists,
  updateServerExperiment,
  WATCH_URL,
  type Account,
  type Experiment,
  type ExperimentChange,
  type ExperimentPeopleChange,
  type KnowledgeNode,
  type NodeId,
  type NodeType,
  type PlaceId,
  type Proposal,
  type Reviewed,
  type Role,
  type ServerEvent,
  type ServerFile,
} from "./server-files";
import {
  FileChangedError,
  FileExistsError,
  isBuiltInTab,
  kindForPath,
  mimeForPath,
  FileMovingError,
  NEW_PLUGIN_TAB,
  NEW_SKILL_TAB,
  pluginStudioTab,
  REVIEW_TAB,
  skillTab,
  type TabId,
  type WorkspaceFile,
} from "./types";

/**
 * Workspace state: files, open tabs, the active tab, and the user's current
 * text selection (shared with the agent as context).
 *
 * Files live in one of two places, picked on load:
 * - "server": the storage API answers (DATABASE_URL set on the agent). Files
 *   load from it, edits save to it (debounced, so typing doesn't create a
 *   version per keystroke), and its change stream brings in writes from Claude
 *   or other tabs. Files Claude writes open automatically.
 * - "local": no storage server, so files persist to localStorage as before.
 * Open tabs always stay in localStorage; they are per-browser UI state.
 *
 * With server storage the workspace also has a knowledge tree (tech › module ›
 * loop › process), and experiments on its nodes. The user is always in one
 * place, the workspace root, a node or an experiment, and `files` holds that
 * place's files; enterNode() and enterExperiment() move elsewhere. Each place
 * keeps its own tabs.
 *
 * With login on, what the user may do in each place comes from their role
 * there (`placeRole`); `canEdit` says whether this place's files can change.
 *
 * `proposals` are the open proposed versions the user can see: Claude's edits
 * to a node, and experiments promoted to theirs, waiting for an editor to
 * accept or reject them (the Review tab). When Claude proposes a change for
 * this user, the workspace goes there and opens the Review tab.
 */

/** How long to wait for storage that is still starting before using the browser. */
const STARTUP_RETRY_MS = 2_000;
const STARTUP_RETRIES = 30;
// How often a workspace that lives on the server asks again while storage doesn't answer.
const STORAGE_DOWN_RETRY_MS = 3_000;

export type { StorageMode } from "./save-scheduler";

interface WorkspaceValue {
  files: WorkspaceFile[];
  tabs: TabId[];
  active: TabId | null;
  activeFile: WorkspaceFile | null;
  selection: string;
  /** Bumps on every open(), even of the already-active tab. */
  openCount: number;
  /** Set by the last open() that named lines; cleared by any other open or an edit to that file. */
  reveal: Reveal | null;
  getFile: (path: string) => WorkspaceFile | undefined;
  /**
   * The version (sha256) this browser last knew the file in this place to be on
   * the server, from its list, a change event or a save; undefined when it knows
   * none. A new function whenever one of those changes.
   */
  serverHash: (path: string) => string | undefined;
  /**
   * The file with its content, fetched first when it is only listed
   * (`unloaded`); undefined when there is no such file (any more).
   */
  loadFile: (path: string) => Promise<WorkspaceFile | undefined>;
  /** Opens a tab; with `lines`, the middle pane also brings those lines into view. */
  open: (tab: TabId, lines?: LineRange) => void;
  close: (tab: TabId) => void;
  /** Creates the file when it does not exist. Throws FileMovingError while it is being renamed. */
  write: (
    path: string,
    content: string,
    opts?: { mime?: string; author?: WorkspaceFile["author"] },
  ) => WorkspaceFile;
  /**
   * Creates a new file, saved right away (not debounced). Throws
   * FileExistsError when the path is taken, here or on the server, which
   * decides when two tabs race.
   */
  create: (
    path: string,
    content: string,
    opts?: { mime?: string; author?: WorkspaceFile["author"] },
  ) => Promise<WorkspaceFile>;
  /** Throws FileMovingError while the file is being renamed. */
  remove: (path: string) => void;
  /**
   * Moves a file to a new path in the same place, keeping its history and
   * open tab. Throws FileExistsError when the path is taken, FileMovingError
   * while it is already being renamed, and with a message for other failures.
   */
  rename: (from: string, to: string) => Promise<WorkspaceFile>;
  setSelection: (text: string) => void;
  /**
   * Lists this place's files on the server again (and the tree and
   * proposals), as the live updates do after a dropped connection. Does
   * nothing without server storage; throws with a message when storage
   * can't be reached.
   */
  refresh: () => Promise<void>;
  /** Where files are kept; see the comment at the top of this file. */
  storageMode: StorageMode;
  /** A failed save, retained until all failed files have saved successfully. */
  syncError: string | null;
  /**
   * Storage isn't answering for a workspace that lives on the server (signed
   * in, or one the server named): the page stays in "loading" and keeps
   * asking, rather than turn into a browser-only workspace whose edits would
   * never be uploaded.
   */
  storageDown: boolean;
  /**
   * Files in this place whose save the server refused because someone else
   * changed them meanwhile. Their edits stay in this browser,
   * unsaved, until resolveConflict: "mine" saves them over the other version
   * (which stays in the file's history), "theirs" loads that version instead.
   * theirVersion is the other version's text, or null when the file was deleted.
   */
  conflicts: string[];
  resolveConflict: (path: string, keep: "mine" | "theirs") => Promise<void>;
  theirVersion: (path: string) => Promise<string | null>;
  /**
   * Leaving the workspace (docs/specs/workspaces.md, "Switching with unsaved
   * edits"): whether an edit hasn't saved yet; saving them all (throws with a
   * message when one can't); or dropping those still waiting.
   */
  edits: { unsaved: () => boolean; save: () => Promise<void>; discard: () => void };
  /**
   * Where the user is: a knowledge node (also when in one of its experiments),
   * or null for the workspace root.
   */
  node: NodeId;
  /** The experiment the user is in, if any; `node` is then the node it belongs to. */
  experiment: Experiment | null;
  /** The current node and its ancestors, top level first; empty at the root. */
  lineage: KnowledgeNode[];
  /** The knowledge tree (server storage only). */
  nodes: KnowledgeNode[];
  nodeTypes: NodeType[];
  /** Experiments you can see, newest first. */
  experiments: Experiment[];
  /** Your role at the workspace root; each node carries its own. */
  rootRole: Role | null;
  /** Your role in the current place (owner without server storage). */
  placeRole: Role | null;
  /** Whether you can add, change and delete files here. */
  canEdit: boolean;
  /** Whether login is on, and who is signed in. */
  account: Account;
  /** Moves to a node (null = root) and loads its files; false if it's gone. */
  enterNode: (id: NodeId) => Promise<boolean>;
  /** Moves into an experiment; false if it's gone. */
  enterExperiment: (id: string) => Promise<boolean>;
  /**
   * Goes to a node (null: the root) and, with `file`, opens that file there.
   * False, without moving, when either isn't there or isn't shared with you.
   */
  visit: (link: PlaceLink) => Promise<boolean>;
  /**
   * Starts a new experiment of yours on a node (a fork of its files) or at
   * the root (null, empty) and moves into it. These throw with a message too.
   */
  createExperiment: (nodeId: NodeId, title: string) => Promise<Experiment>;
  /** Runs experiment `id` again as a new one of yours and moves into it; throws with a message. */
  rerunExperiment: (id: string) => Promise<Experiment>;
  /** Run `runId` again as Run 1 of a new draft Experiment of yours, and go there. */
  rerunAsYourOwn: (runId: string) => Promise<void>;
  /** Imports a folder as a new Experiment and moves into it; throws with the server's reason. */
  importFolder: (request: FolderImportRequest) => Promise<FolderImport>;
  updateExperiment: (id: string, change: ExperimentChange) => Promise<Experiment>;
  /**
   * Hands experiment `id` over, or adds or removes a collaborator; moves to
   * its node when you can no longer see it. Throws with the server's reason.
   */
  changeExperimentPeople: (id: string, change: ExperimentPeopleChange) => Promise<Experiment | null>;
  deleteExperiment: (id: string) => Promise<void>;
  /**
   * Brings back experiment `id`, deleted, with the files deleted with it, and
   * moves into it with `enter`. Throws with the server's reason.
   */
  restoreExperiment: (id: string, enter?: boolean) => Promise<Experiment>;
  /**
   * Adds files of experiment `id` (by path) as its run inputs:
   * copies under inputs/, recorded in its provenance. Throws with a message.
   */
  addRunInputs: (id: string, paths: string[]) => Promise<Experiment>;
  /** Open proposals you can see, anywhere, newest first. */
  proposals: Proposal[];
  /** Accept, reject or withdraw a proposal; throws with a message. */
  /**
   * `reviewed`, for an accept: what the reviewer compared (server-files.ts,
   * Reviewed). With `openCopy` the diff was against the file open here, so its
   * edits are saved first and that version is the base.
   */
  decideProposal: (
    id: string,
    decision: "accept" | "reject" | "withdraw",
    reviewed?: Reviewed & { openCopy?: boolean },
  ) => Promise<Proposal>;
  /** Proposes an experiment's changed files (all, or `paths`) to its node; throws with a message. */
  promote: (experimentId: string, paths?: string[], note?: string) => Promise<Proposal[]>;
  /** These throw with a message for the user, e.g. a duplicate name. */
  createNode: (parentId: NodeId, name: string) => Promise<KnowledgeNode>;
  renameNode: (id: string, name: string) => Promise<void>;
  deleteNode: (id: string) => Promise<void>;
}

const WorkspaceContext = createContext<WorkspaceValue | null>(null);

/** False on the first render, true from the next commit on. */
export function useHydrated() {
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => setHydrated(true), []);
  return hydrated;
}

export function WorkspaceProvider({ children }: { children: ReactNode }) {
  // Only the default workspace takes in this browser's files from before storage.
  const current = useCurrentWorkspace();
  const assistantName = useAssistantName();
  const seedsHere = current === null || current.slug === DEFAULT_SLUG;
  const [state, setState] = useState<Persisted>(() => ({
    files: seedFiles(assistantName),
    tabs: [DEFAULT_OPEN],
    active: DEFAULT_OPEN,
  }));
  const {
    selection, openCount, reveal, setSelection,
    open: openFocus, edit: editFocus, reset: resetFocus,
  } = useFileFocus(state.active);
  const hydrated = useHydrated();

  const [storageMode, setStorageMode] = useState<StorageMode>("loading");
  const [syncError, setSyncError] = useState<string | null>(null);
  const [saveConflicts, setSaveConflicts] = useState<SaveConflict[]>([]);
  // Bumps whenever a version this browser knows a file to be on the server changes (serverHash).
  const [hashRevision, setHashRevision] = useState(0);
  const [storageDown, setStorageDown] = useState(false);
  const mode = useRef<StorageMode>("loading");
  const files = useRef(state.files);
  files.current = state.files;
  const placeRef = useRef<PlaceId>(null);
  const {
    tree, experiments, proposals, account, setExperiments, setProposals, setAccount,
    refreshTree, refreshExperiments, refreshProposals,
  } = useWorkspaceCatalog();
  // Saves go to the workspace they were made in, also when one is still
  // waiting to be sent once the page has moved to another workspace.
  const workspaceId = current?.id ?? null;
  const [sync] = useState(() => new SaveScheduler({
    getMode: () => mode.current,
    getPlace: () => placeRef.current,
    getFile: (path) => files.current.find((file) => file.path === path),
    put: async (file, at, replaces) => {
      // null: the file was deleted on the server, so this save may only create it.
      const opts = { workspace: workspaceId, replaces: replaces ?? undefined, createOnly: replaces === null };
      try {
        return await putServerFile(file, at, opts);
      } catch (err) {
        if (replaces !== null || !(err instanceof FileExistsError)) throw err;
        // Someone made the file again meanwhile: a conflict with that version.
        const list = await listServerFiles(at).catch(() => null);
        const now = Array.isArray(list) ? list.find((f) => f.path === file.path) : undefined;
        throw new FileChangedError(file.path, now?.sha256 ?? null);
      }
    },
    onError: setSyncError,
    onConflict: setSaveConflicts,
    onHashes: () => setHashRevision((n) => n + 1),
  }));
  // Moving to another place saves what is waiting; edits a conflict was holding go with the files.
  const leavePlace = useCallback(() => {
    sync.flush();
    sync.leave(placeRef.current);
  }, [sync]);
  const { busy, schedule: scheduleSave, flush: flushSaves, settle: settleSaves } = sync;
  const [edits] = useState(() => ({ unsaved: sync.unsaved, save: sync.settleAll, discard: sync.discard }));

  // Restore after mount so server and client render the same seed first.
  // Saving waits for `hydrated` (set in the same commit as the restore), so the
  // seed is never written over saved work, even when Strict Mode replays effects.
  useEffect(() => {
    try {
      const restored = restoreWorkspace(savedState());
      if (restored) setState(restored);
    } catch {
      // Private mode or corrupt data: keep the seed.
    }
  }, []);

  const upsert = useCallback((file: WorkspaceFile) => {
    setState((s) => reduceWorkspace(s, { type: "upsert", file }));
  }, []);

  const removeLocal = useCallback((path: string) => {
    setState((s) => reduceWorkspace(s, { type: "remove", path }));
  }, []);

  // Brings local files in line with the server's list: lists what's new,
  // refetches what changed among the files already loaded from the server,
  // drops what was deleted, and leaves files with unsaved edits alone, also
  // when the user starts editing while the fetches are in flight. `keep` names
  // files that aren't on the server but must stay (failed first uploads).
  // Other text files stay `unloaded` until loadFile fetches them, so a place
  // with many files shows its list without downloading them all.
  const resync = useCallback(async (list: ServerFile[], keep = new Set<string>()) => {
    const at = placeRef.current;
    const local = new Map(files.current.map((f) => [f.path, f]));
    const next = await Promise.all(
      list.map(async (info) => {
        const mine = local.get(info.path);
        if (mine && (busy(info.path) || sync.hash(info.path) === info.sha256)) {
          return mine;
        }
        // Only a copy that came from the server is kept fresh; this browser's
        // own files from before (with no known version) are just replaced.
        const loaded = mine && !mine.unloaded && sync.hash(info.path) !== undefined;
        const file = loaded ? await loadServerFile(info, at) : listedServerFile(info, at);
        sync.remember(info.path, info.sha256, at);
        return file;
      }),
    );
    // The user moved elsewhere meanwhile; that move loads its own files.
    if (placeRef.current !== at) return;
    const listed = new Set(list.map((f) => f.path));
    const latest = new Map(files.current.map((f) => [f.path, f]));
    const unsaved = files.current.filter(
      (f) => !listed.has(f.path) && (busy(f.path) || keep.has(f.path)),
    );
    setState((s) => {
      const all = [
        ...next.map((f) => (busy(f.path) ? (latest.get(f.path) ?? f) : f)),
        ...unsaved,
      ];
      const exists = new Set(all.map((f) => f.path));
      const tabs = s.tabs.filter((t) => isBuiltInTab(t) || exists.has(t));
      const active = s.active && tabs.includes(s.active) ? s.active : (tabs[0] ?? null);
      return { files: all, tabs, active };
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const { place, setPlace, enterNode, enterExperiment } = usePlaceNavigation({
    mode, placeRef, files, setState, flushSaves: leavePlace, resync, resetFocus,
  });

  useEffect(() => {
    if (!hydrated || storageMode === "loading") return;
    try {
      persistWorkspace(savedState(), state, storageMode, place);
    } catch {
      // Quota exceeded (large uploads): the session still works in memory.
    }
  }, [state, hydrated, storageMode, place]);

  // Pick server or local storage once, after the local restore above.
  useEffect(() => {
    let events: EventSource | null = null;
    let cancelled = false;
    let treeTimer: ReturnType<typeof setTimeout> | undefined;

    const onEvent = async (event: ServerEvent) => {
      if (event.op === "proposal") {
        const list = await refreshProposals();
        // Claude proposed a change for you: open skill/plugin drafts in Studio without leaving your place;
        // other proposals open where they would land.
        const mine = list?.find((p) => p.id === event.id && p.mine && p.author === "agent");
        if (mine && (event.change === "create" || event.change === "update")) {
          const skillMatch = mine.node === null ? /^skills\/([^/]+)\//.exec(mine.path) : null;
          const pluginMatch = mine.node === null ? /^plugins\/([^/]+)\//.exec(mine.path) : null;
          if (skillMatch) {
            setState((s) => (s.tabs.includes(NEW_SKILL_TAB) ? reduceWorkspace(s, { type: "close", tab: NEW_SKILL_TAB }) : s));
            open(skillTab(skillMatch[1]));
          } else if (pluginMatch) {
            setState((s) => (s.tabs.includes(NEW_PLUGIN_TAB) ? reduceWorkspace(s, { type: "close", tab: NEW_PLUGIN_TAB }) : s));
            open(pluginStudioTab(`workspace:${pluginMatch[1]}`));
          } else if (mine.node === placeRef.current || (await enterNode(mine.node))) {
            open(REVIEW_TAB);
          }
        }
        return;
      }
      if (event.op === "node") {
        void refreshProposals();
        const now = await refreshTree();
        // Deleted, under a deleted node, or restricted without you: go back to the root.
        const here = placeRef.current;
        const gone =
          now &&
          here &&
          (experimentOf(here)
            ? !now.experiments.some((e) => e.id === experimentOf(here))
            : !now.nodes.some((n) => n.id === here && n.role !== null));
        if (gone) void enterNode(null);
        return;
      }
      // The Runs views refetch; its Experiment's update event follows.
      if (event.op === "run") {
        announceRunEvent(event);
        return;
      }
      // The Discussion views refetch.
      if (event.op === "comment") {
        announceCommentEvent(event);
        return;
      }
      // The banner asks for them again.
      if (event.op === "announcement") {
        announcementsChanged.send();
        return;
      }
      // So does the bell.
      if (event.op === "notification") {
        notificationsChanged.send();
        return;
      }
      if (event.op === "experiment") {
        const list = await refreshExperiments();
        // Deleted, or no longer shared with you: back to its node.
        const here = experimentOf(placeRef.current);
        if (list && here === event.id && !list.some((e) => e.id === here)) {
          if (!(await enterNode(event.node))) void enterNode(null);
        }
        return;
      }
      // File counts on the tree.
      clearTimeout(treeTimer);
      treeTimer = setTimeout(() => void refreshTree(), 300);

      const { path } = event;
      const at = eventPlace(event);
      if (at !== placeRef.current) {
        // Claude wrote somewhere else: follow it there.
        if (event.op === "write" && event.author === "agent") {
          if (await enterNode(at)) open(path);
        }
        return;
      }
      if (busy(path)) {
        // In conflict: "keep mine" then replaces the version the server has now.
        if (event.op === "delete") sync.theirs(path, null);
        else if (event.sha256) sync.theirs(path, event.sha256);
        return;
      }
      if (event.op === "delete") {
        sync.forget(path);
        removeLocal(path);
        return;
      }
      if (sync.hash(path) === event.sha256) return; // Our own save.
      const list = await listServerFiles(at);
      const info = Array.isArray(list) ? list.find((f) => f.path === path) : undefined;
      if (!info || busy(path) || placeRef.current !== at) return;
      const file = await loadServerFile(info, at);
      // The user may have started editing this file, or moved, while it loaded.
      if (busy(path) || placeRef.current !== at) return;
      sync.remember(path, info.sha256);
      upsert(file);
      if (info.author === "agent") open(path);
    };

    const activateLocalStorage = () => {
      mode.current = "local";
      setStorageMode("local");
      // Files only listed from a server that then failed have no content to keep.
      setState((s) => (s.files.some((f) => f.unloaded) ? { ...s, files: s.files.filter((f) => !f.unloaded) } : s));
    };

    // Whether this workspace's files are the server's: one the server named, or
    // (known below) any workspace of a signed-in user. Such a workspace waits for
    // storage; only one with no server behind it is kept in this browser.
    let onServer = workspaceId !== null;

    (async () => {
      // Open the run a link names (?experiment_id=) or the place one does
      // (?node_id=, ?file=), else return to the place this browser was last in,
      // if it still exists. Its files are asked for
      // alongside the root's and the account, rather than one after another.
      const linked = experimentFromSearch(window.location.search);
      const linkedPlace = placeFromSearch(window.location.search);
      const lastNode = linked
        ? experimentPlace(linked)
        : linkedPlace
          ? linkedPlace.node
          : savedState().getItem(NODE_KEY);
      const firstThere = lastNode ? listServerFiles(lastNode).catch(() => null) : Promise.resolve(null);
      // Storage answers 503 while it migrates on startup; give it a moment.
      const firstList = (async () => {
        let list = await listServerFiles();
        for (let i = 0; list === "starting" && i < STARTUP_RETRIES; i++) {
          await new Promise((r) => setTimeout(r, STARTUP_RETRY_MS));
          if (cancelled) return null;
          list = await listServerFiles();
        }
        return list;
      })();
      const who = await getAccount();
      if (cancelled) return;
      setAccount(who);
      onServer ||= who.login;
      let list = await firstList;
      if (cancelled) return;
      if (!Array.isArray(list)) {
        if (!onServer) return activateLocalStorage();
        // Still loading, and saying why, until storage answers.
        setStorageDown(true);
        while (!Array.isArray(list)) {
          await new Promise((r) => setTimeout(r, STORAGE_DOWN_RETRY_MS));
          if (cancelled) return;
          list = await listServerFiles();
        }
        if (cancelled) return;
        setStorageDown(false);
      }

      // First visit to an empty server: bring over this browser's files (or
      // the samples), so nothing made before storage existed is lost. Uploads
      // that fail stay visible, are reported, and are retried on the next load.
      // Not with login: a shared workspace that looks empty to you may just
      // not be shared with you, and it isn't yours to fill. Not in a workspace
      // other than the default either: a new one starts empty.
      const seeded = who.login || !seedsHere ? "1" : savedState().getItem(SERVER_SEEDED_KEY);
      const retry: string[] = seeded && seeded !== "1" ? JSON.parse(seeded) : [];
      const toUpload =
        seeded === null && list.length === 0
          ? files.current
          : files.current.filter((f) => retry.includes(f.path));
      let failed: string[] = [];
      if (toUpload.length) {
        failed = (
          await Promise.all(toUpload.map((f) => putServerFile(f, null, { workspace: workspaceId }).then(() => null, () => f.path)))
        ).filter((p): p is string => p !== null);
        const again = await listServerFiles();
        if (Array.isArray(again)) list = again;
        if (failed.length) setSyncError(`Couldn't upload ${failed.join(", ")}; retrying on reload`);
      }
      if (seeded === null || toUpload.length) {
        savedState().setItem(SERVER_SEEDED_KEY, failed.length ? JSON.stringify(failed) : "1");
      }

      let there = await firstThere;
      // Asked while storage was still starting: ask again now that it's up.
      if (lastNode && there === "starting") there = await listServerFiles(lastNode);
      if (cancelled) return;
      if (lastNode && Array.isArray(there)) {
        placeRef.current = lastNode;
        setPlace(lastNode);
        list = there;
      }
      const ui = readPlaceUi(savedState())[placeRef.current ?? ""];
      if (ui) setState((s) => ({ ...s, tabs: ui.tabs, active: ui.active }));

      // Roles come with the tree; load it before showing the files so edit
      // controls are right from the start.
      await Promise.all([
        resync(list, placeRef.current === null ? new Set(failed) : new Set()),
        refreshTree(),
        refreshProposals(),
      ]);
      if (cancelled) return;
      mode.current = "server";
      setStorageMode("server");

      // An EventSource can't send the workspace header: the URL names it.
      events = new EventSource(workspaceUrl(WATCH_URL));
      events.onmessage = (e) => {
        try { void onEvent(parseWorkspaceEvent(JSON.parse(e.data))).catch(() => {}); }
        catch { /* Invalid stream messages cannot enter state; reconnect resyncs. */ }
      };
      // The browser reconnects by itself; catch up on anything missed meanwhile.
      let dropped = false;
      events.onerror = () => (dropped = true);
      events.onopen = () => {
        // Also the first time: one may have come out before the stream was open.
        announcementsChanged.send();
        notificationsChanged.send();
        if (!dropped) return;
        dropped = false;
        void refreshTree();
        void refreshProposals();
        const at = placeRef.current;
        void listServerFiles(at).then((l) => {
          if (Array.isArray(l) && placeRef.current === at) void resync(l);
          else if (l === null && at) void enterNode(null); // The node was deleted.
        });
      };
    })().catch((err) => {
      console.error("[workspace] server storage failed to load:", err);
      if (onServer) setStorageDown(true);
      else activateLocalStorage();
    });

    return () => {
      cancelled = true;
      clearTimeout(treeTimer);
      events?.close();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Don't lose an edit still waiting to save when the tab closes.
  useEffect(() => {
    window.addEventListener("pagehide", flushSaves);
    return () => window.removeEventListener("pagehide", flushSaves);
  }, [flushSaves]);

  // One fetch per listed file, however many callers ask at once. Keyed by the
  // file itself: coming back to a place lists its files anew, and those get
  // their own fetch rather than one still running from the earlier visit.
  const loads = useRef(new WeakMap<WorkspaceFile, Promise<WorkspaceFile | undefined>>());
  const loadFile = useCallback((rawPath: string) => {
    const load = (path: string): Promise<WorkspaceFile | undefined> => {
      const at = placeRef.current;
      const file = files.current.find((f) => f.path === path);
      if (!file?.unloaded) return Promise.resolve(file);
      const running = loads.current.get(file);
      if (running) return running;
      const loading = loadServerText(path, at).then(({ content, sha256 }) => {
        const now = files.current.find((f) => f.path === path);
        if (placeRef.current !== at) return now;
        // Listed anew meanwhile (left and came back): load that one instead.
        if (now !== file) return now?.unloaded ? load(path) : now;
        const loaded: WorkspaceFile = { ...file, content };
        delete loaded.unloaded;
        if (sha256) sync.remember(path, sha256, at);
        files.current = files.current.map((f) => (f === file ? loaded : f));
        upsert(loaded);
        return loaded;
      });
      loads.current.set(file, loading);
      // A failed fetch can be asked for again.
      loading.catch(() => loads.current.delete(file));
      return loading;
    };
    return load(normalizePath(rawPath));
  }, [upsert, sync]);

  const getFile = useCallback(
    (path: string) => state.files.find((f) => f.path === normalizePath(path)),
    [state.files],
  );

  const open = useCallback((tab: TabId, lines?: LineRange) => {
    openFocus(tab, lines);
    setState((s) => reduceWorkspace(s, { type: "open", tab }));
  }, [openFocus]);

  const close = useCallback((tab: TabId) => {
    setState((s) => reduceWorkspace(s, { type: "close", tab }));
  }, []);

  const write = useCallback<WorkspaceValue["write"]>(
    (rawPath, content, opts) => {
      const path = normalizePath(rawPath);
      const existing = files.current.find((f) => f.path === path);
      if (existing?.moving) throw new FileMovingError(path);
      const file: WorkspaceFile = {
        path,
        content,
        kind: kindForPath(path),
        mime: opts?.mime ?? existing?.mime ?? mimeForPath(path),
        author: opts?.author ?? "user",
        updatedAt: Date.now(),
      };
      // Keep the ref current too, so a save scheduled now sends this content.
      files.current = existing
        ? files.current.map((f) => (f.path === path ? file : f))
        : [...files.current, file];
      upsert(file);
      if (mode.current !== "local") scheduleSave(path);
      // Line numbers may now point at different text.
      editFocus(path);
      return file;
    },
    [upsert, scheduleSave, editFocus],
  );

  const create = useCallback<WorkspaceValue["create"]>(
    async (rawPath, content, opts) => {
      const path = normalizePath(rawPath);
      if (mode.current === "loading") throw new Error("Files are still loading");
      if (files.current.some((f) => f.path === path)) throw new FileExistsError(path);
      const file: WorkspaceFile = {
        path,
        content,
        kind: kindForPath(path),
        mime: opts?.mime ?? mimeForPath(path),
        author: opts?.author ?? "user",
        updatedAt: Date.now(),
      };
      if (mode.current === "server") {
        const at = placeRef.current;
        // Counted as in flight, so the change event for this write is ignored.
        sync.beginWrite(path, at);
        let lost = false;
        try {
          const info = await putServerFile(file, at, { createOnly: true, workspace: workspaceId });
          sync.remember(path, info.sha256, at);
        } catch (err) {
          if (!(err instanceof FileExistsError)) throw err;
          lost = true;
        } finally {
          sync.endWrite(path, at);
        }
        if (lost) {
          // Another tab or browser won. Its change event was ignored while this
          // write was in flight, so load its file now, before callers open it.
          const list = await listServerFiles(at);
          if (Array.isArray(list) && placeRef.current === at) await resync(list);
          throw new FileExistsError(path);
        }
        // The user moved to another place meanwhile; the file is saved there.
        if (placeRef.current !== at) return file;
      }
      // A resync may have brought the new file in meanwhile; this is the same file.
      files.current = [...files.current.filter((f) => f.path !== path), file];
      upsert(file);
      return file;
    },
    [upsert, resync, sync, workspaceId],
  );

  const remove = useCallback(
    (path: string) => {
      const existing = files.current.find((f) => f.path === path);
      if (existing?.moving) throw new FileMovingError(path);
      removeLocal(path);
      if (mode.current !== "server") return;
      sync.cancel(path);
      deleteServerFile(path, placeRef.current).catch((err) => {
        console.error("[workspace] delete failed:", err);
        setSyncError(`Couldn't delete ${path}`);
      });
    },
    [removeLocal, sync],
  );

  const rename = useCallback<WorkspaceValue["rename"]>(
    async (from, rawTo) => {
      const to = normalizePath(rawTo);
      const existing = files.current.find((f) => f.path === from);
      if (!existing) throw new Error(`${from} is gone`);
      if (existing.moving) throw new FileMovingError(from);
      if (to === from) return existing;
      if (files.current.some((f) => f.path === to)) throw new FileExistsError(to);
      // A type picked from the old name follows the new one; one set on upload stays.
      const mime = existing.mime === mimeForPath(from) ? mimeForPath(to) : existing.mime;
      let file: WorkspaceFile = { ...existing, path: to, kind: kindForPath(to), mime };
      if (mode.current === "loading") throw new Error("Files are still loading");
      if (mode.current === "server") {
        const at = placeRef.current;
        // The server must have the latest edits before they move with the file.
        await sync.settle(at);
        const latest = files.current.find((f) => f.path === from) ?? existing;
        file = { ...latest, path: to, kind: kindForPath(to), mime };
        // Locked while it moves, so no edit lands on the old path meanwhile.
        const lock = (f: WorkspaceFile) => {
          if (placeRef.current !== at) return; // Those files are no longer loaded.
          files.current = files.current.map((x) => (x.path === from ? f : x));
          upsert(f);
        };
        lock({ ...latest, moving: true });
        // Counted as in flight, so this rename's own change events are ignored.
        sync.beginWrite(from, at);
        sync.beginWrite(to, at);
        let failure: unknown = null;
        try {
          const info = await renameServerFile(from, to, at);
          sync.forget(from, at);
          sync.remember(to, info.sha256, at);
          file = { ...file, kind: info.kind, mime: info.mime, updatedAt: Date.parse(info.updatedAt) };
        } catch (err) {
          failure = err;
        } finally {
          sync.endWrite(from, at);
          sync.endWrite(to, at);
        }
        if (failure) {
          lock(latest);
          // Another browser may have taken the name or moved the file; the
          // events saying so were ignored while this was in flight.
          const list = await listServerFiles(at).catch(() => null);
          if (Array.isArray(list) && placeRef.current === at) await resync(list);
          throw failure;
        }
        if (placeRef.current !== at) return file;
      }
      files.current = [...files.current.filter((f) => f.path !== from && f.path !== to), file];
      setState((s) => reduceWorkspace(s, { type: "rename", from, file }));
      return file;
    },
    [sync, upsert, resync],
  );

  const refresh = useCallback(async () => {
    if (mode.current !== "server") return;
    const at = placeRef.current;
    const [list] = await Promise.all([listServerFiles(at), refreshTree(), refreshProposals()]);
    if (placeRef.current !== at) return; // The user moved; that move loaded its own files.
    if (list === null && at) {
      await enterNode(null); // This place was deleted.
      return;
    }
    if (!Array.isArray(list)) throw new Error("Couldn't reach storage to refresh the files.");
    await resync(list);
  }, [resync, refreshTree, refreshProposals, enterNode]);

  const latestVisit = useRef(0);
  const visit = useCallback<WorkspaceValue["visit"]>(
    async ({ node: at, file }) => {
      const mine = ++latestVisit.current;
      const here = () => file === null || files.current.some((f) => f.path === file);
      if (!(placeRef.current === at && here())) {
        // Asked for before moving, so what is gone moves nobody.
        const list = await listServerFiles(at);
        if (mine !== latestVisit.current) return true; // They went on to something else.
        if (!Array.isArray(list) || !(file === null || list.some((f) => f.path === file))) return false;
        if (placeRef.current === at) await resync(list);
        else if (!(await enterNode(at))) return true; // So here: a later move won.
        if (mine !== latestVisit.current) return true;
      }
      if (!here()) return false;
      if (file !== null) open(file);
      return true;
    },
    [enterNode, open, resync],
  );

  const createNode = useCallback(
    async (parentId: NodeId, name: string) => {
      const created = await createServerNode(parentId, name);
      await refreshTree();
      return created;
    },
    [refreshTree],
  );
  const renameNode = useCallback(
    async (id: string, name: string) => {
      await renameServerNode(id, name);
      await refreshTree();
    },
    [refreshTree],
  );
  const deleteNode = useCallback(
    async (id: string) => {
      const at = placeRef.current;
      const nodeHere = experimentOf(at)
        ? experiments.find((e) => e.id === experimentOf(at))?.nodeId
        : at;
      const inside = nodeHere && lineageOf(tree.nodes, nodeHere).some((n) => n.id === id);
      if (inside) await enterNode(null);
      await deleteServerNode(id);
      await refreshTree();
    },
    [refreshTree, enterNode, tree.nodes, experiments],
  );

  const createExperiment = useCallback(
    async (nodeId: NodeId, title: string) => {
      // The fork copies what the server has, so recent edits go first.
      if (placeRef.current === nodeId) await settleSaves(nodeId);
      const created = await createServerExperiment(nodeId, title);
      await refreshExperiments();
      await enterExperiment(created.id);
      return created;
    },
    [refreshExperiments, enterExperiment, settleSaves],
  );
  const rerunExperiment = useCallback(
    async (id: string) => {
      // The rerun reads what the server has, so recent edits go first.
      if (placeRef.current === experimentPlace(id)) await settleSaves(experimentPlace(id));
      const created = await rerunServerExperiment(id);
      await refreshExperiments();
      await enterExperiment(created.id);
      return created;
    },
    [refreshExperiments, enterExperiment, settleSaves],
  );
  const rerunAsYourOwn = useCallback(
    async (runId: string) => {
      const run = await rerunRun(runId, null);
      await refreshExperiments();
      await enterExperiment(run.experimentId);
    },
    [refreshExperiments, enterExperiment],
  );
  const importFolder = useCallback(
    async (request: FolderImportRequest) => {
      // The import copies what the server has, so recent edits go first.
      if (placeRef.current === request.node) await settleSaves(request.node);
      const imported = await importServerFolder(request, false);
      await refreshExperiments();
      if (imported.experiment) await enterExperiment(imported.experiment.id);
      return imported;
    },
    [refreshExperiments, enterExperiment, settleSaves],
  );
  const updateExperiment = useCallback(
    async (id: string, change: ExperimentChange) => {
      // Archived is read only, so edits still on their way would be refused.
      const here = experimentPlace(id);
      if (change.status === "archived" && placeRef.current === here) await settleSaves(here);
      const updated = await updateServerExperiment(id, change);
      setExperiments((list) => list.map((e) => (e.id === id ? updated : e)));
      return updated;
    },
    [settleSaves, setExperiments],
  );
  const changeExperimentPeople = useCallback(
    async (id: string, change: ExperimentPeopleChange) => {
      const here = experimentPlace(id);
      // Handing it over or leaving can end your access, so edits on their way go first.
      if (placeRef.current === here) await settleSaves(here);
      const nodeId = experiments.find((e) => e.id === id)?.nodeId ?? null;
      const updated = await changeServerExperimentPeople(id, change);
      if (updated) {
        setExperiments((list) => list.map((e) => (e.id === id ? updated : e)));
      } else {
        if (placeRef.current === here && !(await enterNode(nodeId))) await enterNode(null);
        await refreshExperiments();
      }
      return updated;
    },
    [experiments, settleSaves, setExperiments, enterNode, refreshExperiments],
  );
  const addRunInputs = useCallback(
    async (id: string, paths: string[]) => {
      // Inputs link what the server has, so new uploads go first.
      const here = experimentPlace(id);
      if (placeRef.current === here) await settleSaves(here);
      const updated = await addServerRunInputs(id, paths);
      setExperiments((list) => list.map((e) => (e.id === id ? updated : e)));
      return updated;
    },
    [settleSaves, setExperiments],
  );
  const deleteExperiment = useCallback(
    async (id: string) => {
      const doomed = experiments.find((e) => e.id === id);
      if (doomed && experimentOf(placeRef.current) === id) await enterNode(doomed.nodeId);
      await deleteServerExperiment(id);
      await refreshExperiments();
    },
    [experiments, enterNode, refreshExperiments],
  );
  const restoreExperiment = useCallback(
    async (id: string, enter = false) => {
      const restored = await restoreServerExperiment(id);
      await refreshExperiments();
      if (enter) await enterExperiment(id);
      return restored;
    },
    [refreshExperiments, enterExperiment],
  );

  const decideProposal = useCallback<WorkspaceValue["decideProposal"]>(
    async (id, decision, reviewed) => {
      const { openCopy, ...seen } = reviewed ?? {};
      try {
        if (decision === "accept" && openCopy) {
          // The diff was against the copy open here: the server gets its edits
          // first, and the accept replaces exactly that version.
          const at = placeRef.current;
          const path = proposals.find((p) => p.id === id)?.path;
          const copy = () => files.current.find((f) => f.path === path)?.content;
          const reviewed = copy();
          await settleSaves(at);
          // While the save was on its way, someone else's change may have replaced
          // the open copy (and its version): that isn't what the diff showed.
          if (placeRef.current !== at || copy() !== reviewed) {
            throw new Error(`${path ?? "The file"} changed while your edits were saved; look at the proposal again before accepting`);
          }
          const version = path ? sync.hash(path, at) : undefined;
          if (version) seen.base = version;
        }
        const decided = await decideServerProposal(id, decision, seen);
        setProposals((list) => list.filter((p) => p.id !== id));
        return decided;
      } finally {
        // Also after a refusal: the proposal may have been revised or decided meanwhile.
        void refreshProposals();
      }
    },
    [sync, proposals, settleSaves, refreshProposals, setProposals],
  );

  const resolveConflict = useCallback<WorkspaceValue["resolveConflict"]>(
    async (rawPath, keep) => {
      const path = normalizePath(rawPath);
      const at = placeRef.current;
      if (keep === "mine") return sync.keepMine(path, at);
      const list = await listServerFiles(at);
      if (!Array.isArray(list)) throw new Error("Couldn't reach storage to load the other version.");
      const info = list.find((f) => f.path === path);
      const file = info ? await loadServerFile(info, at) : null;
      if (placeRef.current !== at) return;
      sync.dropConflict(path, at);
      if (!file || !info) {
        // Deleted there: taking their version removes it here too.
        sync.forget(path, at);
        files.current = files.current.filter((f) => f.path !== path);
        removeLocal(path);
        return;
      }
      sync.remember(path, info.sha256, at);
      files.current = files.current.map((f) => (f.path === path ? file : f));
      upsert(file);
    },
    [sync, upsert, removeLocal],
  );
  const theirVersion = useCallback<WorkspaceValue["theirVersion"]>(
    async (rawPath) => {
      const path = normalizePath(rawPath);
      const at = placeRef.current;
      if (!(await serverFileExists(path, at))) return null;
      return (await loadServerText(path, at)).content;
    },
    [],
  );
  const conflicts = useMemo(
    () => saveConflicts.filter((c) => c.at === place).map((c) => c.path),
    [saveConflicts, place],
  );
  const promote = useCallback(
    async (experimentId: string, paths?: string[], note?: string) => {
      // Proposals take what the server has, so recent edits go first.
      const here = experimentPlace(experimentId);
      if (placeRef.current === here) await settleSaves(here);
      const made = await promoteExperiment(experimentId, paths, note);
      await refreshProposals();
      return made;
    },
    [settleSaves, refreshProposals],
  );

  const { experiment, node, lineage, placeRole, canEdit } = useMemo(
    () => resolvePlaceContext(storageMode, place, tree, experiments),
    [storageMode, place, tree, experiments],
  );

  // A new function whenever a known version changes, so a consumer comparing versions renders again.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const serverHash = useCallback((path: string) => sync.hash(path), [sync, hashRevision]);

  const value = useMemo<WorkspaceValue>(() => {
    // While loading, the files are this browser's copy; none is shown as open
    // (or given to Claude as the open file) until the server's have arrived.
    const activeFile =
      state.active && !isBuiltInTab(state.active) && storageMode !== "loading"
        ? (state.files.find((f) => f.path === state.active) ?? null)
        : null;
    return {
      ...state,
      activeFile,
      selection,
      openCount,
      reveal,
      getFile,
      serverHash,
      loadFile,
      open,
      close,
      write,
      create,
      remove,
      rename,
      refresh,
      setSelection,
      storageMode,
      syncError,
      storageDown,
      conflicts,
      resolveConflict,
      theirVersion,
      edits,
      node,
      experiment,
      lineage,
      nodes: tree.nodes,
      nodeTypes: tree.types,
      experiments,
      rootRole: tree.rootRole,
      placeRole,
      canEdit,
      account,
      enterNode,
      enterExperiment,
      visit,
      createNode,
      renameNode,
      deleteNode,
      createExperiment,
      rerunExperiment,
      rerunAsYourOwn,
      importFolder,
      updateExperiment,
      changeExperimentPeople,
      deleteExperiment,
      restoreExperiment,
      addRunInputs,
      proposals,
      decideProposal,
      promote,
    };
  }, [
    state, selection, openCount, reveal, setSelection, getFile, serverHash, loadFile, open, close, write, create, remove, rename, refresh, storageMode,
    syncError, storageDown, conflicts, resolveConflict, theirVersion, edits, node, experiment, lineage, tree, experiments, placeRole, canEdit, account,
    enterNode, enterExperiment, visit, createNode, renameNode, deleteNode, createExperiment, rerunExperiment, rerunAsYourOwn,
    importFolder, updateExperiment, changeExperimentPeople, deleteExperiment, restoreExperiment, addRunInputs, proposals, decideProposal,
    promote,
  ]);

  return <WorkspaceContext.Provider value={value}>{children}</WorkspaceContext.Provider>;
}

export function useWorkspace() {
  const ctx = useContext(WorkspaceContext);
  if (!ctx) throw new Error("useWorkspace must be used inside <WorkspaceProvider>");
  return ctx;
}

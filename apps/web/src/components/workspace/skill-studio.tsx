"use client";

import { useTranslations } from "next-intl";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import {
  AlertTriangle,
  Check,
  Code2,
  Copy,
  Download,
  FileDiff,
  FilePlus,
  FileText,
  FlaskConical,
  MessageSquarePlus,
  Play,
  Puzzle,
  Send,
  ShieldAlert,
  Sparkles,
  Square,
  Undo2,
  Upload,
  Wand2,
  X,
} from "lucide-react";
import { useCopilotChatConfiguration } from "@copilotkit/react-core/v2";
import type { Messages } from "@/i18n/messages";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { workspaceUrl } from "@/lib/workspace-request";
import { useAssistantName } from "./assistant-name";
import { Diff } from "./review-panel";
import { apiFetch, fileUrl, listServerFiles, proposalText, type Proposal } from "./server-files";
import {
  isValidSkillName,
  parseSkillSop,
  processSkillTemplates,
  serializeSkillSop,
  slugifySkillName,
  sopDraft,
  type ProcessSkillTemplate,
  type SkillSopDocument,
} from "./skill-sop";
import { SkillSopEditor } from "./skill-sop-editor";
import { resolveMode } from "./plugin-groups";
import {
  buildUpgradePluginFiles,
  type McpServerDraft,
  type PluginManifestDraft,
  type PluginSavedFile,
} from "./plugin-studio-model";
import { ScriptsBadge, useSkills } from "./skills";
import { useCurrentWorkspace } from "./current-workspace";
import { useWorkspace } from "./store";
import { useToolMenu } from "./tool-menu";
import {
  FileChangedError,
  FileExistsError,
  isTextFile,
  NEW_PLUGIN_TAB,
  NEW_SKILL_TAB,
  pluginStudioTab,
  skillTab,
} from "./types";
import { useWorkbench } from "./workbench";
import type { components } from "@knowledge-chatroom/contracts/generated/storage-api";

type Schema = components["schemas"];
type SkillDetail = Schema["SkillDetail"];
type SkillContentFile = Schema["SkillContentFile"];

export type PluginStarterShape = "skill-only" | "skill-mcp" | "mcp-only";

export interface OpenSkillContext {
  name: string;
  source: "builtin" | "workspace" | "hub" | "draft" | "new";
  activeFile: string;
  content: string;
  selection: string | null;
  dirty: boolean;
  files: string[];
  hasPendingProposals: boolean;
}

export interface OpenPluginContext {
  id: string;
  name: string;
  source: "builtin" | "deployment" | "workspace" | "hub" | "draft" | "new";
  manifestFormat: "agent-plugins" | "claude-code" | "none";
  activeFile: string;
  content: string;
  selection: string | null;
  dirty: boolean;
  files: string[];
  hasPendingProposals: boolean;
}

export interface PluginDraftRecord {
  drafts: Record<string, string>;
  baseShas: Record<string, string | null>;
  savedFiles: Record<string, PluginSavedFile>;
  editedManifest?: PluginManifestDraft;
  editedServers?: McpServerDraft[];
  editedSkills?: Record<string, SkillSopDocument>;
  skippedBinaryCount?: number;
  openNotice?: {
    key: keyof Messages["studio"];
    values?: Record<string, string | number>;
  };
  expandMcpOnOpen?: boolean;
  newName: string;
  onboardingDismissed: boolean;
  starterShape: PluginStarterShape;
  incomingUpdate: boolean;
  saveConflict: boolean;
  seenProposalsSig: string;
}

export const EMPTY_PLUGIN_DRAFT: PluginDraftRecord = {
  drafts: {},
  baseShas: {},
  savedFiles: {},
  newName: "",
  onboardingDismissed: false,
  starterShape: "skill-only",
  incomingUpdate: false,
  saveConflict: false,
  seenProposalsSig: "",
};

export function pluginDraftKey(workspaceId: string, pluginId: string): string {
  return `${workspaceId}::plugin::${pluginId || "__new__"}`;
}

export function updatePluginDraftMap(
  map: Record<string, PluginDraftRecord>,
  key: string,
  updater: (prev: PluginDraftRecord) => PluginDraftRecord,
): Record<string, PluginDraftRecord> {
  const prev = map[key] ?? EMPTY_PLUGIN_DRAFT;
  const next = updater(prev);
  const empty =
    Object.keys(next.drafts).length === 0 &&
    Object.keys(next.baseShas).length === 0 &&
    Object.keys(next.savedFiles).length === 0 &&
    next.editedManifest === undefined &&
    next.editedServers === undefined &&
    (!next.editedSkills || Object.keys(next.editedSkills).length === 0) &&
    !next.skippedBinaryCount &&
    !next.openNotice &&
    !next.expandMcpOnOpen &&
    next.newName === "" &&
    !next.onboardingDismissed &&
    next.starterShape === "skill-only" &&
    !next.incomingUpdate &&
    !next.saveConflict &&
    next.seenProposalsSig === "";
  if (empty) {
    if (!(key in map)) return map;
    const copy = { ...map };
    delete copy[key];
    return copy;
  }
  return { ...map, [key]: next };
}

export interface SkillDraftRecord {
  editedSop?: SkillSopDocument;
  drafts: Record<string, string>;
  newName: string;
  onboardingDismissed: boolean;
  incomingUpdate: boolean;
  seenProposalsSig: string;
}

export const EMPTY_SKILL_DRAFT: SkillDraftRecord = {
  drafts: {},
  newName: "",
  onboardingDismissed: false,
  incomingUpdate: false,
  seenProposalsSig: "",
};

export function skillDraftKey(workspaceId: string, skillName: string): string {
  return `${workspaceId}::${skillName || "__new__"}`;
}

export function updateSkillDraftMap(
  map: Record<string, SkillDraftRecord>,
  key: string,
  updater: (prev: SkillDraftRecord) => SkillDraftRecord,
): Record<string, SkillDraftRecord> {
  const prev = map[key] ?? EMPTY_SKILL_DRAFT;
  const next = updater(prev);
  const empty =
    Object.keys(next.drafts).length === 0 &&
    next.newName === "" &&
    !next.onboardingDismissed &&
    !next.incomingUpdate;
  if (empty) {
    if (!(key in map)) return map;
    const copy = { ...map };
    delete copy[key];
    return copy;
  }
  return { ...map, [key]: next };
}

export interface FocusedPluginSkill {
  pluginId: string;
  skillName: string;
}

interface SkillStudioState {
  openSkill: OpenSkillContext | null;
  setOpenSkill: (ctx: OpenSkillContext | null) => void;
  draftRecords: Record<string, SkillDraftRecord>;
  updateDraftRecord: (key: string, updater: (prev: SkillDraftRecord) => SkillDraftRecord) => void;
  openPlugin: OpenPluginContext | null;
  setOpenPlugin: (ctx: OpenPluginContext | null) => void;
  pluginDraftRecords: Record<string, PluginDraftRecord>;
  updatePluginDraftRecord: (
    key: string,
    updater: (prev: PluginDraftRecord) => PluginDraftRecord,
  ) => void;
  focusedPluginSkill: FocusedPluginSkill | null;
  setFocusedPluginSkill: (target: FocusedPluginSkill | null) => void;
}

const SkillStudioContext = createContext<SkillStudioState | null>(null);

export function SkillStudioProvider({ children }: { children: ReactNode }) {
  const [openSkill, setOpenSkill] = useState<OpenSkillContext | null>(null);
  const [draftRecords, setDraftRecords] = useState<Record<string, SkillDraftRecord>>({});
  const [openPlugin, setOpenPlugin] = useState<OpenPluginContext | null>(null);
  const [pluginDraftRecords, setPluginDraftRecords] = useState<Record<string, PluginDraftRecord>>(
    {},
  );
  const [focusedPluginSkill, setFocusedPluginSkill] = useState<FocusedPluginSkill | null>(null);
  const updateDraftRecord = useCallback(
    (key: string, updater: (prev: SkillDraftRecord) => SkillDraftRecord) => {
      setDraftRecords((prev) => updateSkillDraftMap(prev, key, updater));
    },
    [],
  );
  const updatePluginDraftRecord = useCallback(
    (key: string, updater: (prev: PluginDraftRecord) => PluginDraftRecord) => {
      setPluginDraftRecords((prev) => updatePluginDraftMap(prev, key, updater));
    },
    [],
  );
  const value = useMemo(
    () => ({
      openSkill,
      setOpenSkill,
      draftRecords,
      updateDraftRecord,
      openPlugin,
      setOpenPlugin,
      pluginDraftRecords,
      updatePluginDraftRecord,
      focusedPluginSkill,
      setFocusedPluginSkill,
    }),
    [
      openSkill,
      draftRecords,
      updateDraftRecord,
      openPlugin,
      pluginDraftRecords,
      updatePluginDraftRecord,
      focusedPluginSkill,
    ],
  );
  return <SkillStudioContext.Provider value={value}>{children}</SkillStudioContext.Provider>;
}

export function useSkillStudio(): SkillStudioState {
  const ctx = useContext(SkillStudioContext);
  if (!ctx) {
    return {
      openSkill: null,
      setOpenSkill: () => {},
      draftRecords: {},
      updateDraftRecord: () => {},
      openPlugin: null,
      setOpenPlugin: () => {},
      pluginDraftRecords: {},
      updatePluginDraftRecord: () => {},
      focusedPluginSkill: null,
      setFocusedPluginSkill: () => {},
    };
  }
  return ctx;
}

type StudioMessage = {
  key: keyof Messages["studio"];
  values?: Record<string, string | number>;
  detail?: string;
};

type Notice =
  | ({ kind: "ok" | "error" } & StudioMessage)
  | { kind: "published" | "unchanged"; name: string; version: number };

class StudioError extends Error {
  constructor(readonly key: StudioMessage["key"], readonly detail?: string) {
    super(key);
  }
}

function failure(err: unknown, fallback: StudioMessage["key"]): Notice {
  if (err instanceof FileChangedError || err instanceof FileExistsError) {
    return {
      kind: "error",
      key: err instanceof FileChangedError ? "fileChanged" : "fileExists",
      values: { path: err.path },
    };
  }
  if (err instanceof StudioError) return { kind: "error", key: err.key, detail: err.detail };
  // Proposal refusals and workspace refresh failures carry their reason in a plain Error.
  const detail = err instanceof Error && err.constructor === Error ? err.message : undefined;
  return { kind: "error", key: fallback, detail };
}

type ViewMode = "sop" | "diff" | "raw";

interface LoadedProposal {
  proposal: Proposal;
  relPath: string;
  content: string;
  sha256: string | null;
}

function skillPrefix(name: string) {
  return `skills/${name}/`;
}

/**
 * Interactive SOP-oriented Skill viewer and co-editor in the middle pane.
 * `skillName === ""` renders the onboarding / new-skill creation flow.
 */
export function SkillStudio({ skillName }: { skillName: string }) {
  const t = useTranslations("studio");
  const sop = useTranslations("sop");
  const plugins = useTranslations("plugins");
  const ws = useWorkspace();
  const currentWorkspace = useCurrentWorkspace();
  const workbench = useWorkbench();
  const skillsCtx = useSkills();
  const tools = useToolMenu();
  const assistantName = useAssistantName();
  const threadId = useCopilotChatConfiguration()?.threadId;
  const { setOpenSkill, draftRecords, updateDraftRecord, updatePluginDraftRecord } = useSkillStudio();

  const workspaceKey = currentWorkspace?.id ?? "default";
  const currentDraftKey = skillDraftKey(workspaceKey, skillName);
  const draftRecord = draftRecords[currentDraftKey] ?? EMPTY_SKILL_DRAFT;

  const isNew = skillName === "";
  const [view, setView] = useState<ViewMode>("sop");
  const [selectedFile, setSelectedFile] = useState<string>("SKILL.md");

  // Server detail (for existing skills or server proposals)
  const [detail, setDetail] = useState<SkillDetail | null>(null);
  const [loading, setLoading] = useState(!isNew);
  const [loadError, setLoadError] = useState<StudioMessage | null>(null);

  // Proposal contents for `skills/<skillName>/...` at root
  const [loadedProposals, setLoadedProposals] = useState<Record<string, LoadedProposal>>({});

  // New-skill onboarding UI toggle (template list)
  const [showTemplates, setShowTemplates] = useState(false);

  const { drafts, newName, onboardingDismissed, incomingUpdate } = draftRecord;
  const replaceDrafts = (editedSop?: SkillSopDocument) => {
    const replacement = editedSop ? sopDraft(editedSop) : { drafts: {}, editedSop: undefined };
    updateDraftRecord(currentDraftKey, (prev) => ({ ...prev, ...replacement }));
  };
  const setNewName = useCallback(
    (next: string | ((prev: string) => string)) => {
      updateDraftRecord(currentDraftKey, (prev) => ({
        ...prev,
        newName: typeof next === "function" ? next(prev.newName) : next,
      }));
    },
    [currentDraftKey, updateDraftRecord],
  );
  const setOnboardingDismissed = useCallback(
    (next: boolean) => {
      updateDraftRecord(currentDraftKey, (prev) => ({ ...prev, onboardingDismissed: next }));
    },
    [currentDraftKey, updateDraftRecord],
  );
  const setIncomingUpdate = useCallback(
    (next: boolean) => {
      updateDraftRecord(currentDraftKey, (prev) => ({ ...prev, incomingUpdate: next }));
    },
    [currentDraftKey, updateDraftRecord],
  );

  const [selection, setSelection] = useState<string | null>(null);

  // Adding a supporting reference file
  const [addingFile, setAddingFile] = useState(false);
  const [newFilePath, setNewFilePath] = useState("reference/checklist.md");

  // Action feedback
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);

  const knownSkillInfo = detail?.skill ?? skillsCtx.skills.find((s) => s.name === skillName) ?? null;
  const activeSkillPrefix = useMemo(() => {
    if (!skillName) return "";
    if (knownSkillInfo?.path && knownSkillInfo.path.endsWith("SKILL.md")) {
      return knownSkillInfo.path.slice(0, -"SKILL.md".length);
    }
    return skillPrefix(skillName);
  }, [skillName, knownSkillInfo?.path]);

  const skillProposals = useMemo(() => {
    if (!skillName || !activeSkillPrefix) return [];
    return ws.proposals.filter((p) => p.node === null && p.path.startsWith(activeSkillPrefix));
  }, [ws.proposals, skillName, activeSkillPrefix]);

  const proposalsSignature = useMemo(
    () => skillProposals.map((p) => `${p.id}@${p.updatedAt}`).join("|"),
    [skillProposals],
  );

  // Local-mode fallback files for skills/<skillName>/... (or plugins/<p>/skills/<skillName>/...)
  const localFiles = useMemo<SkillContentFile[]>(() => {
    if (ws.storageMode !== "local" || !skillName || !activeSkillPrefix) return [];
    return ws.files
      .filter((f) => f.path.startsWith(activeSkillPrefix))
      .map((f) => ({
        path: f.path.slice(activeSkillPrefix.length),
        size: f.content.length,
        sha256: "",
        binary: false,
        content: f.content,
      }));
  }, [ws.storageMode, ws.files, skillName, activeSkillPrefix]);

  const loadDetail = useCallback(async () => {
    if (!skillName) {
      setDetail(null);
      setLoading(false);
      setLoadError(null);
      return;
    }
    if (ws.storageMode === "local" && localFiles.length > 0) {
      setDetail(null);
      setLoading(false);
      setLoadError(null);
      return;
    }
    setLoading(true);
    setLoadError(null);
    try {
      const q = threadId ? `?thread=${encodeURIComponent(threadId)}` : "";
      const res = await apiFetch(`/api/skills/${encodeURIComponent(skillName)}/detail${q}`, {
        cache: "no-store",
      });
      if (!res.ok) {
        if (ws.storageMode === "local" && res.status === 404) {
          setDetail(null);
          return;
        }
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        setLoadError({ key: "loadFailed", detail: body.error });
        return;
      }
      const data = (await res.json()) as SkillDetail;
      setDetail(data);
    } catch {
      setLoadError({ key: "loadFailed" });
    } finally {
      setLoading(false);
    }
  }, [skillName, threadId, ws.storageMode, localFiles.length]);

  useEffect(() => {
    void loadDetail();
  }, [loadDetail, proposalsSignature]);

  // Fetch proposal text for each open proposal under activeSkillPrefix
  useEffect(() => {
    if (!skillName || !activeSkillPrefix || skillProposals.length === 0) {
      setLoadedProposals({});
      updateDraftRecord(currentDraftKey, (prev) =>
        prev.seenProposalsSig === proposalsSignature
          ? prev
          : { ...prev, seenProposalsSig: proposalsSignature },
      );
      return;
    }
    let live = true;
    const prefix = activeSkillPrefix;

    Promise.all(
      skillProposals.map(async (p) => {
        if (!isTextFile(p)) {
          return [
            p.path.slice(prefix.length),
            { proposal: p, relPath: p.path.slice(prefix.length), content: "", sha256: p.sha256 },
          ] as const;
        }
        const loaded = await proposalText(p.id);
        return [
          p.path.slice(prefix.length),
          { proposal: p, relPath: p.path.slice(prefix.length), ...loaded },
        ] as const;
      }),
    )
      .then((entries) => {
        if (!live) return;
        const map: Record<string, LoadedProposal> = {};
        for (const [rel, item] of entries) {
          if (!map[rel]) map[rel] = item;
        }
        setLoadedProposals(map);
        updateDraftRecord(currentDraftKey, (prev) => {
          const changed = prev.seenProposalsSig !== "" && prev.seenProposalsSig !== proposalsSignature;
          const dirty = Object.keys(prev.drafts).length > 0;
          return {
            ...prev,
            seenProposalsSig: proposalsSignature,
            incomingUpdate: prev.incomingUpdate || (changed && dirty),
          };
        });
      })
      .catch(() => {});

    return () => {
      live = false;
    };
  }, [skillName, activeSkillPrefix, skillProposals, proposalsSignature, currentDraftKey, updateDraftRecord]);

  // Base files (formal skill on server, or local workspace files)
  const baseFilesMap = useMemo(() => {
    const map = new Map<string, SkillContentFile>();
    const sourceList = detail?.files ?? localFiles;
    for (const f of sourceList) {
      map.set(f.path, f);
    }
    return map;
  }, [detail, localFiles]);

  // Combined file list (base + proposals + unsaved new files)
  const allFilePaths = useMemo(() => {
    const set = new Set<string>();
    for (const p of baseFilesMap.keys()) set.add(p);
    for (const p of Object.keys(loadedProposals)) set.add(p);
    for (const p of Object.keys(drafts)) set.add(p);
    if (set.size === 0) set.add("SKILL.md");
    return [...set].sort((a, b) => (a === "SKILL.md" ? -1 : b === "SKILL.md" ? 1 : a.localeCompare(b)));
  }, [baseFilesMap, loadedProposals, drafts]);

  useEffect(() => {
    if (!allFilePaths.includes(selectedFile)) {
      setSelectedFile("SKILL.md");
    }
  }, [allFilePaths, selectedFile]);

  const effectiveSkillInfo = detail?.skill ?? skillsCtx.skills.find((s) => s.name === skillName) ?? null;
  const source: OpenSkillContext["source"] = isNew
    ? "new"
    : effectiveSkillInfo
      ? effectiveSkillInfo.source
      : "draft";
  const isReadOnlySource = source === "builtin" || source === "hub";
  const canDirectSave = ws.storageMode === "local" || (skillsCtx.canSetDefaults && skillProposals.length === 0);
  const canAuthor = ws.storageMode === "local" || ws.rootRole !== null;
  const isEditable = !isReadOnlySource && canAuthor;

  const baseContentFor = useCallback(
    (relPath: string) => baseFilesMap.get(relPath)?.content ?? "",
    [baseFilesMap],
  );

  const serverContentFor = useCallback(
    (relPath: string) => loadedProposals[relPath]?.content ?? baseFilesMap.get(relPath)?.content ?? "",
    [loadedProposals, baseFilesMap],
  );

  const currentContentFor = useCallback(
    (relPath: string) => (relPath in drafts ? drafts[relPath] : serverContentFor(relPath)),
    [drafts, serverContentFor],
  );

  const activeContent = currentContentFor(selectedFile);
  const activeIsBinary = Boolean(baseFilesMap.get(selectedFile)?.binary && !(selectedFile in loadedProposals));
  const isDirty = Object.keys(drafts).length > 0;
  const hasDiff =
    Object.keys(loadedProposals).length > 0 ||
    Object.entries(drafts).some(([rel, content]) => content !== baseContentFor(rel));

  const effectiveName = isNew ? newName : skillName;
  const sopDoc = useMemo(
    () => draftRecord.editedSop ?? parseSkillSop(currentContentFor("SKILL.md"), effectiveName),
    [currentContentFor, effectiveName, draftRecord.editedSop],
  );

  // Publish live context to agent-bridge so Claude sees unsaved edits and selections
  useEffect(() => {
    setOpenSkill({
      name: effectiveName,
      source,
      activeFile: selectedFile,
      content: activeIsBinary ? "(binary file)" : activeContent,
      selection,
      dirty: isDirty,
      files: allFilePaths,
      hasPendingProposals: skillProposals.length > 0,
    });
    return () => setOpenSkill(null);
  }, [
    effectiveName,
    source,
    selectedFile,
    activeIsBinary,
    activeContent,
    selection,
    isDirty,
    allFilePaths,
    skillProposals.length,
    setOpenSkill,
  ]);

  const updateFileDraft = (relPath: string, nextContent: string) => {
    updateDraftRecord(currentDraftKey, (prev) => ({
      ...prev,
      drafts: { ...prev.drafts, [relPath]: nextContent },
      editedSop: relPath === "SKILL.md" ? undefined : prev.editedSop,
    }));
    setNotice(null);
  };

  const updateSop = (updater: (doc: SkillSopDocument) => SkillSopDocument) => {
    const nextDoc = updater(sopDoc);
    const edit = sopDraft(nextDoc, drafts);
    updateDraftRecord(currentDraftKey, (prev) => ({ ...prev, ...edit }));
    setNotice(null);
  };

  const askAi = (prompt: string) => {
    tools.fillComposer(prompt);
    workbench.panes.show("chat");
    workbench.chat.focus();
  };

  const applyTemplate = (tpl: ProcessSkillTemplate) => {
    const taken = new Set([
      ...skillsCtx.skills.map((s) => s.name),
      ...ws.proposals
        .filter((p) => p.node === null && p.path.startsWith("skills/"))
        .map((p) => p.path.split("/")[1]),
    ]);
    let candidate = tpl.suggestedName;
    let n = 2;
    while (taken.has(candidate)) {
      candidate = `${tpl.suggestedName}-${n++}`;
    }
    setNewName(candidate);
    setOnboardingDismissed(true);
    setShowTemplates(false);
    replaceDrafts({ ...tpl.doc, name: candidate });
  };

  const startBlank = () => {
    const candidate = "new-process-sop";
    setNewName(candidate);
    setOnboardingDismissed(true);
    replaceDrafts({
      name: candidate,
      description: "",
      argumentHint: "",
      modelInvocable: true,
      userInvocable: true,
      extraFrontmatterLines: [],
      title: sop("blankTitle"),
      intro: "",
      sections: [
        { id: "sec-0", heading: sop("steps"), body: "1. " },
        { id: "sec-1", heading: sop("criteria"), body: "- " },
        { id: "sec-2", heading: sop("report"), body: "- " },
      ],
    });
  };

  const saveOrPropose = async () => {
    const targetName = isNew ? slugifySkillName(newName) : skillName;
    if (!isValidSkillName(targetName)) {
      setNotice({ kind: "error", key: "invalidName" });
      return;
    }
    const entries = Object.entries(drafts);
    if (entries.length === 0) return;

    const targetPrefix = isNew ? skillPrefix(targetName) : activeSkillPrefix || skillPrefix(targetName);
    setBusy(true);
    setNotice(null);
    try {
      if (ws.storageMode === "local") {
        for (const [rel, content] of entries) {
          ws.write(`${targetPrefix}${rel}`, content);
        }
        replaceDrafts();
        setIncomingUpdate(false);
        if (isNew) {
          ws.close(NEW_SKILL_TAB);
          ws.open(skillTab(targetName));
        }
        setNotice({ kind: "ok", key: "savedLocal", values: { name: targetName } });
        return;
      }

      for (const [rel, content] of entries) {
        const path = `${targetPrefix}${rel}`;
        const existingBase = baseFilesMap.get(rel);
        const headers: Record<string, string> = { "Content-Type": "text/markdown; charset=utf-8" };

        if (canDirectSave) {
          if (existingBase?.sha256) {
            headers["If-Match"] = `"${existingBase.sha256}"`;
          } else {
            headers["If-None-Match"] = "*";
          }
          const res = await apiFetch(fileUrl(path, null), {
            method: "PUT",
            headers,
            body: content,
          });
          if (!res.ok) {
            const body = (await res.json().catch(() => ({}))) as { error?: string };
            if (res.status === 412) {
              throw existingBase?.sha256 ? new FileChangedError(path, null) : new FileExistsError(path);
            }
            throw new StudioError("saveFailed", body.error);
          }
        } else {
          const url = `${fileUrl(path, null)}?propose&note=${encodeURIComponent(`Update ${targetName} SOP`)}`;
          const res = await apiFetch(url, {
            method: "PUT",
            headers,
            body: content,
          });
          if (!res.ok) {
            const body = (await res.json().catch(() => ({}))) as { error?: string };
            throw new StudioError("proposalFailed", body.error);
          }
        }
      }

      replaceDrafts();
      setIncomingUpdate(false);
      await Promise.all([ws.refresh(), skillsCtx.reload()]);
      if (isNew) {
        ws.close(NEW_SKILL_TAB);
        ws.open(skillTab(targetName));
      } else {
        await loadDetail();
      }
      setNotice({
        kind: "ok",
        key: canDirectSave ? "saved" : "proposed",
        values: { name: targetName },
      });
    } catch (err) {
      setNotice(failure(err, canDirectSave ? "saveFailed" : "proposalFailed"));
    } finally {
      setBusy(false);
    }
  };

  const hasMyDraft = skillProposals.some((p) => p.mine);
  const canApprove = skillProposals.some((p) => p.canDecide);

  const approvalReady = useMemo(() => {
    if (ws.storageMode === "local") return true;
    if (loading || !detail || !skillName || !activeSkillPrefix) return false;
    const prefix = activeSkillPrefix;
    return skillProposals
      .filter((p) => p.canDecide)
      .every((p) => {
        if (!isTextFile(p)) return true;
        const rel = p.path.slice(prefix.length);
        const loaded = loadedProposals[rel];
        if (!loaded || !loaded.sha256) return false;
        if (!p.isNew && !baseFilesMap.get(rel)?.sha256) return false;
        return true;
      });
  }, [ws.storageMode, loading, detail, skillName, activeSkillPrefix, skillProposals, loadedProposals, baseFilesMap]);

  const reviewedTrialFiles = useMemo(() => {
    if (ws.storageMode !== "server" || !hasMyDraft || loading || !detail || !skillName || !activeSkillPrefix) return null;
    const prefix = activeSkillPrefix;
    const byPath = new Map<string, string>();
    for (const [rel, f] of baseFilesMap.entries()) {
      if (f.sha256) byPath.set(rel, f.sha256);
    }
    for (const p of skillProposals) {
      if (!p.mine) continue;
      const rel = p.path.slice(prefix.length);
      const loaded = loadedProposals[rel];
      const hash = isTextFile(p) ? loaded?.sha256 : p.sha256;
      if (!hash) return null;
      byPath.set(rel, hash);
    }
    return [...byPath.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([path, sha256]) => ({ path, sha256 }));
  }, [ws.storageMode, hasMyDraft, loading, detail, skillName, activeSkillPrefix, baseFilesMap, skillProposals, loadedProposals]);

  const tryReady = !hasMyDraft || ws.storageMode !== "server" || reviewedTrialFiles !== null;

  const decideAll = async (decision: "accept" | "reject" | "withdraw") => {
    const targets =
      decision === "withdraw"
        ? skillProposals.filter((p) => p.mine)
        : skillProposals.filter((p) => p.canDecide);
    if (targets.length === 0) return;
    if (decision === "accept" && !approvalReady) return;

    setBusy(true);
    setNotice(null);
    try {
      const prefix = activeSkillPrefix || skillPrefix(skillName);
      for (const p of targets) {
        const rel = p.path.slice(prefix.length);
        const loaded = loadedProposals[rel];
        const baseFile = baseFilesMap.get(rel);
        const reviewed =
          decision === "accept"
            ? !isTextFile(p)
              ? { sha256: p.sha256 }
              : {
                  sha256: loaded!.sha256!,
                  base: p.isNew ? null : baseFile!.sha256,
                }
            : undefined;
        await ws.decideProposal(p.id, decision, reviewed);
      }
      replaceDrafts();
      setIncomingUpdate(false);
      await Promise.all([skillsCtx.reload(), loadDetail()]);
      setNotice({
        kind: "ok",
        key: decision,
        values: { name: skillName },
      });
    } catch (err) {
      setNotice(failure(err, "decisionFailed"));
      await loadDetail();
    } finally {
      setBusy(false);
    }
  };

  const trySkillInChat = async () => {
    if (!skillName) return;
    setNotice(null);
    if (hasMyDraft && ws.storageMode === "server") {
      if (!threadId) {
        setNotice({ kind: "error", key: "noChat" });
        return;
      }
      if (isDirty) {
        setNotice({ kind: "error", key: "saveFirst" });
        return;
      }
      if (!reviewedTrialFiles) {
        setNotice({ kind: "error", key: "notReady" });
        return;
      }
      setBusy(true);
      try {
        const res = await apiFetch(`/api/skills/${encodeURIComponent(skillName)}/try`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ thread: threadId, files: reviewedTrialFiles }),
        });
        const body = (await res.json().catch(() => ({}))) as SkillDetail & { error?: string };
        if (!res.ok) {
          if (res.status === 409) {
            await Promise.all([ws.refresh(), loadDetail()]);
          }
          throw new StudioError("trialFailed", body.error);
        }
        setDetail(body);
        askAi(`/${skillName} `);
        setNotice({
          kind: "ok",
          key: body.trial?.scriptsStripped ? "trialText" : "trialReady",
          values: { name: skillName },
        });
      } catch (err) {
        setNotice(failure(err, "trialFailed"));
      } finally {
        setBusy(false);
      }
      return;
    }
    askAi(`/${skillName} `);
  };

  const stopTrial = async () => {
    if (!skillName || !threadId) return;
    setBusy(true);
    setNotice(null);
    try {
      const res = await apiFetch(
        `/api/skills/${encodeURIComponent(skillName)}/try?thread=${encodeURIComponent(threadId)}`,
        { method: "DELETE" },
      );
      if (!res.ok) throw new StudioError("stopFailed");
      await loadDetail();
      setNotice({ kind: "ok", key: "stopped", values: { name: skillName } });
    } catch (err) {
      setNotice(failure(err, "stopFailed"));
    } finally {
      setBusy(false);
    }
  };

  const forkOrCopySkill = async () => {
    if (!skillName) return;
    setBusy(true);
    setNotice(null);
    try {
      if (source === "hub" && skillsCtx.canSetDefaults) {
        const res = await apiFetch(`/api/hub/${encodeURIComponent(skillName)}/fork`, { method: "POST" });
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        if (!res.ok) throw new StudioError("copyFailed", body.error);
        await Promise.all([skillsCtx.reload(), loadDetail()]);
        setNotice({ kind: "ok", key: "copied", values: { name: skillName } });
        return;
      }
      // Copy Built-in or Hub skill into a new editable draft in Skill Studio
      const copyName = slugifySkillName(`${skillName}-custom`);
      const md = currentContentFor("SKILL.md");
      const parsed = parseSkillSop(md, copyName);
      const nextMd = serializeSkillSop({ ...parsed, name: copyName });
      if (ws.storageMode === "local") {
        ws.write(`skills/${copyName}/SKILL.md`, nextMd);
        ws.open(skillTab(copyName));
        return;
      }
      const res = await apiFetch(
        `${fileUrl(`skills/${copyName}/SKILL.md`, null)}?propose&note=${encodeURIComponent(`Customized from ${skillName}`)}`,
        { method: "PUT", headers: { "Content-Type": "text/markdown; charset=utf-8" }, body: nextMd },
      );
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new StudioError("copyFailed", body.error);
      }
      await ws.refresh();
      ws.open(skillTab(copyName));
    } catch (err) {
      setNotice(failure(err, "copyFailed"));
    } finally {
      setBusy(false);
    }
  };

  const publishToHub = async () => {
    if (!skillName) return;
    setBusy(true);
    setNotice(null);
    try {
      const res = await apiFetch("/api/hub", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ skill: skillName }),
      });
      const body = (await res.json().catch(() => ({}))) as { version?: number; unchanged?: boolean; error?: string };
      if (!res.ok || body.version === undefined) throw new StudioError("publishFailed", body.error);
      setNotice({
        kind: body.unchanged ? "unchanged" : "published",
        name: skillName,
        version: body.version,
      });
    } catch (err) {
      setNotice(failure(err, "publishFailed"));
    } finally {
      setBusy(false);
    }
  };

  const upgradeToPlugin = async () => {
    const targetName = slugifySkillName(skillName);
    if (!targetName || !isValidSkillName(targetName) || targetName === "skills") {
      setNotice({ kind: "error", key: "invalidPluginName" });
      return;
    }
    if (isDirty) {
      setNotice({ kind: "error", key: "saveBeforeUpgrade" });
      return;
    }
    const prefix = `plugins/${targetName}/`;
    const skillFiles: Record<string, string> = {};
    let skippedBinary = 0;
    for (const rel of allFilePaths) {
      const f = baseFilesMap.get(rel);
      if (f?.binary && !(rel in loadedProposals) && !(rel in drafts)) {
        skippedBinary += 1;
        continue;
      }
      skillFiles[rel] = currentContentFor(rel);
    }
    const outFiles = buildUpgradePluginFiles({
      name: targetName,
      description: sopDoc.description,
      version: "1.0.0",
      skillFiles,
    });
    const targetPluginId = `workspace:${targetName}`;
    const recordTargetState = (proposed: boolean) => {
      const openNotice: PluginDraftRecord["openNotice"] =
        skippedBinary > 0
          ? {
              key: "upgradeSkippedBinary",
              values: { name: targetName, count: skippedBinary },
            }
          : {
              key: proposed ? "upgradedToPluginProposed" : "upgradedToPlugin",
              values: { name: targetName },
            };
      updatePluginDraftRecord(pluginDraftKey(workspaceKey, targetPluginId), (prev) => ({
        ...prev,
        expandMcpOnOpen: true,
        openNotice,
      }));
    };

    setBusy(true);
    setNotice(null);
    try {
      if (ws.storageMode === "local") {
        if (ws.files.some((f) => f.path.startsWith(prefix))) {
          throw new FileExistsError(prefix);
        }
        for (const [rel, content] of Object.entries(outFiles)) {
          ws.write(`${prefix}${rel}`, content);
        }
        recordTargetState(false);
        workbench.editor.open(pluginStudioTab(targetPluginId));
        return;
      }

      const [rootFiles, existingDetail] = await Promise.all([
        listServerFiles(null),
        apiFetch(`/api/plugins/${encodeURIComponent(targetPluginId)}/detail`, {
          cache: "no-store",
        }),
      ]);
      if (rootFiles === "starting") {
        throw new StudioError("upgradeFailed");
      }
      if (
        (Array.isArray(rootFiles) && rootFiles.some((f) => f.path.startsWith(prefix))) ||
        existingDetail.ok
      ) {
        throw new FileExistsError(prefix);
      }

      const direct = skillsCtx.canSetDefaults && skillProposals.length === 0;
      for (const [rel, content] of Object.entries(outFiles)) {
        const path = `${prefix}${rel}`;
        const contentType = rel.endsWith(".json")
          ? "application/json; charset=utf-8"
          : rel.endsWith(".md") || rel.endsWith(".markdown")
            ? "text/markdown; charset=utf-8"
            : "text/plain; charset=utf-8";
        if (direct) {
          const res = await apiFetch(fileUrl(path, null), {
            method: "PUT",
            headers: {
              "Content-Type": contentType,
              "If-None-Match": "*",
            },
            body: content,
          });
          if (!res.ok) {
            const body = (await res.json().catch(() => ({}))) as { error?: string };
            if (res.status === 412) throw new FileExistsError(path);
            throw new StudioError("upgradeFailed", body.error);
          }
        } else {
          const res = await apiFetch(
            `${fileUrl(path, null)}?propose&note=${encodeURIComponent(`Upgrade skill ${skillName} to plugin`)}`,
            {
              method: "PUT",
              headers: { "Content-Type": contentType },
              body: content,
            },
          );
          if (!res.ok) {
            const body = (await res.json().catch(() => ({}))) as { error?: string };
            throw new StudioError("proposalFailed", body.error);
          }
        }
      }

      await Promise.all([ws.refresh(), skillsCtx.reload()]);
      recordTargetState(!direct);
      workbench.editor.open(pluginStudioTab(targetPluginId));
    } catch (err) {
      setNotice(failure(err, "upgradeFailed"));
    } finally {
      setBusy(false);
    }
  };

  const addSupportingFile = () => {
    const clean = newFilePath.trim().replace(/^\/+/, "");
    if (!clean || clean.includes("..") || clean === "SKILL.md") return;
    updateFileDraft(clean, `# ${clean.split("/").pop() ?? "Reference"}\n\n`);
    setSelectedFile(clean);
    setAddingFile(false);
    setNewFilePath("reference/checklist.md");
  };

  // Blank New Skill onboarding view
  if (isNew && !onboardingDismissed) {
    return (
      <div data-testid="skill-studio" className="mx-auto flex max-w-3xl flex-col gap-6 px-8 py-8 text-sm">
        <header className="flex flex-col gap-1.5">
          <div className="flex items-center gap-2 text-lg font-semibold">
            <Sparkles className="size-5 text-amber-500" />
            <h2>{t("create")}</h2>
          </div>
          <p className="text-xs text-[var(--muted-foreground)]">
            {t("intro")}
          </p>
        </header>

        <div className="grid gap-3 md:grid-cols-3">
          <button
            type="button"
            data-testid="skill-start-from-chat"
            onClick={() => askAi(`/write-skill ${sop("extract")}`)}
            className="flex flex-col items-start gap-2 rounded-lg border border-[var(--border)] bg-[var(--card)] p-4 text-left transition-colors hover:border-[var(--ring)] hover:bg-[var(--secondary)]/60 cursor-pointer"
          >
            <MessageSquarePlus className="size-5 text-amber-500" />
            <span className="font-medium">{t("extract")}</span>
            <span className="text-xs text-[var(--muted-foreground)]">
              {t("extractHint", { assistantName })}
            </span>
          </button>

          <button
            type="button"
            data-testid="skill-start-template"
            onClick={() => setShowTemplates((v) => !v)}
            className={cn(
              "flex flex-col items-start gap-2 rounded-lg border bg-[var(--card)] p-4 text-left transition-colors hover:border-[var(--ring)] hover:bg-[var(--secondary)]/60 cursor-pointer",
              showTemplates ? "border-[var(--ring)] bg-[var(--secondary)]/40" : "border-[var(--border)]",
            )}
          >
            <FlaskConical className="size-5 text-emerald-600 dark:text-emerald-400" />
            <span className="font-medium">{t("template")}</span>
            <span className="text-xs text-[var(--muted-foreground)]">
              {t("templateHint")}
            </span>
          </button>

          <button
            type="button"
            data-testid="skill-start-interview"
            onClick={() => askAi(`/write-skill ${sop("interview")}`)}
            className="flex flex-col items-start gap-2 rounded-lg border border-[var(--border)] bg-[var(--card)] p-4 text-left transition-colors hover:border-[var(--ring)] hover:bg-[var(--secondary)]/60 cursor-pointer"
          >
            <Wand2 className="size-5 text-violet-500" />
            <span className="font-medium">{t("interview")}</span>
            <span className="text-xs text-[var(--muted-foreground)]">
              {t("interviewHint", { assistantName })}
            </span>
          </button>
        </div>

        {showTemplates && (
          <div data-testid="skill-template-list" className="flex flex-col gap-2 rounded-lg border border-[var(--border)] bg-[var(--secondary)]/30 p-4">
            <p className="text-xs font-medium text-[var(--muted-foreground)]">{t("choose")}</p>
            <div className="grid gap-2">
              {processSkillTemplates(sop).map((tpl) => (
                <button
                  key={tpl.id}
                  type="button"
                  data-testid={`skill-template-${tpl.id}`}
                  onClick={() => applyTemplate(tpl)}
                  className="flex items-start justify-between gap-3 rounded-md border border-[var(--border)] bg-[var(--card)] px-3.5 py-2.5 text-left hover:bg-[var(--secondary)] cursor-pointer"
                >
                  <div className="min-w-0">
                    <p className="font-medium">{tpl.label}</p>
                    <p className="mt-0.5 text-xs text-[var(--muted-foreground)]">{tpl.summary}</p>
                  </div>
                  <span className="shrink-0 rounded bg-[var(--secondary)] px-2 py-0.5 font-mono text-[11px] text-[var(--muted-foreground)]">
                    /{tpl.suggestedName}
                  </span>
                </button>
              ))}
            </div>
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--border)] bg-surface-raised p-4">
          <div className="flex min-w-0 items-start gap-2.5">
            <Puzzle aria-hidden="true" className="mt-0.5 size-5 shrink-0 text-brand-text" />
            <div className="min-w-0">
              <p className="font-medium text-[var(--foreground)]">{t("createPluginCardTitle")}</p>
              <p className="mt-0.5 text-xs text-[var(--muted-foreground)]">
                {t("createPluginCardHint")}
              </p>
            </div>
          </div>
          <button
            type="button"
            data-testid="studio-start-plugin"
            onClick={() => workbench.editor.open(NEW_PLUGIN_TAB)}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-md bg-brand px-3 py-1.5 text-xs font-medium text-brand-foreground hover:opacity-90 cursor-pointer"
          >
            <Puzzle className="size-3.5" />
            {t("newPlugin")}
          </button>
        </div>

        <div className="flex items-center justify-between border-t border-[var(--border)] pt-4 text-xs text-[var(--muted-foreground)]">
          <span>{t("yourself")}</span>
          <button
            type="button"
            data-testid="skill-start-blank"
            onClick={startBlank}
            className="rounded border border-[var(--border)] px-2.5 py-1 text-[var(--foreground)] hover:bg-[var(--secondary)] cursor-pointer"
          >
            {t("blank")}
          </button>
        </div>
      </div>
    );
  }

  if (loading && !detail && skillProposals.length === 0) {
    return (
      <div data-testid="skill-studio" className="p-8 text-sm text-[var(--muted-foreground)]">
        {t("loading")}
      </div>
    );
  }

  if (loadError && !detail && skillProposals.length === 0 && ws.storageMode === "server") {
    return (
      <div data-testid="skill-studio" className="mx-auto max-w-2xl p-8 text-sm">
        <p className="rounded-lg border border-red-500/30 bg-red-500/10 p-4 text-red-700 dark:text-red-300">
          {loadError.detail || t(loadError.key)}
        </p>
      </div>
    );
  }

  const displayFlags = skillProposals.length > 0 ? (detail?.proposedFlags ?? []) : (detail?.flags ?? []);
  const trialState = detail?.trial ?? null;
  const yoursMode = effectiveSkillInfo ? resolveMode(effectiveSkillInfo, ["user", "workspace"]) : null;
  const parentWorkspacePlugin =
    effectiveSkillInfo?.plugin &&
    effectiveSkillInfo.plugin.startsWith("workspace:") &&
    effectiveSkillInfo.plugin !== "workspace:skills"
      ? effectiveSkillInfo.plugin
      : null;

  const captureSelection = (el: HTMLTextAreaElement | HTMLInputElement) => {
    const start = el.selectionStart ?? 0;
    const end = el.selectionEnd ?? 0;
    setSelection(end > start ? el.value.slice(start, end) : null);
  };

  return (
    <div data-testid="skill-studio" className="flex h-full min-h-0 flex-col">
      {/* Top sticky studio header */}
      <header className="flex flex-wrap items-center gap-2 border-b border-[var(--border)] bg-[var(--card)] px-5 py-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Sparkles className="size-4 shrink-0 text-amber-500" />
          {isNew ? (
            <div className="flex items-center gap-1.5">
              <span className="font-mono text-xs text-[var(--muted-foreground)]">/</span>
              <input
                type="text"
                aria-label={t("name")}
                data-testid="skill-name-input"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                onBlur={() => setNewName((v) => slugifySkillName(v) || v)}
                placeholder={t("nameHint")}
                className="w-44 rounded border border-[var(--border)] bg-[var(--background)] px-2 py-0.5 font-mono text-sm font-medium focus:border-[var(--ring)] focus:outline-none"
              />
            </div>
          ) : (
            <h2 className="truncate font-mono text-sm font-semibold">/{skillName}</h2>
          )}
          <span className="shrink-0 rounded bg-[var(--secondary)] px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-[var(--muted-foreground)]">
            {source === "builtin"
              ? plugins("builtin")
              : source === "hub" && effectiveSkillInfo?.hub
                ? plugins("hubVersion", { version: effectiveSkillInfo.hub.version })
                : source === "workspace"
                  ? plugins("workspace")
                  : t("draft")}
          </span>
          {!isNew && !parentWorkspacePlugin && (source === "workspace" || source === "draft") && (
            <Badge variant="outline" className="font-normal">
              {t("legacyStandaloneBadge")}
            </Badge>
          )}
          {parentWorkspacePlugin && (
            <button
              type="button"
              data-testid="skill-open-parent-plugin"
              onClick={() => workbench.editor.open(pluginStudioTab(parentWorkspacePlugin))}
              className="inline-flex shrink-0 items-center gap-1 rounded bg-brand-tint px-2 py-0.5 text-[11px] font-medium text-brand-text hover:underline cursor-pointer"
            >
              <Puzzle className="size-3" />
              {parentWorkspacePlugin.slice("workspace:".length)}
            </button>
          )}
          {skillProposals.length > 0 && (
            <span
              data-testid="skill-pending-badge"
              className="shrink-0 rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-800 dark:text-amber-300"
            >
              {t("pending", { count: skillProposals.length })}
            </span>
          )}
          {trialState?.active && (
            <span
              data-testid="skill-trial-badge"
              className="shrink-0 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-300"
            >
              {t(trialState.stale ? "stale" : "active")}
            </span>
          )}
          {effectiveSkillInfo?.needsExecution && <ScriptsBadge />}
        </div>

        {/* View switcher */}
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <div role="tablist" aria-label={t("view")} className="flex rounded-md border border-[var(--border)] p-0.5 text-xs">
            {(
              [
                { id: "sop", label: t("sop"), icon: FileText },
                { id: "diff", label: t(hasDiff ? "changes" : "compare"), icon: FileDiff },
                { id: "raw", label: t("raw"), icon: Code2 },
              ] as const
            ).map(({ id, label, icon: Icon }) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={view === id}
                data-testid={`skill-view-${id}`}
                onClick={() => setView(id)}
                className={cn(
                  "flex items-center gap-1 rounded px-2 py-1 cursor-pointer",
                  view === id
                    ? "bg-[var(--secondary)] font-medium text-[var(--foreground)]"
                    : "text-[var(--muted-foreground)] hover:text-[var(--foreground)]",
                )}
              >
                <Icon className="size-3.5" />
                {label}
              </button>
            ))}
          </div>

          {/* Primary actions */}
          {!isNew && (
            <button
              type="button"
              data-testid="skill-try-button"
              disabled={busy || !tryReady}
              onClick={() => void trySkillInChat()}
              title={
                hasMyDraft
                  ? t("trialHint")
                  : t("tryHint", { name: skillName })
              }
              className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--border)] bg-[var(--background)] px-2.5 text-xs font-medium hover:bg-[var(--secondary)] cursor-pointer disabled:opacity-50"
            >
              <Play className="size-3" />
              {hasMyDraft
                ? trialState?.active && trialState.stale
                  ? t("refresh")
                  : t("tryDraft")
                : t("tryChat")}
            </button>
          )}
          {trialState?.active && (
            <button
              type="button"
              data-testid="skill-stop-trial"
              disabled={busy}
              onClick={() => void stopTrial()}
              className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--border)] px-2 text-xs text-[var(--muted-foreground)] hover:bg-[var(--secondary)] hover:text-[var(--foreground)] cursor-pointer disabled:opacity-50"
            >
              <Square className="size-3" /> {t("stop")}
            </button>
          )}
          {isEditable && isDirty && (
            <button
              type="button"
              data-testid="skill-save-button"
              disabled={busy}
              onClick={() => void saveOrPropose()}
              className="inline-flex h-7 items-center gap-1 rounded-md bg-[var(--primary)] px-2.5 text-xs font-medium text-[var(--primary-foreground)] hover:opacity-90 cursor-pointer disabled:opacity-50"
            >
              {canDirectSave ? <Check className="size-3.5" /> : <Send className="size-3" />}
              {t(canDirectSave ? "save" : "submit")}
            </button>
          )}
          {isReadOnlySource && canAuthor && (
            <button
              type="button"
              data-testid="skill-fork-button"
              disabled={busy}
              onClick={() => void forkOrCopySkill()}
              className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--border)] bg-[var(--background)] px-2.5 text-xs font-medium hover:bg-[var(--secondary)] cursor-pointer disabled:opacity-50"
            >
              <Copy className="size-3" /> {t("copy")}
            </button>
          )}
          {!isNew && effectiveSkillInfo && ws.storageMode === "server" && (
            <a
              href={workspaceUrl(`/api/skills/${encodeURIComponent(skillName)}/export`)}
              title={plugins("downloadSkill")}
              download={`${skillName}.zip`}
              className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--border)] px-2 text-xs text-[var(--muted-foreground)] hover:bg-[var(--secondary)] hover:text-[var(--foreground)]"
            >
              <Download className="size-3" /> {plugins("export")}
            </a>
          )}
          {source === "workspace" && skillsCtx.canPublish && skillProposals.length === 0 && (
            <button
              type="button"
              data-testid="skill-publish-button"
              disabled={busy}
              onClick={() => void publishToHub()}
              className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--border)] px-2 text-xs text-[var(--muted-foreground)] hover:bg-[var(--secondary)] hover:text-[var(--foreground)] cursor-pointer disabled:opacity-50"
            >
              <Upload className="size-3" /> {plugins("publish")}
            </button>
          )}
        </div>
      </header>

      {/* Legacy standalone skill upgrade bar */}
      {!isNew && !parentWorkspacePlugin && isEditable && (
        <div
          data-testid="skill-upgrade-plugin-bar"
          className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] bg-surface-raised px-5 py-2 text-label"
        >
          <span className="min-w-0 flex-1 text-[var(--muted-foreground)]">
            {t("legacyUpgradeHint", { name: skillName })}
          </span>
          <Button
            variant="outline"
            size="xs"
            data-testid="skill-upgrade-plugin-button"
            disabled={busy}
            onClick={() => void upgradeToPlugin()}
            className="shrink-0 bg-brand-tint text-brand-text border-transparent hover:opacity-90"
          >
            <Puzzle className="size-3.5" />
            {t("upgradeToPlugin")}
          </Button>
        </div>
      )}

      {/* Banners: incoming AI update conflict, notices, pending approval bar, safety flags */}
      {incomingUpdate && (
        <div
          role="alert"
          data-testid="skill-incoming-update"
          className="flex flex-wrap items-center gap-2 border-b border-amber-500/40 bg-amber-500/10 px-5 py-2 text-xs"
        >
          <AlertTriangle className="size-3.5 shrink-0 text-amber-700 dark:text-amber-400" />
          <span className="flex-1">
            {t("conflict", { assistantName })}
          </span>
          <button
            type="button"
            onClick={() => {
              replaceDrafts();
              setIncomingUpdate(false);
            }}
            className="rounded border border-[var(--border)] bg-[var(--background)] px-2 py-0.5 font-medium hover:bg-[var(--secondary)] cursor-pointer"
          >
            {t("useNew")}
          </button>
          <button
            type="button"
            onClick={() => setIncomingUpdate(false)}
            className="rounded px-2 py-0.5 text-[var(--muted-foreground)] hover:underline cursor-pointer"
          >
            {t("keep")}
          </button>
        </div>
      )}

      {notice && (
        <div
          role="status"
          data-testid="skill-studio-notice"
          className={cn(
            "flex items-center justify-between gap-2 border-b border-[var(--border)] px-5 py-2 text-xs",
            notice.kind === "error"
              ? "bg-red-500/10 text-red-700 dark:text-red-300"
              : "bg-[var(--secondary)] text-[var(--foreground)]",
          )}
        >
          <span>
            {"key" in notice
              ? notice.detail || t(notice.key, notice.values)
              : plugins(notice.kind, { name: notice.name, version: notice.version })}
          </span>
          <button type="button" aria-label={t("dismiss")} onClick={() => setNotice(null)} className="cursor-pointer">
            <X className="size-3.5" />
          </button>
        </div>
      )}

      {skillProposals.length > 0 && (
        <div
          data-testid="skill-approval-bar"
          className="flex flex-wrap items-center gap-2 border-b border-[var(--border)] bg-amber-500/5 px-5 py-2 text-xs"
        >
          <FileDiff className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
          <span className="min-w-0 flex-1">
            {t(canApprove ? "review" : "waiting", { count: skillProposals.length })}
          </span>
          {hasMyDraft && (
            <button
              type="button"
              data-testid="skill-withdraw-button"
              disabled={busy}
              onClick={() => void decideAll("withdraw")}
              className="inline-flex h-6 items-center gap-1 rounded border border-[var(--border)] bg-[var(--background)] px-2 hover:bg-[var(--secondary)] cursor-pointer disabled:opacity-50"
            >
              <Undo2 className="size-3" /> {t("withdrawDraft")}
            </button>
          )}
          {canApprove && (
            <>
              <button
                type="button"
                data-testid="skill-reject-button"
                disabled={busy}
                onClick={() => void decideAll("reject")}
                className="inline-flex h-6 items-center gap-1 rounded border border-[var(--border)] bg-[var(--background)] px-2 hover:bg-[var(--secondary)] cursor-pointer disabled:opacity-50"
              >
                <X className="size-3" /> {t("rejectDraft")}
              </button>
              <button
                type="button"
                data-testid="skill-approve-button"
                disabled={busy || isDirty || !approvalReady}
                title={
                  isDirty
                    ? t("saveToApprove")
                    : !approvalReady
                      ? t("loadingDiff")
                      : t("approveHint")
                }
                onClick={() => void decideAll("accept")}
                className="inline-flex h-6 items-center gap-1 rounded bg-[var(--primary)] px-2.5 font-medium text-[var(--primary-foreground)] hover:opacity-90 cursor-pointer disabled:opacity-50"
              >
                <Check className="size-3" /> {t("approve")}
              </button>
            </>
          )}
        </div>
      )}

      {/* Supporting file switcher (SKILL.md, reference/*, scripts/*) */}
      {(allFilePaths.length > 1 || isEditable) && (
        <div className="flex flex-wrap items-center gap-1.5 border-b border-[var(--border)] bg-[var(--secondary)]/40 px-5 py-1.5 text-xs">
          {allFilePaths.map((rel) => {
            const active = rel === selectedFile;
            const hasProposal = rel in loadedProposals;
            const fileDirty = rel in drafts;
            return (
              <button
                key={rel}
                type="button"
                data-testid={`skill-file-${rel}`}
                onClick={() => setSelectedFile(rel)}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded px-2 py-0.5 font-mono text-[11px] cursor-pointer",
                  active
                    ? "bg-[var(--background)] font-medium text-[var(--foreground)] shadow-xs ring-1 ring-[var(--border)]"
                    : "text-[var(--muted-foreground)] hover:bg-[var(--secondary)] hover:text-[var(--foreground)]",
                )}
              >
                {rel}
                {(hasProposal || fileDirty) && (
                  <span className="size-1.5 rounded-full bg-amber-500" title={t("changed")} />
                )}
              </button>
            );
          })}
          {isEditable && !addingFile && (
            <button
              type="button"
              data-testid="skill-add-file"
              onClick={() => setAddingFile(true)}
              className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] text-[var(--muted-foreground)] hover:bg-[var(--secondary)] hover:text-[var(--foreground)] cursor-pointer"
            >
              <FilePlus className="size-3" /> {t("addFile")}
            </button>
          )}
          {addingFile && (
            <form
              className="flex items-center gap-1"
              onSubmit={(e) => {
                e.preventDefault();
                addSupportingFile();
              }}
            >
              <input
                type="text"
                value={newFilePath}
                onChange={(e) => setNewFilePath(e.target.value)}
                aria-label={t("path")}
                placeholder={t("pathExample")}
                className="w-44 rounded border border-[var(--border)] bg-[var(--background)] px-1.5 py-0.5 font-mono text-[11px]"
                autoFocus
              />
              <button
                type="submit"
                className="rounded border border-[var(--border)] bg-[var(--background)] px-1.5 py-0.5 text-[11px] hover:bg-[var(--secondary)] cursor-pointer"
              >
                {t("add")}
              </button>
              <button
                type="button"
                aria-label={t("cancel")}
                onClick={() => setAddingFile(false)}
                className="px-1 text-[var(--muted-foreground)] hover:text-[var(--foreground)] cursor-pointer"
              >
                <X className="size-3" />
              </button>
            </form>
          )}
        </div>
      )}

      {/* Main scrollable body */}
      <div className="min-h-0 flex-1 overflow-auto">
        <div className="mx-auto flex max-w-4xl flex-col gap-4 px-6 py-5 text-sm">
          {/* Safety scan flags */}
          {displayFlags.length > 0 && (
            <section
              data-testid="skill-scan-flags"
              className="rounded-lg border border-amber-500/40 bg-amber-500/5 px-4 py-3 text-xs"
            >
              <div className="flex items-center gap-1.5 font-medium text-amber-800 dark:text-amber-300">
                <ShieldAlert className="size-4" />
                {t("warnings", { count: displayFlags.length })}
              </div>
              <ul className="mt-1.5 flex flex-col gap-1 text-[var(--muted-foreground)]">
                {displayFlags.map((flag, i) => (
                  <li key={i} className="flex gap-1.5">
                    <span className="shrink-0 font-medium text-amber-700 dark:text-amber-400">
                      {t(flag.kind)}
                    </span>
                    <span>
                      {flag.path}
                      {flag.line !== null ? `:${flag.line}` : ""} · {flag.detail}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {/* Mode view: DIFF */}
          {view === "diff" ? (
            <div data-testid="skill-diff-view" className="flex flex-col gap-4">
              {allFilePaths.map((rel) => {
                const before = baseContentFor(rel);
                const after = currentContentFor(rel);
                const changed = before !== after || rel in loadedProposals;
                return (
                  <article key={rel} className="overflow-hidden rounded-lg border border-[var(--border)] bg-[var(--card)]">
                    <header className="flex items-center justify-between border-b border-[var(--border)] bg-[var(--secondary)] px-4 py-2 text-xs">
                      <span className="font-mono font-medium">{rel}</span>
                      <span className="text-[var(--muted-foreground)]">
                        {t(changed ? "changed" : "same")}
                      </span>
                    </header>
                    {changed ? (
                      <Diff before={before} after={after} />
                    ) : (
                      <p className="px-4 py-3 text-xs text-[var(--muted-foreground)]">{t("noDiff")}</p>
                    )}
                  </article>
                );
              })}
            </div>
          ) : view === "raw" || selectedFile !== "SKILL.md" ? (
            /* Mode view: RAW or supporting file */
            <div data-testid="skill-raw-view" className="flex flex-col gap-2">
              {activeIsBinary ? (
                <p className="rounded-lg border border-[var(--border)] p-6 text-center text-xs text-[var(--muted-foreground)]">
                  {t("binaryHint")}
                </p>
              ) : isEditable ? (
                <textarea
                  aria-label={t("source", { file: selectedFile })}
                  data-testid="skill-raw-editor"
                  value={activeContent}
                  onChange={(e) => updateFileDraft(selectedFile, e.target.value)}
                  onSelect={(e) => captureSelection(e.currentTarget)}
                  rows={22}
                  spellCheck={false}
                  className="w-full rounded-lg border border-[var(--border)] bg-[var(--card)] p-4 font-mono text-xs leading-relaxed focus:border-[var(--ring)] focus:outline-none"
                />
              ) : (
                <pre className="overflow-x-auto rounded-lg border border-[var(--border)] bg-[var(--card)] p-4 font-mono text-xs leading-relaxed whitespace-pre-wrap">
                  {activeContent}
                </pre>
              )}
            </div>
          ) : (
            /* Mode view: SOP (default for SKILL.md) */
            <SkillSopEditor
              skillName={effectiveName}
              doc={sopDoc}
              isEditable={isEditable}
              onChange={updateSop}
              onAskAi={askAi}
              onSelectionChange={setSelection}
              activationMode={
                effectiveSkillInfo && yoursMode
                  ? {
                      skill: effectiveSkillInfo,
                      yoursMode,
                      onSetMode: (mode) => void skillsCtx.setMode(effectiveSkillInfo.name, mode, "user"),
                    }
                  : null
              }
            />
          )}
        </div>
      </div>
    </div>
  );
}

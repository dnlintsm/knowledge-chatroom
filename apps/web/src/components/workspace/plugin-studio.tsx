"use client";

import { useTranslations } from "next-intl";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  Code2,
  Copy,
  Download,
  ExternalLink,
  FileDiff,
  FilePlus,
  Layers,
  Plus,
  Puzzle,
  Send,
  Server,
  ShieldAlert,
  Sparkles,
  Trash2,
  Undo2,
  Upload,
  X,
} from "lucide-react";
import { useCopilotChatConfiguration } from "@copilotkit/react-core/v2";
import type { Messages } from "@/i18n/messages";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { workspaceUrl } from "@/lib/workspace-request";
import { useAssistantName } from "./assistant-name";
import { useCurrentWorkspace } from "./current-workspace";
import { Diff } from "./review-panel";
import { apiFetch, fileUrl, listServerFiles, proposalText, type Proposal } from "./server-files";
import {
  ACCESS_KINDS,
  MAX_MCP_HEADERS,
  MAX_MCP_SERVERS,
  applySavedFileToDraft,
  captureDraftBaseShas,
  createStarterPluginFiles,
  manifestPathFor,
  mcpPathFor,
  parsePluginPackage,
  rebaseDraftBaseShas,
  resolveExpectedSha,
  restoreSavedFilesOnRename,
  serializeMcpConfig,
  serializePluginManifest,
  validateMcpServers,
  type ManifestFormat,
  type McpServerDraft,
  type McpTransport,
  type PluginManifestDraft,
  type ServerAccess,
} from "./plugin-studio-model";
import {
  isValidSkillName,
  parseSkillSop,
  processSkillTemplates,
  serializeSkillSop,
  slugifySkillName,
  type SkillSopDocument,
} from "./skill-sop";
import {
  EMPTY_PLUGIN_DRAFT,
  pluginDraftKey,
  useSkillStudio,
  type OpenPluginContext,
} from "./skill-studio";
import { useSkills } from "./skills";
import { useWorkspace } from "./store";
import {
  FileChangedError,
  FileExistsError,
  NEW_PLUGIN_TAB,
  isTextFile,
  pluginStudioTab,
  skillTab,
} from "./types";
import { useWorkbench } from "./workbench";
import type { components } from "@knowledge-chatroom/contracts/generated/storage-api";

type Schema = components["schemas"];
type PluginDetail = Schema["PluginDetail"];
type SkillContentFile = Schema["SkillContentFile"];

type StudioMessage = {
  key: keyof Messages["studio"];
  values?: Record<string, string | number>;
  detail?: string;
};

type Notice =
  | ({ kind: "ok" | "error" } & StudioMessage)
  | { kind: "published" | "unchanged"; name: string; version: number };

class StudioError extends Error {
  constructor(
    readonly key: StudioMessage["key"],
    readonly detail?: string,
  ) {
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
  const detail = err instanceof Error && err.constructor === Error ? err.message : undefined;
  return { kind: "error", key: fallback, detail };
}

function contentTypeFor(path: string): string {
  if (path.endsWith(".json")) return "application/json; charset=utf-8";
  if (path.endsWith(".md") || path.endsWith(".markdown")) return "text/markdown; charset=utf-8";
  return "text/plain; charset=utf-8";
}

type ViewMode = "package" | "diff" | "raw";

interface LoadedProposal {
  proposal: Proposal;
  relPath: string;
  content: string;
  sha256: string | null;
}

function pluginShortName(pluginId: string): string {
  const colon = pluginId.indexOf(":");
  return colon < 0 ? pluginId : pluginId.slice(colon + 1);
}

/**
 * Center-pane Plugin Studio: author, inspect, diff, and publish complete plugin
 * packages (Agent Plugins 1.0 `plugin.json` + `mcp.json` or Claude Code
 * `.claude-plugin/plugin.json` + `.mcp.json`, plus bundled `skills/`).
 * `pluginId === ""` opens the new-plugin package builder.
 */
export function PluginStudio({ pluginId }: { pluginId: string }) {
  const t = useTranslations("studio");
  const sop = useTranslations("sop");
  const plugins = useTranslations("plugins");
  const ws = useWorkspace();
  const currentWorkspace = useCurrentWorkspace();
  const workbench = useWorkbench();
  const skillsCtx = useSkills();
  const assistantName = useAssistantName();
  const threadId = useCopilotChatConfiguration()?.threadId;
  const { setOpenPlugin, pluginDraftRecords, updatePluginDraftRecord } = useSkillStudio();

  const workspaceKey = currentWorkspace?.id ?? "default";
  const currentDraftKey = pluginDraftKey(workspaceKey, pluginId);
  const draftRecord = pluginDraftRecords[currentDraftKey] ?? EMPTY_PLUGIN_DRAFT;

  const isNew = pluginId === "";
  const [view, setView] = useState<ViewMode>("package");
  const [selectedFile, setSelectedFile] = useState<string>("plugin.json");
  const [editingSkill, setEditingSkill] = useState<string | null>(null);

  const [detail, setDetail] = useState<PluginDetail | null>(null);
  const [loading, setLoading] = useState(!isNew);
  const [loadError, setLoadError] = useState<StudioMessage | null>(null);
  const [loadedProposals, setLoadedProposals] = useState<Record<string, LoadedProposal>>({});
  const [selection, setSelection] = useState<string | null>(null);

  // Add skill / add file forms
  const [addingSkill, setAddingSkill] = useState(false);
  const [newSkillName, setNewSkillName] = useState("");
  const [addingFile, setAddingFile] = useState(false);
  const [newFilePath, setNewFilePath] = useState("README.md");

  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);

  const { drafts, baseShas, savedFiles, newName, incomingUpdate, saveConflict, skippedBinaryCount } =
    draftRecord;
  const draftsRef = useRef(drafts);
  useEffect(() => {
    draftsRef.current = drafts;
  }, [drafts]);

  // Surface a skipped-binary notice set when copying a read-only plugin onto this tab.
  useEffect(() => {
    if (!skippedBinaryCount) return;
    setNotice({
      kind: "ok",
      key: "pluginCopiedSkippedBinary",
      values: { count: skippedBinaryCount },
    });
    updatePluginDraftRecord(currentDraftKey, (prev) => ({
      ...prev,
      skippedBinaryCount: undefined,
    }));
  }, [skippedBinaryCount, currentDraftKey, updatePluginDraftRecord]);

  // Initialize new-plugin starter draft once (Agent Plugins 1.0 by default)
  useEffect(() => {
    if (!isNew) return;
    if (
      Object.keys(draftRecord.drafts).length > 0 ||
      Object.keys(draftRecord.savedFiles).length > 0 ||
      draftRecord.newName !== ""
    ) {
      return;
    }
    const starterName = "new-plugin";
    updatePluginDraftRecord(currentDraftKey, (prev) => {
      if (
        Object.keys(prev.drafts).length > 0 ||
        Object.keys(prev.savedFiles).length > 0 ||
        prev.newName !== ""
      ) {
        return prev;
      }
      const starter = createStarterPluginFiles({
        name: starterName,
        version: "1.0.0",
        format: "agent-plugins",
      });
      return {
        ...prev,
        newName: starterName,
        drafts: starter,
        baseShas: captureDraftBaseShas(prev.baseShas, Object.keys(starter), () => null),
      };
    });
  }, [
    isNew,
    currentDraftKey,
    draftRecord.drafts,
    draftRecord.savedFiles,
    draftRecord.newName,
    updatePluginDraftRecord,
  ]);

  const setNewName = useCallback(
    (next: string | ((prev: string) => string)) => {
      updatePluginDraftRecord(currentDraftKey, (prev) => ({
        ...prev,
        newName: typeof next === "function" ? next(prev.newName) : next,
      }));
    },
    [currentDraftKey, updatePluginDraftRecord],
  );

  const clearDrafts = useCallback(
    (options: { resetNewName?: boolean } = {}) => {
      updatePluginDraftRecord(currentDraftKey, (prev) => ({
        ...prev,
        drafts: {},
        baseShas: {},
        savedFiles: {},
        editedManifest: undefined,
        editedServers: undefined,
        editedSkills: undefined,
        newName: options.resetNewName ? "" : prev.newName,
        incomingUpdate: false,
        saveConflict: false,
      }));
    },
    [currentDraftKey, updatePluginDraftRecord],
  );

  const isWorkspaceId = pluginId.startsWith("workspace:") && pluginId !== "workspace:skills";
  const folderPrefix = useMemo(() => {
    if (detail?.folder) return detail.folder;
    if (isWorkspaceId) return `plugins/${pluginShortName(pluginId)}/`;
    return null;
  }, [detail?.folder, isWorkspaceId, pluginId]);

  const pluginProposals = useMemo(() => {
    if (!folderPrefix) return [];
    return ws.proposals.filter((p) => p.node === null && p.path.startsWith(folderPrefix));
  }, [ws.proposals, folderPrefix]);

  const proposalsSignature = useMemo(
    () => pluginProposals.map((p) => `${p.id}@${p.updatedAt}`).join("|"),
    [pluginProposals],
  );

  // Local browser-only mode fallback files under plugins/<name>/
  const localFiles = useMemo<SkillContentFile[]>(() => {
    if (ws.storageMode !== "local" || !folderPrefix) return [];
    return ws.files
      .filter((f) => f.path.startsWith(folderPrefix))
      .map((f) => ({
        path: f.path.slice(folderPrefix.length),
        size: f.content.length,
        sha256: "",
        binary: false,
        content: f.content,
      }));
  }, [ws.storageMode, ws.files, folderPrefix]);

  const loadDetail = useCallback(async () => {
    if (isNew) {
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
      const res = await apiFetch(`/api/plugins/${encodeURIComponent(pluginId)}/detail${q}`, {
        cache: "no-store",
      });
      if (!res.ok) {
        if (ws.storageMode === "local" && res.status === 404) {
          setDetail(null);
          return;
        }
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        setLoadError({ key: "pluginLoadFailed", detail: body.error });
        return;
      }
      const data = (await res.json()) as PluginDetail;
      setDetail(data);
      updatePluginDraftRecord(currentDraftKey, (prev) =>
        Object.keys(prev.savedFiles).length === 0 ? prev : { ...prev, savedFiles: {} },
      );
    } catch {
      setLoadError({ key: "pluginLoadFailed" });
    } finally {
      setLoading(false);
    }
  }, [
    isNew,
    pluginId,
    threadId,
    ws.storageMode,
    localFiles.length,
    currentDraftKey,
    updatePluginDraftRecord,
  ]);

  useEffect(() => {
    void loadDetail();
  }, [loadDetail, proposalsSignature]);

  useEffect(() => {
    if (!folderPrefix || pluginProposals.length === 0) {
      setLoadedProposals({});
      updatePluginDraftRecord(currentDraftKey, (prev) =>
        prev.seenProposalsSig === proposalsSignature
          ? prev
          : { ...prev, seenProposalsSig: proposalsSignature },
      );
      return;
    }
    let live = true;
    Promise.all(
      pluginProposals.map(async (p) => {
        const relPath = p.path.slice(folderPrefix.length);
        if (!isTextFile(p)) {
          return [relPath, { proposal: p, relPath, content: "", sha256: p.sha256 }] as const;
        }
        const loaded = await proposalText(p.id);
        return [relPath, { proposal: p, relPath, ...loaded }] as const;
      }),
    )
      .then((entries) => {
        if (!live) return;
        const map: Record<string, LoadedProposal> = {};
        for (const [rel, item] of entries) {
          if (!map[rel]) map[rel] = item;
        }
        setLoadedProposals(map);
        updatePluginDraftRecord(currentDraftKey, (prev) => {
          const changed =
            prev.seenProposalsSig !== "" && prev.seenProposalsSig !== proposalsSignature;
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
  }, [folderPrefix, pluginProposals, proposalsSignature, currentDraftKey, updatePluginDraftRecord]);

  const targetPrefix = useMemo(() => {
    if (!isNew) return folderPrefix ?? "";
    const slug = slugifySkillName(newName);
    return slug ? `plugins/${slug}/` : "";
  }, [isNew, folderPrefix, newName]);

  const baseFilesMap = useMemo(() => {
    const map = new Map<string, SkillContentFile>();
    const list = detail?.files ?? localFiles;
    for (const f of list) map.set(f.path, f);
    if (targetPrefix) {
      for (const [rel, saved] of Object.entries(savedFiles)) {
        if (saved.path === `${targetPrefix}${rel}`) {
          map.set(rel, {
            path: rel,
            size: saved.content.length,
            sha256: saved.sha256 ?? "",
            binary: false,
            content: saved.content,
          });
        }
      }
    }
    return map;
  }, [detail, localFiles, targetPrefix, savedFiles]);

  const allFilePaths = useMemo(() => {
    const set = new Set<string>();
    for (const p of baseFilesMap.keys()) set.add(p);
    for (const p of Object.keys(loadedProposals)) set.add(p);
    for (const p of Object.keys(drafts)) set.add(p);
    return [...set].sort((a, b) => {
      const rank = (p: string) =>
        p === "plugin.json"
          ? 0
          : p === ".claude-plugin/plugin.json"
            ? 1
            : p === "mcp.json"
              ? 2
              : p === ".mcp.json"
                ? 3
                : 4;
      return rank(a) - rank(b) || a.localeCompare(b);
    });
  }, [baseFilesMap, loadedProposals, drafts]);

  useEffect(() => {
    if (allFilePaths.length > 0 && !allFilePaths.includes(selectedFile)) {
      setSelectedFile(allFilePaths[0]);
    }
  }, [allFilePaths, selectedFile]);

  const effectivePluginInfo =
    detail?.plugin ?? skillsCtx.plugins.find((p) => p.id === pluginId) ?? null;

  const source: OpenPluginContext["source"] = isNew
    ? "new"
    : effectivePluginInfo
      ? effectivePluginInfo.source
      : isWorkspaceId
        ? "draft"
        : "workspace";

  const isReadOnlySource = source === "builtin" || source === "hub" || source === "deployment";
  const canDirectSave =
    ws.storageMode === "local" || (skillsCtx.canSetDefaults && pluginProposals.length === 0);
  const canAuthor = ws.storageMode === "local" || ws.rootRole !== null;
  const isEditable = !isReadOnlySource && canAuthor;

  const baseContentFor = useCallback(
    (relPath: string) => baseFilesMap.get(relPath)?.content ?? "",
    [baseFilesMap],
  );

  const serverContentFor = useCallback(
    (relPath: string) =>
      loadedProposals[relPath]?.content ?? baseFilesMap.get(relPath)?.content ?? "",
    [loadedProposals, baseFilesMap],
  );

  const currentContentFor = useCallback(
    (relPath: string) => (relPath in drafts ? drafts[relPath] : serverContentFor(relPath)),
    [drafts, serverContentFor],
  );

  const currentFilesMap = useMemo(() => {
    const out: Record<string, string> = {};
    for (const rel of allFilePaths) {
      const f = baseFilesMap.get(rel);
      if (f?.binary && !(rel in loadedProposals) && !(rel in drafts)) continue;
      out[rel] = currentContentFor(rel);
    }
    return out;
  }, [allFilePaths, baseFilesMap, loadedProposals, drafts, currentContentFor]);

  const fallbackName = isNew ? newName : pluginShortName(pluginId);
  const pkg = useMemo(
    () => parsePluginPackage(currentFilesMap, fallbackName),
    [currentFilesMap, fallbackName],
  );

  // Keep live Package-view form state beside serialized JSON until raw Source
  // edits or draft resets replace it, so typing spaces, adding blank headers,
  // or editing server names never loses characters or focus.
  const manifest = pkg.manifestError ? pkg.manifest : (draftRecord.editedManifest ?? pkg.manifest);
  const servers = pkg.mcpError ? pkg.servers : (draftRecord.editedServers ?? pkg.servers);
  const mcpIssues = useMemo(
    () => (pkg.mcpError ? [] : validateMcpServers(servers)),
    [pkg.mcpError, servers],
  );
  const canSaveNow = pkg.manifestError === null && pkg.mcpError === null && mcpIssues.length === 0;

  const activeContent = currentContentFor(selectedFile);
  const activeIsBinary = Boolean(
    baseFilesMap.get(selectedFile)?.binary && !(selectedFile in loadedProposals),
  );
  const isDirty = Object.keys(drafts).length > 0;
  const hasDiff =
    Object.keys(loadedProposals).length > 0 ||
    Object.entries(drafts).some(([rel, content]) => content !== baseContentFor(rel));

  const effectiveName = isNew ? newName : effectivePluginInfo?.name ?? pluginShortName(pluginId);

  // Publish live Plugin Studio context for Claude co-authoring (and memory tainting)
  useEffect(() => {
    setOpenPlugin({
      id: isNew ? "" : pluginId,
      name: effectiveName,
      source,
      manifestFormat: detail?.manifestFormat ?? pkg.format,
      activeFile: selectedFile,
      content: activeIsBinary ? "(binary file)" : activeContent,
      selection,
      dirty: isDirty,
      files: allFilePaths,
      hasPendingProposals: pluginProposals.length > 0,
    });
    return () => setOpenPlugin(null);
  }, [
    isNew,
    pluginId,
    effectiveName,
    source,
    detail?.manifestFormat,
    pkg.format,
    selectedFile,
    activeIsBinary,
    activeContent,
    selection,
    isDirty,
    allFilePaths,
    pluginProposals.length,
    setOpenPlugin,
  ]);

  const currentServerSha = useCallback(
    (rel: string): string | null => baseFilesMap.get(rel)?.sha256 || null,
    [baseFilesMap],
  );

  const updateDraftFiles = useCallback(
    (
      updates: Record<string, string>,
      options: {
        removeKeys?: string[];
        editedManifest?: PluginManifestDraft | null;
        editedServers?: McpServerDraft[] | null;
        editedSkill?: { name: string; doc: SkillSopDocument | null };
      } = {},
    ) => {
      const removeKeys = options.removeKeys ?? [];
      updatePluginDraftRecord(currentDraftKey, (prev) => {
        const nextDrafts = { ...prev.drafts, ...updates };
        const nextBaseShas = captureDraftBaseShas(
          prev.baseShas,
          Object.keys(updates),
          currentServerSha,
        );
        const prunedBaseShas = removeKeys.length > 0 ? { ...nextBaseShas } : nextBaseShas;
        for (const k of removeKeys) {
          delete nextDrafts[k];
          delete prunedBaseShas[k];
        }
        let nextEditedSkills = prev.editedSkills;
        if (options.editedSkill) {
          const { name, doc } = options.editedSkill;
          if (doc === null) {
            if (prev.editedSkills && name in prev.editedSkills) {
              const copy = { ...prev.editedSkills };
              delete copy[name];
              nextEditedSkills = Object.keys(copy).length > 0 ? copy : undefined;
            }
          } else {
            nextEditedSkills = { ...prev.editedSkills, [name]: doc };
          }
        }
        return {
          ...prev,
          drafts: nextDrafts,
          baseShas: prunedBaseShas,
          editedManifest:
            options.editedManifest === undefined
              ? prev.editedManifest
              : (options.editedManifest ?? undefined),
          editedServers:
            options.editedServers === undefined
              ? prev.editedServers
              : (options.editedServers ?? undefined),
          editedSkills: nextEditedSkills,
        };
      });
      setNotice(null);
    },
    [currentDraftKey, currentServerSha, updatePluginDraftRecord],
  );

  const updateRawFile = useCallback(
    (relPath: string, nextContent: string) => {
      const skillMatch = /^skills\/([^/]+)\/SKILL\.md$/.exec(relPath);
      const touchesConfig = relPath === pkg.manifestPath || relPath === pkg.mcpPath;
      updateDraftFiles(
        { [relPath]: nextContent },
        {
          editedManifest: touchesConfig ? null : undefined,
          editedServers: touchesConfig ? null : undefined,
          editedSkill: skillMatch ? { name: skillMatch[1], doc: null } : undefined,
        },
      );
    },
    [pkg.manifestPath, pkg.mcpPath, updateDraftFiles],
  );

  const keepMineAfterConflict = useCallback(() => {
    updatePluginDraftRecord(currentDraftKey, (prev) => ({
      ...prev,
      baseShas: rebaseDraftBaseShas(prev.drafts, currentServerSha),
      incomingUpdate: false,
      saveConflict: false,
    }));
    setNotice(null);
  }, [currentDraftKey, currentServerSha, updatePluginDraftRecord]);

  const updateManifest = useCallback(
    (nextManifest: PluginManifestDraft) => {
      if (pkg.manifestError) return;
      const targetManifestPath = manifestPathFor(nextManifest.format);
      updateDraftFiles(
        { [targetManifestPath]: serializePluginManifest(nextManifest, servers) },
        { editedManifest: nextManifest },
      );
    },
    [pkg.manifestError, servers, updateDraftFiles],
  );

  const updateServers = useCallback(
    (nextServers: McpServerDraft[]) => {
      if (pkg.mcpError) return;
      const targetMcpPath = mcpPathFor(manifest.format);
      const updates: Record<string, string> = {};
      const removeKeys: string[] = [];

      const allowEmptyMcp = pkg.hasMcpFile || baseFilesMap.has(targetMcpPath);
      const mcpText = serializeMcpConfig(nextServers, manifest.format, {
        allowEmpty: allowEmptyMcp,
      });
      if (mcpText !== null) {
        updates[targetMcpPath] = mcpText;
      } else if (targetMcpPath in drafts && !baseFilesMap.has(targetMcpPath)) {
        removeKeys.push(targetMcpPath);
      }

      // Sync token access declarations in plugin.json only when plugin.json is valid
      // and its serialized output actually changed.
      if (!pkg.manifestError) {
        const targetManifestPath = manifestPathFor(manifest.format);
        const nextManifestText = serializePluginManifest(manifest, nextServers);
        if (nextManifestText !== currentContentFor(targetManifestPath)) {
          updates[targetManifestPath] = nextManifestText;
        }
      }

      updateDraftFiles(updates, { removeKeys, editedServers: nextServers });
    },
    [
      pkg.mcpError,
      pkg.hasMcpFile,
      pkg.manifestError,
      manifest,
      baseFilesMap,
      drafts,
      currentContentFor,
      updateDraftFiles,
    ],
  );

  const updateInlineSkill = useCallback(
    (name: string, relPath: string, nextDoc: SkillSopDocument) => {
      updateDraftFiles(
        { [relPath]: serializeSkillSop(nextDoc) },
        { editedSkill: { name, doc: nextDoc } },
      );
    },
    [updateDraftFiles],
  );

  const handleNameChange = (value: string) => {
    const prevSlug = slugifySkillName(newName);
    const nextSlug = slugifySkillName(value);
    const folderChanged = isNew && prevSlug !== nextSlug && Object.keys(savedFiles).length > 0;
    if (folderChanged) {
      updatePluginDraftRecord(currentDraftKey, (prev) => {
        const restored = restoreSavedFilesOnRename(prev);
        if (pkg.manifestError) {
          return { ...restored, newName: value };
        }
        const nextManifest = { ...manifest, name: value };
        const targetManifestPath = manifestPathFor(nextManifest.format);
        return {
          ...restored,
          newName: value,
          drafts: {
            ...restored.drafts,
            [targetManifestPath]: serializePluginManifest(nextManifest, servers),
          },
          baseShas: { ...restored.baseShas, [targetManifestPath]: null },
          editedManifest: nextManifest,
        };
      });
      setNotice(null);
      return;
    }
    setNewName(value);
    if (pkg.manifestError) return;
    updateManifest({ ...manifest, name: value });
  };

  const handleFormatSwitch = (nextFormat: ManifestFormat) => {
    if (!isNew || nextFormat === manifest.format || pkg.manifestError || pkg.mcpError) return;
    const nextExtra = { ...manifest.extra };
    if (nextFormat === "agent-plugins") delete nextExtra.$schema;
    const nextManifest: PluginManifestDraft = { ...manifest, format: nextFormat, extra: nextExtra };
    const targetManifestPath = manifestPathFor(nextFormat);
    const targetMcpPath = mcpPathFor(nextFormat);
    const updates: Record<string, string> = {
      [targetManifestPath]: serializePluginManifest(nextManifest, servers),
    };
    const removeKeys: string[] = [];
    if (pkg.manifestPath !== targetManifestPath) removeKeys.push(pkg.manifestPath);
    if (pkg.mcpPath !== targetMcpPath) removeKeys.push(pkg.mcpPath);
    const mcpText = serializeMcpConfig(servers, nextFormat, {
      allowEmpty: servers.length > 0,
    });
    if (mcpText !== null) {
      updates[targetMcpPath] = mcpText;
    }
    updateDraftFiles(updates, {
      removeKeys,
      editedManifest: nextManifest,
      editedServers: servers,
    });
    setSelectedFile(targetManifestPath);
  };

  const addMcpServer = () => {
    if (pkg.mcpError || servers.length >= MAX_MCP_SERVERS) return;
    const taken = new Set(servers.map((s) => s.name));
    let candidate = "mcp-server";
    let n = 2;
    while (taken.has(candidate)) candidate = `mcp-server-${n++}`;
    const next: McpServerDraft[] = [
      ...servers,
      {
        id: `srv-${Date.now()}-${servers.length}`,
        name: candidate,
        type: "streamable-http",
        url: "https://",
        headers: [],
        access: [],
      },
    ];
    updateServers(next);
  };

  const updateServer = (idx: number, updater: (prev: McpServerDraft) => McpServerDraft) => {
    const next = servers.map((s, i) => (i === idx ? updater(s) : s));
    updateServers(next);
  };

  const removeServer = (idx: number) => {
    const next = servers.filter((_, i) => i !== idx);
    updateServers(next);
  };

  const addPluginSkill = (nameInput: string, templateDoc?: Omit<SkillSopDocument, "name">) => {
    const slug = slugifySkillName(nameInput);
    if (!isValidSkillName(slug)) {
      setNotice({ kind: "error", key: "invalidName" });
      return;
    }
    const relPath = `skills/${slug}/SKILL.md`;
    if (allFilePaths.includes(relPath)) {
      setNotice({ kind: "error", key: "fileExists", values: { path: relPath } });
      return;
    }
    const doc: SkillSopDocument = templateDoc
      ? { ...templateDoc, name: slug }
      : {
          name: slug,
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
        };
    updateInlineSkill(slug, relPath, doc);
    setEditingSkill(slug);
    setAddingSkill(false);
    setNewSkillName("");
  };

  const addSupportingFile = () => {
    const clean = newFilePath.trim().replace(/^\/+/, "");
    if (!clean || clean.includes("..")) return;
    const starter = clean.endsWith(".json")
      ? "{}\n"
      : `# ${clean.split("/").pop() ?? "Notes"}\n\n`;
    updateRawFile(clean, starter);
    setSelectedFile(clean);
    setView("raw");
    setAddingFile(false);
    setNewFilePath("README.md");
  };

  const saveOrPropose = async () => {
    const targetName = isNew ? slugifySkillName(newName) : effectiveName;
    if (!isValidSkillName(targetName) || targetName === "skills") {
      setNotice({ kind: "error", key: "invalidPluginName" });
      return;
    }
    if (pkg.manifestError || pkg.mcpError) {
      setNotice({
        kind: "error",
        key: "pluginValidationFailed",
        detail: pkg.manifestError || pkg.mcpError || undefined,
      });
      return;
    }
    if (mcpIssues.length > 0) {
      setNotice({ kind: "error", key: "pluginMcpInvalid" });
      return;
    }

    const entries = Object.entries(drafts);
    if (entries.length === 0) return;

    // Ensure new plugin manifest name matches the slugified folder name while
    // preserving the exact Source text when it already matches.
    const finalEntries = entries.map(([rel, originalContent]) => {
      if (isNew && rel === pkg.manifestPath && manifest.name.trim() !== targetName) {
        const normalized = serializePluginManifest({ ...manifest, name: targetName }, servers);
        return [rel, originalContent, normalized] as const;
      }
      return [rel, originalContent, originalContent] as const;
    });
    const sentDrafts = new Map(finalEntries.map(([rel, originalContent]) => [rel, originalContent]));

    const prefix = isNew ? `plugins/${targetName}/` : (folderPrefix ?? `plugins/${targetName}/`);
    const resumingPartialSave =
      isNew && Object.values(savedFiles).some((saved) => saved.path.startsWith(prefix));

    setBusy(true);
    setNotice(null);
    let wroteAny = false;
    try {
      // Refuse creating a new plugin whose folder already exists (e.g. a Claude Code
      // plugin at plugins/<name>/.claude-plugin/plugin.json), since writing a root
      // plugin.json beside it would silently take over the existing plugin.
      if (isNew && !resumingPartialSave) {
        if (ws.storageMode === "local") {
          if (ws.files.some((f) => f.path.startsWith(prefix))) {
            throw new FileExistsError(prefix);
          }
        } else {
          const [rootFiles, existingDetail] = await Promise.all([
            listServerFiles(null),
            apiFetch(`/api/plugins/${encodeURIComponent(`workspace:${targetName}`)}/detail`, {
              cache: "no-store",
            }),
          ]);
          if (rootFiles === "starting") {
            throw new StudioError("pluginSaveFailed");
          }
          if (
            (Array.isArray(rootFiles) && rootFiles.some((f) => f.path.startsWith(prefix))) ||
            existingDetail.ok
          ) {
            throw new FileExistsError(prefix);
          }
        }
      }

      if (ws.storageMode === "local") {
        for (const [rel, , content] of finalEntries) {
          ws.write(`${prefix}${rel}`, content);
        }
        clearDrafts({ resetNewName: isNew });
        if (isNew) {
          ws.close(NEW_PLUGIN_TAB);
          ws.open(pluginStudioTab(`workspace:${targetName}`));
        }
        setNotice({ kind: "ok", key: "pluginSavedLocal", values: { name: targetName } });
        return;
      }

      for (const [rel, originalContent, content] of finalEntries) {
        const path = `${prefix}${rel}`;
        const expectedSha = resolveExpectedSha(rel, baseShas, baseFilesMap.get(rel)?.sha256 ?? null);
        const headers: Record<string, string> = { "Content-Type": contentTypeFor(rel) };

        if (canDirectSave) {
          if (expectedSha) {
            headers["If-Match"] = `"${expectedSha}"`;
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
              throw expectedSha
                ? new FileChangedError(path, null)
                : new FileExistsError(path);
            }
            throw new StudioError("pluginSaveFailed", body.error);
          }
          const written = (await res.json().catch(() => null)) as { sha256?: string } | null;
          const nextSha = typeof written?.sha256 === "string" ? written.sha256 : null;
          wroteAny = true;
          updatePluginDraftRecord(currentDraftKey, (prev) =>
            applySavedFileToDraft(prev, rel, { path, content, sha256: nextSha }, originalContent),
          );
        } else {
          const url = `${fileUrl(path, null)}?propose&note=${encodeURIComponent(`Update plugin ${targetName}`)}`;
          const res = await apiFetch(url, {
            method: "PUT",
            headers,
            body: content,
          });
          if (!res.ok) {
            const body = (await res.json().catch(() => ({}))) as { error?: string };
            throw new StudioError("proposalFailed", body.error);
          }
          wroteAny = true;
          updatePluginDraftRecord(currentDraftKey, (prev) =>
            applySavedFileToDraft(prev, rel, { path, content, sha256: null }, originalContent),
          );
        }
      }

      await Promise.all([ws.refresh(), skillsCtx.reload()]);
      const hasNewerEdits = Object.entries(draftsRef.current).some(
        ([rel, text]) => !sentDrafts.has(rel) || sentDrafts.get(rel) !== text,
      );
      if (!isNew) {
        await loadDetail();
      }
      updatePluginDraftRecord(currentDraftKey, (prev) => {
        if (Object.keys(prev.drafts).length > 0) {
          return { ...prev, incomingUpdate: false, saveConflict: false };
        }
        return {
          ...prev,
          drafts: {},
          baseShas: {},
          savedFiles: {},
          editedManifest: undefined,
          editedServers: undefined,
          editedSkills: undefined,
          newName: isNew ? "" : prev.newName,
          incomingUpdate: false,
          saveConflict: false,
        };
      });
      if (isNew && !hasNewerEdits) {
        ws.close(NEW_PLUGIN_TAB);
        ws.open(pluginStudioTab(`workspace:${targetName}`));
      }
      setNotice({
        kind: "ok",
        key: canDirectSave ? "pluginSaved" : "pluginProposed",
        values: { name: targetName },
      });
    } catch (err) {
      if (err instanceof FileChangedError) {
        await Promise.all([ws.refresh(), skillsCtx.reload(), loadDetail()]).catch(() => {});
        updatePluginDraftRecord(currentDraftKey, (prev) => ({ ...prev, saveConflict: true }));
      } else if (wroteAny && !isNew) {
        await Promise.all([ws.refresh(), skillsCtx.reload(), loadDetail()]).catch(() => {});
      }
      setNotice(failure(err, canDirectSave ? "pluginSaveFailed" : "proposalFailed"));
    } finally {
      setBusy(false);
    }
  };

  const hasMyDraft = pluginProposals.some((p) => p.mine);
  const canApprove = pluginProposals.some((p) => p.canDecide);

  const approvalReady = useMemo(() => {
    if (ws.storageMode === "local") return true;
    if (loading || !detail || !folderPrefix) return false;
    return pluginProposals
      .filter((p) => p.canDecide)
      .every((p) => {
        if (!isTextFile(p)) return true;
        const rel = p.path.slice(folderPrefix.length);
        const loaded = loadedProposals[rel];
        if (!loaded || !loaded.sha256) return false;
        if (!p.isNew && !baseFilesMap.get(rel)?.sha256) return false;
        return true;
      });
  }, [ws.storageMode, loading, detail, folderPrefix, pluginProposals, loadedProposals, baseFilesMap]);

  const decideAll = async (decision: "accept" | "reject" | "withdraw") => {
    if (!folderPrefix) return;
    const targets =
      decision === "withdraw"
        ? pluginProposals.filter((p) => p.mine)
        : pluginProposals.filter((p) => p.canDecide);
    if (targets.length === 0) return;
    if (decision === "accept" && !approvalReady) return;

    setBusy(true);
    setNotice(null);
    try {
      for (const p of targets) {
        const rel = p.path.slice(folderPrefix.length);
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
      clearDrafts();
      await Promise.all([skillsCtx.reload(), loadDetail()]);
      setNotice({
        kind: "ok",
        key: decision === "accept" ? "pluginAccept" : decision === "reject" ? "pluginReject" : "pluginWithdraw",
        values: { name: effectiveName },
      });
    } catch (err) {
      setNotice(failure(err, "decisionFailed"));
      await loadDetail();
    } finally {
      setBusy(false);
    }
  };

  const forkOrCopyPlugin = async () => {
    if (!effectiveName) return;
    setBusy(true);
    setNotice(null);
    try {
      if (source === "hub" && skillsCtx.canSetDefaults) {
        const res = await apiFetch(`/api/hub/${encodeURIComponent(effectiveName)}/fork`, {
          method: "POST",
        });
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        if (!res.ok) throw new StudioError("pluginCopyFailed", body.error);
        await skillsCtx.reload();
        workbench.editor.open(pluginStudioTab(`workspace:${effectiveName}`));
        return;
      }

      const copyName = slugifySkillName(`${effectiveName}-custom`) || "custom-plugin";
      const copyManifest: PluginManifestDraft = {
        ...manifest,
        format: "agent-plugins",
        name: copyName,
        staticServers: [],
      };
      const outFiles: Record<string, string> = {
        [manifestPathFor("agent-plugins")]: serializePluginManifest(copyManifest, servers),
      };
      const mcpText = serializeMcpConfig(servers, "agent-plugins");
      if (mcpText !== null) outFiles[mcpPathFor("agent-plugins")] = mcpText;
      for (const [rel, content] of Object.entries(currentFilesMap)) {
        if (rel === pkg.manifestPath || rel === pkg.mcpPath) continue;
        outFiles[rel] = content;
      }
      const skippedBinary = (detail?.files ?? []).filter((f) => f.binary).length;
      const copyPluginId = `workspace:${copyName}`;
      const recordSkippedBinary = () => {
        if (skippedBinary <= 0) return;
        updatePluginDraftRecord(pluginDraftKey(workspaceKey, copyPluginId), (prev) => ({
          ...prev,
          skippedBinaryCount: skippedBinary,
        }));
      };

      if (ws.storageMode === "local") {
        for (const [rel, content] of Object.entries(outFiles)) {
          ws.write(`plugins/${copyName}/${rel}`, content);
        }
        recordSkippedBinary();
        workbench.editor.open(pluginStudioTab(copyPluginId));
        return;
      }
      for (const [rel, content] of Object.entries(outFiles)) {
        const res = await apiFetch(
          `${fileUrl(`plugins/${copyName}/${rel}`, null)}?propose&note=${encodeURIComponent(`Customized from ${effectiveName}`)}`,
          { method: "PUT", headers: { "Content-Type": contentTypeFor(rel) }, body: content },
        );
        if (!res.ok) {
          const body = (await res.json().catch(() => ({}))) as { error?: string };
          throw new StudioError("pluginCopyFailed", body.error);
        }
      }
      await ws.refresh();
      recordSkippedBinary();
      workbench.editor.open(pluginStudioTab(copyPluginId));
    } catch (err) {
      setNotice(failure(err, "pluginCopyFailed"));
    } finally {
      setBusy(false);
    }
  };

  const publishToHub = async () => {
    if (!effectiveName) return;
    setBusy(true);
    setNotice(null);
    try {
      const res = await apiFetch("/api/hub", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ plugin: effectiveName }),
      });
      const body = (await res.json().catch(() => ({}))) as {
        version?: number;
        unchanged?: boolean;
        error?: string;
      };
      if (!res.ok || body.version === undefined) {
        throw new StudioError("pluginPublishFailed", body.error);
      }
      setNotice({
        kind: body.unchanged ? "unchanged" : "published",
        name: effectiveName,
        version: body.version,
      });
    } catch (err) {
      setNotice(failure(err, "pluginPublishFailed"));
    } finally {
      setBusy(false);
    }
  };

  const captureSelection = (el: HTMLTextAreaElement | HTMLInputElement) => {
    const start = el.selectionStart ?? 0;
    const end = el.selectionEnd ?? 0;
    setSelection(end > start ? el.value.slice(start, end) : null);
  };

  if (loading && !detail && pluginProposals.length === 0) {
    return (
      <div
        data-testid="plugin-studio"
        className="flex h-full items-center justify-center gap-2 p-8 text-body text-[var(--muted-foreground)]"
      >
        <Spinner size="sm" />
        <span>{t("pluginLoading")}</span>
      </div>
    );
  }

  if (loadError && !detail && pluginProposals.length === 0 && ws.storageMode === "server") {
    return (
      <div data-testid="plugin-studio" className="mx-auto max-w-2xl p-8 text-body">
        <p className="rounded-lg border border-[var(--destructive)]/40 bg-[var(--destructive)]/10 p-4 text-[var(--foreground)]">
          {loadError.detail || t(loadError.key)}
        </p>
      </div>
    );
  }

  const displayFlags =
    pluginProposals.length > 0 ? (detail?.proposedFlags ?? []) : (detail?.flags ?? []);
  const formatBadgeLabel =
    pkg.format === "agent-plugins" ? t("formatAgentPlugins") : t("formatClaudeCode");

  return (
    <div data-testid="plugin-studio" className="flex h-full min-h-0 flex-col">
      {/* Top sticky header */}
      <header className="flex flex-wrap items-center gap-2 border-b border-[var(--border)] bg-[var(--card)] px-5 py-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Puzzle aria-hidden="true" className="size-4 shrink-0 text-brand-text" />
          {isNew ? (
            <input
              type="text"
              aria-label={t("pluginName")}
              data-testid="plugin-name-input"
              disabled={pkg.manifestError !== null}
              value={newName}
              onChange={(e) => handleNameChange(e.target.value)}
              onBlur={() => {
                const slug = slugifySkillName(newName);
                if (slug && slug !== newName) handleNameChange(slug);
              }}
              placeholder={t("pluginNameHint")}
              className="w-44 rounded border border-[var(--border)] bg-[var(--background)] px-2 py-0.5 font-[family-name:var(--font-code)] text-body font-medium focus:border-[var(--ring)] focus:outline-none disabled:opacity-60"
            />
          ) : (
            <h2 className="truncate font-[family-name:var(--font-code)] text-title font-semibold">
              {effectivePluginInfo?.title ?? effectiveName}
            </h2>
          )}
          <Badge variant="secondary" className="font-normal">
            {source === "builtin"
              ? plugins("builtin")
              : source === "deployment"
                ? plugins("deployment")
                : source === "hub"
                  ? plugins("hub")
                  : source === "workspace"
                    ? plugins("workspace")
                    : t("draft")}
          </Badge>
          {source !== "deployment" && (
            <Badge
              variant="outline"
              data-testid="plugin-manifest-format"
              className="font-[family-name:var(--font-code)] font-normal"
            >
              {formatBadgeLabel}
            </Badge>
          )}
          {pluginProposals.length > 0 && (
            <span
              data-testid="plugin-pending-badge"
              className="shrink-0 rounded-full bg-amber-500/15 px-2 py-0.5 text-caption font-medium text-amber-800 dark:text-amber-300"
            >
              {t("pending", { count: pluginProposals.length })}
            </span>
          )}
        </div>

        {/* View switcher + actions */}
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <div
            role="tablist"
            aria-label={t("pluginView")}
            className="flex rounded-md border border-[var(--border)] p-0.5 text-label"
          >
            {(
              [
                { id: "package", label: t("packageView"), icon: Layers },
                { id: "diff", label: t(hasDiff ? "changes" : "compare"), icon: FileDiff },
                { id: "raw", label: t("raw"), icon: Code2 },
              ] as const
            ).map(({ id, label, icon: Icon }) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={view === id}
                data-testid={`plugin-view-${id}`}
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

          {isEditable && isDirty && (
            <Button
              size="sm"
              data-testid="plugin-save-button"
              disabled={busy || !canSaveNow}
              onClick={() => void saveOrPropose()}
            >
              {canDirectSave ? <Check className="size-3.5" /> : <Send className="size-3.5" />}
              {t(canDirectSave ? "save" : "submit")}
            </Button>
          )}
          {isReadOnlySource && source !== "deployment" && canAuthor && (
            <Button
              variant="outline"
              size="sm"
              data-testid="plugin-fork-button"
              disabled={busy}
              onClick={() => void forkOrCopyPlugin()}
            >
              <Copy className="size-3.5" /> {t("copy")}
            </Button>
          )}
          {!isNew && effectivePluginInfo && source !== "deployment" && ws.storageMode === "server" && (
            <a
              href={workspaceUrl(`/api/plugins/${encodeURIComponent(pluginId)}/export`)}
              title={plugins("downloadPlugin")}
              download={`${effectiveName}.zip`}
              className={buttonVariants({ variant: "outline", size: "sm" })}
            >
              <Download className="size-3.5" /> {plugins("export")}
            </a>
          )}
          {source === "workspace" && skillsCtx.canPublish && pluginProposals.length === 0 && (
            <Button
              variant="outline"
              size="sm"
              data-testid="plugin-publish-button"
              disabled={busy}
              onClick={() => void publishToHub()}
            >
              <Upload className="size-3.5" /> {plugins("publish")}
            </Button>
          )}
        </div>
      </header>

      {/* Banners */}
      {(incomingUpdate || saveConflict) && (
        <div
          role="alert"
          data-testid="plugin-incoming-update"
          className="flex flex-wrap items-center gap-2 border-b border-amber-500/40 bg-amber-500/10 px-5 py-2 text-label"
        >
          <AlertTriangle className="size-3.5 shrink-0 text-amber-700 dark:text-amber-400" />
          <span className="flex-1">
            {saveConflict ? t("saveConflictBanner") : t("conflict", { assistantName })}
          </span>
          <Button
            variant="outline"
            size="xs"
            data-testid="plugin-conflict-use-latest"
            disabled={busy}
            onClick={() => {
              clearDrafts();
              setNotice(null);
            }}
          >
            {t(saveConflict ? "useLatest" : "useNew")}
          </Button>
          <Button
            variant="ghost"
            size="xs"
            data-testid="plugin-conflict-keep-mine"
            disabled={busy}
            onClick={keepMineAfterConflict}
          >
            {t("keep")}
          </Button>
        </div>
      )}

      {notice && (
        <div
          role="status"
          data-testid="plugin-studio-notice"
          className={cn(
            "flex items-center justify-between gap-2 border-b border-[var(--border)] px-5 py-2 text-label",
            notice.kind === "error"
              ? "bg-[var(--destructive)]/10 text-[var(--foreground)]"
              : "bg-[var(--secondary)] text-[var(--foreground)]",
          )}
        >
          <span className="flex items-center gap-1.5">
            {notice.kind === "error" && (
              <AlertTriangle className="size-3.5 shrink-0 text-[var(--destructive)]" />
            )}
            {"key" in notice
              ? notice.detail || t(notice.key, notice.values)
              : plugins(notice.kind, { name: notice.name, version: notice.version })}
          </span>
          <button
            type="button"
            aria-label={t("dismiss")}
            onClick={() => setNotice(null)}
            className="cursor-pointer"
          >
            <X className="size-3.5" />
          </button>
        </div>
      )}

      {pluginProposals.length > 0 && (
        <div
          data-testid="plugin-approval-bar"
          className="flex flex-wrap items-center gap-2 border-b border-[var(--border)] bg-amber-500/5 px-5 py-2 text-label"
        >
          <FileDiff className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
          <span className="min-w-0 flex-1">
            {t(canApprove ? "review" : "waiting", { count: pluginProposals.length })}
          </span>
          {hasMyDraft && (
            <Button
              variant="outline"
              size="xs"
              data-testid="plugin-withdraw-button"
              disabled={busy}
              onClick={() => void decideAll("withdraw")}
            >
              <Undo2 className="size-3" /> {t("withdrawDraft")}
            </Button>
          )}
          {canApprove && (
            <>
              <Button
                variant="outline"
                size="xs"
                data-testid="plugin-reject-button"
                disabled={busy}
                onClick={() => void decideAll("reject")}
              >
                <X className="size-3" /> {t("rejectDraft")}
              </Button>
              <Button
                size="xs"
                data-testid="plugin-approve-button"
                disabled={busy || isDirty || !approvalReady}
                title={
                  isDirty
                    ? t("saveToApprove")
                    : !approvalReady
                      ? t("loadingDiff")
                      : t("approveHint")
                }
                onClick={() => void decideAll("accept")}
              >
                <Check className="size-3" /> {t("approve")}
              </Button>
            </>
          )}
        </div>
      )}

      {/* File switcher bar (shown in Raw view or when files exist) */}
      {(view === "raw" || allFilePaths.length > 1) && (
        <div className="flex flex-wrap items-center gap-1.5 border-b border-[var(--border)] bg-[var(--secondary)]/40 px-5 py-1.5 text-label">
          {allFilePaths.map((rel) => {
            const active = rel === selectedFile && view === "raw";
            const hasProposal = rel in loadedProposals;
            const fileDirty = rel in drafts;
            return (
              <button
                key={rel}
                type="button"
                data-testid={`plugin-file-${rel}`}
                onClick={() => {
                  setSelectedFile(rel);
                  setView("raw");
                }}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded px-2 py-0.5 font-[family-name:var(--font-code)] text-caption cursor-pointer",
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
              data-testid="plugin-add-file"
              onClick={() => setAddingFile(true)}
              className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-caption text-[var(--muted-foreground)] hover:bg-[var(--secondary)] hover:text-[var(--foreground)] cursor-pointer"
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
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                }}
                aria-label={t("path")}
                placeholder="README.md"
                className="w-44 rounded border border-[var(--border)] bg-[var(--background)] px-1.5 py-0.5 font-[family-name:var(--font-code)] text-caption"
                autoFocus
              />
              <Button type="submit" variant="outline" size="xs">
                {t("add")}
              </Button>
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
        <div className="mx-auto flex max-w-4xl flex-col gap-4 px-6 py-5 text-body">
          {/* Safety scan flags */}
          {displayFlags.length > 0 && (
            <section
              data-testid="plugin-scan-flags"
              className="rounded-lg border border-amber-500/40 bg-amber-500/5 px-4 py-3 text-label"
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

          {view === "diff" ? (
            <div data-testid="plugin-diff-view" className="flex flex-col gap-4">
              {allFilePaths.map((rel) => {
                const before = baseContentFor(rel);
                const after = currentContentFor(rel);
                const changed = before !== after || rel in loadedProposals;
                return (
                  <article
                    key={rel}
                    className="overflow-hidden rounded-lg border border-[var(--border)] bg-[var(--card)]"
                  >
                    <header className="flex items-center justify-between border-b border-[var(--border)] bg-[var(--secondary)] px-4 py-2 text-label">
                      <span className="font-[family-name:var(--font-code)] font-medium">{rel}</span>
                      <span className="text-[var(--muted-foreground)]">
                        {t(changed ? "changed" : "same")}
                      </span>
                    </header>
                    {changed ? (
                      <Diff before={before} after={after} />
                    ) : (
                      <p className="px-4 py-3 text-label text-[var(--muted-foreground)]">
                        {t("noDiff")}
                      </p>
                    )}
                  </article>
                );
              })}
            </div>
          ) : view === "raw" ? (
            <div data-testid="plugin-raw-view" className="flex flex-col gap-2">
              {activeIsBinary ? (
                <p className="rounded-lg border border-[var(--border)] p-6 text-center text-label text-[var(--muted-foreground)]">
                  {t("binaryHint")}
                </p>
              ) : isEditable ? (
                <textarea
                  aria-label={t("source", { file: selectedFile })}
                  data-testid="plugin-raw-editor"
                  value={activeContent}
                  onChange={(e) => updateRawFile(selectedFile, e.target.value)}
                  onSelect={(e) => captureSelection(e.currentTarget)}
                  rows={22}
                  spellCheck={false}
                  className="w-full rounded-lg border border-[var(--border)] bg-[var(--card)] p-4 font-[family-name:var(--font-code)] text-label leading-relaxed focus:border-[var(--ring)] focus:outline-none"
                />
              ) : (
                <pre className="overflow-x-auto rounded-lg border border-[var(--border)] bg-[var(--card)] p-4 font-[family-name:var(--font-code)] text-label leading-relaxed whitespace-pre-wrap">
                  {activeContent}
                </pre>
              )}
            </div>
          ) : (
            /* Package Builder / Overview View */
            <div data-testid="plugin-package-view" className="flex flex-col gap-4">
              {/* 1. Manifest Metadata Card */}
              <Card className="shadow-none">
                <CardHeader className="p-4 pb-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <CardTitle className="flex items-center gap-1.5 text-body font-semibold">
                      <Puzzle aria-hidden="true" className="size-4 text-brand-text" />
                      {t("pluginManifestTitle")}
                    </CardTitle>
                    {isNew ? (
                      <div
                        role="group"
                        aria-label={t("manifestFormatLabel")}
                        className="inline-flex rounded-md border border-[var(--border)] p-0.5 text-caption"
                      >
                        {(
                          [
                            { id: "agent-plugins", label: t("formatAgentPlugins") },
                            { id: "claude-code", label: t("formatClaudeCode") },
                          ] as const
                        ).map((opt) => (
                          <button
                            key={opt.id}
                            type="button"
                            disabled={pkg.manifestError !== null || pkg.mcpError !== null}
                            aria-pressed={manifest.format === opt.id}
                            data-testid={`plugin-format-${opt.id}`}
                            onClick={() => handleFormatSwitch(opt.id)}
                            className={cn(
                              "rounded px-2 py-0.5 cursor-pointer disabled:cursor-not-allowed disabled:opacity-50",
                              manifest.format === opt.id
                                ? "bg-brand-tint font-medium text-brand-text"
                                : "text-[var(--muted-foreground)] hover:text-[var(--foreground)]",
                            )}
                          >
                            {opt.label}
                          </button>
                        ))}
                      </div>
                    ) : (
                      <span className="font-[family-name:var(--font-code)] text-caption text-[var(--muted-foreground)]">
                        {pkg.manifestPath}
                      </span>
                    )}
                  </div>
                  <CardDescription className="text-label">
                    {manifest.format === "agent-plugins"
                      ? t("manifestFormatAgentHint")
                      : t("manifestFormatClaudeHint")}
                  </CardDescription>
                </CardHeader>
                <CardContent className="space-y-3 p-4 pt-1">
                  {pkg.manifestError && (
                    <div
                      data-testid="plugin-manifest-error"
                      className="rounded-md border border-[var(--destructive)]/40 bg-[var(--destructive)]/10 px-3 py-2 text-label text-[var(--foreground)]"
                    >
                      <p className="font-medium">{pkg.manifestError}</p>
                      <p className="mt-0.5 text-caption text-[var(--muted-foreground)]">
                        {t("fixInSourceHint")}
                      </p>
                    </div>
                  )}
                  <div className="grid gap-3 md:grid-cols-3">
                    <div className="space-y-1 md:col-span-2">
                      <label htmlFor="plugin-desc" className="text-label font-medium">
                        {t("pluginDescription")}
                      </label>
                      {isEditable ? (
                        <Input
                          id="plugin-desc"
                          data-testid="plugin-description-input"
                          disabled={pkg.manifestError !== null}
                          value={manifest.description}
                          onChange={(e) =>
                            updateManifest({ ...manifest, description: e.target.value })
                          }
                          placeholder={t("pluginDescriptionHint")}
                        />
                      ) : (
                        <p className="text-body text-[var(--foreground)]">
                          {manifest.description || t("noDescription")}
                        </p>
                      )}
                    </div>
                    <div className="space-y-1">
                      <label htmlFor="plugin-version" className="text-label font-medium">
                        {t("pluginVersion")}
                      </label>
                      {isEditable ? (
                        <Input
                          id="plugin-version"
                          data-testid="plugin-version-input"
                          disabled={pkg.manifestError !== null}
                          value={manifest.version}
                          onChange={(e) =>
                            updateManifest({ ...manifest, version: e.target.value })
                          }
                          placeholder="1.0.0"
                          className="font-[family-name:var(--font-code)]"
                        />
                      ) : (
                        <p className="font-[family-name:var(--font-code)] text-body text-[var(--foreground)]">
                          {manifest.version || "—"}
                        </p>
                      )}
                    </div>
                  </div>
                </CardContent>
              </Card>

              {/* 2. Bundled Skills Card */}
              <Card className="shadow-none">
                <CardHeader className="p-4 pb-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <CardTitle className="flex items-center gap-1.5 text-body font-semibold">
                      <Sparkles aria-hidden="true" className="size-4 text-amber-500" />
                      {plugins("componentSkills", { count: pkg.skillNames.length })}
                    </CardTitle>
                    {isEditable && !addingSkill && (
                      <Button
                        variant="outline"
                        size="xs"
                        data-testid="plugin-add-skill-button"
                        onClick={() => setAddingSkill(true)}
                      >
                        <Plus className="size-3.5" /> {t("addPluginSkill")}
                      </Button>
                    )}
                  </div>
                  <CardDescription className="text-label">
                    {t("pluginSkillsHint")}
                  </CardDescription>
                </CardHeader>
                <CardContent className="space-y-3 p-4 pt-1">
                  {addingSkill && isEditable && (
                    <div
                      data-testid="plugin-add-skill-form"
                      className="space-y-2.5 rounded-lg border border-[var(--border)] bg-surface-raised p-3"
                    >
                      <form
                        className="flex flex-wrap items-center gap-2"
                        onSubmit={(e) => {
                          e.preventDefault();
                          addPluginSkill(newSkillName);
                        }}
                      >
                        <Input
                          value={newSkillName}
                          onChange={(e) => setNewSkillName(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                          }}
                          aria-label={t("name")}
                          data-testid="plugin-new-skill-name"
                          placeholder={t("nameHint")}
                          className="h-8 max-w-xs font-[family-name:var(--font-code)]"
                          autoFocus
                        />
                        <Button type="submit" size="xs" data-testid="plugin-confirm-add-skill">
                          {t("addBlankSkill")}
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          onClick={() => setAddingSkill(false)}
                        >
                          {t("cancel")}
                        </Button>
                      </form>
                      <div className="flex flex-wrap items-center gap-1.5 text-caption text-[var(--muted-foreground)]">
                        <span>{t("orFromTemplate")}</span>
                        {processSkillTemplates(sop).map((tpl) => (
                          <button
                            key={tpl.id}
                            type="button"
                            onClick={() => addPluginSkill(tpl.suggestedName, tpl.doc)}
                            className="rounded border border-[var(--border)] bg-[var(--card)] px-2 py-0.5 text-[var(--foreground)] hover:bg-[var(--secondary)] cursor-pointer"
                          >
                            {tpl.label}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  {pkg.skillNames.length === 0 ? (
                    <p className="rounded-md border border-dashed border-[var(--border)] p-3 text-label text-[var(--muted-foreground)]">
                      {t("pluginNoSkills")}
                    </p>
                  ) : (
                    pkg.skillNames.map((name) => {
                      const relPath = `skills/${name}/SKILL.md`;
                      const md = currentContentFor(relPath);
                      const doc = draftRecord.editedSkills?.[name] ?? parseSkillSop(md, name);
                      const expanded = editingSkill === name;
                      return (
                        <div
                          key={name}
                          data-testid={`plugin-skill-card-${name}`}
                          className="rounded-lg border border-[var(--border)] bg-[var(--background)] p-3"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="min-w-0">
                              <span className="font-[family-name:var(--font-code)] text-body font-medium">
                                /{name}
                              </span>
                              {doc.description && (
                                <p className="mt-0.5 truncate text-label text-[var(--muted-foreground)]">
                                  {doc.description}
                                </p>
                              )}
                            </div>
                            <div className="flex shrink-0 items-center gap-1.5">
                              <Button
                                variant="outline"
                                size="xs"
                                aria-expanded={expanded}
                                onClick={() => setEditingSkill(expanded ? null : name)}
                              >
                                {expanded ? t("collapseSop") : t(isEditable ? "editSop" : "viewSop")}
                              </Button>
                              {!isNew &&
                                effectivePluginInfo?.skills.includes(name) && (
                                  <Button
                                    variant="ghost"
                                    size="xs"
                                    onClick={() => workbench.editor.open(skillTab(name))}
                                    title={plugins("studio", { name })}
                                  >
                                    <ExternalLink className="size-3" />
                                  </Button>
                                )}
                            </div>
                          </div>

                          {expanded && (
                            <div className="mt-3 space-y-2.5 border-t border-[var(--border)] pt-3">
                              <div className="grid gap-2 md:grid-cols-2">
                                <div className="space-y-1">
                                  <label className="text-caption font-medium text-[var(--muted-foreground)]">
                                    {t("description")}
                                  </label>
                                  {isEditable ? (
                                    <textarea
                                      data-testid={`plugin-skill-desc-${name}`}
                                      value={doc.description}
                                      onChange={(e) =>
                                        updateInlineSkill(name, relPath, {
                                          ...doc,
                                          description: e.target.value,
                                        })
                                      }
                                      rows={2}
                                      className="w-full rounded border border-[var(--border)] bg-[var(--card)] px-2 py-1 text-label focus:border-[var(--ring)] focus:outline-none"
                                    />
                                  ) : (
                                    <p className="text-label">{doc.description || t("noDescription")}</p>
                                  )}
                                </div>
                                <div className="space-y-1">
                                  <label className="text-caption font-medium text-[var(--muted-foreground)]">
                                    {t("inputs")}
                                  </label>
                                  {isEditable ? (
                                    <Input
                                      data-testid={`plugin-skill-inputs-${name}`}
                                      value={doc.argumentHint}
                                      onChange={(e) =>
                                        updateInlineSkill(name, relPath, {
                                          ...doc,
                                          argumentHint: e.target.value,
                                        })
                                      }
                                      placeholder={t("inputsExample")}
                                    />
                                  ) : (
                                    <p className="text-label">{doc.argumentHint || t("noInputs")}</p>
                                  )}
                                </div>
                              </div>
                              <div className="space-y-1">
                                <label className="text-caption font-medium text-[var(--muted-foreground)]">
                                  {t("source", { file: relPath })}
                                </label>
                                {isEditable ? (
                                  <textarea
                                    value={md}
                                    onChange={(e) => updateRawFile(relPath, e.target.value)}
                                    onSelect={(e) => captureSelection(e.currentTarget)}
                                    rows={10}
                                    spellCheck={false}
                                    className="w-full rounded border border-[var(--border)] bg-[var(--card)] p-2.5 font-[family-name:var(--font-code)] text-label leading-relaxed focus:border-[var(--ring)] focus:outline-none"
                                  />
                                ) : (
                                  <pre className="overflow-x-auto rounded border border-[var(--border)] bg-[var(--card)] p-2.5 font-[family-name:var(--font-code)] text-label whitespace-pre-wrap">
                                    {md}
                                  </pre>
                                )}
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    })
                  )}
                </CardContent>
              </Card>

              {/* 3. MCP Servers Card */}
              <Card className="shadow-none">
                <CardHeader className="p-4 pb-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <CardTitle className="flex items-center gap-1.5 text-body font-semibold">
                      <Server aria-hidden="true" className="size-4 text-[var(--muted-foreground)]" />
                      {plugins("componentServers", {
                        count: servers.length + manifest.staticServers.length,
                      })}
                    </CardTitle>
                    {isEditable && servers.length < MAX_MCP_SERVERS && (
                      <Button
                        variant="outline"
                        size="xs"
                        data-testid="plugin-add-server-button"
                        disabled={pkg.mcpError !== null}
                        onClick={addMcpServer}
                      >
                        <Plus className="size-3.5" /> {t("addMcpServer")}
                      </Button>
                    )}
                  </div>
                  <CardDescription className="text-label">
                    {t("pluginServersHint", { file: pkg.mcpPath })}
                  </CardDescription>
                </CardHeader>
                <CardContent className="space-y-3 p-4 pt-1">
                  {pkg.mcpError && (
                    <div
                      data-testid="plugin-mcp-parse-error"
                      className="rounded-md border border-[var(--destructive)]/40 bg-[var(--destructive)]/10 px-3 py-2 text-label text-[var(--foreground)]"
                    >
                      <p className="font-medium">{pkg.mcpError}</p>
                      <p className="mt-0.5 text-caption text-[var(--muted-foreground)]">
                        {t("fixInSourceHint")}
                      </p>
                    </div>
                  )}

                  {mcpIssues.length > 0 && (
                    <div
                      data-testid="plugin-mcp-errors"
                      className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-label text-[var(--foreground)]"
                    >
                      <ul className="list-disc pl-4 space-y-0.5">
                        {mcpIssues.map((issue, idx) => (
                          <li key={idx}>
                            {issue.serverName ? `${issue.serverName}: ` : ""}
                            {t(`mcpIssue_${issue.code}`)}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {/* Built-in / deployment static servers referenced in chatroom.servers */}
                  {!pkg.mcpError && manifest.staticServers.length > 0 && (
                    <div className="space-y-1.5">
                      {manifest.staticServers.map((srvName) => (
                        <div
                          key={srvName}
                          className="flex items-center justify-between rounded-lg border border-[var(--border)] bg-surface-raised px-3 py-2 text-label"
                        >
                          <span className="font-[family-name:var(--font-code)] font-medium">
                            {srvName}
                          </span>
                          <Badge variant="secondary" className="font-normal">
                            {plugins("deployment")}
                          </Badge>
                        </div>
                      ))}
                    </div>
                  )}

                  {servers.length === 0 && manifest.staticServers.length === 0 ? (
                    <p className="rounded-md border border-dashed border-[var(--border)] p-3 text-label text-[var(--muted-foreground)]">
                      {t("pluginNoServers")}
                    </p>
                  ) : (
                    servers.map((srv, idx) => (
                      <div
                        key={srv.id}
                        data-testid={`plugin-server-card-${idx}`}
                        className="space-y-3 rounded-lg border border-[var(--border)] bg-[var(--background)] p-3.5"
                      >
                        <div className="grid gap-2.5 md:grid-cols-12">
                          <div className="space-y-1 md:col-span-4">
                            <label className="text-caption font-medium text-[var(--muted-foreground)]">
                              {t("serverName")}
                            </label>
                            {isEditable ? (
                              <Input
                                data-testid={`plugin-server-name-${idx}`}
                                value={srv.name}
                                onChange={(e) =>
                                  updateServer(idx, (s) => ({ ...s, name: e.target.value }))
                                }
                                placeholder="metrology"
                                className="h-8 font-[family-name:var(--font-code)]"
                              />
                            ) : (
                              <p className="font-[family-name:var(--font-code)] text-body font-medium">
                                {srv.name}
                              </p>
                            )}
                          </div>
                          <div className="space-y-1 md:col-span-3">
                            <label className="text-caption font-medium text-[var(--muted-foreground)]">
                              {t("serverTransport")}
                            </label>
                            {isEditable ? (
                              <select
                                aria-label={t("serverTransport")}
                                data-testid={`plugin-server-type-${idx}`}
                                value={srv.type}
                                onChange={(e) =>
                                  updateServer(idx, (s) => ({
                                    ...s,
                                    type: e.target.value as McpTransport,
                                  }))
                                }
                                className="h-8 w-full rounded-md border border-[var(--input)] bg-[var(--background)] px-2 font-[family-name:var(--font-code)] text-label focus:outline-none focus:ring-2 focus:ring-[var(--ring)]"
                              >
                                <option value="streamable-http">
                                  {manifest.format === "agent-plugins" ? "streamable-http" : "http"}
                                </option>
                                <option value="sse">sse</option>
                              </select>
                            ) : (
                              <p className="font-[family-name:var(--font-code)] text-label">
                                {srv.type}
                              </p>
                            )}
                          </div>
                          <div className="space-y-1 md:col-span-4">
                            <label className="text-caption font-medium text-[var(--muted-foreground)]">
                              {t("serverUrl")}
                            </label>
                            {isEditable ? (
                              <Input
                                data-testid={`plugin-server-url-${idx}`}
                                value={srv.url}
                                onChange={(e) =>
                                  updateServer(idx, (s) => ({ ...s, url: e.target.value }))
                                }
                                placeholder="https://mcp.example.com/mcp"
                                className="h-8 font-[family-name:var(--font-code)]"
                              />
                            ) : (
                              <p className="break-all font-[family-name:var(--font-code)] text-label text-[var(--muted-foreground)]">
                                {srv.url}
                              </p>
                            )}
                          </div>
                          {isEditable && (
                            <div className="flex items-end justify-end md:col-span-1">
                              <Button
                                variant="ghost"
                                size="xs"
                                aria-label={t("removeServer", { name: srv.name || idx + 1 })}
                                data-testid={`plugin-server-remove-${idx}`}
                                onClick={() => removeServer(idx)}
                                className="text-[var(--muted-foreground)] hover:text-[var(--destructive)]"
                              >
                                <Trash2 className="size-3.5" />
                              </Button>
                            </div>
                          )}
                        </div>

                        {/* Requested token access */}
                        <div className="flex flex-wrap items-center gap-3 border-t border-[var(--border)] pt-2.5 text-label">
                          <span className="text-caption font-medium text-[var(--muted-foreground)]">
                            {t("serverAccess")}
                          </span>
                          {ACCESS_KINDS.map((kind: ServerAccess) => {
                            const checked = srv.access.includes(kind);
                            return (
                              <label
                                key={kind}
                                className={cn(
                                  "inline-flex items-center gap-1.5 text-caption",
                                  isEditable && "cursor-pointer",
                                )}
                              >
                                <input
                                  type="checkbox"
                                  disabled={!isEditable}
                                  checked={checked}
                                  data-testid={`plugin-server-access-${idx}-${kind}`}
                                  onChange={(e) =>
                                    updateServer(idx, (s) => ({
                                      ...s,
                                      access: e.target.checked
                                        ? ACCESS_KINDS.filter(
                                            (k) => k === kind || s.access.includes(k),
                                          )
                                        : s.access.filter((k) => k !== kind),
                                    }))
                                  }
                                />
                                <span className="font-[family-name:var(--font-code)]">{kind}</span>
                              </label>
                            );
                          })}
                        </div>

                        {/* Static HTTP headers */}
                        {(srv.headers.length > 0 || isEditable) && (
                          <div className="space-y-1.5 border-t border-[var(--border)] pt-2.5">
                            <div className="flex items-center justify-between">
                              <span className="text-caption font-medium text-[var(--muted-foreground)]">
                                {t("serverHeaders")}
                              </span>
                              {isEditable && srv.headers.length < MAX_MCP_HEADERS && (
                                <button
                                  type="button"
                                  data-testid={`plugin-server-add-header-${idx}`}
                                  onClick={() =>
                                    updateServer(idx, (s) => ({
                                      ...s,
                                      headers: [...s.headers, { key: "", value: "" }],
                                    }))
                                  }
                                  className="inline-flex items-center gap-1 text-caption text-brand-text hover:underline cursor-pointer"
                                >
                                  <Plus className="size-3" /> {t("addHeader")}
                                </button>
                              )}
                            </div>
                            {srv.headers.map((hdr, hIdx) => (
                              <div key={hIdx} className="flex items-center gap-2">
                                {isEditable ? (
                                  <>
                                    <Input
                                      aria-label={t("headerName")}
                                      data-testid={`plugin-server-header-key-${idx}-${hIdx}`}
                                      value={hdr.key}
                                      onChange={(e) =>
                                        updateServer(idx, (s) => ({
                                          ...s,
                                          headers: s.headers.map((h, i) =>
                                            i === hIdx ? { ...h, key: e.target.value } : h,
                                          ),
                                        }))
                                      }
                                      placeholder="X-Tenant"
                                      className="h-7 font-[family-name:var(--font-code)] text-caption"
                                    />
                                    <Input
                                      aria-label={t("headerValue")}
                                      data-testid={`plugin-server-header-val-${idx}-${hIdx}`}
                                      value={hdr.value}
                                      onChange={(e) =>
                                        updateServer(idx, (s) => ({
                                          ...s,
                                          headers: s.headers.map((h, i) =>
                                            i === hIdx ? { ...h, value: e.target.value } : h,
                                          ),
                                        }))
                                      }
                                      placeholder="fab-1"
                                      className="h-7 font-[family-name:var(--font-code)] text-caption"
                                    />
                                    <button
                                      type="button"
                                      aria-label={t("removeHeader")}
                                      onClick={() =>
                                        updateServer(idx, (s) => ({
                                          ...s,
                                          headers: s.headers.filter((_, i) => i !== hIdx),
                                        }))
                                      }
                                      className="p-1 text-[var(--muted-foreground)] hover:text-[var(--destructive)] cursor-pointer"
                                    >
                                      <X className="size-3.5" />
                                    </button>
                                  </>
                                ) : (
                                  <span className="font-[family-name:var(--font-code)] text-caption text-[var(--muted-foreground)]">
                                    {hdr.key}: {hdr.value}
                                  </span>
                                )}
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    ))
                  )}

                  <p className="flex items-start gap-1.5 rounded-md bg-surface-raised px-3 py-2 text-caption text-[var(--muted-foreground)]">
                    <ShieldAlert className="mt-0.5 size-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                    <span>{t("pluginTrustNote")}</span>
                  </p>
                </CardContent>
              </Card>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

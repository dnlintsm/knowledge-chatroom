"use client";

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
  Plus,
  Send,
  ShieldAlert,
  Sparkles,
  Square,
  Trash2,
  Undo2,
  Upload,
  Wand2,
  X,
} from "lucide-react";
import { useCopilotChatConfiguration } from "@copilotkit/react-core/v2";
import { defaultRehypePlugins, defaultRemarkPlugins, Streamdown } from "streamdown";
import { cn } from "@/lib/utils";
import { workspaceUrl } from "@/lib/workspace-request";
import { useAssistantName } from "./assistant-name";
import { localImagesOnly, remarkSoftBreaks } from "./file-refs";
import { Diff } from "./review-panel";
import { apiFetch, fileUrl, proposalText, type Proposal } from "./server-files";
import {
  isValidSkillName,
  parseSkillSop,
  PROCESS_SKILL_TEMPLATES,
  serializeSkillSop,
  slugifySkillName,
  sopDraft,
  type ProcessSkillTemplate,
  type SkillSopDocument,
  type SkillSopSection,
} from "./skill-sop";
import { resolveMode } from "./plugin-groups";
import { ScriptsBadge, useSkills, type SkillMode } from "./skills";
import { useCurrentWorkspace } from "./current-workspace";
import { useWorkspace } from "./store";
import { useToolMenu } from "./tool-menu";
import { isTextFile, NEW_SKILL_TAB, skillTab } from "./types";
import { useWorkbench } from "./workbench";
import type { components } from "@knowledge-chatroom/contracts/generated/storage-api";

type Schema = components["schemas"];
type SkillDetail = Schema["SkillDetail"];
type SkillContentFile = Schema["SkillContentFile"];
type ScanFlag = Schema["ScanFlag"];

const { harden, ...beforeHarden } = defaultRehypePlugins;
const skillRemarkPlugins = [...Object.values(defaultRemarkPlugins), remarkSoftBreaks];
const MARKDOWN_REHYPE = [...Object.values(beforeHarden), localImagesOnly, harden];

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

interface SkillStudioState {
  openSkill: OpenSkillContext | null;
  setOpenSkill: (ctx: OpenSkillContext | null) => void;
  draftRecords: Record<string, SkillDraftRecord>;
  updateDraftRecord: (key: string, updater: (prev: SkillDraftRecord) => SkillDraftRecord) => void;
}

const SkillStudioContext = createContext<SkillStudioState | null>(null);

export function SkillStudioProvider({ children }: { children: ReactNode }) {
  const [openSkill, setOpenSkill] = useState<OpenSkillContext | null>(null);
  const [draftRecords, setDraftRecords] = useState<Record<string, SkillDraftRecord>>({});
  const updateDraftRecord = useCallback(
    (key: string, updater: (prev: SkillDraftRecord) => SkillDraftRecord) => {
      setDraftRecords((prev) => updateSkillDraftMap(prev, key, updater));
    },
    [],
  );
  const value = useMemo(
    () => ({ openSkill, setOpenSkill, draftRecords, updateDraftRecord }),
    [openSkill, draftRecords, updateDraftRecord],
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
    };
  }
  return ctx;
}

const FLAG_LABEL: Record<ScanFlag["kind"], string> = {
  scripts: "含腳本",
  network: "含網路指令或連結",
  large: "檔案較大",
  binary: "二進位檔",
  "hidden-text": "含隱藏字元或註解",
  instructions: "疑似特殊指令",
};

const MODES: { mode: SkillMode; label: string }[] = [
  { mode: "auto", label: "Auto" },
  { mode: "manual", label: "Manual" },
  { mode: "off", label: "Off" },
];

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
  const ws = useWorkspace();
  const currentWorkspace = useCurrentWorkspace();
  const workbench = useWorkbench();
  const skillsCtx = useSkills();
  const tools = useToolMenu();
  const assistantName = useAssistantName();
  const threadId = useCopilotChatConfiguration()?.threadId;
  const { setOpenSkill, draftRecords, updateDraftRecord } = useSkillStudio();

  const workspaceKey = currentWorkspace?.id ?? "default";
  const currentDraftKey = skillDraftKey(workspaceKey, skillName);
  const draftRecord = draftRecords[currentDraftKey] ?? EMPTY_SKILL_DRAFT;

  const isNew = skillName === "";
  const [view, setView] = useState<ViewMode>("sop");
  const [selectedFile, setSelectedFile] = useState<string>("SKILL.md");

  // Server detail (for existing skills or server proposals)
  const [detail, setDetail] = useState<SkillDetail | null>(null);
  const [loading, setLoading] = useState(!isNew);
  const [loadError, setLoadError] = useState<string | null>(null);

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
  const [notice, setNotice] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  const skillProposals = useMemo(() => {
    if (!skillName) return [];
    const prefix = skillPrefix(skillName);
    return ws.proposals.filter((p) => p.node === null && p.path.startsWith(prefix));
  }, [ws.proposals, skillName]);

  const proposalsSignature = useMemo(
    () => skillProposals.map((p) => `${p.id}@${p.updatedAt}`).join("|"),
    [skillProposals],
  );

  // Local-mode fallback files for skills/<skillName>/...
  const localFiles = useMemo<SkillContentFile[]>(() => {
    if (ws.storageMode !== "local" || !skillName) return [];
    const prefix = skillPrefix(skillName);
    return ws.files
      .filter((f) => f.path.startsWith(prefix))
      .map((f) => ({
        path: f.path.slice(prefix.length),
        size: f.content.length,
        sha256: "",
        binary: false,
        content: f.content,
      }));
  }, [ws.storageMode, ws.files, skillName]);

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
        throw new Error(body.error ?? `Couldn't load skill (${res.status})`);
      }
      const data = (await res.json()) as SkillDetail;
      setDetail(data);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [skillName, threadId, ws.storageMode, localFiles.length]);

  useEffect(() => {
    void loadDetail();
  }, [loadDetail, proposalsSignature]);

  // Fetch proposal text for each open proposal under skills/<skillName>/
  useEffect(() => {
    if (!skillName || skillProposals.length === 0) {
      setLoadedProposals({});
      updateDraftRecord(currentDraftKey, (prev) =>
        prev.seenProposalsSig === proposalsSignature
          ? prev
          : { ...prev, seenProposalsSig: proposalsSignature },
      );
      return;
    }
    let live = true;
    const prefix = skillPrefix(skillName);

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
  }, [skillName, skillProposals, proposalsSignature, currentDraftKey, updateDraftRecord]);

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
      title: "新製程 SOP",
      intro: "",
      sections: [
        { id: "sec-0", heading: "執行步驟", body: "1. " },
        { id: "sec-1", heading: "判斷標準與規格", body: "- " },
        { id: "sec-2", heading: "產出報告格式", body: "- " },
      ],
    });
  };

  const saveOrPropose = async () => {
    const targetName = isNew ? slugifySkillName(newName) : skillName;
    if (!isValidSkillName(targetName)) {
      setNotice({ kind: "error", text: "Skill 名稱需使用小寫英數字與連字號（例如 etch-check）。" });
      return;
    }
    const entries = Object.entries(drafts);
    if (entries.length === 0) return;

    setBusy(true);
    setNotice(null);
    try {
      if (ws.storageMode === "local") {
        for (const [rel, content] of entries) {
          ws.write(`skills/${targetName}/${rel}`, content);
        }
        replaceDrafts();
        setIncomingUpdate(false);
        if (isNew) {
          ws.close(NEW_SKILL_TAB);
          ws.open(skillTab(targetName));
        }
        setNotice({ kind: "ok", text: `已儲存 skills/${targetName}/。` });
        return;
      }

      for (const [rel, content] of entries) {
        const path = `skills/${targetName}/${rel}`;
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
            throw new Error(body.error ?? `儲存失敗 (${res.status})`);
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
            throw new Error(body.error ?? `送出草稿提案失敗 (${res.status})`);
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
        text: canDirectSave
          ? `已儲存 ${targetName} 並立即生效。`
          : `已送出 ${targetName} 草稿提案；你可以先按「試跑草稿」測試，或等待 Editor / Owner 簽核。`,
      });
    } catch (err) {
      setNotice({ kind: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const hasMyDraft = skillProposals.some((p) => p.mine);
  const canApprove = skillProposals.some((p) => p.canDecide);

  const approvalReady = useMemo(() => {
    if (ws.storageMode === "local") return true;
    if (loading || !detail || !skillName) return false;
    const prefix = skillPrefix(skillName);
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
  }, [ws.storageMode, loading, detail, skillName, skillProposals, loadedProposals, baseFilesMap]);

  const reviewedTrialFiles = useMemo(() => {
    if (ws.storageMode !== "server" || !hasMyDraft || loading || !detail || !skillName) return null;
    const prefix = skillPrefix(skillName);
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
  }, [ws.storageMode, hasMyDraft, loading, detail, skillName, baseFilesMap, skillProposals, loadedProposals]);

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
      const prefix = skillPrefix(skillName);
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
        text:
          decision === "accept"
            ? `已簽核啟用 /${skillName}。`
            : decision === "reject"
              ? `已退回 /${skillName} 的提案。`
              : `已撤回 /${skillName} 的草稿提案。`,
      });
    } catch (err) {
      setNotice({ kind: "error", text: err instanceof Error ? err.message : String(err) });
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
        setNotice({ kind: "error", text: "目前尚未建立對話，請先在右側開啟對話。" });
        return;
      }
      if (isDirty) {
        setNotice({ kind: "error", text: "請先儲存／更新草稿，再開始試跑。" });
        return;
      }
      if (!reviewedTrialFiles) {
        setNotice({ kind: "error", text: "草稿內容尚在載入中，請稍候再試。" });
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
          throw new Error(body.error ?? `無法啟用草稿試跑 (${res.status})`);
        }
        setDetail(body);
        askAi(`/${skillName} `);
        setNotice({
          kind: "ok",
          text: body.trial?.scriptsStripped
            ? `已在此對話載入 /${skillName} 草稿（未簽核前僅執行純文字 SOP，不執行腳本）。`
            : `已在此對話載入 /${skillName} 草稿，可直接送出測試。`,
        });
      } catch (err) {
        setNotice({ kind: "error", text: err instanceof Error ? err.message : String(err) });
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
      if (!res.ok) throw new Error(`無法停止試跑 (${res.status})`);
      await loadDetail();
      setNotice({ kind: "ok", text: `已關閉此對話的 /${skillName} 草稿試跑。` });
    } catch (err) {
      setNotice({ kind: "error", text: err instanceof Error ? err.message : String(err) });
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
        if (!res.ok) throw new Error(body.error ?? `Fork 失敗 (${res.status})`);
        await Promise.all([skillsCtx.reload(), loadDetail()]);
        setNotice({ kind: "ok", text: `已將 ${skillName} 複製到 Workspace，現在可以直接客製化修改。` });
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
        throw new Error(body.error ?? `建立客製草稿失敗 (${res.status})`);
      }
      await ws.refresh();
      ws.open(skillTab(copyName));
    } catch (err) {
      setNotice({ kind: "error", text: err instanceof Error ? err.message : String(err) });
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
      if (!res.ok) throw new Error(body.error ?? `發布失敗 (${res.status})`);
      setNotice({
        kind: "ok",
        text: body.unchanged
          ? `${skillName} v${body.version} 內容未變更，已與 Hub 同步。`
          : `已發布 ${skillName} v${body.version} 至 Skill Hub。`,
      });
    } catch (err) {
      setNotice({ kind: "error", text: err instanceof Error ? err.message : String(err) });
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
            <h2>建立新的製程 SOP Skill</h2>
          </div>
          <p className="text-xs text-[var(--muted-foreground)]">
            把常用的量測分析、異常排查或報告格式寫成可重複執行的 SOP。任何人都能起草並在自己的對話先試跑，確認無誤後由 Editor / Owner 簽核啟用給全團隊。
          </p>
        </header>

        <div className="grid gap-3 md:grid-cols-3">
          <button
            type="button"
            data-testid="skill-start-from-chat"
            onClick={() =>
              askAi(
                `/write-skill 請根據我們剛才的對話流程，整理成一份給製程工程師使用的 SOP Skill（包含適用情境、輸入檔案、執行步驟、判斷標準與產出格式）。`,
              )
            }
            className="flex flex-col items-start gap-2 rounded-lg border border-[var(--border)] bg-[var(--card)] p-4 text-left transition-colors hover:border-[var(--ring)] hover:bg-[var(--secondary)]/60 cursor-pointer"
          >
            <MessageSquarePlus className="size-5 text-amber-500" />
            <span className="font-medium">從目前對話萃取流程</span>
            <span className="text-xs text-[var(--muted-foreground)]">
              讓 {assistantName} 把剛剛做過的分析或排查步驟自動歸納成 SOP 草稿。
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
            <span className="font-medium">套用製程常見範本</span>
            <span className="text-xs text-[var(--muted-foreground)]">
              直接套用量測數據分析、異常排查或實驗交接範本，再微調細節。
            </span>
          </button>

          <button
            type="button"
            data-testid="skill-start-interview"
            onClick={() =>
              askAi(
                `/write-skill 我想新增一個製程 SOP Skill，請先用白話問我 2~3 個關鍵問題（適用情境、會提供哪些檔案或數據、期望產出什麼結論），再幫我起草。`,
              )
            }
            className="flex flex-col items-start gap-2 rounded-lg border border-[var(--border)] bg-[var(--card)] p-4 text-left transition-colors hover:border-[var(--ring)] hover:bg-[var(--secondary)]/60 cursor-pointer"
          >
            <Wand2 className="size-5 text-violet-500" />
            <span className="font-medium">讓 AI 問答引導起草</span>
            <span className="text-xs text-[var(--muted-foreground)]">
              不知道怎麼開頭？由 {assistantName} 一步步提問，邊聊邊完成草稿。
            </span>
          </button>
        </div>

        {showTemplates && (
          <div data-testid="skill-template-list" className="flex flex-col gap-2 rounded-lg border border-[var(--border)] bg-[var(--secondary)]/30 p-4">
            <p className="text-xs font-medium text-[var(--muted-foreground)]">選擇一個製程範本：</p>
            <div className="grid gap-2">
              {PROCESS_SKILL_TEMPLATES.map((tpl) => (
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

        <div className="flex items-center justify-between border-t border-[var(--border)] pt-4 text-xs text-[var(--muted-foreground)]">
          <span>習慣自己填寫？</span>
          <button
            type="button"
            data-testid="skill-start-blank"
            onClick={startBlank}
            className="rounded border border-[var(--border)] px-2.5 py-1 text-[var(--foreground)] hover:bg-[var(--secondary)] cursor-pointer"
          >
            從空白 SOP 表單開始
          </button>
        </div>
      </div>
    );
  }

  if (loading && !detail && skillProposals.length === 0) {
    return (
      <div data-testid="skill-studio" className="p-8 text-sm text-[var(--muted-foreground)]">
        Loading skill…
      </div>
    );
  }

  if (loadError && !detail && skillProposals.length === 0 && ws.storageMode === "server") {
    return (
      <div data-testid="skill-studio" className="mx-auto max-w-2xl p-8 text-sm">
        <p className="rounded-lg border border-red-500/30 bg-red-500/10 p-4 text-red-700 dark:text-red-300">
          {loadError}
        </p>
      </div>
    );
  }

  const displayFlags = skillProposals.length > 0 ? (detail?.proposedFlags ?? []) : (detail?.flags ?? []);
  const trialState = detail?.trial ?? null;
  const yoursMode = effectiveSkillInfo ? resolveMode(effectiveSkillInfo, ["user", "workspace"]) : null;

  const captureSelection = (el: HTMLTextAreaElement | HTMLInputElement) => {
    const start = el.selectionStart ?? 0;
    const end = el.selectionEnd ?? 0;
    setSelection(end > start ? el.value.slice(start, end) : null);
  };

  return (
    <div data-testid="skill-studio" className="flex h-full min-h-0 flex-col">
      {/* Top sticky studio header */}
      <header className="flex flex-wrap items-center gap-2 border-b border-[var(--border)] bg-[var(--card)] px-5 py-3">
        <div className="flex min-w-0 items-center gap-2">
          <Sparkles className="size-4 shrink-0 text-amber-500" />
          {isNew ? (
            <div className="flex items-center gap-1.5">
              <span className="font-mono text-xs text-[var(--muted-foreground)]">/</span>
              <input
                type="text"
                aria-label="Skill name"
                data-testid="skill-name-input"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                onBlur={() => setNewName((v) => slugifySkillName(v) || v)}
                placeholder="例如 etch-check"
                className="w-44 rounded border border-[var(--border)] bg-[var(--background)] px-2 py-0.5 font-mono text-sm font-medium focus:border-[var(--ring)] focus:outline-none"
              />
            </div>
          ) : (
            <h2 className="truncate font-mono text-sm font-semibold">/{skillName}</h2>
          )}
          <span className="shrink-0 rounded bg-[var(--secondary)] px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-[var(--muted-foreground)]">
            {source === "builtin"
              ? "Built-in"
              : source === "hub" && effectiveSkillInfo?.hub
                ? `Hub v${effectiveSkillInfo.hub.version}`
                : source === "workspace"
                  ? "Workspace"
                  : "草稿 Draft"}
          </span>
          {skillProposals.length > 0 && (
            <span
              data-testid="skill-pending-badge"
              className="shrink-0 rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-800 dark:text-amber-300"
            >
              待簽核 ({skillProposals.length})
            </span>
          )}
          {trialState?.active && (
            <span
              data-testid="skill-trial-badge"
              className="shrink-0 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-300"
            >
              {trialState.stale ? "試跑中（草稿已更新）" : "此對話試跑中"}
            </span>
          )}
          {effectiveSkillInfo?.needsExecution && <ScriptsBadge />}
        </div>

        {/* View switcher */}
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <div role="tablist" aria-label="Skill view mode" className="flex rounded-md border border-[var(--border)] p-0.5 text-xs">
            {(
              [
                { id: "sop", label: "SOP 視角", icon: FileText },
                { id: "diff", label: hasDiff ? "變更對比" : "對比", icon: FileDiff },
                { id: "raw", label: "原始碼", icon: Code2 },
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
                  ? "將你的最新草稿載入目前對話試跑（不影響其他成員）"
                  : `在右側對話帶入 /${skillName}`
              }
              className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--border)] bg-[var(--background)] px-2.5 text-xs font-medium hover:bg-[var(--secondary)] cursor-pointer disabled:opacity-50"
            >
              <Play className="size-3" />
              {hasMyDraft
                ? trialState?.active && trialState.stale
                  ? "更新試跑草稿"
                  : "試跑草稿"
                : "在對話中試用"}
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
              <Square className="size-3" /> 停止試跑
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
              {canDirectSave ? "儲存生效" : "送出／更新草稿"}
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
              <Copy className="size-3" /> 複製為自訂流程
            </button>
          )}
          {!isNew && effectiveSkillInfo && ws.storageMode === "server" && (
            <a
              href={workspaceUrl(`/api/skills/${encodeURIComponent(skillName)}/export`)}
              download={`${skillName}.zip`}
              className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--border)] px-2 text-xs text-[var(--muted-foreground)] hover:bg-[var(--secondary)] hover:text-[var(--foreground)]"
            >
              <Download className="size-3" /> .zip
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
              <Upload className="size-3" /> Publish
            </button>
          )}
        </div>
      </header>

      {/* Banners: incoming AI update conflict, notices, pending approval bar, safety flags */}
      {incomingUpdate && (
        <div
          role="alert"
          data-testid="skill-incoming-update"
          className="flex flex-wrap items-center gap-2 border-b border-amber-500/40 bg-amber-500/10 px-5 py-2 text-xs"
        >
          <AlertTriangle className="size-3.5 shrink-0 text-amber-700 dark:text-amber-400" />
          <span className="flex-1">
            {assistantName} 已送出新版草稿，但你目前有尚未儲存的手動修改。
          </span>
          <button
            type="button"
            onClick={() => {
              replaceDrafts();
              setIncomingUpdate(false);
            }}
            className="rounded border border-[var(--border)] bg-[var(--background)] px-2 py-0.5 font-medium hover:bg-[var(--secondary)] cursor-pointer"
          >
            套用 AI 新版
          </button>
          <button
            type="button"
            onClick={() => setIncomingUpdate(false)}
            className="rounded px-2 py-0.5 text-[var(--muted-foreground)] hover:underline cursor-pointer"
          >
            保留我的修改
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
          <span>{notice.text}</span>
          <button type="button" aria-label="Dismiss" onClick={() => setNotice(null)} className="cursor-pointer">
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
            此 Skill 有 {skillProposals.length} 個待簽核檔案變更
            {!canApprove && "（等待 Workspace Editor / Owner 核准啟用）"}。
          </span>
          {hasMyDraft && (
            <button
              type="button"
              data-testid="skill-withdraw-button"
              disabled={busy}
              onClick={() => void decideAll("withdraw")}
              className="inline-flex h-6 items-center gap-1 rounded border border-[var(--border)] bg-[var(--background)] px-2 hover:bg-[var(--secondary)] cursor-pointer disabled:opacity-50"
            >
              <Undo2 className="size-3" /> 撤回草稿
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
                <X className="size-3" /> 退回
              </button>
              <button
                type="button"
                data-testid="skill-approve-button"
                disabled={busy || isDirty || !approvalReady}
                title={
                  isDirty
                    ? "請先儲存目前的修改再簽核"
                    : !approvalReady
                      ? "正在載入變更對比版本…"
                      : "核准並套用到 Workspace"
                }
                onClick={() => void decideAll("accept")}
                className="inline-flex h-6 items-center gap-1 rounded bg-[var(--primary)] px-2.5 font-medium text-[var(--primary-foreground)] hover:opacity-90 cursor-pointer disabled:opacity-50"
              >
                <Check className="size-3" /> Approve 啟用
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
                  <span className="size-1.5 rounded-full bg-amber-500" title="有變更" />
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
              <FilePlus className="size-3" /> 新增附屬檔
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
                placeholder="reference/template.md"
                className="w-44 rounded border border-[var(--border)] bg-[var(--background)] px-1.5 py-0.5 font-mono text-[11px]"
                autoFocus
              />
              <button
                type="submit"
                className="rounded border border-[var(--border)] bg-[var(--background)] px-1.5 py-0.5 text-[11px] hover:bg-[var(--secondary)] cursor-pointer"
              >
                新增
              </button>
              <button
                type="button"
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
                安全檢查提醒（{displayFlags.length} 項）
              </div>
              <ul className="mt-1.5 flex flex-col gap-1 text-[var(--muted-foreground)]">
                {displayFlags.map((flag, i) => (
                  <li key={i} className="flex gap-1.5">
                    <span className="shrink-0 font-medium text-amber-700 dark:text-amber-400">
                      {FLAG_LABEL[flag.kind]}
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
                        {changed ? "有變更" : "與正式版相同"}
                      </span>
                    </header>
                    {changed ? (
                      <Diff before={before} after={after} />
                    ) : (
                      <p className="px-4 py-3 text-xs text-[var(--muted-foreground)]">此檔案沒有差異。</p>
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
                  二進位檔案無法直接以文字編輯。
                </p>
              ) : isEditable ? (
                <textarea
                  aria-label={`${selectedFile} source`}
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
            <div data-testid="skill-sop-view" className="flex flex-col gap-4">
              {/* Trigger & activation summary card */}
              <div className="grid gap-3 md:grid-cols-2">
                <section className="flex flex-col gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--card)] p-4">
                  <div className="flex items-center justify-between gap-2">
                    <label htmlFor="skill-sop-description" className="text-xs font-semibold">
                      適用情境（何時會套用此 SOP）
                    </label>
                    {isEditable && (
                      <button
                        type="button"
                        onClick={() =>
                          askAi(
                            `請幫我優化目前開啟的 Skill（/${effectiveName || "新 Skill"}）的「適用情境 (description)」，讓你在產線日常對話中更準確判斷何時套用：`,
                          )
                        }
                        className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-[var(--muted-foreground)] hover:bg-[var(--secondary)] hover:text-[var(--foreground)] cursor-pointer"
                      >
                        <Wand2 className="size-3" /> 請 AI 調整
                      </button>
                    )}
                  </div>
                  {isEditable ? (
                    <textarea
                      id="skill-sop-description"
                      data-testid="skill-sop-description"
                      value={sopDoc.description}
                      onChange={(e) => updateSop((d) => ({ ...d, description: e.target.value }))}
                      onSelect={(e) => captureSelection(e.currentTarget)}
                      rows={3}
                      placeholder="例如：當我上傳蝕刻量測 CSV 或詢問均勻度與 CPK 時套用此 SOP..."
                      className="w-full rounded border border-[var(--border)] bg-[var(--background)] px-2.5 py-1.5 text-xs leading-relaxed focus:border-[var(--ring)] focus:outline-none"
                    />
                  ) : (
                    <p className="text-xs leading-relaxed text-[var(--foreground)]">
                      {sopDoc.description || "未填寫適用情境"}
                    </p>
                  )}
                  <p className="text-[11px] text-[var(--muted-foreground)]">
                    {assistantName} 會依據這段白話說明判斷是否自動套用這份 SOP。
                  </p>
                </section>

                <section className="flex flex-col gap-2 rounded-lg border border-[var(--border)] bg-[var(--card)] p-4">
                  <div className="flex items-center justify-between gap-2">
                    <label htmlFor="skill-sop-inputs" className="text-xs font-semibold">
                      需要的輸入資料或參數
                    </label>
                    {isEditable && (
                      <button
                        type="button"
                        onClick={() =>
                          askAi(
                            `請幫我調整目前開啟的 Skill（/${effectiveName || "新 Skill"}）所需的輸入資料提示（argument-hint）：`,
                          )
                        }
                        className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-[var(--muted-foreground)] hover:bg-[var(--secondary)] hover:text-[var(--foreground)] cursor-pointer"
                      >
                        <Wand2 className="size-3" /> 請 AI 調整
                      </button>
                    )}
                  </div>
                  {isEditable ? (
                    <input
                      id="skill-sop-inputs"
                      data-testid="skill-sop-inputs"
                      type="text"
                      value={sopDoc.argumentHint}
                      onChange={(e) => updateSop((d) => ({ ...d, argumentHint: e.target.value }))}
                      placeholder="例如：[量測 CSV 檔案、批號或規格上下限]"
                      className="w-full rounded border border-[var(--border)] bg-[var(--background)] px-2.5 py-1.5 text-xs focus:border-[var(--ring)] focus:outline-none"
                    />
                  ) : (
                    <p className="text-xs text-[var(--foreground)]">
                      {sopDoc.argumentHint || "不限特定輸入（直接描述需求即可）"}
                    </p>
                  )}

                  {effectiveSkillInfo && yoursMode && (
                    <div className="mt-auto flex flex-wrap items-center gap-2 border-t border-[var(--border)] pt-2 text-xs">
                      <span className="text-[var(--muted-foreground)]">個人啟用模式：</span>
                      <div className="inline-flex overflow-hidden rounded border border-[var(--border)]">
                        {MODES.map(({ mode, label }) => {
                          const disabled =
                            (mode === "auto" && !effectiveSkillInfo.modelInvocable) ||
                            (mode === "manual" && !effectiveSkillInfo.userInvocable);
                          const active = yoursMode === mode;
                          return (
                            <button
                              key={mode}
                              type="button"
                              disabled={disabled}
                              onClick={() => void skillsCtx.setMode(effectiveSkillInfo.name, mode, "user")}
                              className={cn(
                                "border-r border-[var(--border)] px-2 py-0.5 last:border-r-0 cursor-pointer disabled:cursor-not-allowed disabled:opacity-40",
                                active
                                  ? "bg-[var(--accent)] font-medium text-[var(--accent-foreground)]"
                                  : "text-[var(--muted-foreground)] hover:text-[var(--foreground)]",
                              )}
                            >
                              {label}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </section>
              </div>

              {/* SOP Title & Intro */}
              <section className="flex flex-col gap-2 rounded-lg border border-[var(--border)] bg-[var(--card)] p-4">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-[var(--muted-foreground)]">SOP 標題與概述</span>
                </div>
                {isEditable ? (
                  <>
                    <input
                      type="text"
                      aria-label="SOP title"
                      data-testid="skill-sop-title"
                      value={sopDoc.title}
                      onChange={(e) => updateSop((d) => ({ ...d, title: e.target.value }))}
                      placeholder="輸入 SOP 標題"
                      className="rounded border border-[var(--border)] bg-[var(--background)] px-2.5 py-1.5 text-sm font-semibold focus:border-[var(--ring)] focus:outline-none"
                    />
                    <textarea
                      aria-label="SOP intro"
                      value={sopDoc.intro}
                      onChange={(e) => updateSop((d) => ({ ...d, intro: e.target.value }))}
                      onSelect={(e) => captureSelection(e.currentTarget)}
                      rows={Math.max(2, Math.min(14, sopDoc.intro.split("\n").length + 1))}
                      placeholder="簡要說明這份 SOP 的目的與背景（可留空）"
                      className="rounded border border-[var(--border)] bg-[var(--background)] px-2.5 py-1.5 text-xs leading-relaxed focus:border-[var(--ring)] focus:outline-none"
                    />
                  </>
                ) : (
                  <>
                    <h3 className="text-base font-semibold">{sopDoc.title || skillName}</h3>
                    {sopDoc.intro && (
                      <div className="prose prose-sm max-w-none text-xs dark:prose-invert">
                        <Streamdown mode="static" remarkPlugins={skillRemarkPlugins} rehypePlugins={MARKDOWN_REHYPE}>{sopDoc.intro}</Streamdown>
                      </div>
                    )}
                  </>
                )}
              </section>

              {/* SOP Sections */}
              {sopDoc.sections.map((section: SkillSopSection, idx: number) => (
                <section
                  key={section.id}
                  data-testid={`skill-sop-section-${idx}`}
                  className="flex flex-col gap-2 rounded-lg border border-[var(--border)] bg-[var(--card)] p-4"
                >
                  <div className="flex items-center gap-2">
                    {isEditable ? (
                      <input
                        type="text"
                        aria-label={`Section ${idx + 1} heading`}
                        value={section.heading}
                        onChange={(e) =>
                          updateSop((d) => ({
                            ...d,
                            sections: d.sections.map((s, i) =>
                              i === idx ? { ...s, heading: e.target.value } : s,
                            ),
                          }))
                        }
                        className="min-w-0 flex-1 rounded border border-transparent bg-transparent px-1 py-0.5 text-sm font-semibold hover:border-[var(--border)] focus:border-[var(--ring)] focus:bg-[var(--background)] focus:outline-none"
                      />
                    ) : (
                      <h4 className="min-w-0 flex-1 text-sm font-semibold">{section.heading}</h4>
                    )}
                    {isEditable && (
                      <button
                        type="button"
                        onClick={() =>
                          askAi(
                            `請幫我調整目前開啟的 Skill（/${effectiveName || "新 Skill"}）中的「${section.heading}」段落：`,
                          )
                        }
                        className="inline-flex shrink-0 items-center gap-1 rounded px-2 py-0.5 text-[11px] text-[var(--muted-foreground)] hover:bg-[var(--secondary)] hover:text-[var(--foreground)] cursor-pointer"
                      >
                        <Wand2 className="size-3" /> 請 AI 調整這段
                      </button>
                    )}
                    {isEditable && sopDoc.sections.length > 1 && (
                      <button
                        type="button"
                        aria-label={`Delete section ${section.heading}`}
                        onClick={() =>
                          updateSop((d) => ({
                            ...d,
                            sections: d.sections.filter((_, i) => i !== idx),
                          }))
                        }
                        className="rounded p-1 text-[var(--muted-foreground)] hover:bg-[var(--secondary)] hover:text-red-600 cursor-pointer"
                      >
                        <Trash2 className="size-3.5" />
                      </button>
                    )}
                  </div>
                  {isEditable ? (
                    <textarea
                      aria-label={`${section.heading} body`}
                      value={section.body}
                      onChange={(e) =>
                        updateSop((d) => ({
                          ...d,
                          sections: d.sections.map((s, i) =>
                            i === idx ? { ...s, body: e.target.value } : s,
                          ),
                        }))
                      }
                      onSelect={(e) => captureSelection(e.currentTarget)}
                      rows={Math.max(4, Math.min(14, section.body.split("\n").length + 1))}
                      className="w-full rounded border border-[var(--border)] bg-[var(--background)] px-3 py-2 text-xs leading-relaxed focus:border-[var(--ring)] focus:outline-none"
                    />
                  ) : (
                    <div className="prose prose-sm max-w-none text-xs dark:prose-invert">
                      <Streamdown mode="static" remarkPlugins={skillRemarkPlugins} rehypePlugins={MARKDOWN_REHYPE}>{section.body}</Streamdown>
                    </div>
                  )}
                </section>
              ))}

              {isEditable && (
                <button
                  type="button"
                  data-testid="skill-add-section"
                  onClick={() =>
                    updateSop((d) => ({
                      ...d,
                      sections: [
                        ...d.sections,
                        { id: `sec-${Date.now()}`, heading: "注意事項", body: "- " },
                      ],
                    }))
                  }
                  className="inline-flex w-fit items-center gap-1.5 rounded-md border border-dashed border-[var(--border)] px-3 py-1.5 text-xs text-[var(--muted-foreground)] hover:border-[var(--ring)] hover:text-[var(--foreground)] cursor-pointer"
                >
                  <Plus className="size-3.5" /> 新增 SOP 段落
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

"use client";

import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import type { Messages } from "@/i18n/messages";
import type { SkillSopDocument } from "./skill-sop";
import type {
  McpServerDraft,
  PluginManifestDraft,
  PluginSavedFile,
} from "./plugin-studio-model";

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
  manifestExpanded?: boolean;
  mcpExpanded?: boolean;
  starterSkillName?: string;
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
    !next.manifestExpanded &&
    !next.mcpExpanded &&
    !next.starterSkillName &&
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
  upgradeSavedFiles?: Record<string, PluginSavedFile>;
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
    (!next.upgradeSavedFiles || Object.keys(next.upgradeSavedFiles).length === 0) &&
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

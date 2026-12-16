"use client";

import {
  createContext,
  forwardRef,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Download,
  MoreHorizontal,
  Puzzle,
  Search,
  Server,
  Sparkles,
  SquareTerminal,
  X,
} from "lucide-react";
import { CopilotChatInput, useAgent, useCopilotChatConfiguration } from "@copilotkit/react-core/v2";
import { cn } from "@/lib/utils";
import { useAssistantName } from "./assistant-name";
import { ChatDraftContext, ChatSendButton, ChatSuggestions } from "./chat-composer";
import {
  persistCollapsedPluginGroups,
  readCollapsedPluginGroups,
  savedState,
} from "./local-persistence";
import {
  chatModeOverride,
  organizePluginPanel,
  pendingSkillName,
  pluginGroups,
  resolveMode,
  serverMode,
  SCOPE_FIELD,
  type ModeScope,
  type PluginFilter,
  type PluginModes,
} from "./plugin-groups";
import { HubBrowser, HubEntryActions, PluginPublish, SkillActions, SkillsToolbar, TrustBadges, type Notice } from "./skill-hub";
import { useWorkspace } from "./store";
import { ToolChipRow, toolsMenuItems, useToolMenu } from "./tool-menu";
import { apiFetch } from "./server-files";
import { NEW_SKILL_TAB, skillTab } from "./types";
import { useWorkbench } from "./workbench";
import { workspaceUrl } from "@/lib/workspace-request";
import type { components } from "@knowledge-chatroom/contracts/generated/storage-api";

/** The API's shapes, generated from packages/contracts/openapi/storage.yaml. */
type Schema = components["schemas"];

/**
 * Skill management in the workspace (issue #7), grouped as plugins (#360):
 * - the Plugins panel lists every skill Claude can have (built-in, installed
 *   from the hub, and the workspace's skills/<name>/SKILL.md) under the plugin
 *   it comes in (GET /api/plugins), with the MCP servers each plugin uses, and
 *   sets each skill, or a whole plugin, to Auto, Manual or Off for you; editors
 *   of the workspace also set the default for everyone; the hub and .zip
 *   import/export are in skill-hub.tsx;
 * - typing "/" in the chat opens a menu of the skills you can run by name;
 * - under the chat input, a status bar says which skills are on and which
 *   ones the current turn used (the agent sends a "skill_used" event for
 *   each), and opens this chat's own choices.
 * The API server keeps the modes (/api/skills, /api/plugins); the most specific of
 * chat › you › everyone › the skill's default applies, and at each level a
 * skill's own choice wins over its plugin's.
 */

export type SkillMode = Schema["SkillMode"];

export type SkillInfo = Schema["SkillInfo"];

export type PluginInfo = Schema["PluginInfo"];

export interface SkillUse {
  skill: string;
  source: SkillInfo["source"];
  /** slash: the user typed /name; model: Claude picked it. */
  trigger: "slash" | "model";
}

interface Turn {
  running: boolean;
  used: SkillUse[];
}

interface Skills {
  skills: SkillInfo[];
  /** The plugins the skills come in, with the MCP servers they use; empty when they can't be loaded. */
  plugins: PluginInfo[];
  status: "loading" | "ready" | "unavailable";
  /** You may set the defaults for everyone and add skills (editor or owner of the workspace). */
  canSetDefaults: boolean;
  /** You may publish the workspace's skills to the hub (owner). */
  canPublish: boolean;
  /** There is a skill hub (the workspace is stored on the server). */
  hub: boolean;
  /** Skills' scripts run here, in a sandbox (SKILL_SCRIPTS=on on the server). */
  scripts: boolean;
  /** Loads the skills again, e.g. after installing one. */
  reload: () => Promise<void>;
  /** Sets a skill's mode at one level; null clears it there. */
  setMode: (name: string, mode: SkillMode | null, scope?: ModeScope) => Promise<void>;
  /** Sets a plugin's mode (its skills' and servers') at one level; null clears it there. */
  setPluginMode: (id: string, mode: SkillMode | null, scope?: ModeScope) => Promise<void>;
  /** The current (or last) turn of the chat. */
  turn: Turn;
}

const SkillsContext = createContext<Skills | null>(null);

export function useSkills(): Skills {
  const skills = useContext(SkillsContext);
  if (!skills) throw new Error("useSkills needs a SkillsProvider");
  return skills;
}

export function SkillsProvider({ children }: { children: ReactNode }) {
  const ws = useWorkspace();
  const [skills, setSkills] = useState<SkillInfo[]>([]);
  const [plugins, setPlugins] = useState<PluginInfo[]>([]);
  const [status, setStatus] = useState<Skills["status"]>("loading");
  const [canSetDefaults, setCanSetDefaults] = useState(false);
  const [canPublish, setCanPublish] = useState(false);
  const [hub, setHub] = useState(false);
  const [scripts, setScripts] = useState(false);
  const threadId = useCopilotChatConfiguration()?.threadId;

  // Workspace skills are the root's skills/ files: reload when those change.
  const atRoot = ws.node === null && !ws.experiment;
  const skillFiles = atRoot
    ? ws.files
        .filter((f) => f.kind === "skill")
        .map((f) => `${f.path}@${f.updatedAt}`)
        .join("|")
    : "";

  // The chat on screen now: an answer loaded for another chat (a reload after a
  // change that finished once the user had moved on) is dropped, so one chat's
  // choices and "+" chips never show, or go out with a run, in another.
  const shownThread = useRef(threadId);
  useEffect(() => {
    shownThread.current = threadId;
  }, [threadId]);

  // Plugins group the skills and hold the chat's "+" chips, so neither list waits
  // for the other; the newest answer wins when reloads overlap.
  const pluginsAsked = useRef(0);
  const loadPlugins = useCallback(async () => {
    const asked = ++pluginsAsked.current;
    let found: PluginInfo[] = [];
    try {
      const query = threadId ? `?thread=${encodeURIComponent(threadId)}` : "";
      const res = await apiFetch(`/api/plugins${query}`, { cache: "no-store" });
      if (res.ok) found = ((await res.json()) as Schema["PluginList"]).plugins;
    } catch {
      // No plugin list: the skills show under plugins named by their own `plugin`.
    }
    if (asked === pluginsAsked.current && shownThread.current === threadId) setPlugins(found);
  }, [threadId]);
  const pluginsRef = useRef(plugins);
  useEffect(() => {
    pluginsRef.current = plugins;
  }, [plugins]);

  const load = useCallback(async () => {
    void loadPlugins();
    try {
      const query = threadId ? `?thread=${encodeURIComponent(threadId)}` : "";
      const res = await apiFetch(`/api/skills${query}`, { cache: "no-store" });
      if (!res.ok) throw new Error(String(res.status));
      const list = (await res.json()) as Schema["SkillList"];
      if (shownThread.current !== threadId) return;
      setSkills(list.skills);
      setCanSetDefaults(Boolean(list.canSetDefaults));
      setCanPublish(Boolean(list.canPublish));
      setHub(Boolean(list.hub));
      setScripts(Boolean(list.scripts));
      setStatus("ready");
    } catch {
      setStatus("unavailable");
    }
  }, [threadId, loadPlugins]);

  useEffect(() => {
    if (ws.storageMode === "loading") return;
    // Saves are debounced, so give a just-edited SKILL.md a moment to land.
    const timer = setTimeout(() => void load(), skillFiles ? 800 : 0);
    return () => clearTimeout(timer);
  }, [load, skillFiles, ws.storageMode]);

  const setMode = useCallback(
    async (name: string, mode: SkillMode | null, scope: ModeScope = "user") => {
      setSkills((list) =>
        list.map((s) => {
          if (s.name !== name) return s;
          const next = { ...s, [SCOPE_FIELD[scope]]: mode };
          return { ...next, mode: resolveMode(next, undefined, pluginsRef.current.find((p) => p.id === s.plugin)) };
        }),
      );
      try {
        const res = await apiFetch(`/api/skills/${encodeURIComponent(name)}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ mode, scope, ...(scope === "chat" ? { thread: threadId } : {}) }),
        });
        if (!res.ok) throw new Error(String(res.status));
      } finally {
        // The server's answer for every level, this chat's included.
        await load();
      }
    },
    [load, threadId],
  );

  const setPluginMode = useCallback(
    async (id: string, mode: SkillMode | null, scope: ModeScope = "user") => {
      if (scope === "chat" && !threadId) return;
      // Shown at once (the "+" chips follow a chat's choice); the server's answer follows.
      const changed = (p: PluginInfo) => {
        const next = { ...p, [SCOPE_FIELD[scope]]: mode };
        return { ...next, servers: next.servers.map((s) => ({ ...s, mode: serverMode(s, next) })) };
      };
      setPlugins((list) => list.map((p) => (p.id === id ? changed(p) : p)));
      setSkills((list) =>
        list.map((s) => {
          const plugin = pluginsRef.current.find((p) => p.id === s.plugin);
          return s.plugin === id && plugin ? { ...s, mode: resolveMode(s, undefined, changed(plugin)) } : s;
        }),
      );
      try {
        const res = await apiFetch(`/api/plugins/${encodeURIComponent(id)}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ mode, scope, ...(scope === "chat" ? { thread: threadId } : {}) }),
        });
        if (!res.ok) throw new Error(String(res.status));
      } finally {
        await load();
      }
    },
    [load, threadId],
  );

  // Which skills the current turn used, from the agent's "skill_used" events.
  const { agent } = useAgent();
  const [turn, setTurn] = useState<Turn>({ running: false, used: [] });
  useEffect(() => setTurn({ running: false, used: [] }), [threadId]);
  // Another chat's choices (its "+" chips) don't carry over while this chat's load.
  useEffect(
    () =>
      setPlugins((list) =>
        list.map((p) => {
          const next = { ...p, chatMode: null };
          return { ...next, servers: next.servers.map((s) => ({ ...s, mode: serverMode(s, next) })) };
        }),
      ),
    [threadId],
  );
  useEffect(() => {
    const sub = agent.subscribe({
      onRunStartedEvent: () => setTurn({ running: true, used: [] }),
      onCustomEvent: ({ event }) => {
        if (event.name !== "skill_used") return;
        const use = event.value as SkillUse;
        setTurn((t) =>
          t.used.some((u) => u.skill === use.skill) ? t : { ...t, used: [...t.used, use] },
        );
      },
      onRunFinalized: () => setTurn((t) => ({ ...t, running: false })),
    });
    return () => sub.unsubscribe();
  }, [agent]);

  const value = useMemo(
    () => ({ skills, plugins, status, canSetDefaults, canPublish, hub, scripts, reload: load, setMode, setPluginMode, turn }),
    [skills, plugins, status, canSetDefaults, canPublish, hub, scripts, load, setMode, setPluginMode, turn],
  );
  return <SkillsContext.Provider value={value}>{children}</SkillsContext.Provider>;
}

/** On a skill that ships scripts: whether they run here. */
export function ScriptsBadge() {
  const { scripts } = useSkills();
  return scripts ? (
    <span
      data-testid="skill-scripts"
      data-runs="true"
      title="It ships scripts, which run in a sandbox: no network, and they only see their own folder."
      className="shrink-0 text-[var(--muted-foreground)]"
    >
      <SquareTerminal className="size-3.5" />
    </span>
  ) : (
    <span
      data-testid="skill-scripts"
      data-runs="false"
      title="It ships scripts or asks for a shell; skills here are instructions only, so those parts won't run."
      className="shrink-0 text-amber-600"
    >
      <AlertTriangle className="size-3.5" />
    </span>
  );
}

const MODES: { mode: SkillMode; label: string }[] = [
  { mode: "auto", label: "Auto" },
  { mode: "manual", label: "Manual" },
  { mode: "off", label: "Off" },
];

function skillModeTitle(mode: SkillMode, assistantName: string): string {
  if (mode === "auto") return `${assistantName} may use it on its own; /name runs it too`;
  if (mode === "manual") return "Only when you type /name";
  return `Not available to ${assistantName}`;
}

export const MODE_LABEL: Record<SkillMode, string> = { auto: "Auto", manual: "Manual", off: "Off" };

/** Whether a skill's SKILL.md allows this mode. */
const allows = (skill: SkillInfo, mode: SkillMode) =>
  !(mode === "auto" && !skill.modelInvocable) && !(mode === "manual" && !skill.userInvocable);

/** A select for one level's choice; "" means no choice there (the level above applies). */
export function ModeSelect({
  skill,
  value,
  inherit,
  onChange,
  label,
  testId,
}: {
  /** The skill whose SKILL.md limits the modes; none for a plugin. */
  skill?: SkillInfo;
  value: SkillMode | null;
  /** What applies with no choice here, e.g. "Default (Auto)". */
  inherit: string;
  onChange: (mode: SkillMode | null) => void;
  label: string;
  testId: string;
}) {
  return (
    <select
      aria-label={label}
      data-testid={testId}
      value={value ?? ""}
      onChange={(e) => onChange((e.target.value || null) as SkillMode | null)}
      className="rounded border border-[var(--border)] bg-[var(--background)] px-1 py-0.5 text-xs"
    >
      <option value="">{inherit}</option>
      {MODES.map(({ mode, label }) => (
        <option key={mode} value={mode} disabled={skill ? !allows(skill, mode) : false}>
          {label}
        </option>
      ))}
    </select>
  );
}

/** One skill: compact row with personal mode, chat-override indicator, and an overflow drawer for defaults and actions. */
function SkillRow({
  skill,
  notify,
  showPluginBadge = false,
}: {
  skill: SkillInfo;
  notify: (notice: Notice) => void;
  /** Show the parent plugin name when rendered outside its plugin section (e.g. Skills filter). */
  showPluginBadge?: boolean;
}) {
  const { canSetDefaults, setMode, plugins } = useSkills();
  const ws = useWorkspace();
  const assistantName = useAssistantName();
  const [moreOpen, setMoreOpen] = useState(false);
  const plugin = plugins.find((p) => p.id === skill.plugin);
  // Yours (or what you get without a choice); a chat's own choice shows in the status bar and as a badge here.
  const yours = resolveMode(skill, ["user", "workspace"], plugin);
  const everyone = resolveMode(skill, ["workspace"], plugin);
  const chatOverride = chatModeOverride(skill, plugin);
  const showParent = showPluginBadge && plugin && plugin.id !== "workspace:skills" && plugin.name !== skill.name;
  const sourceLabel =
    skill.userMode !== null
      ? "Custom"
      : plugin?.userMode
        ? "Plugin's choice"
        : skill.workspaceMode !== null || plugin?.workspaceMode
          ? "Workspace default"
          : "Default";

  return (
    <div
      data-testid="skill-row"
      data-skill={skill.name}
      className="border-b border-[var(--border)] px-3 py-1.5 last:border-b-0"
    >
      <div className="flex items-center gap-1.5">
        <Sparkles className="size-3.5 shrink-0 text-amber-500" />
        <button
          type="button"
          title={`Open ${skill.name} in Skill Studio`}
          onClick={() => ws.open(skillTab(skill.name))}
          className="min-w-0 truncate font-medium hover:underline cursor-pointer"
        >
          {skill.name}
        </button>
        <span className="shrink-0 rounded bg-[var(--secondary)] px-1.5 text-[10px] uppercase tracking-wide text-[var(--muted-foreground)]">
          {skill.source === "builtin" ? "Built-in" : skill.hub ? `Hub v${skill.hub.version}` : "Workspace"}
        </span>
        {showParent && (
          <span
            data-testid="skill-plugin-badge"
            className="inline-flex shrink-0 items-center gap-0.5 rounded bg-[var(--secondary)] px-1.5 text-[10px] text-[var(--muted-foreground)]"
          >
            <Puzzle className="size-2.5" />
            {plugin.title}
          </span>
        )}
        {skill.hub && <TrustBadges {...skill.hub} />}
        {skill.needsExecution && <ScriptsBadge />}
        <button
          type="button"
          data-testid="skill-more"
          aria-expanded={moreOpen}
          aria-label={`More options for ${skill.name}`}
          title="Workspace default, export, and more"
          onClick={() => setMoreOpen((open) => !open)}
          className={cn(
            "ml-auto shrink-0 rounded p-0.5 text-[var(--muted-foreground)] hover:bg-[var(--secondary)] hover:text-[var(--foreground)] cursor-pointer",
            moreOpen && "bg-[var(--secondary)] text-[var(--foreground)]",
          )}
        >
          <MoreHorizontal className="size-3.5" />
        </button>
      </div>
      {skill.description && (
        <p className="mt-0.5 line-clamp-1 text-xs text-[var(--muted-foreground)]" title={skill.description}>
          {skill.description}
        </p>
      )}
      <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
        <div
          role="radiogroup"
          aria-label={`${skill.name} mode`}
          className="inline-flex overflow-hidden rounded border border-[var(--border)]"
        >
          {MODES.map(({ mode, label }) => {
            const disabled = !allows(skill, mode);
            const active = yours === mode;
            return (
              <button
                key={mode}
                type="button"
                role="radio"
                aria-checked={active}
                disabled={disabled}
                title={disabled ? "This skill's SKILL.md doesn't allow this" : skillModeTitle(mode, assistantName)}
                onClick={() => void setMode(skill.name, mode, "user")}
                className={cn(
                  "px-1.5 py-0.5 border-r border-[var(--border)] last:border-r-0 cursor-pointer disabled:cursor-not-allowed disabled:opacity-40",
                  active
                    ? "bg-[var(--accent)] text-[var(--accent-foreground)] font-medium"
                    : "text-[var(--muted-foreground)] hover:text-[var(--foreground)]",
                )}
              >
                {label}
              </button>
            );
          })}
        </div>
        <span className="text-[11px] text-[var(--muted-foreground)]">{sourceLabel}</span>
        {chatOverride !== null && (
          <span
            data-testid="skill-chat-override"
            className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-800 dark:text-amber-300"
          >
            {MODE_LABEL[chatOverride]} in this chat
          </span>
        )}
      </div>
      {skill.hub?.yanked && !moreOpen && (
        <p className="mt-1 text-xs text-red-600">
          This version was yanked{skill.hub.yankReason ? `: ${skill.hub.yankReason}` : ""}. Open ⋯ to update or remove.
        </p>
      )}
      {moreOpen && (
        <div
          data-testid="skill-more-panel"
          className="mt-1.5 rounded border border-[var(--border)] bg-[var(--secondary)]/40 p-2 text-xs"
        >
          {skill.userMode !== null && (
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <span className="text-[var(--muted-foreground)]">Your setting overrides the default.</span>
              <button
                type="button"
                data-testid="skill-use-default"
                title={`Go back to what everyone gets (${MODE_LABEL[everyone]})`}
                onClick={() => void setMode(skill.name, null, "user")}
                className="shrink-0 text-[var(--foreground)] underline underline-offset-2 cursor-pointer"
              >
                Use default
              </button>
            </div>
          )}
          {canSetDefaults && (
            <div className="mb-1.5">
              <label className="flex items-center gap-1.5 text-[var(--muted-foreground)]">
                For everyone:
                <ModeSelect
                  skill={skill}
                  value={skill.workspaceMode}
                  inherit={
                    plugin?.workspaceMode
                      ? `Plugin's (${MODE_LABEL[resolveMode(skill, ["workspace"], plugin)]})`
                      : `Skill default (${MODE_LABEL[resolveMode(skill, [])]})`
                  }
                  onChange={(mode) => void setMode(skill.name, mode, "workspace")}
                  label={`${skill.name} mode for everyone`}
                  testId="skill-workspace-mode"
                />
              </label>
              <p className="mt-0.5 text-[11px] text-[var(--muted-foreground)]">
                Applies to members without their own setting.
                {(skill.userMode !== null || chatOverride !== null) &&
                  " Your personal or chat choice still takes precedence here."}
              </p>
            </div>
          )}
          <SkillActions skill={skill} notify={notify} />
        </div>
      )}
    </div>
  );
}

const SOURCE_LABEL: Record<PluginInfo["source"], string> = {
  builtin: "Built-in",
  deployment: "Deployment",
  hub: "Hub",
  workspace: "Workspace",
};

/** A plugin's MCP server: whether this deployment has it, and how it shows in the chat's "+" menu, as you have it. */
export function PluginServerLine({ server, plugin }: { server: PluginInfo["servers"][number]; plugin: PluginModes }) {
  const assistantName = useAssistantName();
  const mode = serverMode(server, plugin, ["user", "workspace"]);
  const chip = server.chip ?? server.label;
  let state: string;
  if (server.approval === "workspace")
    state = `declared at ${server.url}; it runs only once this plugin is on the hub and a hub admin approves it`;
  else if (server.approval === "awaiting")
    state = `awaiting a hub admin's approval of ${server.url}: ${assistantName} doesn't have its tools yet`;
  else if (!server.configured) state = "not set up on this server (MCP_SERVERS)";
  else if (mode === "off") state = `off: not in the + menu, and ${assistantName} doesn't have its tools`;
  else if (!chip && mode === "manual")
    state = `approved at ${server.url}; ${assistantName} has its tools in chats where this plugin is Auto`;
  else if (!chip) state = `${assistantName} has its tools in every chat`;
  else if (mode === "manual") state = `in the + menu as "${chip}": its tools only in chats where it's on`;
  else state = `in the + menu as "${chip}"; ${assistantName} has its tools in every chat`;
  return (
    <p
      data-testid="plugin-server"
      data-server={server.name}
      data-configured={server.configured}
      data-approval={server.approval ?? undefined}
      data-mode={mode ?? undefined}
      className={cn("mt-1 flex items-start gap-1.5 text-xs", server.configured ? "text-[var(--muted-foreground)]" : "text-amber-700 dark:text-amber-400")}
    >
      {server.configured ? <Server className="mt-0.5 size-3 shrink-0" /> : <AlertTriangle className="mt-0.5 size-3 shrink-0" />}
      <span>
        <span className="font-medium">{server.name}</span> tools: {state}
      </span>
    </p>
  );
}

/**
 * A plugin and its skills. A plugin that is one skill of the same name, with no
 * servers (each built-in skill, each hub skill) is just that skill's row. A
 * workspace plugin folder always has its header, with Export, Publish and defaults
 * tucked into its ⋯ drawer. `workspace:skills` omits the whole-plugin mode switch,
 * while surfacing a reset path if legacy overrides exist.
 */
function PluginSection({
  plugin,
  skills,
  notify,
  editable = true,
}: {
  plugin: PluginInfo;
  skills: SkillInfo[];
  notify: (notice: Notice) => void;
  /** Its modes can be set (the workspace is stored on the server). */
  editable?: boolean;
}) {
  const { canSetDefaults, setPluginMode } = useSkills();
  const [moreOpen, setMoreOpen] = useState(false);
  const isWorkspaceSkills = plugin.id === "workspace:skills";
  const single =
    plugin.source !== "workspace" &&
    skills.length === 1 &&
    skills[0].name === plugin.name &&
    plugin.servers.length === 0;
  // A hub plugin's install: its skills all carry the same pin.
  const hubPin = plugin.source === "hub" ? (skills.find((s) => s.hub)?.hub ?? null) : null;
  const hasLegacyWorkspaceSkillsMode =
    isWorkspaceSkills && (plugin.userMode !== null || plugin.workspaceMode !== null);

  return (
    <section data-testid="plugin" data-plugin={plugin.id} aria-label={plugin.title} className="border-b border-[var(--border)] last:border-b-0">
      {!single && (
        <div className="px-3 pt-2 pb-1.5">
          <div className="flex items-center gap-1.5">
            <Puzzle className="size-3.5 shrink-0 text-[var(--muted-foreground)]" />
            <span className="min-w-0 truncate font-medium">{plugin.title}</span>
            <span className="shrink-0 rounded bg-[var(--secondary)] px-1.5 text-[10px] uppercase tracking-wide text-[var(--muted-foreground)]">
              {SOURCE_LABEL[plugin.source]}
            </span>
            {editable && (
              <button
                type="button"
                data-testid="plugin-more"
                aria-expanded={moreOpen}
                aria-label={`More options for ${plugin.title}`}
                title="Workspace default, export, and more"
                onClick={() => setMoreOpen((open) => !open)}
                className={cn(
                  "ml-auto shrink-0 rounded p-0.5 text-[var(--muted-foreground)] hover:bg-[var(--secondary)] hover:text-[var(--foreground)] cursor-pointer",
                  moreOpen && "bg-[var(--secondary)] text-[var(--foreground)]",
                )}
              >
                <MoreHorizontal className="size-3.5" />
              </button>
            )}
          </div>
          {plugin.description && (
            <p className="mt-0.5 line-clamp-1 text-xs text-[var(--muted-foreground)]" title={plugin.description}>
              {plugin.description}
            </p>
          )}
          {plugin.servers.map((server) => (
            <PluginServerLine key={server.name} server={server} plugin={plugin} />
          ))}
          {editable && !isWorkspaceSkills && (
            <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[var(--muted-foreground)]">
              <label className="flex items-center gap-1.5">
                Plugin for you:
                <ModeSelect
                  value={plugin.userMode}
                  inherit={plugin.workspaceMode ? `Everyone's (${MODE_LABEL[plugin.workspaceMode]})` : "Each item's own"}
                  onChange={(mode) => void setPluginMode(plugin.id, mode, "user")}
                  label={`${plugin.title} mode for you`}
                  testId="plugin-user-mode"
                />
              </label>
              {plugin.workspaceMode && plugin.userMode === null && (
                <span className="text-[11px]">Workspace default</span>
              )}
            </div>
          )}
          {hasLegacyWorkspaceSkillsMode && (
            <p
              data-testid="workspace-skills-legacy"
              className="mt-1 rounded bg-amber-500/10 px-2 py-1 text-[11px] text-amber-800 dark:text-amber-300"
            >
              Inherited group setting:{" "}
              {[
                plugin.userMode ? `your choice is ${MODE_LABEL[plugin.userMode]}` : null,
                plugin.workspaceMode ? `workspace default is ${MODE_LABEL[plugin.workspaceMode]}` : null,
              ]
                .filter(Boolean)
                .join(", ")}
              . Open ⋯ to clear.
            </p>
          )}
          {editable && moreOpen && (
            <div
              data-testid="plugin-more-panel"
              className="mt-1.5 rounded border border-[var(--border)] bg-[var(--secondary)]/40 p-2 text-xs"
            >
              {isWorkspaceSkills ? (
                <>
                  {plugin.userMode !== null && (
                    <div className="mb-1.5 flex items-center justify-between gap-2">
                      <span className="text-[var(--muted-foreground)]">
                        Legacy personal setting ({MODE_LABEL[plugin.userMode]})
                      </span>
                      <button
                        type="button"
                        data-testid="workspace-skills-clear-user"
                        onClick={() => void setPluginMode(plugin.id, null, "user")}
                        className="shrink-0 text-[var(--foreground)] underline underline-offset-2 cursor-pointer"
                      >
                        Clear
                      </button>
                    </div>
                  )}
                  {plugin.workspaceMode !== null && (
                    <div className="mb-1.5 flex items-center justify-between gap-2">
                      <span className="text-[var(--muted-foreground)]">
                        Legacy workspace default ({MODE_LABEL[plugin.workspaceMode]})
                      </span>
                      {canSetDefaults && (
                        <button
                          type="button"
                          data-testid="workspace-skills-clear-workspace"
                          onClick={() => void setPluginMode(plugin.id, null, "workspace")}
                          className="shrink-0 text-[var(--foreground)] underline underline-offset-2 cursor-pointer"
                        >
                          Clear
                        </button>
                      )}
                    </div>
                  )}
                </>
              ) : (
                canSetDefaults && (
                  <div className="mb-1.5">
                    <label className="flex items-center gap-1.5 text-[var(--muted-foreground)]">
                      For everyone:
                      <ModeSelect
                        value={plugin.workspaceMode}
                        inherit="Each item's own"
                        onChange={(mode) => void setPluginMode(plugin.id, mode, "workspace")}
                        label={`${plugin.title} mode for everyone`}
                        testId="plugin-workspace-mode"
                      />
                    </label>
                    <p className="mt-0.5 text-[11px] text-[var(--muted-foreground)]">
                      Applies to members without their own setting.
                      {(plugin.userMode !== null || plugin.chatMode !== null) &&
                        " Your personal or chat choice still takes precedence here."}
                    </p>
                  </div>
                )
              )}
              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs">
                {(skills.length > 0 || plugin.source === "workspace") && (
                  <a
                    data-testid="plugin-export"
                    href={workspaceUrl(`/api/plugins/${encodeURIComponent(plugin.id)}/export`)}
                    download={`${isWorkspaceSkills ? "workspace-skills" : plugin.name}.zip`}
                    title="Download as a .zip in Claude Code's plugin layout"
                    className="inline-flex cursor-pointer items-center gap-0.5 text-[var(--muted-foreground)] underline-offset-2 hover:text-[var(--foreground)] hover:underline"
                  >
                    <Download className="size-3" /> Export
                  </a>
                )}
                {plugin.source === "workspace" && !isWorkspaceSkills && (
                  <PluginPublish name={plugin.name} notify={notify} />
                )}
                {hubPin && <HubEntryActions name={plugin.name} pin={hubPin} notify={notify} />}
              </div>
            </div>
          )}
        </div>
      )}
      <div className={cn(!single && "ml-3 border-l border-[var(--border)]")}>
        {skills.map((skill) => (
          <SkillRow key={skill.name} skill={skill} notify={notify} />
        ))}
      </div>
    </section>
  );
}

const NO_GROUPS = new Set<string>();

function localStorageOrNull() {
  try {
    return savedState();
  } catch {
    return null;
  }
}

/** Which category groups are collapsed in the Plugins panel, remembered per user and workspace. */
function useCollapsedPluginGroups() {
  const [collapsed, setCollapsed] = useState<Set<string>>(NO_GROUPS);
  useEffect(() => {
    const storage = localStorageOrNull();
    setCollapsed(new Set(storage ? readCollapsedPluginGroups(storage) : []));
  }, []);
  const toggle = useCallback((id: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      const storage = localStorageOrNull();
      if (storage) persistCollapsedPluginGroups(storage, [...next]);
      return next;
    });
  }, []);
  return { collapsed, toggle };
}

const FILTER_PILLS: { id: PluginFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "mcp", label: "MCP" },
  { id: "skills", label: "Skills" },
  { id: "auto", label: "Auto" },
];

/** The Plugins view of the side panel. `fallback` (the skill files here) shows when skills can't be loaded, and below them with browser-only files. */
export function SkillsPanel({ fallback }: { fallback: ReactNode }) {
  const { skills, plugins, status } = useSkills();
  const ws = useWorkspace();
  const assistantName = useAssistantName();
  const atRoot = ws.node === null && !ws.experiment;
  const [browsing, setBrowsing] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [filter, setFilter] = useState<PluginFilter>("all");
  const [query, setQuery] = useState("");
  const { collapsed, toggle: toggleCategory } = useCollapsedPluginGroups();

  const allGroups = useMemo(() => pluginGroups(skills, plugins), [skills, plugins]);
  const view = useMemo(() => organizePluginPanel(allGroups, filter, query), [allGroups, filter, query]);

  const pendingBySkill = useMemo(() => {
    const map = new Map<string, { name: string; count: number; mine: boolean; canDecide: boolean; authorName: string | null }>();
    for (const p of ws.proposals) {
      if (p.node !== null) continue;
      const name = pendingSkillName(p.path);
      if (!name) continue;
      const existing = map.get(name);
      if (existing) {
        existing.count += 1;
        existing.mine = existing.mine || p.mine;
        existing.canDecide = existing.canDecide || p.canDecide;
      } else {
        map.set(name, {
          name,
          count: 1,
          mine: p.mine,
          canDecide: p.canDecide,
          authorName: p.authorName,
        });
      }
    }
    return [...map.values()].sort((a, b) => a.name.localeCompare(b.name));
  }, [ws.proposals]);

  if (status === "loading") {
    return <p className="px-3 py-2 text-[var(--muted-foreground)]">Loading plugins…</p>;
  }
  if (status === "unavailable") {
    // No skills served here (files kept in the browser), but the "+" menu's servers still work.
    const withServers = plugins.filter((p) => p.servers.some((s) => s.configured));
    return (
      <>
        {withServers.length > 0 && (
          <div data-testid="skills-panel" className="flex flex-col">
            {withServers.map((plugin) => (
              <PluginSection key={plugin.id} plugin={plugin} skills={[]} notify={setNotice} editable={false} />
            ))}
          </div>
        )}
        {fallback}
      </>
    );
  }

  const noticeLine = notice && (
    <p
      role="status"
      data-testid="skill-notice"
      className={cn(
        "mx-3 mb-2 rounded px-2 py-1.5 text-xs",
        notice.kind === "error" ? "bg-red-50 text-red-700 dark:bg-red-950 dark:text-red-300" : "bg-[var(--secondary)]",
      )}
    >
      {notice.text}
    </p>
  );

  if (browsing) {
    return (
      <div data-testid="skills-panel" className="flex flex-col">
        {noticeLine}
        <HubBrowser onClose={() => setBrowsing(false)} notify={setNotice} />
      </div>
    );
  }

  const hasResults = view.flatSkills !== null ? view.flatSkills.length > 0 : view.sections.length > 0;
  const editable = ws.storageMode === "server";

  return (
    <div data-testid="skills-panel" className="flex flex-col">
      <SkillsToolbar onBrowse={() => { setNotice(null); setBrowsing(true); }} notify={setNotice} />
      {noticeLine}
      {view.showSearch && (
        <div className="px-3 pb-2">
          <label className="flex items-center gap-1.5 rounded border border-[var(--border)] bg-[var(--background)] px-2 py-1 text-xs">
            <Search className="size-3.5 shrink-0 text-[var(--muted-foreground)]" />
            <input
              type="text"
              data-testid="plugins-search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search plugins, skills, or MCP…"
              aria-label="Search plugins, skills, or MCP"
              className="min-w-0 flex-1 bg-transparent outline-none"
            />
            {query && (
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => setQuery("")}
                className="text-[var(--muted-foreground)] hover:text-[var(--foreground)] cursor-pointer"
              >
                <X className="size-3" />
              </button>
            )}
          </label>
        </div>
      )}
      {allGroups.length > 0 && (
        <div
          role="group"
          aria-label="Filter plugins and skills"
          className="flex flex-wrap items-center gap-1 px-3 pb-2 text-xs"
        >
          {FILTER_PILLS.map(({ id, label }) => {
            const active = filter === id;
            const count = view.counts[id];
            return (
              <button
                key={id}
                type="button"
                data-testid={`plugins-filter-${id}`}
                aria-pressed={active}
                onClick={() => setFilter(id)}
                className={cn(
                  "rounded-full border px-2 py-0.5 text-[11px] transition-colors cursor-pointer",
                  active
                    ? "border-[var(--primary)] bg-[var(--primary)] text-[var(--primary-foreground)] font-medium"
                    : "border-[var(--border)] text-[var(--muted-foreground)] hover:text-[var(--foreground)]",
                )}
              >
                {label} <span className="opacity-75">({count})</span>
              </button>
            );
          })}
        </div>
      )}
      {ws.storageMode === "server" && !atRoot && (
        <p className="mx-3 mb-2 rounded bg-[var(--secondary)] px-2 py-1.5 text-xs text-[var(--muted-foreground)]">
          {assistantName} uses the skills at the workspace root, listed here.
        </p>
      )}
      {pendingBySkill.length > 0 && (
        <div
          data-testid="skills-pending-section"
          className="mx-3 mb-2 rounded-md border border-amber-500/30 bg-amber-500/5 p-2 text-xs"
        >
          <p className="mb-1.5 font-medium text-amber-800 dark:text-amber-300">
            Drafts &amp; pending review ({pendingBySkill.length})
          </p>
          <div className="flex flex-col gap-1">
            {pendingBySkill.map((item) => (
              <button
                key={item.name}
                type="button"
                data-testid="skill-pending-row"
                data-skill={item.name}
                onClick={() => ws.open(skillTab(item.name))}
                className="flex items-center justify-between gap-2 rounded px-1.5 py-1 text-left hover:bg-amber-500/10 cursor-pointer"
              >
                <span className="min-w-0 truncate font-medium">/{item.name}</span>
                <span className="shrink-0 text-[10px] text-[var(--muted-foreground)]">
                  {item.mine ? "Your draft" : item.authorName ?? "Proposal"} · {item.count}{" "}
                  {item.count === 1 ? "file" : "files"}
                </span>
              </button>
            ))}
          </div>
        </div>
      )}
      {allGroups.length === 0 ? (
        <p className="px-3 py-2 text-[var(--muted-foreground)]">
          No skills yet. Skills are SKILL.md files that teach {assistantName} a workflow.
        </p>
      ) : !hasResults ? (
        <p data-testid="plugins-empty-filter" className="px-3 py-4 text-center text-xs text-[var(--muted-foreground)]">
          No matching plugins or skills.
        </p>
      ) : view.flatSkills !== null ? (
        <div>
          {view.flatSkills.map(({ skill }) => (
            <SkillRow key={skill.name} skill={skill} notify={setNotice} showPluginBadge />
          ))}
        </div>
      ) : (
        view.sections.map((section) => {
          const isCollapsed = view.collapsible && collapsed.has(section.id);
          const showHeader = view.collapsible || view.sections.length > 1;
          return (
            <div key={section.id} data-testid="plugin-category" data-category={section.id}>
              {showHeader &&
                (view.collapsible ? (
                  <button
                    type="button"
                    data-testid="plugin-category-toggle"
                    aria-expanded={!isCollapsed}
                    onClick={() => toggleCategory(section.id)}
                    className="flex w-full items-center justify-between gap-2 border-y border-[var(--border)] bg-[var(--secondary)]/60 px-3 py-1.5 text-left text-[11px] font-semibold uppercase tracking-wide text-[var(--muted-foreground)] hover:bg-[var(--secondary)] cursor-pointer"
                  >
                    <span className="flex min-w-0 items-center gap-1">
                      {isCollapsed ? (
                        <ChevronRight className="size-3.5 shrink-0" />
                      ) : (
                        <ChevronDown className="size-3.5 shrink-0" />
                      )}
                      <span className="truncate">{section.label}</span>
                    </span>
                    <span className="shrink-0 font-normal">{section.itemCount}</span>
                  </button>
                ) : (
                  <div className="flex items-center justify-between border-y border-[var(--border)] bg-[var(--secondary)]/40 px-3 py-1 text-[11px] font-semibold uppercase tracking-wide text-[var(--muted-foreground)]">
                    <span>{section.label}</span>
                    <span className="font-normal">{section.itemCount}</span>
                  </div>
                ))}
              {!isCollapsed &&
                section.groups.map(({ plugin, skills: own }) => (
                  <PluginSection
                    key={plugin.id}
                    plugin={plugin}
                    skills={own}
                    notify={setNotice}
                    editable={editable}
                  />
                ))}
            </div>
          );
        })
      )}
      {ws.storageMode === "local" && (
        <>
          <p className="mx-3 mt-3 mb-1 rounded bg-[var(--secondary)] px-2 py-1.5 text-xs text-[var(--muted-foreground)]">
            Skill files in this browser. {assistantName} can use them once the workspace is stored on the server.
          </p>
          {fallback}
        </>
      )}
    </div>
  );
}

// Chat input: the "/" menu and the status bar.

interface SlashMenu {
  /** Handles a key while the menu is open; true when it used it. */
  onKey: (e: KeyboardEvent<HTMLTextAreaElement>) => boolean;
}

const SlashContext = createContext<SlashMenu | null>(null);

/** CopilotKit's text area, with the "/" menu's keys taken first. */
const SkillTextArea = forwardRef<HTMLTextAreaElement, CopilotChatInput.TextAreaProps>(
  function SkillTextArea({ onKeyDown, className, ...props }, ref) {
    const slash = useContext(SlashContext);
    return (
      <CopilotChatInput.TextArea
        ref={ref}
        {...props}
        // `!` wins over CopilotKit's own classes on the same element.
        className={cn(className, "min-h-9! bg-surface-raised! px-1.25! py-2! text-sm! leading-normal! shadow-none!")}
        onKeyDown={(e) => {
          if (slash?.onKey(e)) return;
          onKeyDown?.(e);
        }}
      />
    );
  },
);

type ChatInputProps = Parameters<typeof CopilotChatInput>[0];

// CopilotKit's input renders its own pill and grid. These reach into that DOM
// to make it one surface with the context row: the "+" button and the send
// controls share the row under the text area. They go once the composer
// renders its own layout through the slots. `!` wins over CopilotKit's classes.
const copilotInputLayout = [
  "[&>[data-copilotkit]>div:first-child]:px-0!",
  "[&_[data-testid=copilot-chat-input]]:rounded-none! [&_[data-testid=copilot-chat-input]]:bg-surface-raised! [&_[data-testid=copilot-chat-input]]:shadow-none!",
  "[&_[data-testid=copilot-chat-input]>[data-layout]]:grid-cols-[auto_minmax(0,1fr)]! [&_[data-testid=copilot-chat-input]>[data-layout]]:grid-rows-[auto_auto]!",
  "[&_[data-testid=copilot-chat-input]>[data-layout]]:gap-x-1.5! [&_[data-testid=copilot-chat-input]>[data-layout]]:gap-y-1!",
  "[&_[data-testid=copilot-chat-input]>[data-layout]]:px-1.75! [&_[data-testid=copilot-chat-input]>[data-layout]]:pt-0.5! [&_[data-testid=copilot-chat-input]>[data-layout]]:pb-1.5!",
  "[&_[data-layout]>[data-layout]>:nth-child(1)]:[grid-area:2/1]!",
  "[&_[data-layout]>[data-layout]>:nth-child(2)]:[grid-area:1/1/2/-1]! [&_[data-layout]>[data-layout]>:nth-child(2)]:min-h-0!",
  "[&_[data-layout]>[data-layout]>:nth-child(3)]:[grid-area:2/2]! [&_[data-layout]>[data-layout]>:nth-child(3)]:min-w-0!",
].join(" ");

/** The composer keeps CopilotKit's submission and attachment handlers and adds the workspace actions. */
export function SkillChatInput(props: ChatInputProps) {
  const { skills, plugins, status, turn } = useSkills();
  const { chat, editor } = useWorkbench();
  const value = props.value ?? "";
  const [picker, setPicker] = useState(false);
  const [settings, setSettings] = useState(false);
  // The menu shows while the first word is still a /command being typed.
  const query = picker ? "" : /^\/([a-z0-9-]*)$/i.exec(value)?.[1]?.toLowerCase() ?? null;
  const matches = useMemo(() => {
    if (query === null) return [];
    const usable = skills.filter((s) => s.mode !== "off" && s.userInvocable && s.name.includes(query));
    return [...usable.filter((s) => s.name.startsWith(query)), ...usable.filter((s) => !s.name.startsWith(query))];
  }, [skills, query]);
  const [highlight, setHighlight] = useState(0);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const open = matches.length > 0 && (picker || dismissed !== value);
  const active = Math.min(highlight, matches.length - 1);

  useEffect(() => setHighlight(0), [query]);

  const pick = (skill: SkillInfo) => {
    props.onChange?.(`/${skill.name} ${picker ? value.trimStart() : ""}`);
    setPicker(false);
    chat.focus();
  };

  // The "+" menu's tool servers (tool-menu.tsx), and buttons that fill this box.
  const tools = useToolMenu();
  const { registerComposer } = tools;
  const onChange = props.onChange;
  useEffect(() => {
    registerComposer(onChange ? (text) => {
      setPicker(false);
      setSettings(false);
      onChange(text);
    } : null);
    return () => registerComposer(null);
  }, [registerComposer, onChange]);
  const toolsMenu = useMemo(() => [
    ...toolsMenuItems(tools),
    ...(status === "ready" && skills.length ? [
      ...(skills.some((skill) => skill.mode !== "off" && skill.userInvocable) ? [{
        label: "Use a skill",
        action: () => { setSettings(false); setPicker(true); chat.focus(); },
      }] : []),
      {
        label: "Save workflow as a skill",
        action: () => {
          setPicker(false);
          setSettings(false);
          editor.open(NEW_SKILL_TAB);
          tools.fillComposer("/write-skill 請根據我們目前的對話流程，整理成一份可重複執行的製程 SOP Skill。");
          chat.focus();
        },
      },
      { label: "Skills in this chat", action: () => { setPicker(false); setSettings((open) => !open); } },
    ] : []),
  ], [chat, editor, skills, status, tools]);

  const slash: SlashMenu = {
    onKey: (e) => {
      if (!open || e.nativeEvent.isComposing || e.keyCode === 229) return false;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const step = e.key === "ArrowDown" ? 1 : -1;
        setHighlight((active + step + matches.length) % matches.length);
        return true;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        pick(matches[active]);
        return true;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setPicker(false);
        setDismissed(value);
        return true;
      }
      return false;
    },
  };

  return (
    <SlashContext.Provider value={slash}>
      {!props.isRunning && props.onSubmitMessage && <ChatSuggestions />}
      <div className={cn("pointer-events-auto relative mx-3 mb-2.5 rounded-[.875rem] border border-[var(--border)] bg-surface-raised", copilotInputLayout)}>
        {open && (
          <div className="pointer-events-none absolute inset-x-0 bottom-full z-30 mx-auto max-w-3xl px-4 @3xl:px-0">
            <div
              role="listbox"
              aria-label="Skills"
              data-testid="skill-menu"
              className="pointer-events-auto mb-2 max-h-64 overflow-y-auto rounded-lg border border-[var(--border)] bg-[var(--card)] py-1 shadow-lg"
            >
              {matches.map((skill, i) => (
                <button
                  key={skill.name}
                  type="button"
                  role="option"
                  aria-selected={i === active}
                  onMouseEnter={() => setHighlight(i)}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => pick(skill)}
                  className={cn(
                    "flex w-full items-baseline gap-2 px-3 py-1.5 text-left text-sm cursor-pointer",
                    i === active && "bg-[var(--secondary)]",
                  )}
                >
                  <span className="shrink-0 font-medium">/{skill.name}</span>
                  {skill.argumentHint && (
                    <span className="shrink-0 text-xs text-[var(--muted-foreground)]">{skill.argumentHint}</span>
                  )}
                  <span className="min-w-0 truncate text-xs text-[var(--muted-foreground)]">{skill.description}</span>
                  <PluginTag skill={skill} plugins={plugins} />
                </button>
              ))}
            </div>
          </div>
        )}
        <div className="flex flex-wrap items-center gap-1 px-2 pt-1.75"><ChatDraftContext /><ToolChipRow /></div>
        <CopilotChatInput
          {...props}
          // CopilotKit opens its own "/" menu (attach file, tools) when it has items; ours replaces it.
          onAddFile={value.startsWith("/") ? undefined : props.onAddFile}
          toolsMenu={value.startsWith("/") ? undefined : toolsMenu}
          textArea={SkillTextArea}
          sendButton={ChatSendButton}
          onChange={(text) => {
            setPicker(false);
            props.onChange?.(text);
          }}
          disclaimer={() => null}
        />
        {status === "ready" && <SkillStatusBar skills={skills} turn={turn} open={settings} setOpen={setSettings} />}
      </div>
    </SlashContext.Provider>
  );
}

/** In the "/" menu: the plugin a skill comes in, when it isn't named after the skill. */
function PluginTag({ skill, plugins }: { skill: SkillInfo; plugins: PluginInfo[] }) {
  const plugin = plugins.find((p) => p.id === skill.plugin);
  if (!plugin || plugin.source === "workspace" || plugin.name === skill.name) return null;
  return (
    <span
      data-testid="skill-menu-plugin"
      className="ml-auto flex shrink-0 items-center gap-1 self-center text-[10px] uppercase tracking-wide text-[var(--muted-foreground)]"
    >
      <Puzzle className="size-3" />
      {plugin.title}
    </span>
  );
}

/** What a skill gets in this chat without its own choice here: its plugin's choice for the chat, else yours. */
function chatInherit(skill: SkillInfo, plugin: PluginModes | undefined): string {
  if (plugin?.chatMode) return `Plugin in this chat (${MODE_LABEL[resolveMode(skill, ["chat"], plugin)]})`;
  return `Yours (${MODE_LABEL[resolveMode(skill, ["user", "workspace"], plugin)]})`;
}

/** One line under the input: the skills that are on, then what this turn used; and this chat's own choices. */
function SkillStatusBar({ skills, turn, open, setOpen }: { skills: SkillInfo[]; turn: Turn; open: boolean; setOpen: (open: boolean) => void }) {
  const { setMode, plugins } = useSkills();
  const { editor } = useWorkbench();
  const assistantName = useAssistantName();
  const auto = skills.filter((s) => s.mode === "auto").length;
  const manual = skills.filter((s) => s.mode === "manual").length;
  const changed = skills.filter((s) => s.chatMode !== null).length;
  return (
    <div className="relative mx-auto max-w-3xl">
      {open && (
        <div
          data-testid="chat-skills"
          className="absolute inset-x-4 bottom-[calc(100%+4rem)] z-30 mb-1 max-h-72 overflow-y-auto rounded-lg border border-[var(--border)] bg-[var(--card)] p-2 text-xs shadow-lg @3xl:inset-x-0"
        >
          <p className="px-1 pb-1.5 text-[var(--muted-foreground)]">
            Skills in this chat only. &ldquo;Yours&rdquo; follows your choice in the Plugins panel.
          </p>
          {skills.map((skill) => (
            <div key={skill.name} data-skill={skill.name} className="flex items-center gap-2 px-1 py-1">
              <span className="min-w-0 flex-1 truncate font-medium">{skill.name}</span>
              <ModeSelect
                skill={skill}
                value={skill.chatMode}
                inherit={chatInherit(skill, plugins.find((p) => p.id === skill.plugin))}
                onChange={(mode) => void setMode(skill.name, mode, "chat")}
                label={`${skill.name} mode in this chat`}
                testId="skill-chat-mode"
              />
            </div>
          ))}
        </div>
      )}
      <div
        data-testid="skill-status"
        className="pointer-events-auto flex flex-wrap items-center gap-1.5 border-t border-[var(--border)] px-2 pt-0.75 pb-1.25 text-xs text-[var(--muted-foreground)]"
      >
        <Sparkles className="size-3 shrink-0 text-amber-500" />
        {turn.used.length > 0 ? (
          <>
            <span>{turn.running ? "Using" : "Used"}:</span>
            {turn.used.map((use) => (
              <button
                key={use.skill}
                type="button"
                data-testid="skill-used"
                title={use.trigger === "slash" ? "You ran it with / · click to inspect" : `${assistantName} chose it · click to inspect`}
                onClick={() => editor.open(skillTab(use.skill))}
                className="rounded-full bg-[var(--accent)] px-2 py-0.5 text-[var(--accent-foreground)] hover:opacity-85 cursor-pointer"
              >
                {use.trigger === "slash" ? "/" : ""}
                {use.skill}
                {use.trigger === "model" && <span className="opacity-70"> · auto</span>}
              </button>
            ))}
          </>
        ) : (
          <span title={`Auto: ${assistantName} may use them. Manual: only with /name.`}>
            {turn.running ? "No skills used yet" : `${auto} auto · ${manual} manual skills`}
            {" · type / to run one"}
          </span>
        )}
        <button
          type="button"
          data-testid="chat-skills-toggle"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="ml-auto rounded px-1.5 py-0.5 hover:bg-[var(--secondary)] hover:text-[var(--foreground)] cursor-pointer"
        >
          This chat{changed > 0 ? ` · ${changed} changed` : ""}
        </button>
      </div>
    </div>
  );
}

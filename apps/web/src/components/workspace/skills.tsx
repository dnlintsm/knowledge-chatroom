"use client";

import { useTranslations } from "next-intl";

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
  AlertTriangle, ChevronDown, Download, Puzzle, Server, Sparkles, SquareTerminal,
} from "lucide-react";
import { CopilotChatInput, useAgent, useCopilotChatConfiguration } from "@copilotkit/react-core/v2";
import { cn } from "@/lib/utils";
import { useAssistantName } from "./assistant-name";
import { ChatAddMenuButton, ChatAddMenuProvider } from "./chat-add-menu";
import { shouldDismissSlashMenu } from "./chat-add-menu-model";
import { ChatDraftContext, ChatSendButton, ChatSuggestions } from "./chat-composer";
import {
  chosenLevels,
  filterPluginItems,
  isItemEnabled,
  itemSummaryMode,
  pendingPlugins,
  pendingSkills,
  planItemToggle,
  PLUGIN_FILTERS,
  pluginListItems,
  resolveMode,
  serverMode,
  serverProblem,
  SCOPE_FIELD,
  WORKSPACE_SKILLS,
  type ModeScope,
  type PluginFilter,
  type PluginListItem,
  type PluginModes,
} from "./plugin-groups";
import { proposalsAuthor } from "./fallback-labels";
import type { UnavailableServer } from "./server-notices";
import { SkillsToolbar, TrustBadges, type Notice } from "./skill-hub";
import { useWorkspace } from "./store";
import { useSkillStudio } from "./studio-context";
import { ToolChipRow, useToolMenu } from "./tool-menu";
import { apiFetch } from "./server-files";
import { PLUGIN_HUB_TAB, pluginStudioTab, pluginTab, REVIEW_TAB, skillTab } from "./types";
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
 * - each skill row in the Plugins panel opens per-chat choices behind "⋯", and
 *   skills used in a turn render beneath the answer (the agent sends a
 *   "skill_used" event for each).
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
  /** MCP servers it couldn't use (server-notices.tsx). */
  unavailable: UnavailableServer[];
}

const NOTHING_YET = { used: [], unavailable: [] };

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

  // Which skills the current turn used, and which servers it couldn't, from the agent's events.
  const { agent } = useAgent();
  const [turn, setTurn] = useState<Turn>({ running: false, ...NOTHING_YET });
  useEffect(() => setTurn({ running: false, ...NOTHING_YET }), [threadId]);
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
      onRunStartedEvent: () => setTurn({ running: true, ...NOTHING_YET }),
      onCustomEvent: ({ event }) => {
        if (event.name === "server_unavailable") {
          const server = event.value as UnavailableServer;
          setTurn((t) => ({ ...t, unavailable: [...t.unavailable, server] }));
        }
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
  const t = useTranslations("plugins");
  const { scripts } = useSkills();
  return scripts ? (
    <span
      data-testid="skill-scripts"
      data-runs="true"
      title={t("sandbox")}
      className="shrink-0 text-[var(--muted-foreground)]"
    >
      <SquareTerminal className="size-3.5" />
    </span>
  ) : (
    <span
      data-testid="skill-scripts"
      data-runs="false"
      title={t("noScripts")}
      className="shrink-0 text-amber-600"
    >
      <AlertTriangle className="size-3.5" />
    </span>
  );
}

const MODES: SkillMode[] = ["auto", "manual", "off"];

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
  shown,
}: {
  /** The skill whose SKILL.md limits the modes; none for a plugin. */
  skill?: SkillInfo;
  value: SkillMode | null;
  /** What applies with no choice here, e.g. "Default (Auto)". */
  inherit: string;
  onChange: (mode: SkillMode | null) => void;
  label: string;
  testId: string;
  /** Shows only this while closed, so a narrow row keeps room for its name; the options keep their full text. */
  shown?: string;
}) {
  const t = useTranslations("plugins");
  const select = (
    <select
      aria-label={label}
      data-testid={testId}
      value={value ?? ""}
      onChange={(e) => onChange((e.target.value || null) as SkillMode | null)}
      className={
        shown === undefined
          ? "rounded border border-[var(--border)] bg-[var(--background)] px-1 py-0.5 text-xs"
          : "absolute inset-0 size-full cursor-pointer opacity-0"
      }
    >
      <option value="">{inherit}</option>
      {MODES.map((mode) => (
        <option key={mode} value={mode} disabled={skill ? !allows(skill, mode) : false}>
          {t(mode)}
        </option>
      ))}
    </select>
  );
  if (shown === undefined) return select;
  return (
    <span className="relative inline-flex h-7 items-center gap-0.5 rounded border border-[var(--border)] bg-[var(--background)] pr-1 pl-1.5 text-xs focus-within:ring-2 focus-within:ring-[var(--ring)] hover:bg-[var(--secondary)]">
      <span aria-hidden="true" className={value === null ? "text-[var(--muted-foreground)]" : "font-medium"}>{shown}</span>
      <ChevronDown aria-hidden="true" className="size-3 text-[var(--muted-foreground)]" />
      {select}
    </span>
  );
}

const quiet = "text-[var(--muted-foreground)]";

/**
 * A plugin's MCP server: whether this deployment has it, and how it shows in the
 * chat's "+" menu, as you have it; `brief`, only its state.
 */
export function PluginServerLine({ server, plugin, brief = false }: { server: PluginInfo["servers"][number]; plugin: PluginModes; brief?: boolean }) {
  const t = useTranslations("plugins");
  const assistantName = useAssistantName();
  const mode = serverMode(server, plugin, ["user", "workspace"]);
  const chip = server.chip ?? server.label;
  const problem = serverProblem(server);
  let state: string;
  if (brief) state = problem ? t(`${problem}Brief`) : t(mode ?? "auto");
  else if (problem === "declared") state = t("declared", { url: server.url ?? "—" });
  else if (problem === "awaiting") state = t("awaiting", { url: server.url ?? "—", assistantName });
  else if (problem) state = t("unconfigured");
  else if (mode === "off") state = t("serverOff", { assistantName });
  else if (!chip && mode === "manual") state = t("approved", { url: server.url ?? "—", assistantName });
  else if (!chip) state = t("allChats", { assistantName });
  else if (mode === "manual") state = t("menuManual", { chip });
  else state = t("menuAuto", { chip, assistantName });
  return (
    <p
      data-testid="plugin-server"
      data-server={server.name}
      data-configured={server.configured}
      data-approval={server.approval ?? undefined}
      data-mode={mode ?? undefined}
      className={cn("mt-1 flex items-start gap-1.5 text-xs", problem ? "text-amber-700 dark:text-amber-400" : quiet)}
    >
      {problem ? <AlertTriangle className="mt-0.5 size-3 shrink-0" /> : <Server className="mt-0.5 size-3 shrink-0" />}
      <span className="min-w-0">
        <span className="font-medium">{server.name}</span> {brief ? `· ${state}` : t("tools", { state })}
      </span>
    </p>
  );
}

/**
 * A mode set earlier for all of the workspace's skills at once. There is no
 * switch for that any more, but one that was set still applies to every skill
 * without its own, so it shows where it is, with a way to clear it.
 */
export function GroupSetting({ plugin, scopes = ["chat", "user", "workspace"], clear }: { plugin: PluginInfo; scopes?: ModeScope[]; clear: boolean }) {
  const t = useTranslations("plugins");
  const { canSetDefaults, setPluginMode } = useSkills();
  return chosenLevels(plugin).filter(({ scope }) => scopes.includes(scope)).map(({ scope, mode }) => (
    <p key={scope} data-testid="group-setting" data-scope={scope} className="flex flex-wrap items-center gap-x-1.5 text-xs text-amber-700 dark:text-amber-400">
      <span>{t(`group_${scope}`, { mode: t(mode) })}</span>
      {clear && (scope !== "workspace" || canSetDefaults ? (
        <button
          type="button"
          data-testid="group-setting-clear"
          onClick={() => void setPluginMode(plugin.id, null, scope)}
          className="min-h-7 cursor-pointer font-medium underline underline-offset-2"
        >
          {t("clearGroup")}
        </button>
      ) : (
        <span>{t("askEditor")}</span>
      ))}
    </p>
  ));
}

/** Compact 2-state sidebar card for one plugin (or standalone workspace skill). Clicking opens its center-pane Inspector. */
function PluginSidebarCard({
  item,
  editable,
  selected,
  onSelect,
}: {
  item: PluginListItem;
  editable: boolean;
  selected: boolean;
  onSelect: () => void;
}) {
  const t = useTranslations("plugins");
  const { setMode, setPluginMode } = useSkills();
  const [busy, setBusy] = useState(false);

  const enabled = isItemEnabled(item);
  const summaryMode = itemSummaryMode(item, ["user", "workspace"]);
  const chatSummaryMode = itemSummaryMode(item, ["chat", "user", "workspace"]);
  const problem = item.servers.map(serverProblem).find((p) => p !== null) ?? null;
  const update = item.hubPin && item.hubPin.latest > item.hubPin.version ? item.hubPin.latest : null;
  const needsScripts = item.skills.some((s) => s.needsExecution);
  const singleSkill = item.skills.length === 1 ? item.skills[0] : null;
  const resetsSkillOverrides =
    enabled &&
    item.kind === "plugin" &&
    item.skills.some((s) => s.userMode !== null && s.userMode !== "off");

  const toggle = async () => {
    if (!editable || busy) return;
    setBusy(true);
    try {
      const plan = planItemToggle(item, !enabled);
      for (const s of plan.skillModes) {
        await setMode(s.name, s.mode, "user");
      }
      if (plan.pluginMode) {
        await setPluginMode(plan.pluginMode.id, plan.pluginMode.mode, "user");
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      data-testid="plugin"
      data-plugin={item.plugin.id}
      data-skill={singleSkill ? singleSkill.name : undefined}
      className={cn(
        "mx-2.5 mb-1.5 rounded-lg border px-2.5 py-2 transition-colors",
        selected
          ? "border-[var(--ring)] bg-brand-tint/45"
          : "border-[var(--border)] bg-[var(--card)] hover:bg-[var(--secondary)]/45",
      )}
    >
      <div className="flex items-start gap-1.5">
        <button
          type="button"
          aria-label={item.title}
          aria-current={selected ? "page" : undefined}
          onClick={onSelect}
          className="min-w-0 flex-1 text-left cursor-pointer focus-visible:outline-none focus-visible:underline"
        >
          <span className="flex items-center gap-1.5">
            {item.kind === "workspace-skill" ? (
              <Sparkles aria-hidden="true" className="size-3.5 shrink-0 text-amber-500" />
            ) : (
              <Puzzle aria-hidden="true" className="size-3.5 shrink-0 text-[var(--muted-foreground)]" />
            )}
            <span className="min-w-0 truncate text-body font-medium">{item.title}</span>
            {update && (
              <span
                data-testid="skill-note"
                title={t("updateReady", { version: update })}
                className="size-2 shrink-0 rounded-full bg-brand"
              />
            )}
            {item.hubPin && <TrustBadges {...item.hubPin} verified={false} />}
          </span>
          {item.description && (
            <span className="mt-1 block truncate text-caption text-[var(--muted-foreground)]">
              {item.description}
            </span>
          )}
        </button>

        {editable && (
          <button
            type="button"
            role="switch"
            aria-checked={enabled}
            aria-label={t("togglePlugin", { name: item.title })}
            title={resetsSkillOverrides ? t("toggleResetsOverrides") : undefined}
            data-testid="plugin-toggle"
            disabled={busy}
            onClick={(e) => {
              e.stopPropagation();
              void toggle();
            }}
            className={cn(
              "mt-0.5 inline-flex h-5 w-9 shrink-0 items-center rounded-full p-0.5 transition-colors cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring)]",
              enabled
                ? "justify-end bg-brand"
                : "justify-start border border-[var(--border)] bg-[var(--secondary)]",
            )}
          >
            <span
              aria-hidden="true"
              className={cn(
                "size-3.5 rounded-full transition-colors",
                enabled ? "bg-brand-foreground" : "bg-[var(--muted-foreground)]",
              )}
            />
          </button>
        )}
      </div>

      <div className="mt-1.5 flex flex-wrap items-center gap-1 text-caption">
        {item.skills.length > 0 && (
          <span className="inline-flex items-center gap-1 rounded bg-[var(--secondary)] px-1.5 py-0.25 text-[var(--muted-foreground)]">
            {t("skillBadge", { count: item.skills.length })}
          </span>
        )}
        {item.servers.length > 0 && (
          <span
            data-testid="plugin-mcp"
            title={problem ? t(`${problem}Brief`) : undefined}
            className={cn(
              "inline-flex items-center gap-0.5 rounded px-1.5 py-0.25 font-medium",
              problem
                ? "bg-amber-500/15 text-amber-700 dark:text-amber-400"
                : "bg-brand-tint text-brand-text",
            )}
          >
            {problem && <AlertTriangle aria-hidden="true" className="size-2.5" />}
            {problem ? t(`${problem}Brief`) : t("MCP")}
          </span>
        )}
        {needsScripts && <ScriptsBadge />}
        {chatSummaryMode !== summaryMode ? (
          <span data-testid="skill-note" className="font-medium text-brand-text">
            {t("chat", { mode: t(chatSummaryMode) })}
          </span>
        ) : enabled && summaryMode === "manual" ? (
          <span className="text-[var(--muted-foreground)]">{t("manual")}</span>
        ) : null}
        <span className="ml-auto text-[var(--muted-foreground)]">{t(item.source)}</span>
      </div>
    </div>
  );
}

/** The Plugins view of the side panel. `fallback` (the skill files here) shows when skills can't be loaded, and below them with browser-only files. */
export function SkillsPanel({ fallback }: { fallback: ReactNode }) {
  const t = useTranslations("plugins");
  const { skills, plugins, status } = useSkills();
  const ws = useWorkspace();
  const { editor } = useWorkbench();
  const assistantName = useAssistantName();
  const atRoot = ws.node === null && !ws.experiment;
  const [notice, setNotice] = useState<Notice | null>(null);

  const [filter, setFilter] = useState<PluginFilter>("All");
  const [query, setQuery] = useState("");

  const pendingStandaloneSkills = useMemo(
    () => pendingSkills(ws.proposals).filter((item) => item.inStudio),
    [ws.proposals],
  );
  const pendingPluginDrafts = useMemo(
    () => pendingPlugins(ws.proposals, skills),
    [ws.proposals, skills],
  );
  const pendingCount = pendingStandaloneSkills.length + pendingPluginDrafts.length;
  const reviewSkill = async ({ inStudio, name }: (typeof pendingStandaloneSkills)[number]) => {
    if (inStudio) editor.open(skillTab(name));
    else if (atRoot || (await ws.enterNode(null))) editor.open(REVIEW_TAB);
  };

  if (status === "loading") {
    return <p className="px-3 py-2 text-[var(--muted-foreground)]">{t("loading")}</p>;
  }
  if (status === "unavailable") {
    // No skills served here (files kept in the browser), but the "+" menu's servers still work.
    const withServers = plugins
      .filter((p) => p.servers.some((s) => s.configured))
      .map(
        (p): PluginListItem => ({
          id: p.id,
          kind: "plugin",
          name: p.name,
          title: p.title,
          description: p.description,
          source: p.source,
          plugin: p,
          skills: [],
          servers: p.servers,
          hubPin: null,
        }),
      );
    return (
      <>
        {withServers.length > 0 && (
          <div data-testid="skills-panel" className="flex flex-col pt-1">
            {withServers.map((item) => (
              <PluginSidebarCard
                key={item.id}
                item={item}
                editable={false}
                selected={ws.active === pluginTab(item.id)}
                onSelect={() => editor.open(pluginTab(item.id))}
              />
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
      {typeof notice.text === "function" ? notice.text(t) : notice.text}
    </p>
  );

  const items = pluginListItems(skills, plugins);
  const workspaceFolder = plugins.find((p) => p.id === WORKSPACE_SKILLS) ?? null;
  const hasWorkspaceSkills = items.some((i) => i.kind === "workspace-skill");
  const hasLegacyGroupSetting = workspaceFolder ? chosenLevels(workspaceFolder).length > 0 : false;
  const searchable = items.reduce((n, i) => n + i.skills.length + i.servers.length, 0) >= 6;
  const search = searchable ? query.trim() : "";
  const results = filterPluginItems(items, filter, search);
  // Mode controls are active whenever skills are served (both server storage and mock agent).
  const editable = true;

  return (
    <div data-testid="skills-panel" className="flex flex-col">
      <SkillsToolbar onBrowse={() => { setNotice(null); editor.open(PLUGIN_HUB_TAB); }} notify={setNotice} />
      {noticeLine}
      <p className="px-3 pb-2 text-xs text-[var(--muted-foreground)]">
        {t("sidebarHint")}
      </p>
      {ws.storageMode === "server" && !atRoot && (
        <p className="mx-3 mb-2 rounded bg-[var(--secondary)] px-2 py-1.5 text-xs text-[var(--muted-foreground)]">
          {t("root", { assistantName })}
        </p>
      )}
      {hasLegacyGroupSetting && workspaceFolder && (
        <div
          data-testid="workspace-group-banner"
          className="mx-2.5 mb-2 space-y-1 rounded-md border border-amber-500/30 bg-amber-500/5 px-2.5 py-2 text-xs"
        >
          <GroupSetting plugin={workspaceFolder} clear={editable} />
        </div>
      )}
      {pendingCount > 0 && (
        <div
          data-testid="skills-pending-section"
          className="mx-2.5 mb-2 rounded-md border border-amber-500/30 bg-amber-500/5 p-2 text-xs"
        >
          <p className="mb-1.5 font-medium text-amber-800 dark:text-amber-300">
            {t("pending", { count: pendingCount })}
          </p>
          <div className="flex flex-col gap-1">
            {pendingPluginDrafts.map((item) => (
              <button
                key={item.folder}
                type="button"
                title={item.folder}
                data-testid="plugin-pending-row"
                data-plugin={item.pluginId}
                onClick={() => editor.open(pluginStudioTab(item.pluginId))}
                className="flex items-center justify-between gap-2 rounded px-1.5 py-1 text-left hover:bg-amber-500/10 cursor-pointer"
              >
                <span className="flex min-w-0 items-center gap-1 truncate font-medium">
                  <Puzzle className="size-3 shrink-0" />
                  <span className="truncate">{item.name}</span>
                </span>
                <span className="shrink-0 text-[10px] text-[var(--muted-foreground)]">
                  {t("pendingFiles", {
                    author: proposalsAuthor(t, item.author),
                    count: item.count,
                  })}
                </span>
              </button>
            ))}
            {pendingStandaloneSkills.map((item) => (
              <button
                key={item.folder}
                type="button"
                title={item.folder}
                data-testid="skill-pending-row"
                data-skill={item.name}
                onClick={() => void reviewSkill(item)}
                className="flex items-center justify-between gap-2 rounded px-1.5 py-1 text-left hover:bg-amber-500/10 cursor-pointer"
              >
                <span className="min-w-0 truncate font-medium">/{item.name}</span>
                <span className="shrink-0 text-[10px] text-[var(--muted-foreground)]">
                  {t("pendingFiles", {
                    author: proposalsAuthor(t, item.author),
                    count: item.count,
                  })}
                </span>
              </button>
            ))}
          </div>
        </div>
      )}
      {items.length > 0 && (
        <div className="flex flex-col gap-2 px-2.5 pb-2">
          {searchable && (
            <input
              type="search"
              aria-label={t("search")}
              placeholder={t("search")}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              className="min-w-0 rounded-md border border-[var(--border)] bg-transparent px-2.5 py-1 text-xs outline-none focus:ring-2 focus:ring-[var(--ring)]"
            />
          )}
          <div role="group" aria-label={t("filter")} className="flex flex-wrap gap-1">
            {PLUGIN_FILTERS.map((choice) => (
              <button
                key={choice}
                type="button"
                aria-pressed={choice === filter}
                onClick={() => setFilter(choice)}
                className="h-7 cursor-pointer rounded-full border border-[var(--border)] px-2 text-xs hover:bg-[var(--secondary)] aria-pressed:border-transparent aria-pressed:bg-[var(--foreground)] aria-pressed:text-[var(--background)]"
              >
                {t(choice)}
              </button>
            ))}
          </div>
        </div>
      )}
      {results.length === 0 && (
        <p role="status" className="px-3 py-2 text-[var(--muted-foreground)]">
          {items.length ? t("noMatches") : t("empty", { assistantName })}
        </p>
      )}
      {results.map((item) => (
        <PluginSidebarCard
          key={item.id}
          item={item}
          editable={editable}
          selected={ws.active === pluginTab(item.id)}
          onSelect={() => editor.open(pluginTab(item.id))}
        />
      ))}
      {hasWorkspaceSkills && workspaceFolder && ws.storageMode === "server" && (
        <div className="px-3 pt-1 pb-2 text-xs">
          <a
            data-testid="plugin-export"
            href={workspaceUrl(`/api/plugins/${encodeURIComponent(workspaceFolder.id)}/export`)}
            download="workspace-skills.zip"
            title={t("downloadPlugin")}
            className="inline-flex cursor-pointer items-center gap-1 text-[var(--muted-foreground)] underline-offset-2 hover:text-[var(--foreground)] hover:underline"
          >
            <Download className="size-3" /> {t("exportWorkspaceSkills")}
          </a>
        </div>
      )}
      {ws.storageMode === "local" && (
        <>
          <p className="mx-3 mt-3 mb-1 rounded bg-[var(--secondary)] px-2 py-1.5 text-xs text-[var(--muted-foreground)]">
            {t("local", { assistantName })}
          </p>
          {fallback}
        </>
      )}
    </div>
  );
}

// Chat input: the "/" menu and composer layout.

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
  const t = useTranslations("chat");
  const { skills, plugins, status } = useSkills();
  const { chat } = useWorkbench();
  const value = props.value ?? "";
  const [picker, setPicker] = useState(false);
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
  const composerRef = useRef<HTMLDivElement>(null);
  const slashMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => setHighlight(0), [query]);

  const dismissSlash = useCallback(() => {
    setPicker(false);
    setDismissed(value);
  }, [value]);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      const insideMenu = Boolean(slashMenuRef.current?.contains(target));
      const textarea = composerRef.current?.querySelector("textarea") ?? null;
      const insideInput = Boolean(textarea?.contains(target));
      if (shouldDismissSlashMenu(insideMenu, insideInput)) {
        dismissSlash();
      }
    };
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        dismissSlash();
      }
    };
    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [open, dismissSlash]);

  const pick = (skill: SkillInfo) => {
    props.onChange?.(`/${skill.name} ${picker ? value.trimStart() : ""}`);
    setPicker(false);
    chat.focus();
  };

  // Buttons elsewhere in the workspace fill this composer through ToolMenu.
  const { registerComposer } = useToolMenu();
  const onChange = props.onChange;
  useEffect(() => {
    registerComposer(onChange ? (text) => {
      setPicker(false);
      setDismissed(null);
      onChange(text);
    } : null);
    return () => registerComposer(null);
  }, [registerComposer, onChange]);

  const hasSlashCommands =
    status === "ready" && skills.some((skill) => skill.mode !== "off" && skill.userInvocable);
  const onAddFile = props.onAddFile;
  const addMenuActions = useMemo(
    () => ({
      onAddFile,
      hasSlashCommands,
      onOpenSlash: () => {
        setPicker(true);
        chat.focus();
      },
    }),
    [onAddFile, hasSlashCommands, chat],
  );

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
        dismissSlash();
        return true;
      }
      return false;
    },
  };

  return (
    <SlashContext.Provider value={slash}>
      <ChatAddMenuProvider value={addMenuActions}>
        {!props.isRunning && props.onSubmitMessage && <ChatSuggestions />}
        <div
          ref={composerRef}
          className={cn("pointer-events-auto relative mx-3 mb-2.5 rounded-[.875rem] border border-[var(--border)] bg-surface-raised", copilotInputLayout)}
        >
          {open && (
            <div className="pointer-events-none absolute inset-x-0 bottom-full z-30 mx-auto max-w-3xl px-4 @3xl:px-0">
              <div
                ref={slashMenuRef}
                role="listbox"
                aria-label={t("skills")}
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
            toolsMenu={undefined}
            addMenuButton={ChatAddMenuButton}
            textArea={SkillTextArea}
            sendButton={ChatSendButton}
            onChange={(text) => {
              setPicker(false);
              setDismissed(null);
              props.onChange?.(text);
            }}
            disclaimer={() => null}
          />
        </div>
      </ChatAddMenuProvider>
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

/** Skills invoked in the current turn, shown beneath the answer as clickable chips. */
export function ChatSkillActivity() {
  const t = useTranslations("chat");
  const { status, turn, skills, plugins } = useSkills();
  const { editor } = useWorkbench();
  const { setFocusedPluginSkill } = useSkillStudio();
  const assistantName = useAssistantName();
  if (status !== "ready" || turn.used.length === 0) return null;
  return (
    <div
      data-testid="skill-activity"
      className="mt-1.5 flex flex-wrap items-center gap-1.5 rounded-lg bg-surface-raised px-2 py-1.5 text-label text-[var(--muted-foreground)]"
    >
      <Sparkles className="size-3.5 shrink-0 text-amber-500" aria-hidden="true" />
      <span>{t(turn.running ? "using" : "used")}</span>
      {turn.used.map((use) => {
        const skill = skills.find((s) => s.name === use.skill);
        const plugin = skill ? plugins.find((p) => p.id === skill.plugin) : undefined;
        const pluginLabel =
          plugin && plugin.source !== "workspace" && plugin.name !== use.skill
            ? plugin.title
            : null;
        return (
          <button
            key={use.skill}
            type="button"
            data-testid="skill-used"
            title={use.trigger === "slash" ? t("ran") : t("skillChosen", { assistantName })}
            onClick={() => {
              if (skill?.plugin && skill.plugin !== WORKSPACE_SKILLS && plugin?.source !== "deployment") {
                setFocusedPluginSkill({ pluginId: skill.plugin, skillName: use.skill });
                editor.open(pluginStudioTab(skill.plugin));
              } else {
                editor.open(skillTab(use.skill));
              }
            }}
            className="rounded-full bg-[var(--accent)] px-2 py-0.5 text-[var(--accent-foreground)] hover:opacity-85 cursor-pointer"
          >
            {pluginLabel && <span className="opacity-70">{pluginLabel} · </span>}
            {use.trigger === "slash" ? "/" : ""}
            {use.skill}
            {use.trigger === "model" && <span className="opacity-70"> · {t("auto")}</span>}
          </button>
        );
      })}
    </div>
  );
}

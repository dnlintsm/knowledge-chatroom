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
import { AlertTriangle, Download, Puzzle, Server, Sparkles, SquareTerminal } from "lucide-react";
import { CopilotChatInput, useAgent, useCopilotChatConfiguration } from "@copilotkit/react-core/v2";
import { cn } from "@/lib/utils";
import { useAssistantName } from "./assistant-name";
import { ChatAddMenuButton, ChatAddMenuProvider } from "./chat-add-menu";
import { shouldDismissSlashMenu } from "./chat-add-menu-model";
import { ChatDraftContext, ChatSendButton, ChatSuggestions } from "./chat-composer";
import {
  filterPlugins, PLUGIN_FILTERS, pluginGroups, resolveMode, serverMode, showPluginSearch, SCOPE_FIELD,
  type ModeScope, type PluginFilter, type PluginModes,
} from "./plugin-groups";
import { HubBrowser, HubEntryActions, PluginPublish, SkillActions, SkillsToolbar, TrustBadges, type Notice } from "./skill-hub";
import { useWorkspace } from "./store";
import { ToolChipRow, useToolMenu } from "./tool-menu";
import { apiFetch } from "./server-files";
import { skillTab } from "./types";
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
  const t = useTranslations("plugins");
  return (
    <select
      aria-label={label}
      data-testid={testId}
      value={value ?? ""}
      onChange={(e) => onChange((e.target.value || null) as SkillMode | null)}
      className="rounded border border-[var(--border)] bg-[var(--background)] px-1 py-0.5 text-xs"
    >
      <option value="">{inherit}</option>
      {MODES.map((mode) => (
        <option key={mode} value={mode} disabled={skill ? !allows(skill, mode) : false}>
          {t(mode)}
        </option>
      ))}
    </select>
  );
}

/** One skill: its mode for you, the default for everyone (editors), and its hub actions. */
function SkillRow({ skill, notify }: { skill: SkillInfo; notify: (notice: Notice) => void }) {
  const t = useTranslations("plugins");
  const { canSetDefaults, setMode, plugins } = useSkills();
  const ws = useWorkspace();
  const assistantName = useAssistantName();
  const plugin = plugins.find((p) => p.id === skill.plugin);
  // Yours (or what you get without a choice); a chat's own choice shows in the status bar.
  const yours = resolveMode(skill, ["user", "workspace"], plugin);
  const everyone = resolveMode(skill, ["workspace"], plugin);
  const inChat = resolveMode(skill, undefined, plugin);
  return (
    <div
      data-testid="skill-row"
      data-skill={skill.name}
      className="border-b border-[var(--border)] px-3 py-2 last:border-b-0"
    >
      <div className="flex items-center gap-1.5">
        <Sparkles className="size-3.5 shrink-0 text-amber-500" />
        <button
          type="button"
          title={t("studio", { name: skill.name })}
          onClick={() => ws.open(skillTab(skill.name))}
          className="min-w-0 truncate font-medium hover:underline cursor-pointer"
        >
          {skill.name}
        </button>
        <span className="shrink-0 rounded bg-[var(--secondary)] px-1.5 text-[10px] uppercase tracking-wide text-[var(--muted-foreground)]">
          {skill.source === "builtin" ? t("builtin") : skill.hub ? t("hubVersion", { version: skill.hub.version }) : t("workspace")}
        </span>
        {skill.hub && <TrustBadges {...skill.hub} />}
        {skill.needsExecution && <ScriptsBadge />}
      </div>
      {skill.description && (
        <p className="mt-0.5 line-clamp-2 text-xs text-[var(--muted-foreground)]">{skill.description}</p>
      )}
      <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
        <div
          role="radiogroup"
          aria-label={t("mode", { name: skill.name })}
          className="inline-flex overflow-hidden rounded border border-[var(--border)]"
        >
          {MODES.map((mode) => {
            const disabled = !allows(skill, mode);
            const active = yours === mode;
            return (
              <button
                key={mode}
                type="button"
                role="radio"
                aria-checked={active}
                disabled={disabled}
                title={disabled ? t("disabled") : t(`${mode}Hint`, { assistantName })}
                onClick={() => void setMode(skill.name, mode, "user")}
                className={cn(
                  "px-2 py-0.5 border-r border-[var(--border)] last:border-r-0 cursor-pointer disabled:cursor-not-allowed disabled:opacity-40",
                  active
                    ? "bg-[var(--accent)] text-[var(--accent-foreground)] font-medium"
                    : "text-[var(--muted-foreground)] hover:text-[var(--foreground)]",
                )}
              >
                {t(mode)}
              </button>
            );
          })}
        </div>
        {skill.userMode !== null ? (
          <button
            type="button"
            data-testid="skill-use-default"
            title={t("resetTitle", { mode: t(everyone) })}
            onClick={() => void setMode(skill.name, null, "user")}
            className="text-[var(--muted-foreground)] underline-offset-2 hover:underline cursor-pointer"
          >
            {t("reset")}
          </button>
        ) : (
          <span className="text-[var(--muted-foreground)]">
            {plugin?.userMode ? t("fromPlugin") : skill.workspaceMode !== null || plugin?.workspaceMode ? t("fromWorkspace") : t("default")}
          </span>
        )}
      </div>
      {inChat !== yours && (
        <p className="mt-1 text-xs text-[var(--muted-foreground)]">{t("chat", { mode: t(inChat) })}</p>
      )}
      {canSetDefaults && (
        <label className="mt-1 flex items-center gap-1.5 text-xs text-[var(--muted-foreground)]">
          {t("everyone")}
          <ModeSelect
            skill={skill}
            value={skill.workspaceMode}
            inherit={
              plugin?.workspaceMode
                ? t("pluginMode", { mode: t(resolveMode(skill, ["workspace"], plugin)) })
                : t("skillDefault", { mode: t(resolveMode(skill, [])) })
            }
            onChange={(mode) => void setMode(skill.name, mode, "workspace")}
            label={t("forAll", { name: skill.name })}
            testId="skill-workspace-mode"
          />
        </label>
      )}
      <SkillActions skill={skill} notify={notify} />
    </div>
  );
}

/** A plugin's MCP server: whether this deployment has it, and how it shows in the chat's "+" menu, as you have it. */
export function PluginServerLine({ server, plugin }: { server: PluginInfo["servers"][number]; plugin: PluginModes }) {
  const t = useTranslations("plugins");
  const assistantName = useAssistantName();
  const mode = serverMode(server, plugin, ["user", "workspace"]);
  const chip = server.chip ?? server.label;
  let state: string;
  if (server.approval === "workspace") state = t("declared", { url: server.url ?? "—" });
  else if (server.approval === "awaiting") state = t("awaiting", { url: server.url ?? "—", assistantName });
  else if (!server.configured) state = t("unconfigured");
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
      className={cn("mt-1 flex items-start gap-1.5 text-xs", server.configured ? "text-[var(--muted-foreground)]" : "text-amber-700 dark:text-amber-400")}
    >
      {server.configured ? <Server className="mt-0.5 size-3 shrink-0" /> : <AlertTriangle className="mt-0.5 size-3 shrink-0" />}
      <span>
        <span className="font-medium">{server.name}</span> {t("tools", { state })}
      </span>
    </p>
  );
}

/** A plugin's mode for you and, for editors, for everyone: it applies to its skills and servers that have no choice of their own. */
function PluginModes({ plugin }: { plugin: PluginInfo }) {
  const t = useTranslations("plugins");
  const { canSetDefaults, setPluginMode } = useSkills();
  return (
    <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[var(--muted-foreground)]">
      <label className="flex items-center gap-1.5">
        {t("pluginForYou")}
        <ModeSelect
          value={plugin.userMode}
          inherit={plugin.workspaceMode ? t("everyoneMode", { mode: t(plugin.workspaceMode) }) : t("own")}
          onChange={(mode) => void setPluginMode(plugin.id, mode, "user")}
          label={t("forYou", { name: plugin.title })}
          testId="plugin-user-mode"
        />
      </label>
      {canSetDefaults && (
        <label className="flex items-center gap-1.5">
          {t("everyone")}
          <ModeSelect
            value={plugin.workspaceMode}
            inherit={t("own")}
            onChange={(mode) => void setPluginMode(plugin.id, mode, "workspace")}
            label={t("forAll", { name: plugin.title })}
            testId="plugin-workspace-mode"
          />
        </label>
      )}
    </div>
  );
}

/**
 * A plugin and its skills. A plugin that is one skill of the same name, with no
 * servers (each built-in skill, each hub skill) is just that skill's row. A
 * workspace plugin folder always has its header, which holds its Export and
 * Publish.
 */
function PluginSection({
  plugin,
  skills,
  visibleSkills = skills,
  visibleServers = plugin.servers,
  notify,
  editable = true,
}: {
  plugin: PluginInfo;
  skills: SkillInfo[];
  visibleSkills?: SkillInfo[];
  visibleServers?: PluginInfo["servers"];
  notify: (notice: Notice) => void;
  /** Its modes can be set (the workspace is stored on the server). */
  editable?: boolean;
}) {
  const t = useTranslations("plugins");
  const single =
    plugin.source !== "workspace" &&
    skills.length === 1 &&
    skills[0].name === plugin.name &&
    plugin.servers.length === 0;
  // A hub plugin's install: its skills all carry the same pin.
  const hubPin = plugin.source === "hub" ? (skills.find((s) => s.hub)?.hub ?? null) : null;
  return (
    <section data-testid="plugin" data-plugin={plugin.id} aria-label={plugin.title} className="border-b border-[var(--border)] last:border-b-0">
      {!single && (
        <div className="px-3 pt-2 pb-1">
          <div className="flex items-center gap-1.5">
            <Puzzle className="size-3.5 shrink-0 text-[var(--muted-foreground)]" />
            <span className="min-w-0 truncate font-medium">{plugin.title}</span>
            <span className="shrink-0 rounded bg-[var(--secondary)] px-1.5 text-[10px] uppercase tracking-wide text-[var(--muted-foreground)]">
              {t(plugin.source)}
            </span>
          </div>
          {plugin.description && (
            <p className="mt-0.5 line-clamp-2 text-xs text-[var(--muted-foreground)]">{plugin.description}</p>
          )}
          {editable && (
            <div className="mt-0.5 flex flex-wrap items-center gap-x-2.5 text-xs">
              {(skills.length > 0 || plugin.source === "workspace") && (
                <a
                  data-testid="plugin-export"
                  href={workspaceUrl(`/api/plugins/${encodeURIComponent(plugin.id)}/export`)}
                  download={`${plugin.id === "workspace:skills" ? "workspace-skills" : plugin.name}.zip`}
                  title={t("downloadPlugin")}
                  className="inline-flex cursor-pointer items-center gap-0.5 text-[var(--muted-foreground)] underline-offset-2 hover:text-[var(--foreground)] hover:underline"
                >
                  <Download className="size-3" /> {t("export")}
                </a>
              )}
              {plugin.source === "workspace" && plugin.id !== "workspace:skills" && (
                <PluginPublish name={plugin.name} notify={notify} />
              )}
              {hubPin && <HubEntryActions name={plugin.name} pin={hubPin} notify={notify} />}
            </div>
          )}
          {visibleServers.map((server) => (
            <PluginServerLine key={server.name} server={server} plugin={plugin} />
          ))}
          {editable && <PluginModes plugin={plugin} />}
        </div>
      )}
      <div className={cn(!single && "ml-3 border-l border-[var(--border)]")}>
        {visibleSkills.map((skill) => (
          <SkillRow key={skill.name} skill={skill} notify={notify} />
        ))}
      </div>
    </section>
  );
}

/** The Plugins view of the side panel. `fallback` (the skill files here) shows when skills can't be loaded, and below them with browser-only files. */
export function SkillsPanel({ fallback }: { fallback: ReactNode }) {
  const t = useTranslations("plugins");
  const { skills, plugins, status } = useSkills();
  const ws = useWorkspace();
  const assistantName = useAssistantName();
  const atRoot = ws.node === null && !ws.experiment;
  const [browsing, setBrowsing] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);

  const [filter, setFilter] = useState<PluginFilter>("All");
  const [query, setQuery] = useState("");

  const pendingBySkill = useMemo(() => {
    const map = new Map<string, { name: string; count: number; mine: boolean; canDecide: boolean; authorName: string | null }>();
    for (const p of ws.proposals) {
      if (p.node !== null) continue;
      const m = /^skills\/([^/]+)\//.exec(p.path);
      if (!m) continue;
      const name = m[1];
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
    return <p className="px-3 py-2 text-[var(--muted-foreground)]">{t("loading")}</p>;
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
      {typeof notice.text === "function" ? notice.text(t) : notice.text}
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

  const groups = pluginGroups(skills, plugins);
  const searchable = showPluginSearch(groups);
  const results = filterPlugins(groups, filter, searchable ? query : "");
  return (
    <div data-testid="skills-panel" className="flex flex-col">
      <SkillsToolbar onBrowse={() => { setNotice(null); setBrowsing(true); }} notify={setNotice} />
      {noticeLine}
      <p className="px-3 pb-2 text-xs text-[var(--muted-foreground)]">
        {t("hint", { assistantName })}
      </p>
      {ws.storageMode === "server" && !atRoot && (
        <p className="mx-3 mb-2 rounded bg-[var(--secondary)] px-2 py-1.5 text-xs text-[var(--muted-foreground)]">
          {t("root", { assistantName })}
        </p>
      )}
      {pendingBySkill.length > 0 && (
        <div
          data-testid="skills-pending-section"
          className="mx-3 mb-2 rounded-md border border-amber-500/30 bg-amber-500/5 p-2 text-xs"
        >
          <p className="mb-1.5 font-medium text-amber-800 dark:text-amber-300">
            {t("pending", { count: pendingBySkill.length })}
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
                  {t("pendingFiles", {
                    author: item.mine ? t("mine") : item.authorName ?? t("proposal"),
                    count: item.count,
                  })}
                </span>
              </button>
            ))}
          </div>
        </div>
      )}
      {groups.length > 0 && (
        <div className="flex flex-col gap-2 px-3 pb-2">
          {searchable && (
            <input
              type="search"
              aria-label={t("search")}
              placeholder={t("search")}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              className="min-w-0 rounded border border-[var(--border)] bg-transparent px-2 py-1 text-xs"
            />
          )}
          <div role="group" aria-label={t("filter")} className="flex flex-wrap gap-1">
            {PLUGIN_FILTERS.map((choice) => (
              <button
                key={choice}
                type="button"
                aria-pressed={choice === filter}
                onClick={() => setFilter(choice)}
                className="h-8 cursor-pointer rounded-full border border-[var(--border)] px-2 text-xs hover:bg-[var(--secondary)] aria-pressed:bg-[var(--foreground)] aria-pressed:text-[var(--background)]"
              >
                {t(choice)}
              </button>
            ))}
          </div>
        </div>
      )}
      {results.length === 0 && (
        <p role="status" className="px-3 py-2 text-[var(--muted-foreground)]">
          {groups.length ? t("noMatches") : t("empty", { assistantName })}
        </p>
      )}
      {results.map((group) => (
        <PluginSection key={group.plugin.id} {...group} notify={setNotice} editable={ws.storageMode === "server"} />
      ))}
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
  const t = useTranslations("chat");
  const { skills, plugins, status, turn } = useSkills();
  const { chat } = useWorkbench();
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
      setSettings(false);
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
        setSettings(false);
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
          {status === "ready" && <SkillStatusBar skills={skills} turn={turn} open={settings} setOpen={setSettings} />}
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

/** One line under the input: the skills that are on, then what this turn used; and this chat's own choices. */
function SkillStatusBar({ skills, turn, open, setOpen }: { skills: SkillInfo[]; turn: Turn; open: boolean; setOpen: (open: boolean) => void }) {
  const t = useTranslations("chat");
  const modes = useTranslations("plugins");
  function chatInherit(skill: SkillInfo, plugin: PluginModes | undefined) {
    if (plugin?.chatMode) return t("pluginChoice", { mode: modes(resolveMode(skill, ["chat"], plugin)) });
    return t("yourChoice", { mode: modes(resolveMode(skill, ["user", "workspace"], plugin)) });
  }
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
            {t("inheritHint")}
          </p>
          {skills.map((skill) => (
            <div key={skill.name} data-skill={skill.name} className="flex items-center gap-2 px-1 py-1">
              <span className="min-w-0 flex-1 truncate font-medium">{skill.name}</span>
              <ModeSelect
                skill={skill}
                value={skill.chatMode}
                inherit={chatInherit(skill, plugins.find((p) => p.id === skill.plugin))}
                onChange={(mode) => void setMode(skill.name, mode, "chat")}
                label={t("skillMode", { name: skill.name })}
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
            <span>{t(turn.running ? "using" : "used")}</span>
            {turn.used.map((use) => (
              <button
                key={use.skill}
                type="button"
                data-testid="skill-used"
                title={use.trigger === "slash" ? t("ran") : t("skillChosen", { assistantName })}
                onClick={() => editor.open(skillTab(use.skill))}
                className="rounded-full bg-[var(--accent)] px-2 py-0.5 text-[var(--accent-foreground)] hover:opacity-85 cursor-pointer"
              >
                {use.trigger === "slash" ? "/" : ""}
                {use.skill}
                {use.trigger === "model" && <span className="opacity-70"> · {t("auto")}</span>}
              </button>
            ))}
          </>
        ) : (
          <span title={t("skillHint", { assistantName })}>
            {turn.running ? t("noSkills") : t("skillCount", { auto, manual })}
          </span>
        )}
        <button
          type="button"
          data-testid="chat-skills-toggle"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="ml-auto rounded px-1.5 py-0.5 hover:bg-[var(--secondary)] hover:text-[var(--foreground)] cursor-pointer"
        >
          {changed > 0 ? t("changed", { changed }) : t("thisChat")}
        </button>
      </div>
    </div>
  );
}

import type { components } from "@knowledge-chatroom/contracts/generated/storage-api";

type Schema = components["schemas"];
export type PluginInfo = Schema["PluginInfo"];
type SkillInfo = Schema["SkillInfo"];
type SkillMode = Schema["SkillMode"];

export interface PluginGroup {
  plugin: PluginInfo;
  skills: SkillInfo[];
}

const SOURCE_ORDER: Record<PluginInfo["source"], number> = { builtin: 0, deployment: 1, hub: 2, workspace: 3 };

/** The workspace's skills/ folder. It is listed as a plugin, but isn't one people install or switch as a whole. */
export const WORKSPACE_SKILLS = "workspace:skills";

/** A plugin the list doesn't have (not loaded yet, or older than the skills), from a skill's `plugin` id. */
function namedOnly(id: string): PluginInfo {
  const colon = id.indexOf(":");
  const prefix = colon < 0 ? "" : id.slice(0, colon);
  const source = (prefix in SOURCE_ORDER ? prefix : "builtin") as PluginInfo["source"];
  const name = colon < 0 ? id : id.slice(colon + 1);
  return {
    id,
    name,
    title: id === WORKSPACE_SKILLS ? "Workspace skills" : name,
    description: "",
    version: null,
    source,
    skills: [],
    servers: [],
    workspaceMode: null,
    userMode: null,
    chatMode: null,
  };
}

/**
 * The Plugins view's groups. Each skill goes under the plugin its own `plugin`
 * names, so the skills never wait for, or go missing from, a plugin list that
 * is still loading or was read before a skill was added. The list adds each
 * plugin's title, description and servers, and its order; plugins it doesn't
 * have follow, built-in first. A listed plugin with no skills here and no
 * servers (one whose skills are gone) is left out.
 */
export function pluginGroups(skills: SkillInfo[], plugins: PluginInfo[]): PluginGroup[] {
  const byId = new Map<string, SkillInfo[]>();
  for (const skill of skills) {
    const list = byId.get(skill.plugin);
    if (list) list.push(skill);
    else byId.set(skill.plugin, [skill]);
  }
  const groups: PluginGroup[] = [];
  for (const plugin of plugins) {
    const own = byId.get(plugin.id) ?? [];
    byId.delete(plugin.id);
    if (!own.length && !plugin.servers.length) continue;
    // The list's order for the skills it names; newer ones after them.
    const at = (s: SkillInfo) => {
      const i = plugin.skills.indexOf(s.name);
      return i < 0 ? plugin.skills.length : i;
    };
    groups.push({ plugin, skills: [...own].sort((a, b) => at(a) - at(b)) });
  }
  const unlisted = [...byId].map(([id, own]) => ({ plugin: namedOnly(id), skills: own }));
  unlisted.sort(
    (a, b) =>
      SOURCE_ORDER[a.plugin.source] - SOURCE_ORDER[b.plugin.source] ||
      (a.plugin.name < b.plugin.name ? -1 : a.plugin.name > b.plugin.name ? 1 : 0),
  );
  return [...groups, ...unlisted];
}

export type ModeScope = "workspace" | "user" | "chat";

export const SCOPE_FIELD = { workspace: "workspaceMode", user: "userMode", chat: "chatMode" } as const;

/** A plugin's choices at each level. */
export type PluginModes = Pick<PluginInfo, "workspaceMode" | "userMode" | "chatMode">;

/**
 * The mode that applies with the chosen levels (as the API decides it): at each
 * level the skill's own choice, else its plugin's.
 */
export function resolveMode(
  skill: SkillInfo,
  levels: ModeScope[] = ["chat", "user", "workspace"],
  plugin?: PluginModes | null,
): SkillMode {
  let mode =
    levels.map((l) => skill[SCOPE_FIELD[l]] ?? plugin?.[SCOPE_FIELD[l]] ?? null).find((m) => m !== null) ??
    skill.defaultMode;
  if (mode === "auto" && !skill.modelInvocable) mode = "manual";
  if (mode === "manual" && !skill.userInvocable) mode = "off";
  return mode;
}

/** The mode a plugin's MCP server is in with the chosen levels; null when it isn't configured. */
export function serverMode(
  server: PluginInfo["servers"][number],
  plugin: PluginModes,
  levels: ModeScope[] = ["chat", "user", "workspace"],
): PluginInfo["servers"][number]["mode"] {
  if (!server.configured) return null;
  return levels.map((l) => plugin[SCOPE_FIELD[l]]).find((m) => m !== null) ?? server.defaultMode;
}

export const PLUGIN_FILTERS = ["All", "MCP", "Skills", "Auto"] as const;
export type PluginFilter = (typeof PLUGIN_FILTERS)[number];

export function showPluginSearch(groups: PluginGroup[]) {
  return groups.reduce((n, g) => n + g.skills.length + g.plugin.servers.length, 0) >= 6;
}

/** Keep the complete group for its header and actions, even if just one row matches. */
export function filterPlugins(groups: PluginGroup[], filter: PluginFilter, query: string) {
  const term = query.trim().toLowerCase();
  const matches = (...values: (string | null)[]) => values.some((v) => v?.toLowerCase().includes(term));
  const levels: ModeScope[] = ["user", "workspace"];
  return groups.flatMap(({ plugin, skills }) => {
    if (filter === "MCP" && !plugin.servers.length) return [];
    const groupMatch = matches(plugin.name, plugin.title, plugin.description) ||
      plugin.servers.some((s) => matches(s.name, s.label, s.chip));
    const visibleSkills = skills.filter((s) =>
      (filter !== "Auto" || resolveMode(s, levels, plugin) === "auto") &&
      (groupMatch || matches("/" + s.name, s.description, s.argumentHint)),
    );
    const visibleServers = plugin.servers.filter((s) =>
      filter !== "Skills" && (groupMatch || (filter === "MCP" && visibleSkills.length > 0)) &&
      (filter !== "Auto" || (s.approval !== "awaiting" && s.approval !== "workspace" &&
        serverMode(s, plugin, levels) === "auto")),
    );
    return visibleSkills.length || visibleServers.length
      ? [{ plugin, skills, visibleSkills, visibleServers }]
      : [];
  });
}

export type PluginResult = ReturnType<typeof filterPlugins>[number];

/** With this many skills, before filtering, the panel's groups fold. */
export const FOLD_AT = 8;

/**
 * A plugin that is one skill of the same name with no servers (each built-in
 * skill, each hub skill) is just that skill. A workspace plugin folder is
 * always a plugin: its header holds its Export and Publish.
 */
export function isOneSkill({ plugin, skills }: PluginGroup): boolean {
  return (
    plugin.source !== "workspace" && skills.length === 1 && skills[0].name === plugin.name && !plugin.servers.length
  );
}

export interface PanelSection {
  /** Its name in the folded groups kept for the workspace. */
  id: "packages" | "workflows" | "workspace" | "other";
  /** Plugins with a header of their own: with servers, several skills, or a workspace folder. */
  packages: PluginResult[];
  /** Skills shown as rows straight in the section. */
  skills: SkillInfo[];
  /** The workspace's skills/ folder, in the section that lists its skills. */
  folder: PluginInfo | null;
}

/**
 * The panel's sections for what the filters left. A workspace with few skills
 * has two, tools and workflows. From FOLD_AT skills on, packages come first
 * and the other skills go by where they come from. `groups` is everything, so
 * a search doesn't change the layout; a section with nothing to show is left out.
 */
export function panelSections(groups: PluginGroup[], results: PluginResult[]): { folds: boolean; sections: PanelSection[] } {
  const folds = groups.reduce((n, g) => n + g.skills.length, 0) >= FOLD_AT;
  const packages = results.filter((g) => g.plugin.id !== WORKSPACE_SKILLS && !isOneSkill(g));
  const workspace = results.filter((g) => g.plugin.id === WORKSPACE_SKILLS);
  const single = results.filter(isOneSkill);
  const section = (id: PanelSection["id"], from: PluginResult[]): PanelSection => ({
    id,
    packages: id === "packages" ? from : [],
    skills: id === "packages" ? [] : from.flatMap((g) => g.visibleSkills),
    folder: from.find((g) => g.plugin.id === WORKSPACE_SKILLS)?.plugin ?? null,
  });
  const sections = folds
    ? [section("packages", packages), section("workspace", workspace), section("other", single)]
    : [section("packages", packages), section("workflows", [...single, ...workspace])];
  return { folds, sections: sections.filter((s) => s.packages.length || s.skills.length) };
}

export type ServerProblem = "awaiting" | "declared" | "unconfigured";

/** Why a plugin's server gives no tools yet; null when it can. */
export function serverProblem(server: PluginInfo["servers"][number]): ServerProblem | null {
  if (server.approval === "awaiting") return "awaiting";
  if (server.approval === "workspace") return "declared";
  return server.configured ? null : "unconfigured";
}

/** The levels where a plugin has a choice of its own, the most specific first. */
export function chosenLevels(plugin: PluginModes): { scope: ModeScope; mode: SkillMode }[] {
  return (["chat", "user", "workspace"] as const).flatMap((scope) => {
    const mode = plugin[SCOPE_FIELD[scope]];
    return mode ? [{ scope, mode }] : [];
  });
}

export interface PendingSkill {
  /** The skill's folder, "skills/<name>/" or "plugins/<plugin>/skills/<name>/". */
  folder: string;
  name: string;
  /** Skill Studio edits skills/ only; a plugin folder's drafts are reviewed with the other changes. */
  inStudio: boolean;
  count: number;
  /** Whose changes these are; null when they are more than one person's. */
  author: { mine: boolean; name: string | null } | null;
}

/** The skills with proposed changes at the workspace root, by name. */
export function pendingSkills(
  proposals: { node: string | null; path: string; mine: boolean; authorId: string; authorName: string | null }[],
): PendingSkill[] {
  const byFolder = new Map<string, PendingSkill>();
  const firstAuthor = new Map<string, string>();
  for (const { node, path, mine, authorId, authorName } of proposals) {
    const match = node === null ? /^(skills|plugins\/[^/]+\/skills)\/([^/]+)\//.exec(path) : null;
    if (!match) continue;
    const [folder, parent, name] = match;
    const found = byFolder.get(folder);
    if (found) {
      found.count += 1;
      if (firstAuthor.get(folder) !== authorId) found.author = null;
    } else {
      firstAuthor.set(folder, authorId);
      byFolder.set(folder, { folder, name, inStudio: parent === "skills", count: 1, author: { mine, name: authorName } });
    }
  }
  return [...byFolder.values()].sort((a, b) => a.name.localeCompare(b.name) || a.folder.localeCompare(b.folder));
}

/** Inspector/sidebar key for a standalone skill living in the workspace skills/ folder. */
export const workspaceSkillId = (name: string) => `skill:${name}`;

/**
 * One uniform item in the Plugins sidebar: either a real plugin package (with 0..N
 * skills and 0..M MCP servers) or an individual skill from workspace/skills/.
 */
export interface PluginListItem {
  /** Tab/selection key: plugin.id for packages, "skill:<name>" for workspace/skills/ items. */
  id: string;
  kind: "plugin" | "workspace-skill";
  name: string;
  title: string;
  description: string;
  source: PluginInfo["source"];
  plugin: PluginInfo;
  skills: SkillInfo[];
  servers: PluginInfo["servers"];
  /** Present for hub plugins (shared pin across bundled skills). */
  hubPin: SkillInfo["hub"];
}

/**
 * Builds the flat, consistent list of items for the Plugins sidebar.
 * Bundles (MCP + skills, multi-skill plugins, workspace plugins, deployment servers)
 * and single-skill packages appear uniformly; workspace/skills/ entries expand into
 * individual items so each workspace workflow can be toggled and inspected independently.
 */
export function pluginListItems(skills: SkillInfo[], plugins: PluginInfo[]): PluginListItem[] {
  const groups = pluginGroups(skills, plugins);
  const items: PluginListItem[] = [];
  for (const { plugin, skills: own } of groups) {
    if (plugin.id === WORKSPACE_SKILLS) {
      for (const skill of own) {
        items.push({
          id: workspaceSkillId(skill.name),
          kind: "workspace-skill",
          name: skill.name,
          title: skill.name,
          description: skill.description,
          source: "workspace",
          plugin,
          skills: [skill],
          servers: [],
          hubPin: null,
        });
      }
      continue;
    }
    const singleSkill = own.length === 1 && !plugin.servers.length ? own[0] : null;
    items.push({
      id: plugin.id,
      kind: "plugin",
      name: plugin.name,
      title: plugin.title,
      description: plugin.description || singleSkill?.description || "",
      source: plugin.source,
      plugin,
      skills: own,
      servers: plugin.servers,
      hubPin: plugin.source === "hub" ? (own.find((s) => s.hub)?.hub ?? null) : null,
    });
  }
  return items;
}

/** Effective personal state for an item (before per-chat overrides): true if any capability is Auto or Manual. */
export function isItemEnabled(item: PluginListItem, levels: ModeScope[] = ["user", "workspace"]): boolean {
  if (item.kind === "workspace-skill") {
    return resolveMode(item.skills[0], levels, item.plugin) !== "off";
  }
  const hasActiveSkill = item.skills.some((s) => resolveMode(s, levels, item.plugin) !== "off");
  const hasActiveServer = item.servers.some((srv) => {
    if (!srv.configured) return false;
    return serverMode(srv, item.plugin, levels) !== "off";
  });
  if (item.skills.length > 0 || item.servers.some((s) => s.configured)) {
    return hasActiveSkill || hasActiveServer;
  }
  // Plugin with only unconfigured/awaiting servers and no skills: reflect its mode choice.
  const chosen = levels.map((l) => item.plugin[SCOPE_FIELD[l]]).find((m) => m !== null) ?? "manual";
  return chosen !== "off";
}

/** Effective summary mode shown as subtle metadata on a sidebar card. */
export function itemSummaryMode(item: PluginListItem, levels: ModeScope[] = ["user", "workspace"]): SkillMode {
  if (item.kind === "workspace-skill") {
    return resolveMode(item.skills[0], levels, item.plugin);
  }
  const modes: SkillMode[] = [
    ...item.skills.map((s) => resolveMode(s, levels, item.plugin)),
    ...item.servers
      .map((srv) => serverMode(srv, item.plugin, levels))
      .filter((m): m is SkillMode => m !== null),
  ];
  if (modes.includes("auto")) return "auto";
  if (modes.includes("manual")) return "manual";
  if (modes.length > 0) return "off";
  return levels.map((l) => item.plugin[SCOPE_FIELD[l]]).find((m) => m !== null) ?? "manual";
}

export interface TogglePlan {
  pluginMode?: { id: string; mode: SkillMode | null };
  skillModes: { name: string; mode: SkillMode | null }[];
}

/**
 * Computes the minimal user-scope mutations for a 2-state ON/OFF sidebar toggle.
 * Turning ON prefers restoring natural defaults (null) when that already enables the item,
 * falling back to "auto" (or "manual" when model-invocation is disallowed) if workspace/default is Off.
 */
export function planItemToggle(item: PluginListItem, nextOn: boolean): TogglePlan {
  if (item.kind === "workspace-skill") {
    const skill = item.skills[0];
    if (!nextOn) {
      return { skillModes: [{ name: skill.name, mode: "off" }] };
    }
    const inherited = resolveMode({ ...skill, userMode: null }, ["user", "workspace"], item.plugin);
    if (inherited !== "off") {
      return { skillModes: [{ name: skill.name, mode: null }] };
    }
    const fallback: SkillMode = skill.modelInvocable ? "auto" : "manual";
    return { skillModes: [{ name: skill.name, mode: fallback }] };
  }

  if (!nextOn) {
    // Turn the plugin Off and clear any skill-level user overrides that would stay active over it.
    const skillModes = item.skills
      .filter((s) => s.userMode !== null && s.userMode !== "off")
      .map((s) => ({ name: s.name, mode: null as SkillMode | null }));
    return { pluginMode: { id: item.plugin.id, mode: "off" }, skillModes };
  }

  // Turning ON: clear skill-level user "off" overrides first, then prefer restoring plugin default (null)
  // if that already enables the plugin; otherwise explicitly enable as "auto".
  const skillModes = item.skills
    .filter((s) => s.userMode === "off")
    .map((s) => ({ name: s.name, mode: null as SkillMode | null }));
  const clearedPlugin: PluginInfo = { ...item.plugin, userMode: null };
  const clearedItem: PluginListItem = {
    ...item,
    plugin: clearedPlugin,
    skills: item.skills.map((s) => (s.userMode === "off" ? { ...s, userMode: null } : s)),
  };
  const restoredWorks = isItemEnabled(clearedItem, ["user", "workspace"]);
  return {
    pluginMode: { id: item.plugin.id, mode: restoredWorks ? null : "auto" },
    skillModes,
  };
}

/** Filters unified sidebar items by category pill and search query. */
export function filterPluginItems(items: PluginListItem[], filter: PluginFilter, query: string): PluginListItem[] {
  const term = query.trim().toLowerCase();
  const matches = (...values: (string | null | undefined)[]) =>
    term === "" || values.some((v) => v?.toLowerCase().includes(term));
  return items.filter((item) => {
    if (filter === "MCP" && item.servers.length === 0) return false;
    if (filter === "Skills" && item.skills.length === 0) return false;
    if (filter === "Auto" && itemSummaryMode(item, ["user", "workspace"]) !== "auto") return false;
    return (
      matches(item.name, item.title, item.description) ||
      item.skills.some((s) => matches("/" + s.name, s.description, s.argumentHint)) ||
      item.servers.some((s) => matches(s.name, s.label, s.chip, s.url))
    );
  });
}

/**
 * Approved Hub plugins that bring their own MCP servers (which don't have entries in /api/tools)
 * can still be toggled per-chat in the composer's "+" menu via PUT /api/plugins/{id}.
 */
export function hubChatMenuPlugins(plugins: PluginInfo[]): PluginInfo[] {
  return plugins.filter(
    (p) =>
      p.source === "hub" &&
      p.servers.some((s) => s.configured && s.approval === "approved" && serverMode(s, p, ["user", "workspace"]) !== "off"),
  );
}


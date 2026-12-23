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

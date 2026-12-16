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

/** A plugin the list doesn't have (not loaded yet, or older than the skills), from a skill's `plugin` id. */
function namedOnly(id: string): PluginInfo {
  const colon = id.indexOf(":");
  const prefix = colon < 0 ? "" : id.slice(0, colon);
  const source = (prefix in SOURCE_ORDER ? prefix : "builtin") as PluginInfo["source"];
  const name = colon < 0 ? id : id.slice(colon + 1);
  return {
    id,
    name,
    title: id === "workspace:skills" ? "Workspace skills" : name,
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

/** Show the search input once the unfiltered workspace has at least this many items. */
export const PLUGIN_SEARCH_THRESHOLD = 6;
/** Switch to collapsible category groups once the unfiltered workspace has at least this many skills. */
export const PLUGIN_GROUPING_THRESHOLD = 8;

export type PluginFilter = "all" | "mcp" | "skills" | "auto";

export interface PluginFilterCounts {
  all: number;
  mcp: number;
  skills: number;
  auto: number;
}

export interface PluginSkillEntry {
  skill: SkillInfo;
  plugin: PluginInfo;
}

export type PluginCategoryId = "mcp-bundles" | "workspace" | "builtin-hub";

export interface PluginCategoryBucket {
  id: PluginCategoryId;
  label: string;
  groups: PluginGroup[];
  /** Number of items shown in the section's count badge (skills + server-only plugins). */
  itemCount: number;
}

export interface PluginPanelView {
  /** Whether the search box should show (evaluated on unfiltered totals). */
  showSearch: boolean;
  /** Whether collapsible category sections should activate (evaluated on unfiltered skill count). */
  collapsible: boolean;
  /** Unfiltered counts for the quick filter pills. */
  counts: PluginFilterCounts;
  /** Non-empty for the "skills" filter: flat list of matching skills with their parent plugin. */
  flatSkills: PluginSkillEntry[] | null;
  /** Grouped view used for "all", "mcp", and "auto" filters. */
  sections: PluginCategoryBucket[];
}

/** Whether a skill's personal mode (user › workspace › default, excluding chat) is Auto. */
export function isSkillPersonalAuto(skill: SkillInfo, plugin?: PluginModes | null): boolean {
  return resolveMode(skill, ["user", "workspace"], plugin) === "auto";
}

/** Whether an MCP server is configured, approved, and personally Auto (excluding chat). */
export function isServerPersonalAuto(server: PluginInfo["servers"][number], plugin: PluginModes): boolean {
  if (!server.configured || server.approval === "awaiting" || server.approval === "workspace") return false;
  return serverMode(server, plugin, ["user", "workspace"]) === "auto";
}

/**
 * When the current chat overrides a skill's personal mode (e.g. personal Auto,
 * chat Off), returns the chat-effective mode; otherwise null.
 */
export function chatModeOverride(skill: SkillInfo, plugin?: PluginModes | null): SkillMode | null {
  const personal = resolveMode(skill, ["user", "workspace"], plugin);
  const effective = resolveMode(skill, ["chat", "user", "workspace"], plugin);
  return effective !== personal ? effective : null;
}

function includesText(value: string | null | undefined, needle: string): boolean {
  return Boolean(value && value.toLowerCase().includes(needle));
}

/** Matches a plugin's title, name, description, or any of its MCP servers' name/label/chip. */
export function pluginMatchesQuery(plugin: PluginInfo, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  if (includesText(plugin.title, needle) || includesText(plugin.name, needle) || includesText(plugin.description, needle)) {
    return true;
  }
  return plugin.servers.some(
    (s) => includesText(s.name, needle) || includesText(s.label, needle) || includesText(s.chip, needle),
  );
}

/** Matches a skill's name, description, argumentHint, or its parent plugin/servers. */
export function skillMatchesQuery(skill: SkillInfo, plugin: PluginInfo, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return (
    includesText(skill.name, needle) ||
    includesText(skill.description, needle) ||
    includesText(skill.argumentHint, needle) ||
    pluginMatchesQuery(plugin, needle)
  );
}

/** Unfiltered item count for a list of groups (skills + server-only plugins). */
export function countPanelItems(groups: PluginGroup[]): number {
  return groups.reduce((sum, g) => sum + (g.skills.length > 0 ? g.skills.length : 1), 0);
}

/** Unfiltered counts for the All / MCP / Skills / Auto filter pills. */
export function filterCounts(groups: PluginGroup[]): PluginFilterCounts {
  let all = 0;
  let mcp = 0;
  let skills = 0;
  let auto = 0;
  for (const g of groups) {
    const hasSkills = g.skills.length > 0;
    all += hasSkills ? g.skills.length : 1;
    if (g.plugin.servers.length > 0) mcp += 1;
    skills += g.skills.length;
    const autoSkills = g.skills.filter((s) => isSkillPersonalAuto(s, g.plugin)).length;
    if (hasSkills) {
      auto += autoSkills > 0 ? autoSkills : g.plugin.servers.some((srv) => isServerPersonalAuto(srv, g.plugin)) ? 1 : 0;
    } else if (g.plugin.servers.some((srv) => isServerPersonalAuto(srv, g.plugin))) {
      auto += 1;
    }
  }
  return { all, mcp, skills, auto };
}

/** Whether a plugin group is a bundle (brings MCP servers, or is a multi-skill non-workspace:skills plugin). */
function isPluginBundle(group: PluginGroup): boolean {
  return group.plugin.servers.length > 0 || (group.plugin.id !== "workspace:skills" && group.skills.length > 1);
}

const SECTION_META: { id: PluginCategoryId; label: string }[] = [
  { id: "mcp-bundles", label: "MCP & Plugins" },
  { id: "workspace", label: "Workspace skills" },
  { id: "builtin-hub", label: "Built-in & Hub skills" },
];

/**
 * Organizes the Plugins panel with search, quick filters, and conditional grouping:
 * - Thresholds (search >= 6 items, collapsible groups >= 8 skills) are evaluated on
 *   unfiltered totals so searching or switching pills never causes layout jumps.
 * - "mcp" keeps plugins with servers (including server-only plugins and mixed plugins).
 * - "skills" lists every matching skill (including those inside mixed plugins).
 * - "auto" keeps skills whose personal mode is Auto and plugins with an active Auto server.
 */
export function organizePluginPanel(
  groups: PluginGroup[],
  filter: PluginFilter,
  query: string,
): PluginPanelView {
  const counts = filterCounts(groups);
  const showSearch = counts.all >= PLUGIN_SEARCH_THRESHOLD;
  const collapsible = counts.skills >= PLUGIN_GROUPING_THRESHOLD;
  const trimmed = query.trim();

  if (filter === "skills") {
    const flatSkills: PluginSkillEntry[] = [];
    for (const g of groups) {
      for (const s of g.skills) {
        if (!trimmed || skillMatchesQuery(s, g.plugin, trimmed)) {
          flatSkills.push({ skill: s, plugin: g.plugin });
        }
      }
    }
    return { showSearch, collapsible, counts, flatSkills, sections: [] };
  }

  const filtered: PluginGroup[] = [];
  for (const g of groups) {
    if (filter === "mcp" && g.plugin.servers.length === 0) continue;

    let candidateSkills = g.skills;
    let keepWithoutSkills = g.skills.length === 0;

    if (filter === "auto") {
      candidateSkills = g.skills.filter((s) => isSkillPersonalAuto(s, g.plugin));
      const hasAutoServer = g.plugin.servers.some((srv) => isServerPersonalAuto(srv, g.plugin));
      if (candidateSkills.length === 0 && !hasAutoServer) continue;
      keepWithoutSkills = hasAutoServer;
    }

    if (trimmed) {
      const pluginMatch = pluginMatchesQuery(g.plugin, trimmed);
      if (pluginMatch) {
        filtered.push({ plugin: g.plugin, skills: candidateSkills });
      } else {
        const matchedSkills = candidateSkills.filter((s) => skillMatchesQuery(s, g.plugin, trimmed));
        if (matchedSkills.length > 0) {
          filtered.push({ plugin: g.plugin, skills: matchedSkills });
        }
      }
    } else if (candidateSkills.length > 0 || keepWithoutSkills) {
      filtered.push({ plugin: g.plugin, skills: candidateSkills });
    }
  }

  if (filter === "mcp") {
    const sections: PluginCategoryBucket[] = filtered.length
      ? [{ id: "mcp-bundles", label: "MCP & Plugins", groups: filtered, itemCount: filtered.length }]
      : [];
    return { showSearch, collapsible, counts, flatSkills: null, sections };
  }

  const buckets: Record<PluginCategoryId, PluginGroup[]> = {
    "mcp-bundles": [],
    workspace: [],
    "builtin-hub": [],
  };

  for (const g of filtered) {
    if (isPluginBundle(g)) {
      buckets["mcp-bundles"].push(g);
    } else if (g.plugin.source === "workspace") {
      buckets.workspace.push(g);
    } else {
      buckets["builtin-hub"].push(g);
    }
  }

  if (!collapsible) {
    // Under the threshold: keep it light — at most two sections (MCP & Plugins, then Skills).
    const sections: PluginCategoryBucket[] = [];
    if (buckets["mcp-bundles"].length) {
      sections.push({
        id: "mcp-bundles",
        label: "MCP & Plugins",
        groups: buckets["mcp-bundles"],
        itemCount: countPanelItems(buckets["mcp-bundles"]),
      });
    }
    const rest = [...buckets["builtin-hub"], ...buckets.workspace];
    if (rest.length) {
      sections.push({
        id: "builtin-hub",
        label: "Skills",
        groups: rest,
        itemCount: countPanelItems(rest),
      });
    }
    return { showSearch, collapsible, counts, flatSkills: null, sections };
  }

  const sections: PluginCategoryBucket[] = SECTION_META.flatMap(({ id, label }) =>
    buckets[id].length
      ? [{ id, label, groups: buckets[id], itemCount: countPanelItems(buckets[id]) }]
      : [],
  );

  return { showSearch, collapsible, counts, flatSkills: null, sections };
}

const PENDING_SKILL_PATH = /^(?:skills|plugins\/[^/]+\/skills)\/([^/]+)\//;

/** The skill name a root-level proposal path touches (`skills/<name>/` or `plugins/<plugin>/skills/<name>/`). */
export function pendingSkillName(path: string): string | null {
  return PENDING_SKILL_PATH.exec(path)?.[1] ?? null;
}

import type { components } from "@knowledge-chatroom/contracts/generated/storage-api";

type Schema = components["schemas"];
export type PluginInfo = Schema["PluginInfo"];
type SkillInfo = Schema["SkillInfo"];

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
    title: source === "workspace" ? "Workspace skills" : name,
    description: "",
    version: null,
    source,
    skills: [],
    servers: [],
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

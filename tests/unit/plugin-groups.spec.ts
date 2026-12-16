import { test, expect } from "@playwright/test";
import type { components } from "@knowledge-chatroom/contracts/generated/storage-api";
import {
  filterPlugins,
  pluginGroups,
  showPluginSearch,
  resolveMode,
  serverMode,
  type PluginInfo,
} from "../../apps/web/src/components/workspace/plugin-groups";

type SkillInfo = components["schemas"]["SkillInfo"];

function skill(name: string, plugin: string): SkillInfo {
  return {
    name,
    plugin,
    description: `The ${name} skill`,
    argumentHint: null,
    source: plugin.startsWith("workspace:") ? "workspace" : plugin.startsWith("hub:") ? "hub" : "builtin",
    path: null,
    modelInvocable: true,
    userInvocable: true,
    needsExecution: false,
    mode: "auto",
    defaultMode: "auto",
    workspaceMode: null,
    userMode: null,
    chatMode: null,
    hub: null,
  };
}

function plugin(id: string, skills: string[], servers: PluginInfo["servers"] = []): PluginInfo {
  const [source, name] = id.split(":") as [PluginInfo["source"], string];
  return {
    id,
    name,
    title: name,
    description: `The ${name} plugin`,
    version: null,
    source,
    skills,
    servers,
    workspaceMode: null,
    userMode: null,
    chatMode: null,
  };
}

const papersServer = {
  name: "papers",
  configured: true,
  label: "Search papers",
  chip: "Papers",
  mode: "auto" as const,
  defaultMode: "auto" as const,
  approval: null,
  url: null,
};

const SKILLS = [
  skill("paper-search", "builtin:papers"),
  skill("tidy", "workspace:skills"),
  skill("tldr", "builtin:tldr"),
  skill("report", "hub:report"),
];

const summary = (groups: ReturnType<typeof pluginGroups>) =>
  groups.map((g) => [g.plugin.id, g.plugin.title, g.skills.map((s) => s.name)]);

test("with no plugin list yet, every skill shows under the plugin it names", () => {
  expect(summary(pluginGroups([...SKILLS, skill("sweep", "workspace:cleanup")], []))).toEqual([
    ["builtin:papers", "papers", ["paper-search"]],
    ["builtin:tldr", "tldr", ["tldr"]],
    ["hub:report", "report", ["report"]],
    // A plugins/<name>/ folder of the workspace goes by its name.
    ["workspace:cleanup", "cleanup", ["sweep"]],
    ["workspace:skills", "Workspace skills", ["tidy"]],
  ]);
});

test("a plugin list read before a skill was added still shows that skill", () => {
  const stale = [
    plugin("builtin:papers", [], [papersServer]),
    plugin("builtin:tldr", ["tldr"]),
    plugin("workspace:skills", ["older"]),
    // Its skill is gone, and it has no servers: nothing to show.
    plugin("builtin:retired", ["retired"]),
  ];
  const groups = pluginGroups([...SKILLS, skill("added", "workspace:skills")], stale);
  expect(summary(groups)).toEqual([
    ["builtin:papers", "papers", ["paper-search"]],
    ["builtin:tldr", "tldr", ["tldr"]],
    ["workspace:skills", "skills", ["tidy", "added"]],
    ["hub:report", "report", ["report"]],
  ]);
  expect(groups[0].plugin.servers).toEqual([papersServer]);
  expect(groups.flatMap((g) => g.skills).length).toBe(5);
});

test("the list orders a plugin's skills; ones it doesn't name come after", () => {
  const listed = [plugin("workspace:skills", ["zeta", "alpha"])];
  const skills = [skill("alpha", "workspace:skills"), skill("new", "workspace:skills"), skill("zeta", "workspace:skills")];
  expect(summary(pluginGroups(skills, listed))).toEqual([["workspace:skills", "skills", ["zeta", "alpha", "new"]]]);
});

test("a plugin with servers and no skills here still shows", () => {
  const groups = pluginGroups([], [plugin("deployment:lab", [], [{ ...papersServer, name: "lab" }])]);
  expect(summary(groups)).toEqual([["deployment:lab", "lab", []]]);
});

test("at each level a skill's own mode wins over its plugin's, and the most specific level wins", () => {
  const tidy = { ...skill("tidy", "workspace:skills"), defaultMode: "manual" as const, userMode: "auto" as const };
  const modes = { workspaceMode: "off" as const, userMode: "off" as const, chatMode: null };
  expect(resolveMode(tidy, undefined, modes)).toBe("auto");
  expect(resolveMode(tidy, ["workspace"], modes)).toBe("off");
  expect(resolveMode(tidy, undefined, { ...modes, chatMode: "manual" })).toBe("manual");
  expect(resolveMode({ ...tidy, userMode: null }, undefined, null)).toBe("manual");
  // Its SKILL.md still limits what the plugin's choice gives it.
  expect(resolveMode({ ...tidy, modelInvocable: false }, ["chat"], { ...modes, chatMode: "auto" })).toBe("manual");
});

test("a server's mode is its plugin's most specific choice, else its own default", () => {
  const lab = { ...papersServer, name: "lab", mode: "manual" as const, defaultMode: "manual" as const };
  const modes = { workspaceMode: "off" as const, userMode: null, chatMode: "auto" as const };
  expect(serverMode(lab, modes)).toBe("auto");
  expect(serverMode(lab, modes, ["user", "workspace"])).toBe("off");
  expect(serverMode(lab, { workspaceMode: null, userMode: null, chatMode: null })).toBe("manual");
  expect(serverMode({ ...lab, configured: false, defaultMode: null }, modes)).toBeNull();
});

test("plugin filters count unfiltered rows and preserve mixed packages and server-only results", () => {
  const lab = plugin("deployment:lab", [], [{ ...papersServer, name: "lab", label: "Run batch" }]);
  const papers = plugin("builtin:papers", ["paper-search"], [papersServer]);
  const groups = pluginGroups(SKILLS, [lab, papers]);
  expect(showPluginSearch(pluginGroups(SKILLS, [papers]))).toBe(false);
  expect(showPluginSearch(groups)).toBe(true);
  const mcp = filterPlugins(groups, "MCP", "");
  expect(mcp.map((g) => g.plugin.id)).toEqual(["deployment:lab", "builtin:papers"]);
  expect(mcp[1].visibleSkills.map((s) => s.name)).toEqual(["paper-search"]);
  expect(filterPlugins(groups, "MCP", " run BATCH ")[0].plugin.id).toBe(lab.id);
  const skills = filterPlugins(groups, "Skills", "/paper");
  expect(skills).toHaveLength(1);
  expect(skills[0].plugin).toBe(papers);
  expect(skills[0].visibleServers).toEqual([]);
  expect(filterPlugins(groups, "All", "absent")).toEqual([]);
});

test("Auto uses personal modes before chat overrides, respecting skill and server restrictions", () => {
  const id = "workspace:checks";
  const checks = { ...plugin(id, [], [
    { ...papersServer, configured: false },
    { ...papersServer, approval: "awaiting" },
    papersServer,
  ]), userMode: "auto" as const, chatMode: "off" as const };
  const groups = pluginGroups([
    { ...skill("inspect", id), argumentHint: "lot id" },
    { ...skill("manual", id), modelInvocable: false },
    { ...skill("paused", id), userMode: "off" },
  ], [checks]);
  const [result] = filterPlugins(groups, "Auto", "");
  expect(result.visibleSkills.map((s) => s.name)).toEqual(["inspect"]);
  expect(result.visibleServers).toEqual([papersServer]);
  expect(filterPlugins(groups, "All", "LOT ID")[0].visibleSkills).toEqual(result.visibleSkills);
  expect(groups[0].skills).toHaveLength(3);
});

import { test, expect } from "@playwright/test";
import type { components } from "@knowledge-chatroom/contracts/generated/storage-api";
import {
  chosenLevels,
  filterPlugins,
  panelSections,
  pendingSkills,
  pluginGroups,
  type PluginInfo,
  resolveMode,
  serverMode,
  serverProblem,
  showPluginSearch,
} from "../../apps/web/src/components/workspace/plugin-groups";
import { proposalsAuthor } from "../../apps/web/src/components/workspace/fallback-labels";
import en from "../../apps/web/src/i18n/en.json";
import zh from "../../apps/web/src/i18n/zh-TW.json";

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

const sectionsOf = (skills: Parameters<typeof pluginGroups>[0], plugins: Parameters<typeof pluginGroups>[1], filter: Parameters<typeof filterPlugins>[1] = "All", query = "") => {
  const groups = pluginGroups(skills, plugins);
  const { folds, sections } = panelSections(groups, filterPlugins(groups, filter, query));
  return { folds, sections: sections.map((s) => [s.id, s.packages.map((g) => g.plugin.id), s.skills.map((k) => k.name), s.folder?.id ?? null]) };
};

test("few skills: tools and packages, then workflows", () => {
  const lab = plugin("deployment:lab", [], [{ ...papersServer, name: "lab" }]);
  const papers = plugin("builtin:papers", ["paper-search"], [papersServer]);
  expect(sectionsOf([...SKILLS, skill("sweep", "workspace:sweep")], [lab, papers])).toEqual({
    folds: false,
    sections: [
      // Servers without skills, a mixed plugin, and a workspace folder with one skill keep their headers.
      ["packages", ["deployment:lab", "builtin:papers", "workspace:sweep"], [], null],
      ["workflows", [], ["tldr", "report", "tidy"], "workspace:skills"],
    ],
  });
  // Nothing to show leaves the section out.
  expect(sectionsOf([skill("tldr", "builtin:tldr")], []).sections).toEqual([["workflows", [], ["tldr"], null]]);
});

test("from eight skills on the groups fold, whatever the filters leave", () => {
  const seven = [...SKILLS, ...["a", "b", "c"].map((n) => skill(n, "workspace:skills"))];
  expect(sectionsOf(seven, []).folds).toBe(false);
  const eight = [...seven, skill("d", "workspace:skills")];
  expect(sectionsOf(eight, [plugin("builtin:papers", ["paper-search"], [papersServer])])).toEqual({
    folds: true,
    sections: [
      ["packages", ["builtin:papers"], [], null],
      ["workspace", [], ["tidy", "a", "b", "c", "d"], "workspace:skills"],
      ["other", [], ["tldr", "report"], null],
    ],
  });
  expect(sectionsOf(eight, [], "All", "/tldr")).toEqual({ folds: true, sections: [["other", [], ["tldr"], null]] });
});

test("why a server gives no tools yet", () => {
  expect(serverProblem(papersServer)).toBeNull();
  expect(serverProblem({ ...papersServer, configured: false })).toBe("unconfigured");
  expect(serverProblem({ ...papersServer, configured: false, approval: "awaiting" })).toBe("awaiting");
  expect(serverProblem({ ...papersServer, configured: false, approval: "workspace" })).toBe("declared");
  expect(serverProblem({ ...papersServer, approval: "approved" })).toBeNull();
});

test("the levels where a plugin has a choice, the most specific first", () => {
  expect(chosenLevels({ workspaceMode: null, userMode: null, chatMode: null })).toEqual([]);
  expect(chosenLevels({ workspaceMode: "manual", userMode: "off", chatMode: null })).toEqual([
    { scope: "user", mode: "off" },
    { scope: "workspace", mode: "manual" },
  ]);
});

test("proposed skill changes count by folder, plugin folders too, and name one person only when all are theirs", () => {
  const alice = { mine: false, authorId: "a", authorName: "Alice" };
  const me = { mine: true, authorId: "me", authorName: "Me" };
  const change = (path: string, more = {}) => ({ node: null, path, ...alice, ...more });
  const pending = pendingSkills([
    change("skills/tidy/SKILL.md", me),
    change("skills/tidy/notes.md", me),
    change("plugins/lab/skills/tidy/SKILL.md"),
    change("plugins/lab/skills/tidy/notes.md", me),
    change("plugins/lab/README.md"),
    change("skills/weigh/SKILL.md"),
    change("skills/weigh/a.md", { authorId: "b", authorName: "Bob" }),
    change("skills/weigh/b.md"),
    change("skills/zip/SKILL.md"),
    change("notes/skills/x/SKILL.md"),
    change("skills/elsewhere/SKILL.md", { node: "n1" }),
  ]);
  expect(pending).toEqual([
    { folder: "plugins/lab/skills/tidy/", name: "tidy", inStudio: false, count: 2, author: null },
    { folder: "skills/tidy/", name: "tidy", inStudio: true, count: 2, author: { mine: true, name: "Me" } },
    { folder: "skills/weigh/", name: "weigh", inStudio: true, count: 3, author: null },
    { folder: "skills/zip/", name: "zip", inStudio: true, count: 1, author: { mine: false, name: "Alice" } },
  ]);

  const labels = (texts: typeof en.plugins) => pending.map((p) => proposalsAuthor((key) => texts[key], p.author));
  expect(labels(en.plugins)).toEqual(["Several people", "Your draft", "Several people", "Alice"]);
  expect(labels({ ...en.plugins, ...zh.plugins })).toEqual(["多位成員", "你的草稿", "多位成員", "Alice"]);
});

import { test, expect } from "@playwright/test";
import type { components } from "@knowledge-chatroom/contracts/generated/storage-api";
import {
  chatModeOverride,
  isServerPersonalAuto,
  isSkillPersonalAuto,
  organizePluginPanel,
  pendingSkillName,
  PLUGIN_GROUPING_THRESHOLD,
  PLUGIN_SEARCH_THRESHOLD,
  pluginGroups,
  resolveMode,
  serverMode,
  type PluginInfo,
} from "../../apps/web/src/components/workspace/plugin-groups";
import {
  persistCollapsedPluginGroups,
  readCollapsedPluginGroups,
  scopedStorage,
} from "../../apps/web/src/components/workspace/local-persistence";

type SkillInfo = components["schemas"]["SkillInfo"];

function skill(name: string, plugin: string, overrides: Partial<SkillInfo> = {}): SkillInfo {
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
    ...overrides,
  };
}

function plugin(
  id: string,
  skills: string[],
  servers: PluginInfo["servers"] = [],
  overrides: Partial<PluginInfo> = {},
): PluginInfo {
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
    ...overrides,
  };
}

const papersServer: PluginInfo["servers"][number] = {
  name: "papers",
  configured: true,
  label: "Search papers",
  chip: "Papers",
  mode: "auto",
  defaultMode: "auto",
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

test("MCP filter keeps server-only and mixed plugins; Skills filter lists all skills including mixed plugins", () => {
  const labServer: PluginInfo["servers"][number] = {
    ...papersServer,
    name: "lab",
    label: "Lab instruments",
    chip: "Lab",
  };
  const groups = pluginGroups(
    [
      skill("paper-search", "builtin:papers"),
      skill("tldr", "builtin:tldr"),
      skill("tidy", "workspace:skills"),
    ],
    [
      plugin("builtin:papers", ["paper-search"], [papersServer], { title: "Papers" }),
      plugin("deployment:lab", [], [labServer], { title: "Lab" }),
      plugin("builtin:tldr", ["tldr"]),
      plugin("workspace:skills", ["tidy"], [], { title: "Workspace skills" }),
    ],
  );

  const mcpView = organizePluginPanel(groups, "mcp", "");
  expect(mcpView.sections).toHaveLength(1);
  expect(summary(mcpView.sections[0].groups)).toEqual([
    ["builtin:papers", "Papers", ["paper-search"]],
    ["deployment:lab", "Lab", []],
  ]);

  const skillsView = organizePluginPanel(groups, "skills", "");
  expect(skillsView.flatSkills?.map((e) => [e.skill.name, e.plugin.id])).toEqual([
    ["paper-search", "builtin:papers"],
    ["tldr", "builtin:tldr"],
    ["tidy", "workspace:skills"],
  ]);
  expect(skillsView.counts).toEqual({ all: 4, mcp: 2, skills: 3, auto: 4 });
});

test("Auto filter matches personal mode (excluding chat override) and excludes unconfigured or awaiting servers", () => {
  const awaitingServer: PluginInfo["servers"][number] = {
    ...papersServer,
    name: "qms",
    configured: false,
    approval: "awaiting",
    mode: null,
    defaultMode: null,
    url: "https://qms.example.com/mcp",
  };
  const unconfiguredServer: PluginInfo["servers"][number] = {
    ...papersServer,
    name: "offline",
    configured: false,
    mode: null,
    defaultMode: null,
  };
  const labServer: PluginInfo["servers"][number] = {
    ...papersServer,
    name: "lab",
    defaultMode: "auto",
  };

  const tldr = skill("tldr", "builtin:tldr", { chatMode: "off", mode: "off" });
  const writeSkill = skill("write-skill", "builtin:write-skill", {
    modelInvocable: false,
    defaultMode: "manual",
    userMode: "auto",
    mode: "manual",
  });
  const wsOffSkill = skill("metrology", "workspace:skills", { defaultMode: "auto", mode: "off" });
  const qmsSkill = skill("draft-8d", "hub:qms", { defaultMode: "manual", mode: "manual" });

  const groups = pluginGroups(
    [tldr, writeSkill, wsOffSkill, qmsSkill],
    [
      plugin("builtin:tldr", ["tldr"]),
      plugin("builtin:write-skill", ["write-skill"]),
      plugin("workspace:skills", ["metrology"], [], { workspaceMode: "off" }),
      plugin("hub:qms", ["draft-8d"], [awaitingServer]),
      plugin("deployment:offline", [], [unconfiguredServer]),
      plugin("deployment:lab", [], [labServer]),
    ],
  );

  // Personal Auto + chat Off: still personally Auto, with chat override reported as "off".
  expect(isSkillPersonalAuto(tldr)).toBe(true);
  expect(chatModeOverride(tldr)).toBe("off");
  // modelInvocable=false downgrades auto to manual.
  expect(isSkillPersonalAuto(writeSkill)).toBe(false);
  // Awaiting or unconfigured servers are never Auto.
  expect(isServerPersonalAuto(awaitingServer, { workspaceMode: null, userMode: "auto", chatMode: null })).toBe(false);
  expect(isServerPersonalAuto(unconfiguredServer, { workspaceMode: null, userMode: "auto", chatMode: null })).toBe(false);
  expect(isServerPersonalAuto(labServer, { workspaceMode: null, userMode: null, chatMode: "off" })).toBe(true);

  const autoView = organizePluginPanel(groups, "auto", "");
  const shown = autoView.sections.flatMap((s) => summary(s.groups));
  expect(shown).toEqual([
    ["deployment:lab", "lab", []],
    ["builtin:tldr", "tldr", ["tldr"]],
  ]);
});

test("search covers skill name, description, argumentHint, plugin title, server name, and + menu label", () => {
  const labServer: PluginInfo["servers"][number] = {
    ...papersServer,
    name: "spc-db",
    label: "SPC Trend Monitor",
    chip: "SPC",
  };
  const groups = pluginGroups(
    [
      skill("metrology", "workspace:skills", {
        description: "Compute CPK and uniformity",
        argumentHint: "[wafer.csv]",
      }),
      skill("paper-search", "builtin:papers", { description: "Find citations" }),
    ],
    [
      plugin("builtin:papers", ["paper-search"], [papersServer], { title: "Academic Papers" }),
      plugin("deployment:spc", [], [labServer], { title: "Fab Telemetry" }),
      plugin("workspace:skills", ["metrology"]),
    ],
  );

  const ids = (q: string) =>
    organizePluginPanel(groups, "all", q).sections.flatMap((s) => s.groups.map((g) => g.plugin.id));

  expect(ids("wafer.csv")).toEqual(["workspace:skills"]);
  expect(ids("uniformity")).toEqual(["workspace:skills"]);
  expect(ids("Academic")).toEqual(["builtin:papers"]);
  expect(ids("spc-db")).toEqual(["deployment:spc"]);
  expect(ids("Trend Monitor")).toEqual(["deployment:spc"]);
});

test("search and collapsible grouping thresholds use unfiltered totals so searching never causes layout jumps", () => {
  // 5 items (< 6): no search, not collapsible.
  const five = pluginGroups(
    [
      skill("paper-search", "builtin:papers"),
      skill("tldr", "builtin:tldr"),
      skill("analysis", "builtin:analysis"),
      skill("write-skill", "builtin:write-skill"),
    ],
    [
      plugin("builtin:papers", ["paper-search"], [papersServer]),
      plugin("deployment:lab", [], [{ ...papersServer, name: "lab" }]),
      plugin("builtin:tldr", ["tldr"]),
      plugin("builtin:analysis", ["analysis"]),
      plugin("builtin:write-skill", ["write-skill"]),
    ],
  );
  expect(PLUGIN_SEARCH_THRESHOLD).toBe(6);
  expect(PLUGIN_GROUPING_THRESHOLD).toBe(8);
  const underAll = organizePluginPanel(five, "all", "");
  expect(underAll.showSearch).toBe(false);
  expect(underAll.collapsible).toBe(false);
  expect(underAll.sections.map((s) => s.label)).toEqual(["MCP & Plugins", "Skills"]);

  // 6 items (5 skills + 1 server-only plugin): search shows, still not collapsible (< 8 skills).
  const six = pluginGroups(
    [...five.flatMap((g) => g.skills), skill("extra-1", "workspace:skills")],
    [...five.map((g) => g.plugin), plugin("workspace:skills", ["extra-1"])],
  );
  const atSearch = organizePluginPanel(six, "all", "no-such-match");
  expect(atSearch.showSearch).toBe(true);
  expect(atSearch.collapsible).toBe(false);
  expect(atSearch.sections).toEqual([]);

  // 8 skills: collapsible grouping activates and stays true even when narrowed by search.
  const eightSkills = [
    skill("paper-search", "builtin:papers"),
    skill("tldr", "builtin:tldr"),
    skill("analysis", "builtin:analysis"),
    skill("s1", "workspace:skills"),
    skill("s2", "workspace:skills"),
    skill("s3", "workspace:skills"),
    skill("s4", "workspace:skills"),
    skill("s5", "workspace:skills"),
  ];
  const eight = pluginGroups(eightSkills, [
    plugin("builtin:papers", ["paper-search"], [papersServer]),
    plugin("builtin:tldr", ["tldr"]),
    plugin("builtin:analysis", ["analysis"]),
    plugin("workspace:skills", ["s1", "s2", "s3", "s4", "s5"]),
  ]);
  const full = organizePluginPanel(eight, "all", "");
  expect(full.showSearch).toBe(true);
  expect(full.collapsible).toBe(true);
  expect(full.sections.map((s) => s.id)).toEqual(["mcp-bundles", "workspace", "builtin-hub"]);

  const narrowed = organizePluginPanel(eight, "all", "s1");
  expect(narrowed.showSearch).toBe(true);
  expect(narrowed.collapsible).toBe(true);
  expect(narrowed.sections.map((s) => s.id)).toEqual(["workspace"]);
});

test("pendingSkillName recognizes both skills/<name>/ and plugins/<plugin>/skills/<name>/ proposals", () => {
  expect(pendingSkillName("skills/metrology/SKILL.md")).toBe("metrology");
  expect(pendingSkillName("skills/metrology/scripts/calc.py")).toBe("metrology");
  expect(pendingSkillName("plugins/fab-pack/skills/chamber-check/SKILL.md")).toBe("chamber-check");
  expect(pendingSkillName("plugins/fab-pack/.claude-plugin/plugin.json")).toBeNull();
  expect(pendingSkillName("README.md")).toBeNull();
});

test("collapsed plugin groups persist per user and workspace", () => {
  const backing = new Map<string, string>();
  const raw: Pick<Storage, "getItem" | "setItem" | "removeItem"> = {
    getItem: (k) => backing.get(k) ?? null,
    setItem: (k, v) => {
      backing.set(k, v);
    },
    removeItem: (k) => {
      backing.delete(k);
    },
  };
  const wsA = scopedStorage(raw, { user: "alice", workspace: "ws-a", isDefault: false });
  const wsB = scopedStorage(raw, { user: "alice", workspace: "ws-b", isDefault: false });

  persistCollapsedPluginGroups(wsA, ["workspace", "mcp-bundles"]);
  expect(readCollapsedPluginGroups(wsA)).toEqual(["mcp-bundles", "workspace"]);
  expect(readCollapsedPluginGroups(wsB)).toEqual([]);

  persistCollapsedPluginGroups(wsA, []);
  expect(readCollapsedPluginGroups(wsA)).toEqual([]);
});

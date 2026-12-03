import { test, expect } from "@playwright/test";
import type { components } from "@knowledge-chatroom/contracts/generated/storage-api";
import { pluginGroups, type PluginInfo } from "../../apps/web/src/components/workspace/plugin-groups";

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
  return { id, name, title: name, description: `The ${name} plugin`, version: null, source, skills, servers };
}

const papersServer = { name: "papers", configured: true, label: "Search papers", chip: "Papers", mode: "auto" as const };

const SKILLS = [
  skill("paper-search", "builtin:papers"),
  skill("tidy", "workspace:skills"),
  skill("tldr", "builtin:tldr"),
  skill("report", "hub:report"),
];

const summary = (groups: ReturnType<typeof pluginGroups>) =>
  groups.map((g) => [g.plugin.id, g.plugin.title, g.skills.map((s) => s.name)]);

test("with no plugin list yet, every skill shows under the plugin it names", () => {
  expect(summary(pluginGroups(SKILLS, []))).toEqual([
    ["builtin:papers", "papers", ["paper-search"]],
    ["builtin:tldr", "tldr", ["tldr"]],
    ["hub:report", "report", ["report"]],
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

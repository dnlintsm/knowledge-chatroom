import { test, expect } from "@playwright/test";
import { pendingPlugins } from "../../apps/web/src/components/workspace/plugin-groups";
import {
  AGENT_PLUGIN_MANIFEST,
  AGENT_PLUGIN_MCP_FILE,
  AGENT_PLUGIN_MCP_SCHEMA,
  AGENT_PLUGIN_SCHEMA,
  CLAUDE_PLUGIN_MANIFEST,
  CLAUDE_PLUGIN_MCP_FILE,
  applySavedFileToDraft,
  buildUpgradePluginFiles,
  captureDraftBaseShas,
  createStarterPluginFiles,
  findCollidingWorkspaceSkill,
  isSingleSkillSimplePackage,
  parsePluginPackage,
  pickAvailablePluginName,
  planStandaloneRetirement,
  planUpgradeWrites,
  rebaseDraftBaseShas,
  resolveExpectedSha,
  restoreSavedFilesOnRename,
  serializeMcpConfig,
  serializePluginManifest,
  syncStarterSkillOnPluginRename,
  validateMcpServers,
  type McpServerDraft,
  type PluginSavedFile,
} from "../../apps/web/src/components/workspace/plugin-studio-model";

test.describe("plugin-studio-model", () => {
  test("creates Agent Plugins 1.0 starter files by default with $schema and streamable-http", () => {
    const server: McpServerDraft = {
      id: "srv-0",
      name: "metrology",
      type: "streamable-http",
      url: "https://metrology.example.com/mcp",
      headers: [{ key: "X-Line", value: "fab-1" }],
      access: ["storage", "identity"],
    };
    const files = createStarterPluginFiles({
      name: "wafer-kit",
      description: "Wafer metrology workflow and MCP tools",
      version: "1.0.0",
      initialSkill: {
        name: "wafer-check",
        content: "---\nname: wafer-check\ndescription: Check wafer\n---\n\n# Wafer check\n",
      },
      servers: [server],
    });

    expect(Object.keys(files).sort()).toEqual([
      AGENT_PLUGIN_MCP_FILE,
      AGENT_PLUGIN_MANIFEST,
      "skills/wafer-check/SKILL.md",
    ]);

    const manifest = JSON.parse(files[AGENT_PLUGIN_MANIFEST]);
    expect(manifest).toEqual({
      $schema: AGENT_PLUGIN_SCHEMA,
      name: "wafer-kit",
      version: "1.0.0",
      description: "Wafer metrology workflow and MCP tools",
      extensions: {
        chatroom: {
          servers: {
            metrology: { access: ["identity", "storage"] },
          },
        },
      },
    });

    const mcp = JSON.parse(files[AGENT_PLUGIN_MCP_FILE]);
    expect(mcp).toEqual({
      $schema: AGENT_PLUGIN_MCP_SCHEMA,
      mcpServers: {
        metrology: {
          type: "streamable-http",
          url: "https://metrology.example.com/mcp",
          headers: { "X-Line": "fab-1" },
        },
      },
    });
  });

  test("round-trips Agent Plugins 1.0 manifests preserving extra fields and third-party extensions", () => {
    const rawManifest = JSON.stringify({
      $schema: AGENT_PLUGIN_SCHEMA,
      name: "wafer-kit",
      version: "2.1.0",
      description: "Inspect wafers",
      author: { name: "Process Team" },
      keywords: ["fab", "metrology"],
      extensions: {
        "com.vendor.client": { theme: "compact" },
        "io.knowledge-chatroom": {
          servers: { scale: { access: ["memory"] } },
        },
      },
    });
    const rawMcp = JSON.stringify({
      $schema: AGENT_PLUGIN_MCP_SCHEMA,
      mcpServers: {
        scale: { type: "streamable-http", url: "https://scale.example.com/mcp" },
      },
    });

    const parsed = parsePluginPackage({
      [AGENT_PLUGIN_MANIFEST]: rawManifest,
      [AGENT_PLUGIN_MCP_FILE]: rawMcp,
      "skills/weigh/SKILL.md": "---\nname: weigh\n---\n",
    });

    expect(parsed.format).toBe("agent-plugins");
    expect(parsed.manifestError).toBeNull();
    expect(parsed.mcpError).toBeNull();
    expect(parsed.skillNames).toEqual(["weigh"]);
    expect(parsed.servers).toHaveLength(1);
    expect(parsed.servers[0].access).toEqual(["memory"]);

    const reserialized = JSON.parse(serializePluginManifest(parsed.manifest, parsed.servers));
    expect(reserialized.author).toEqual({ name: "Process Team" });
    expect(reserialized.keywords).toEqual(["fab", "metrology"]);
    expect(reserialized.extensions["com.vendor.client"]).toEqual({ theme: "compact" });
    expect(reserialized.extensions["io.knowledge-chatroom"]).toEqual({
      servers: { scale: { access: ["memory"] } },
    });
  });

  test("reads and preserves Claude Code .claude-plugin/plugin.json and .mcp.json format", () => {
    const claudeSchema = "https://json.schemastore.org/claude-code-plugin-manifest.json";
    const parsed = parsePluginPackage({
      [CLAUDE_PLUGIN_MANIFEST]: JSON.stringify({
        $schema: claudeSchema,
        name: "legacy-kit",
        description: "Claude Code plugin",
        chatroom: { servers: { scale: { access: ["storage"] } } },
      }),
      [CLAUDE_PLUGIN_MCP_FILE]: JSON.stringify({
        mcpServers: {
          scale: { type: "http", url: "https://scale.example.com/mcp" },
        },
      }),
    });

    expect(parsed.format).toBe("claude-code");
    expect(parsed.manifestPath).toBe(CLAUDE_PLUGIN_MANIFEST);
    expect(parsed.mcpPath).toBe(CLAUDE_PLUGIN_MCP_FILE);
    expect(parsed.servers[0].type).toBe("streamable-http");

    const serializedManifest = JSON.parse(serializePluginManifest(parsed.manifest, parsed.servers));
    expect(serializedManifest.$schema).toBe(claudeSchema);
    expect(serializedManifest.chatroom).toEqual({ servers: { scale: { access: ["storage"] } } });

    const serializedMcp = JSON.parse(serializeMcpConfig(parsed.servers, "claude-code")!);
    expect(serializedMcp.$schema).toBeUndefined();
    expect(serializedMcp.mcpServers.scale.type).toBe("http");
  });

  test("validates MCP server rules matching plugin_catalog.py security boundaries", () => {
    const badServers: McpServerDraft[] = [
      {
        id: "1",
        name: "copilotkit",
        type: "streamable-http",
        url: "ftp://bad.example.com",
        headers: [
          { key: "X-Knowledge-Storage", value: "token" },
          { key: "X-Line", value: "${SECRET}" },
          { key: "x-line", value: "dup" },
        ],
        access: [],
      },
    ];
    const issues = validateMcpServers(badServers);
    expect(issues.map((i) => i.code)).toEqual([
      "invalidServerName",
      "invalidUrl",
      "duplicateHeader",
      "reservedHeader",
      "envVarNotAllowed",
    ]);

    const duplicate = validateMcpServers([
      { id: "1", name: "scale", type: "streamable-http", url: "https://a.example.com/mcp", headers: [], access: [] },
      { id: "2", name: "scale", type: "sse", url: "https://b.example.com/sse", headers: [], access: [] },
    ]);
    expect(duplicate.map((i) => i.code)).toEqual(["duplicateServerName"]);
  });

  test("preserves original draft base SHA across reloads, handles partial saves, in-flight edits, conflict rebase, and rename", () => {
    const initialShas = captureDraftBaseShas({}, ["plugin.json", "mcp.json"], (rel) =>
      rel === "plugin.json" ? "sha-v1" : null,
    );
    expect(initialShas).toEqual({ "plugin.json": "sha-v1", "mcp.json": null });

    // A second edit after the server advances to sha-v2 keeps sha-v1 so If-Match detects conflict.
    const afterSecondEdit = captureDraftBaseShas(initialShas, ["plugin.json"], () => "sha-v2");
    expect(afterSecondEdit["plugin.json"]).toBe("sha-v1");
    expect(resolveExpectedSha("plugin.json", afterSecondEdit, "sha-v2")).toBe("sha-v1");
    expect(resolveExpectedSha("mcp.json", afterSecondEdit, "sha-other")).toBeNull();

    // Rebasing after a 412 conflict updates every dirty file's base SHA to the newly loaded server SHA.
    const rebased = rebaseDraftBaseShas(
      { "plugin.json": '{"name":"kit","version":"1.1.0"}\n' },
      (rel) => (rel === "plugin.json" ? "sha-v2" : null),
    );
    expect(rebased).toEqual({ "plugin.json": "sha-v2" });

    // After plugin.json succeeds and mcp.json fails, plugin.json leaves drafts and records its new sha.
    const afterPartial = applySavedFileToDraft(
      {
        drafts: { "plugin.json": '{"name":"kit"}\n', "mcp.json": '{"mcpServers":{}}\n' },
        baseShas: afterSecondEdit,
        savedFiles: {} as Record<string, PluginSavedFile>,
      },
      "plugin.json",
      { path: "plugins/kit/plugin.json", content: '{"name":"kit"}\n', sha256: "sha-new" },
    );
    expect(Object.keys(afterPartial.drafts)).toEqual(["mcp.json"]);
    expect(afterPartial.baseShas).toEqual({ "mcp.json": null });
    expect(afterPartial.savedFiles["plugin.json"]?.sha256).toBe("sha-new");

    // Renaming a new plugin after a partial save moves written files back to drafts with null base SHAs.
    const renamed = restoreSavedFilesOnRename(afterPartial);
    expect(Object.keys(renamed.drafts).sort()).toEqual(["mcp.json", "plugin.json"]);
    expect(renamed.baseShas).toEqual({ "mcp.json": null, "plugin.json": null });
    expect(renamed.savedFiles).toEqual({});

    // Text typed while a save PUT is in flight is kept, and its expected If-Match sha advances to sha-sent.
    const afterInFlightEdit = applySavedFileToDraft(
      {
        drafts: { "plugin.json": '{"name":"kit","description":"first and more"}\n' },
        baseShas: { "plugin.json": "sha-v1" },
        savedFiles: {} as Record<string, PluginSavedFile>,
      },
      "plugin.json",
      {
        path: "plugins/kit/plugin.json",
        content: '{"name":"kit","description":"first"}\n',
        sha256: "sha-sent",
      },
      '{"name":"kit","description":"first"}\n',
    );
    expect(afterInFlightEdit.drafts["plugin.json"]).toBe(
      '{"name":"kit","description":"first and more"}\n',
    );
    expect(afterInFlightEdit.baseShas["plugin.json"]).toBe("sha-sent");
  });

  test("pendingPlugins resolves workspace:<manifestName> when folder name differs from manifest name", () => {
    const rows = pendingPlugins(
      [
        {
          node: null,
          path: "plugins/folder-a/plugin.json",
          mine: true,
          authorId: "u1",
          authorName: "Alice",
        },
      ],
      [{ plugin: "workspace:manifest-name", path: "plugins/folder-a/skills/s1/SKILL.md" }],
    );
    expect(rows).toEqual([
      {
        folder: "plugins/folder-a/",
        name: "manifest-name",
        pluginId: "workspace:manifest-name",
        count: 1,
        author: { mine: true, name: "Alice" },
      },
    ]);
  });

  test("isSingleSkillSimplePackage collapses manifest/MCP only for valid 1-skill 0-MCP packages", () => {
    const simple = parsePluginPackage({
      [AGENT_PLUGIN_MANIFEST]: JSON.stringify({ name: "etch-check", version: "1.0.0" }),
      "skills/etch-check/SKILL.md": "---\nname: etch-check\n---\n# Etch\n",
    });
    expect(isSingleSkillSimplePackage(simple, simple.servers, simple.manifest)).toBe(true);

    const multiSkill = parsePluginPackage({
      [AGENT_PLUGIN_MANIFEST]: JSON.stringify({ name: "etch-check", version: "1.0.0" }),
      "skills/a/SKILL.md": "---\nname: a\n---\n",
      "skills/b/SKILL.md": "---\nname: b\n---\n",
    });
    expect(isSingleSkillSimplePackage(multiSkill, multiSkill.servers, multiSkill.manifest)).toBe(false);

    const withMcp = parsePluginPackage({
      [AGENT_PLUGIN_MANIFEST]: JSON.stringify({ name: "etch-check", version: "1.0.0" }),
      [AGENT_PLUGIN_MCP_FILE]: JSON.stringify({
        mcpServers: { scale: { type: "streamable-http", url: "https://scale.example.com/mcp" } },
      }),
      "skills/etch-check/SKILL.md": "---\nname: etch-check\n---\n",
    });
    expect(isSingleSkillSimplePackage(withMcp, withMcp.servers, withMcp.manifest)).toBe(false);

    const brokenManifest = parsePluginPackage({
      [AGENT_PLUGIN_MANIFEST]: "{bad json",
      "skills/etch-check/SKILL.md": "---\nname: etch-check\n---\n",
    });
    expect(
      isSingleSkillSimplePackage(brokenManifest, brokenManifest.servers, brokenManifest.manifest),
    ).toBe(false);
  });

  test("buildUpgradePluginFiles wraps a legacy standalone skill and supporting files into Agent Plugins 1.0", () => {
    const files = buildUpgradePluginFiles({
      name: "handover-note",
      description: "Shift handover SOP",
      skillFiles: {
        "SKILL.md": "---\nname: handover-note\ndescription: Shift handover SOP\n---\n# Handover\n",
        "reference/template.md": "# Template\n",
        "../escape.md": "ignored",
      },
    });
    expect(Object.keys(files).sort()).toEqual([
      AGENT_PLUGIN_MANIFEST,
      "skills/handover-note/SKILL.md",
      "skills/handover-note/reference/template.md",
    ]);
    const manifest = JSON.parse(files[AGENT_PLUGIN_MANIFEST]);
    expect(manifest).toEqual({
      $schema: AGENT_PLUGIN_SCHEMA,
      name: "handover-note",
      version: "1.0.0",
      description: "Shift handover SOP",
    });
  });

  test("pickAvailablePluginName avoids taken plugin/skill names and reserved 'skills'", () => {
    expect(pickAvailablePluginName("metrology-check", [])).toBe("metrology-check");
    expect(
      pickAvailablePluginName("metrology-check", ["metrology-check", "metrology-check-2"]),
    ).toBe("metrology-check-3");
    expect(pickAvailablePluginName("skills", [])).toBe("skills-2");
  });

  test("syncStarterSkillOnPluginRename preserves sync after clearing the plugin name to empty", () => {
    const starterMd = "---\nname: new-plugin\ndescription: SOP\n---\n\n# Draft\n";
    const drafts: Record<string, string> = {
      [AGENT_PLUGIN_MANIFEST]: JSON.stringify({ name: "new-plugin", version: "1.0.0" }),
      "skills/new-plugin/SKILL.md": starterMd,
    };
    const baseShas: Record<string, string | null> = {
      [AGENT_PLUGIN_MANIFEST]: null,
      "skills/new-plugin/SKILL.md": null,
    };

    // Clearing the input (Select All + Backspace) must keep starterSkillName intact.
    const cleared = syncStarterSkillOnPluginRename({
      nextInputValue: "",
      starterSkillName: "new-plugin",
      skillNames: ["new-plugin"],
      drafts,
      baseShas,
      editedSkills: undefined,
      currentContentFor: (rel) => drafts[rel] ?? "",
    });
    expect(cleared?.synced).toBe(false);
    expect(cleared?.nextStarterSkillName).toBe("new-plugin");

    // Typing the replacement name then renames the starter skill folder & frontmatter.
    const renamed = syncStarterSkillOnPluginRename({
      nextInputValue: "wafer-kit",
      starterSkillName: cleared?.nextStarterSkillName,
      skillNames: ["new-plugin"],
      drafts: cleared?.drafts ?? drafts,
      baseShas: cleared?.baseShas ?? baseShas,
      editedSkills: cleared?.editedSkills,
      currentContentFor: (rel) => drafts[rel] ?? "",
    });
    expect(renamed?.synced).toBe(true);
    expect(renamed?.oldRel).toBe("skills/new-plugin/SKILL.md");
    expect(renamed?.newRel).toBe("skills/wafer-kit/SKILL.md");
    expect(renamed?.nextStarterSkillName).toBe("wafer-kit");
    expect(renamed?.drafts["skills/new-plugin/SKILL.md"]).toBeUndefined();
    expect(renamed?.drafts["skills/wafer-kit/SKILL.md"]).toContain("name: wafer-kit");
  });

  test("planStandaloneRetirement moves uncopied files into the plugin and removes SKILL.md last", () => {
    const steps = planStandaloneRetirement(
      [
        "skills/wafer-check/SKILL.md",
        "skills/wafer-check/reference/limits.png",
        "skills/wafer-check/reference/spec.md",
        "plugins/wafer-check/plugin.json",
        "plugins/wafer-check/skills/wafer-check/SKILL.md",
      ],
      "wafer-check",
      "plugins/wafer-check/skills/wafer-check/",
    );
    expect(steps).toEqual([
      {
        kind: "move",
        from: "skills/wafer-check/reference/limits.png",
        to: "plugins/wafer-check/skills/wafer-check/reference/limits.png",
      },
      {
        kind: "move",
        from: "skills/wafer-check/reference/spec.md",
        to: "plugins/wafer-check/skills/wafer-check/reference/spec.md",
      },
      {
        kind: "delete",
        from: "skills/wafer-check/SKILL.md",
      },
    ]);
  });

  test("findCollidingWorkspaceSkill detects standalone skills/ and workspace skill collisions", () => {
    expect(
      findCollidingWorkspaceSkill({
        skillNames: ["etch-check"],
        rootPaths: ["skills/etch-check/SKILL.md"],
        workspaceSkillNames: [],
      }),
    ).toBe("etch-check");
    expect(
      findCollidingWorkspaceSkill({
        skillNames: ["wafer-sop"],
        rootPaths: ["plugins/kit/plugin.json"],
        workspaceSkillNames: ["wafer-sop"],
      }),
    ).toBe("wafer-sop");
    expect(
      findCollidingWorkspaceSkill({
        skillNames: ["fresh-sop"],
        rootPaths: ["skills/other/SKILL.md"],
        workspaceSkillNames: ["other"],
      }),
    ).toBeNull();
  });

  test("planUpgradeWrites resumes interrupted upgrades without rewriting unchanged files", () => {
    const outFiles = {
      [AGENT_PLUGIN_MANIFEST]: '{"name":"wafer-check"}\n',
      "skills/wafer-check/SKILL.md": "---\nname: wafer-check\n---\n# Wafer\n",
    };

    const fresh = planUpgradeWrites("plugins/wafer-check/", outFiles, {});
    expect(fresh.resuming).toBe(false);
    expect(fresh.writes).toHaveLength(2);
    expect(fresh.writes.every((w) => w.expectedSha === null)).toBe(true);

    // After plugin.json succeeded and SKILL.md failed (e.g. 503), retrying only writes SKILL.md.
    const partialSaved: Record<string, PluginSavedFile> = {
      [AGENT_PLUGIN_MANIFEST]: {
        path: "plugins/wafer-check/plugin.json",
        content: outFiles[AGENT_PLUGIN_MANIFEST],
        sha256: "sha-manifest",
      },
    };
    const resumed = planUpgradeWrites("plugins/wafer-check/", outFiles, partialSaved);
    expect(resumed.resuming).toBe(true);
    expect(resumed.writes).toEqual([
      {
        rel: "skills/wafer-check/SKILL.md",
        path: "plugins/wafer-check/skills/wafer-check/SKILL.md",
        content: outFiles["skills/wafer-check/SKILL.md"],
        expectedSha: null,
      },
    ]);

    // If an already-written file's content changed before retry, carry its sha for If-Match.
    const modified = planUpgradeWrites(
      "plugins/wafer-check/",
      { ...outFiles, [AGENT_PLUGIN_MANIFEST]: '{"name":"wafer-check","version":"1.0.1"}\n' },
      partialSaved,
    );
    expect(modified.resuming).toBe(true);
    expect(modified.writes[0]).toEqual({
      rel: AGENT_PLUGIN_MANIFEST,
      path: "plugins/wafer-check/plugin.json",
      content: '{"name":"wafer-check","version":"1.0.1"}\n',
      expectedSha: "sha-manifest",
    });
  });
});

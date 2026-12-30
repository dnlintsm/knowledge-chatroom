import { test, expect } from "@playwright/test";
import {
  AGENT_PLUGIN_MANIFEST,
  AGENT_PLUGIN_MCP_FILE,
  AGENT_PLUGIN_MCP_SCHEMA,
  AGENT_PLUGIN_SCHEMA,
  CLAUDE_PLUGIN_MANIFEST,
  CLAUDE_PLUGIN_MCP_FILE,
  createStarterPluginFiles,
  parsePluginPackage,
  serializeMcpConfig,
  serializePluginManifest,
  validateMcpServers,
  type McpServerDraft,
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
    const parsed = parsePluginPackage({
      [CLAUDE_PLUGIN_MANIFEST]: JSON.stringify({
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
    expect(serializedManifest.$schema).toBeUndefined();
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
});

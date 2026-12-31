/**
 * Pure model, serialization, and validation helpers for Plugin Studio.
 *
 * Supports both Agent Plugins 1.0 (root `plugin.json` + `mcp.json`, default for
 * newly created plugins) and Claude Code's layout (`.claude-plugin/plugin.json`
 * + `.mcp.json`), matching the backend rules in `services/api/api/plugin_catalog.py`.
 */

import type { components } from "@knowledge-chatroom/contracts/generated/storage-api";
import {
  isValidSkillName,
  parseSkillSop,
  serializeSkillSop,
  slugifySkillName,
  type SkillSopDocument,
} from "./skill-sop";

type Schema = components["schemas"];
export type ServerAccess = Schema["ServerAccess"];
export type ManifestFormat = "agent-plugins" | "claude-code";
export type McpTransport = "streamable-http" | "sse";

export const AGENT_PLUGIN_SCHEMA = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json";
export const AGENT_PLUGIN_MCP_SCHEMA = "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json";
export const AGENT_PLUGIN_MANIFEST = "plugin.json";
export const CLAUDE_PLUGIN_MANIFEST = ".claude-plugin/plugin.json";
export const AGENT_PLUGIN_MCP_FILE = "mcp.json";
export const CLAUDE_PLUGIN_MCP_FILE = ".mcp.json";

export const ACCESS_KINDS: readonly ServerAccess[] = ["identity", "storage", "memory"];
export const MAX_MCP_SERVERS = 8;
export const MAX_MCP_URL = 2048;
export const MAX_MCP_HEADERS = 16;

const SERVER_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const URL_RE = /^https?:\/\/[^\s]+$/;
const RESERVED_SERVERS = new Set(["copilotkit"]);
const AGENT_HEADERS = new Set(["x-knowledge-user", "x-knowledge-storage", "x-knowledge-memory"]);
type ChatroomExtensionKey = "io.knowledge-chatroom" | "chatroom";

export interface McpHeaderEntry {
  key: string;
  value: string;
}

export interface McpServerDraft {
  id: string;
  name: string;
  type: McpTransport;
  url: string;
  headers: McpHeaderEntry[];
  access: ServerAccess[];
}

export interface PluginManifestDraft {
  format: ManifestFormat;
  name: string;
  description: string;
  version: string;
  /** Preserves untouched manifest fields (author, homepage, repository, license, keywords, etc.). */
  extra: Record<string, unknown>;
  /** Preserves untouched `extensions` namespaces in Agent Plugins 1.0 manifests. */
  otherExtensions: Record<string, unknown>;
  /** Extension key used for chatroom metadata in Agent Plugins 1.0 ("chatroom" or "io.knowledge-chatroom"). */
  chatroomExtensionKey: ChatroomExtensionKey;
  /** Server names referenced in chatroom.servers without a URL in mcp.json (e.g. built-in deployment servers). */
  staticServers: string[];
  /** Preserved token access lists for servers in staticServers (e.g. while mcp.json has a parse error). */
  staticServerAccess?: Record<string, ServerAccess[]>;
}

export interface ParsedPluginPackage {
  format: ManifestFormat;
  manifestPath: string;
  mcpPath: string;
  hasMcpFile: boolean;
  manifest: PluginManifestDraft;
  servers: McpServerDraft[];
  skillNames: string[];
  manifestError: string | null;
  mcpError: string | null;
}

export type McpValidationCode =
  | "maxServers"
  | "invalidServerName"
  | "duplicateServerName"
  | "invalidUrl"
  | "envVarNotAllowed"
  | "reservedHeader"
  | "duplicateHeader"
  | "maxHeaders";

export interface McpValidationIssue {
  code: McpValidationCode;
  serverIndex?: number;
  serverName?: string;
}

export function manifestPathFor(format: ManifestFormat): string {
  return format === "agent-plugins" ? AGENT_PLUGIN_MANIFEST : CLAUDE_PLUGIN_MANIFEST;
}

export function mcpPathFor(format: ManifestFormat): string {
  return format === "agent-plugins" ? AGENT_PLUGIN_MCP_FILE : CLAUDE_PLUGIN_MCP_FILE;
}

export function detectManifestFormat(paths: Iterable<string>): ManifestFormat {
  const set = new Set(paths);
  if (set.has(AGENT_PLUGIN_MANIFEST)) return "agent-plugins";
  if (set.has(CLAUDE_PLUGIN_MANIFEST)) return "claude-code";
  return "agent-plugins";
}

export function detectMcpPath(paths: Iterable<string>, format: ManifestFormat): string {
  const set = new Set(paths);
  const preferred = format === "claude-code" ? [CLAUDE_PLUGIN_MCP_FILE, AGENT_PLUGIN_MCP_FILE] : [AGENT_PLUGIN_MCP_FILE, CLAUDE_PLUGIN_MCP_FILE];
  for (const candidate of preferred) {
    if (set.has(candidate)) return candidate;
  }
  return mcpPathFor(format);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseAccessList(value: unknown): ServerAccess[] {
  if (!isPlainObject(value) || !Array.isArray(value.access)) return [];
  return ACCESS_KINDS.filter((k) => (value.access as unknown[]).includes(k));
}

export function discoverPluginSkills(paths: Iterable<string>): string[] {
  const names = new Set<string>();
  for (const path of paths) {
    const match = /^skills\/([^/]+)\/SKILL\.md$/.exec(path);
    if (match) names.add(match[1]);
  }
  return [...names].sort((a, b) => a.localeCompare(b));
}

export function emptyManifestDraft(
  name = "",
  format: ManifestFormat = "agent-plugins",
): PluginManifestDraft {
  return {
    format,
    name,
    description: "",
    version: "1.0.0",
    extra: {},
    otherExtensions: {},
    chatroomExtensionKey: "chatroom",
    staticServers: [],
  };
}

export function parsePluginPackage(
  files: Record<string, string>,
  fallbackName = "",
): ParsedPluginPackage {
  const paths = Object.keys(files);
  const format = detectManifestFormat(paths);
  const manifestPath = manifestPathFor(format);
  const mcpPath = detectMcpPath(paths, format);
  const hasMcpFile = mcpPath in files;
  const skillNames = discoverPluginSkills(paths);

  let manifest = emptyManifestDraft(fallbackName, format);
  let manifestError: string | null = null;
  const accessByServer: Record<string, ServerAccess[]> = {};
  const declaredInManifest = new Set<string>();

  if (manifestPath in files) {
    try {
      const parsed: unknown = JSON.parse(files[manifestPath]);
      if (!isPlainObject(parsed)) {
        manifestError = "plugin.json must be a JSON object";
      } else {
        const extra: Record<string, unknown> = {};
        const excluded = new Set(
          format === "agent-plugins"
            ? ["$schema", "name", "description", "version", "chatroom", "extensions"]
            : ["name", "description", "version", "chatroom", "extensions"],
        );
        for (const [k, v] of Object.entries(parsed)) {
          if (!excluded.has(k)) {
            extra[k] = v;
          }
        }
        const otherExtensions: Record<string, unknown> = {};
        let chatroomObj: Record<string, unknown> | null = null;
        let chatroomExtensionKey: ChatroomExtensionKey = "chatroom";

        if (isPlainObject(parsed.chatroom)) {
          chatroomObj = parsed.chatroom;
        }
        if (isPlainObject(parsed.extensions)) {
          for (const [ns, val] of Object.entries(parsed.extensions)) {
            if (
              (ns === "io.knowledge-chatroom" || ns === "chatroom") &&
              isPlainObject(val) &&
              chatroomObj === null
            ) {
              chatroomObj = val;
              chatroomExtensionKey = ns;
            } else if (ns !== "io.knowledge-chatroom" && ns !== "chatroom") {
              otherExtensions[ns] = val;
            }
          }
        }

        if (chatroomObj && isPlainObject(chatroomObj.servers)) {
          for (const [srvName, srvCfg] of Object.entries(chatroomObj.servers)) {
            declaredInManifest.add(srvName);
            const acc = parseAccessList(srvCfg);
            if (acc.length > 0) accessByServer[srvName] = acc;
          }
        }

        manifest = {
          format,
          name: typeof parsed.name === "string" ? parsed.name : fallbackName,
          description: typeof parsed.description === "string" ? parsed.description : "",
          version: typeof parsed.version === "string" ? parsed.version : "",
          extra,
          otherExtensions,
          chatroomExtensionKey,
          staticServers: [],
        };
      }
    } catch {
      manifestError = `${manifestPath} is not valid JSON`;
    }
  }

  const servers: McpServerDraft[] = [];
  let mcpError: string | null = null;
  const mcpServerNames = new Set<string>();

  if (hasMcpFile) {
    try {
      const parsed: unknown = JSON.parse(files[mcpPath]);
      if (!isPlainObject(parsed) || !isPlainObject(parsed.mcpServers)) {
        mcpError = `${mcpPath} must contain a "mcpServers" object`;
      } else {
        let idx = 0;
        for (const [srvName, entry] of Object.entries(parsed.mcpServers)) {
          mcpServerNames.add(srvName);
          if (!isPlainObject(entry)) {
            mcpError = `${mcpPath}: ${srvName} must be an object`;
            continue;
          }
          const rawType = entry.type;
          const transport: McpTransport = rawType === "sse" ? "sse" : "streamable-http";
          const headers: McpHeaderEntry[] = [];
          if (isPlainObject(entry.headers)) {
            for (const [hk, hv] of Object.entries(entry.headers)) {
              headers.push({ key: hk, value: typeof hv === "string" ? hv : String(hv ?? "") });
            }
          }
          servers.push({
            id: `srv-${idx++}`,
            name: srvName,
            type: transport,
            url: typeof entry.url === "string" ? entry.url : "",
            headers,
            access: accessByServer[srvName] ?? [],
          });
        }
      }
    } catch {
      mcpError = `${mcpPath} is not valid JSON`;
    }
  }

  const unmatchedServers = [...declaredInManifest].filter((n) => !mcpServerNames.has(n));
  const staticServerAccess: Record<string, ServerAccess[]> = {};
  for (const name of unmatchedServers) {
    if (accessByServer[name]?.length) staticServerAccess[name] = accessByServer[name];
  }

  manifest = {
    ...manifest,
    staticServers: unmatchedServers,
    staticServerAccess,
  };

  return {
    format,
    manifestPath,
    mcpPath,
    hasMcpFile,
    manifest,
    servers,
    skillNames,
    manifestError,
    mcpError,
  };
}

export function serializePluginManifest(
  manifest: PluginManifestDraft,
  servers: McpServerDraft[],
): string {
  const out: Record<string, unknown> = {};
  if (manifest.format === "agent-plugins") {
    out.$schema = AGENT_PLUGIN_SCHEMA;
  } else if (typeof manifest.extra.$schema === "string") {
    out.$schema = manifest.extra.$schema;
  }
  if (manifest.name.trim()) out.name = manifest.name.trim();
  if (manifest.version.trim()) out.version = manifest.version.trim();
  if (manifest.description.trim()) out.description = manifest.description.trim();

  for (const [k, v] of Object.entries(manifest.extra)) {
    if (k === "$schema" && manifest.format === "agent-plugins") continue;
    if (!(k in out)) out[k] = v;
  }

  const chatroomServers: Record<string, Record<string, unknown>> = {};
  for (const staticName of manifest.staticServers) {
    const savedAccess = ACCESS_KINDS.filter((k) =>
      (manifest.staticServerAccess?.[staticName] ?? []).includes(k),
    );
    chatroomServers[staticName] = savedAccess.length > 0 ? { access: savedAccess } : {};
  }
  for (const srv of servers) {
    const trimmed = srv.name.trim();
    if (!trimmed) continue;
    const access = ACCESS_KINDS.filter((k) => srv.access.includes(k));
    if (access.length > 0) {
      chatroomServers[trimmed] = { access };
    }
  }

  const hasChatroomServers = Object.keys(chatroomServers).length > 0;
  if (manifest.format === "agent-plugins") {
    const extensions: Record<string, unknown> = { ...manifest.otherExtensions };
    if (hasChatroomServers) {
      extensions[manifest.chatroomExtensionKey] = { servers: chatroomServers };
    }
    if (Object.keys(extensions).length > 0) {
      out.extensions = extensions;
    }
  } else if (hasChatroomServers) {
    out.chatroom = { servers: chatroomServers };
  }

  return `${JSON.stringify(out, null, 2)}\n`;
}

export function serializeMcpConfig(
  servers: McpServerDraft[],
  format: ManifestFormat,
  options: { allowEmpty?: boolean } = {},
): string | null {
  if (servers.length === 0 && !options.allowEmpty) return null;
  const mcpServers: Record<string, Record<string, unknown>> = {};
  for (const srv of servers) {
    const name = srv.name.trim();
    if (!name) continue;
    const entry: Record<string, unknown> = {
      type: format === "agent-plugins" ? srv.type : srv.type === "streamable-http" ? "http" : "sse",
      url: srv.url.trim(),
    };
    const headers: Record<string, string> = {};
    for (const h of srv.headers) {
      const k = h.key.trim();
      if (k) headers[k] = h.value;
    }
    if (Object.keys(headers).length > 0) {
      entry.headers = headers;
    }
    mcpServers[name] = entry;
  }
  const doc: Record<string, unknown> =
    format === "agent-plugins"
      ? { $schema: AGENT_PLUGIN_MCP_SCHEMA, mcpServers }
      : { mcpServers };
  return `${JSON.stringify(doc, null, 2)}\n`;
}

export function validateMcpServers(servers: McpServerDraft[]): McpValidationIssue[] {
  const issues: McpValidationIssue[] = [];
  if (servers.length > MAX_MCP_SERVERS) {
    issues.push({ code: "maxServers" });
  }
  const seenNames = new Set<string>();
  servers.forEach((srv, idx) => {
    const name = srv.name.trim();
    if (!SERVER_NAME_RE.test(name) || RESERVED_SERVERS.has(name)) {
      issues.push({ code: "invalidServerName", serverIndex: idx, serverName: name });
    } else if (seenNames.has(name)) {
      issues.push({ code: "duplicateServerName", serverIndex: idx, serverName: name });
    } else {
      seenNames.add(name);
    }

    const url = srv.url.trim();
    if (!url || url.length > MAX_MCP_URL || !URL_RE.test(url)) {
      issues.push({ code: "invalidUrl", serverIndex: idx, serverName: name });
    }

    const activeHeaders = srv.headers.filter((h) => h.key.trim() !== "");
    if (activeHeaders.length > MAX_MCP_HEADERS) {
      issues.push({ code: "maxHeaders", serverIndex: idx, serverName: name });
    }

    const lowerKeys = new Set<string>();
    let hasDuplicate = false;
    let hasReserved = false;
    let hasEnvVar = url.includes("${");
    for (const h of activeHeaders) {
      const key = h.key.trim();
      const lower = key.toLowerCase();
      if (lowerKeys.has(lower)) hasDuplicate = true;
      lowerKeys.add(lower);
      if (AGENT_HEADERS.has(lower)) hasReserved = true;
      if (key.includes("${") || h.value.includes("${")) hasEnvVar = true;
    }
    if (hasDuplicate) issues.push({ code: "duplicateHeader", serverIndex: idx, serverName: name });
    if (hasReserved) issues.push({ code: "reservedHeader", serverIndex: idx, serverName: name });
    if (hasEnvVar) issues.push({ code: "envVarNotAllowed", serverIndex: idx, serverName: name });
  });
  return issues;
}

export function createStarterPluginFiles(options: {
  name: string;
  description?: string;
  version?: string;
  format?: ManifestFormat;
  initialSkill?: { name: string; content: string } | null;
  servers?: McpServerDraft[];
}): Record<string, string> {
  const format = options.format ?? "agent-plugins";
  const servers = options.servers ?? [];
  const manifest: PluginManifestDraft = {
    ...emptyManifestDraft(options.name, format),
    description: options.description ?? "",
    version: options.version ?? "1.0.0",
  };
  const files: Record<string, string> = {
    [manifestPathFor(format)]: serializePluginManifest(manifest, servers),
  };
  const mcpText = serializeMcpConfig(servers, format);
  if (mcpText !== null) {
    files[mcpPathFor(format)] = mcpText;
  }
  if (options.initialSkill) {
    files[`skills/${options.initialSkill.name}/SKILL.md`] = options.initialSkill.content;
  }
  return files;
}

/**
 * Returns true when a plugin package holds a single SOP skill with no MCP
 * servers and valid JSON, so Plugin Studio can keep manifest/MCP chrome
 * collapsed until needed.
 */
export function isSingleSkillSimplePackage(
  pkg: Pick<ParsedPluginPackage, "skillNames" | "manifestError" | "mcpError">,
  servers: readonly McpServerDraft[],
  manifest: Pick<PluginManifestDraft, "staticServers">,
): boolean {
  return (
    pkg.skillNames.length === 1 &&
    servers.length === 0 &&
    manifest.staticServers.length === 0 &&
    pkg.manifestError === null &&
    pkg.mcpError === null
  );
}

/**
 * Builds an Agent Plugins 1.0 package file map from a legacy standalone
 * `skills/<name>/` folder's relative text files (SKILL.md, reference/*, etc.).
 */
export function buildUpgradePluginFiles(options: {
  name: string;
  description?: string;
  version?: string;
  skillFiles: Record<string, string>;
}): Record<string, string> {
  const manifest: PluginManifestDraft = {
    ...emptyManifestDraft(options.name, "agent-plugins"),
    description: options.description ?? "",
    version: options.version ?? "1.0.0",
  };
  const files: Record<string, string> = {
    [AGENT_PLUGIN_MANIFEST]: serializePluginManifest(manifest, []),
  };
  for (const [rel, content] of Object.entries(options.skillFiles)) {
    const clean = rel.replace(/^\/+/, "");
    if (!clean || clean.includes("..")) continue;
    files[`skills/${options.name}/${clean}`] = content;
  }
  return files;
}


export interface PluginSavedFile {
  /** Full workspace path written (e.g. "plugins/wafer-kit/plugin.json"). */
  path: string;
  content: string;
  sha256: string | null;
}

/**
 * Records the server sha256 (or null for a new file) the first time each relative
 * path enters a draft, preserving it across tab switches and background reloads.
 */
export function captureDraftBaseShas(
  prevBaseShas: Record<string, string | null>,
  editedPaths: Iterable<string>,
  currentServerSha: (rel: string) => string | null,
): Record<string, string | null> {
  let next: Record<string, string | null> | null = null;
  for (const rel of editedPaths) {
    if (rel in prevBaseShas) continue;
    if (!next) next = { ...prevBaseShas };
    next[rel] = currentServerSha(rel);
  }
  return next ?? prevBaseShas;
}

/**
 * Returns the If-Match sha256 for a file write, preferring the snapshot captured
 * when the draft started over any newer sha loaded later.
 */
export function resolveExpectedSha(
  rel: string,
  baseShas: Record<string, string | null>,
  loadedSha: string | null,
): string | null {
  if (rel in baseShas) return baseShas[rel];
  return loadedSha || null;
}

/**
 * Rebases every currently dirty file's expected sha256 onto the latest loaded
 * server version so the user can retry saving after reviewing a 412 conflict.
 */
export function rebaseDraftBaseShas(
  drafts: Record<string, string>,
  currentServerSha: (rel: string) => string | null,
): Record<string, string | null> {
  const next: Record<string, string | null> = {};
  for (const rel of Object.keys(drafts)) {
    next[rel] = currentServerSha(rel);
  }
  return next;
}

/**
 * Updates draft maps immediately after one file in a multi-file save succeeds.
 * Drops the file's draft only when it still equals `expectedDraftContent` (the
 * text captured before the PUT started); if the user typed more while the PUT
 * was in flight, preserves their newer text and advances its If-Match sha.
 */
export function applySavedFileToDraft<
  T extends {
    drafts: Record<string, string>;
    baseShas: Record<string, string | null>;
    savedFiles: Record<string, PluginSavedFile>;
  },
>(prev: T, rel: string, saved: PluginSavedFile, expectedDraftContent = saved.content): T {
  const nextDrafts = { ...prev.drafts };
  const nextBaseShas = { ...prev.baseShas };
  if (!(rel in nextDrafts) || nextDrafts[rel] === expectedDraftContent) {
    delete nextDrafts[rel];
    delete nextBaseShas[rel];
  } else {
    nextBaseShas[rel] = saved.sha256;
  }
  return {
    ...prev,
    drafts: nextDrafts,
    baseShas: nextBaseShas,
    savedFiles: { ...prev.savedFiles, [rel]: saved },
  };
}

/**
 * When a new plugin is renamed after a partially completed save, move the
 * previously written files back into drafts with null base SHAs so the new
 * target folder creates all files cleanly with If-None-Match: *.
 */
export function restoreSavedFilesOnRename<
  T extends {
    drafts: Record<string, string>;
    baseShas: Record<string, string | null>;
    savedFiles: Record<string, PluginSavedFile>;
  },
>(prev: T): T {
  const entries = Object.entries(prev.savedFiles);
  if (entries.length === 0) return prev;
  const nextDrafts = { ...prev.drafts };
  const nextBaseShas: Record<string, string | null> = {};
  for (const rel of Object.keys(nextDrafts)) {
    nextBaseShas[rel] = null;
  }
  for (const [rel, saved] of entries) {
    if (!(rel in nextDrafts)) {
      nextDrafts[rel] = saved.content;
    }
    nextBaseShas[rel] = null;
  }
  return {
    ...prev,
    drafts: nextDrafts,
    baseShas: nextBaseShas,
    savedFiles: {},
  };
}

/**
 * Picks a free plugin/skill slug from `baseName` (`baseName`, `baseName-2`, ...)
 * avoiding any existing plugin, skill, or reserved `"skills"` name.
 */
export function pickAvailablePluginName(
  baseName: string,
  takenNames: Iterable<string>,
): string {
  const taken = new Set<string>(["skills"]);
  for (const name of takenNames) {
    if (name) taken.add(name);
  }
  const base = slugifySkillName(baseName) || "new-plugin";
  let candidate = base;
  let n = 2;
  while (taken.has(candidate)) {
    candidate = `${base}-${n++}`;
  }
  return candidate;
}

export interface StarterSkillRenameResult {
  synced: boolean;
  oldRel?: string;
  newRel?: string;
  nextStarterSkillName?: string;
  drafts: Record<string, string>;
  baseShas: Record<string, string | null>;
  editedSkills?: Record<string, SkillSopDocument>;
}

/**
 * Keeps a brand-new plugin's single starter skill folder and frontmatter `name`
 * synced when the user renames the plugin—even if they clear the name input to
 * empty before typing a replacement.
 */
export function syncStarterSkillOnPluginRename(options: {
  nextInputValue: string;
  starterSkillName: string | undefined;
  skillNames: readonly string[];
  drafts: Record<string, string>;
  baseShas: Record<string, string | null>;
  editedSkills: Record<string, SkillSopDocument> | undefined;
  currentContentFor: (rel: string) => string;
}): StarterSkillRenameResult | null {
  const {
    nextInputValue,
    starterSkillName,
    skillNames,
    drafts,
    baseShas,
    editedSkills,
    currentContentFor,
  } = options;
  if (!starterSkillName || skillNames.length !== 1 || skillNames[0] !== starterSkillName) {
    return null;
  }
  const nextSlug = slugifySkillName(nextInputValue);
  if (!nextSlug || nextSlug === starterSkillName || !isValidSkillName(nextSlug) || nextSlug === "skills") {
    return {
      synced: false,
      nextStarterSkillName: starterSkillName,
      drafts,
      baseShas,
      editedSkills,
    };
  }
  const oldRel = `skills/${starterSkillName}/SKILL.md`;
  const newRel = `skills/${nextSlug}/SKILL.md`;
  const oldDoc = editedSkills?.[starterSkillName] ?? parseSkillSop(currentContentFor(oldRel), starterSkillName);
  const nextDoc: SkillSopDocument = { ...oldDoc, name: nextSlug };
  const nextDrafts = { ...drafts };
  const nextBaseShas = { ...baseShas };
  delete nextDrafts[oldRel];
  delete nextBaseShas[oldRel];
  nextDrafts[newRel] = serializeSkillSop(nextDoc);
  nextBaseShas[newRel] = null;
  const nextEditedSkills: Record<string, SkillSopDocument> = { ...(editedSkills ?? {}) };
  delete nextEditedSkills[starterSkillName];
  nextEditedSkills[nextSlug] = nextDoc;
  return {
    synced: true,
    oldRel,
    newRel,
    nextStarterSkillName: nextSlug,
    drafts: nextDrafts,
    baseShas: nextBaseShas,
    editedSkills: nextEditedSkills,
  };
}

export function upgradeProposalNote(skillName: string): string {
  return `Upgrade skill ${skillName} to plugin`;
}

export interface StandaloneRetireStep {
  kind: "move" | "delete";
  from: string;
  to?: string;
}

/**
 * Plans how to retire a legacy standalone `skills/<skillName>/` folder once
 * `pluginSkillPrefix` (`plugins/<plugin>/skills/<skillName>/`) exists:
 * - Files present only in `skills/<skillName>/` (for example binaries or >1 MB
 *   files omitted from a proposal) are moved into the plugin via rename so no
 *   data is lost.
 * - Files already present in the plugin are deleted from `skills/<skillName>/`.
 * `SKILL.md` is always last so a partial failure keeps the legacy skill visible.
 */
export function planStandaloneRetirement(
  rootPaths: readonly string[],
  skillName: string,
  pluginSkillPrefix: string,
): StandaloneRetireStep[] {
  const standalonePrefix = `skills/${skillName}/`;
  const existingInPlugin = new Set<string>();
  for (const path of rootPaths) {
    if (path.startsWith(pluginSkillPrefix)) {
      existingInPlugin.add(path.slice(pluginSkillPrefix.length));
    }
  }
  const legacyPaths = rootPaths
    .filter((p) => p.startsWith(standalonePrefix))
    .sort(
      (a, b) =>
        Number(a === `${standalonePrefix}SKILL.md`) -
        Number(b === `${standalonePrefix}SKILL.md`),
    );
  return legacyPaths.map((from) => {
    const rel = from.slice(standalonePrefix.length);
    if (!existingInPlugin.has(rel)) {
      return { kind: "move", from, to: `${pluginSkillPrefix}${rel}` };
    }
    return { kind: "delete", from };
  });
}

/**
 * Returns the first bundled skill name that collides with an existing workspace
 * standalone `skills/<name>/` folder (or another workspace skill of the same
 * name), which would shadow the new plugin's skill in the catalog.
 */
export function findCollidingWorkspaceSkill(options: {
  skillNames: readonly string[];
  rootPaths: readonly string[];
  workspaceSkillNames: Iterable<string>;
}): string | null {
  const taken = new Set<string>();
  for (const name of options.workspaceSkillNames) {
    if (name) taken.add(name);
  }
  for (const path of options.rootPaths) {
    const match = /^skills\/([^/]+)\//.exec(path);
    if (match) taken.add(match[1]);
  }
  for (const name of options.skillNames) {
    if (taken.has(name)) return name;
  }
  return null;
}

export interface UpgradeWriteItem {
  rel: string;
  path: string;
  content: string;
  /** Expected If-Match sha when updating a file already written during an interrupted upgrade, or null to create with If-None-Match: *. */
  expectedSha: string | null;
}

/**
 * Plans which files still need to be written for a standalone-to-plugin upgrade.
 * Files already written to `prefix` with matching content in an earlier interrupted
 * attempt are skipped, while modified ones carry their recorded sha for If-Match.
 */
export function planUpgradeWrites(
  prefix: string,
  outFiles: Record<string, string>,
  savedFiles: Record<string, PluginSavedFile>,
): { resuming: boolean; writes: UpgradeWriteItem[] } {
  const resuming = Object.values(savedFiles).some((saved) => saved.path.startsWith(prefix));
  const writes: UpgradeWriteItem[] = [];
  for (const [rel, content] of Object.entries(outFiles)) {
    const path = `${prefix}${rel}`;
    const saved = savedFiles[rel];
    if (saved && saved.path === path) {
      if (saved.content === content) continue;
      writes.push({ rel, path, content, expectedSha: saved.sha256 });
    } else {
      writes.push({ rel, path, content, expectedSha: null });
    }
  }
  return { resuming, writes };
}


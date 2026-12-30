/**
 * Lossless translation between standard Agent Skills SKILL.md files and a
 * plain-language Process SOP document model for manufacturing / process
 * engineers, plus starter SOP templates.
 */

import type { Messages } from "@/i18n/messages";

export interface SkillSopSection {
  id: string;
  heading: string;
  body: string;
}

export interface SkillSopDocument {
  name: string;
  description: string;
  argumentHint: string;
  modelInvocable: boolean;
  userInvocable: boolean;
  /** Preserves any untouched frontmatter blocks verbatim (e.g. nested metadata maps, allowed-tools). */
  extraFrontmatterLines: string[];
  title: string;
  /** Optional introductory lines before the first `##` section. */
  intro: string;
  sections: SkillSopSection[];
}

/** Keep the exact form fields alongside the normalized Markdown until the draft is replaced. */
export function sopDraft(doc: SkillSopDocument, files: Record<string, string> = {}) {
  const drafts: Record<string, string> = { ...files, "SKILL.md": serializeSkillSop(doc) };
  return { editedSop: doc, drafts };
}

export interface ProcessSkillTemplate {
  id: string;
  label: string;
  summary: string;
  suggestedName: string;
  doc: Omit<SkillSopDocument, "name">;
}

const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const FRONTMATTER_RE = /^\ufeff?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const FRONTMATTER_BLOCK_RE = /^(\ufeff?---)(\r?\n)([\s\S]*?)(\r?\n---(?:\r?\n|$))/;
const EMPTY_FRONTMATTER_RE = /^(\ufeff?---)(\r?\n)(---(?:\r?\n|$))/;
const TOP_LEVEL_FIELD_RE = /^([A-Za-z][A-Za-z0-9_-]*)\s*:(.*)$/;
const QUOTED_RE = /^(['"])([\s\S]*)\1$/;

export function isValidSkillName(name: string): boolean {
  return SKILL_NAME_RE.test(name);
}

/** Turns a free-form title or identifier into a valid kebab-case skill name (or "" if no ASCII slug). */
export function slugifySkillName(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/g, "");
}

function unquote(value: string): string {
  const trimmed = value.trim();
  const match = QUOTED_RE.exec(trimmed);
  if (!match) return trimmed;
  const quote = match[1];
  const inner = match[2];
  return quote === '"' ? inner.replace(/\\"/g, '"').replace(/\\\\/g, "\\") : inner;
}

function formatYamlValue(value: string): string {
  const singleLine = value.replace(/\r?\n+/g, " ").trim();
  if (!singleLine) return '""';
  // Quote if it could confuse simple YAML parsers (colons, brackets, leading special chars).
  if (/[:#[\]{}&*!|>'"%@`,?]/.test(singleLine) || /^\s|\s$/.test(singleLine)) {
    return JSON.stringify(singleLine);
  }
  return singleLine;
}

/** Returns the unquoted top-level frontmatter `name` field when present and non-empty, or null. */
export function frontmatterSkillName(markdown: string): string | null {
  const fmMatch = FRONTMATTER_RE.exec(markdown.replace(/\r\n/g, "\n"));
  if (!fmMatch) return null;
  let found: string | null = null;
  for (const line of fmMatch[1].split("\n")) {
    const m = TOP_LEVEL_FIELD_RE.exec(line);
    if (m && m[1].toLowerCase() === "name") {
      const value = unquote(m[2]);
      found = value || null;
    }
  }
  return found;
}

/**
 * Updates only the frontmatter `name:` line (adding it if missing) while
 * leaving other frontmatter lines, line endings, and body text untouched.
 */
export function withSkillName(markdown: string, name: string): string {
  const cleanName = name.trim();
  const nameLine = `name: ${cleanName}`;

  const blockMatch = FRONTMATTER_BLOCK_RE.exec(markdown);
  if (blockMatch) {
    const [, open, openEol, fmBody, close] = blockMatch;
    const rest = markdown.slice(blockMatch[0].length);
    const lines = fmBody.split(/\r?\n/);
    let replaced = false;
    const updated: string[] = [];
    for (const line of lines) {
      const m = TOP_LEVEL_FIELD_RE.exec(line);
      if (m && m[1].toLowerCase() === "name") {
        if (!replaced) {
          updated.push(nameLine);
          replaced = true;
        }
        continue;
      }
      updated.push(line);
    }
    if (!replaced) {
      updated.unshift(nameLine);
    }
    return `${open}${openEol}${updated.join(openEol)}${close}${rest}`;
  }

  const emptyMatch = EMPTY_FRONTMATTER_RE.exec(markdown);
  if (emptyMatch) {
    const [, open, openEol, close] = emptyMatch;
    const rest = markdown.slice(emptyMatch[0].length);
    return `${open}${openEol}${nameLine}${openEol}${close}${rest}`;
  }

  const eol = markdown.includes("\r\n") ? "\r\n" : "\n";
  const hasBom = markdown.startsWith("\ufeff");
  const body = hasBom ? markdown.slice(1) : markdown;
  const bom = hasBom ? "\ufeff" : "";
  if (!body) {
    return `${bom}---${eol}${nameLine}${eol}---${eol}`;
  }
  return `${bom}---${eol}${nameLine}${eol}---${eol}${eol}${body}`;
}

export interface DraftRenameFile {
  id: string;
  relPath: string;
  isText: boolean;
  text?: string;
}

export type DraftRenameOutcome =
  | { ok: true; proposed: string[] }
  | { ok: false; proposed: string[]; error?: string };

/**
 * Renames an unapproved draft skill by proposing every file under the new folder
 * (updating SKILL.md's frontmatter `name:`), and only after every file succeeds,
 * withdrawing the old proposals and stopping any active draft trial.
 */
export async function renameDraftFiles(options: {
  files: DraftRenameFile[];
  targetName: string;
  targetPrefix: string;
  loadText: (id: string) => Promise<string>;
  loadBinary: (id: string) => Promise<{ body: ArrayBuffer; contentType: string }>;
  proposeFile: (
    path: string,
    body: string | ArrayBuffer,
    contentType: string,
  ) => Promise<{ ok: boolean; error?: string }>;
  withdrawProposal: (id: string) => Promise<void>;
  stopTrial?: () => Promise<void>;
}): Promise<DraftRenameOutcome> {
  const proposed: string[] = [];
  for (const file of options.files) {
    const newPath = `${options.targetPrefix}${file.relPath}`;
    try {
      let body: string | ArrayBuffer;
      let contentType: string;
      if (file.isText) {
        const raw = file.text !== undefined ? file.text : await options.loadText(file.id);
        body = file.relPath === "SKILL.md" ? withSkillName(raw, options.targetName) : raw;
        contentType = file.relPath.endsWith(".md")
          ? "text/markdown; charset=utf-8"
          : "text/plain; charset=utf-8";
      } else {
        const loaded = await options.loadBinary(file.id);
        body = loaded.body;
        contentType = loaded.contentType;
      }
      const res = await options.proposeFile(newPath, body, contentType);
      if (!res.ok) {
        return { ok: false, proposed, error: res.error };
      }
      proposed.push(newPath);
    } catch (err) {
      return {
        ok: false,
        proposed,
        error: err instanceof Error ? err.message : undefined,
      };
    }
  }

  for (const file of options.files) {
    await options.withdrawProposal(file.id);
  }
  if (options.stopTrial) {
    await options.stopTrial();
  }
  return { ok: true, proposed };
}

export function parseSkillSop(markdown: string, fallbackName = ""): SkillSopDocument {
  const normalized = markdown.replace(/\r\n/g, "\n");
  const fmMatch = FRONTMATTER_RE.exec(normalized);
  const fields = new Map<string, string>();
  const extraFrontmatterLines: string[] = [];
  const knownKeys = new Set([
    "name",
    "description",
    "argument-hint",
    "disable-model-invocation",
    "user-invocable",
  ]);

  if (fmMatch) {
    const fmLines = fmMatch[1].split("\n");
    let keepingCurrentBlock = false;
    for (const line of fmLines) {
      const m = TOP_LEVEL_FIELD_RE.exec(line);
      if (m) {
        const key = m[1].toLowerCase();
        if (knownKeys.has(key)) {
          fields.set(key, unquote(m[2]));
          keepingCurrentBlock = false;
        } else {
          extraFrontmatterLines.push(line);
          keepingCurrentBlock = true;
        }
      } else if (keepingCurrentBlock || /^[ \t]*#/.test(line)) {
        extraFrontmatterLines.push(line);
      }
    }
  }

  const bodyText = fmMatch ? normalized.slice(fmMatch[0].length) : normalized;
  const lines = bodyText.split("\n");

  let title = "";
  let cursor = 0;
  while (cursor < lines.length && lines[cursor].trim() === "") cursor++;
  if (cursor < lines.length && /^#\s+/.test(lines[cursor])) {
    title = lines[cursor].replace(/^#\s+/, "").trim();
    cursor++;
  }

  const introLines: string[] = [];
  const sections: SkillSopSection[] = [];
  let currentHeading: string | null = null;
  let currentLines: string[] = [];

  const flushSection = () => {
    if (currentHeading !== null) {
      sections.push({
        id: `sec-${sections.length}`,
        heading: currentHeading,
        body: currentLines.join("\n").trim(),
      });
    }
  };

  for (let i = cursor; i < lines.length; i++) {
    const line = lines[i];
    const h2 = /^##\s+(.*)$/.exec(line);
    if (h2) {
      flushSection();
      currentHeading = h2[1].trim();
      currentLines = [];
    } else if (currentHeading !== null) {
      currentLines.push(line);
    } else {
      introLines.push(line);
    }
  }
  flushSection();

  const intro = introLines.join("\n").trim();

  // If the markdown had no ## headings at all (e.g. a plain numbered list),
  // expose the body under one editable Steps section unless completely empty.
  if (sections.length === 0 && intro) {
    return {
      name: fields.get("name") || fallbackName,
      description: fields.get("description") || "",
      argumentHint: fields.get("argument-hint") || "",
      modelInvocable: (fields.get("disable-model-invocation") || "").toLowerCase() !== "true",
      userInvocable: (fields.get("user-invocable") || "").toLowerCase() !== "false",
      extraFrontmatterLines,
      title,
      intro: "",
      sections: [{ id: "sec-0", heading: "Steps", body: intro }],
    };
  }

  return {
    name: fields.get("name") || fallbackName,
    description: fields.get("description") || "",
    argumentHint: fields.get("argument-hint") || "",
    modelInvocable: (fields.get("disable-model-invocation") || "").toLowerCase() !== "true",
    userInvocable: (fields.get("user-invocable") || "").toLowerCase() !== "false",
    extraFrontmatterLines,
    title,
    intro,
    sections,
  };
}

export function serializeSkillSop(doc: SkillSopDocument): string {
  const fm: string[] = ["---"];
  if (doc.name.trim()) fm.push(`name: ${doc.name.trim()}`);
  fm.push(`description: ${formatYamlValue(doc.description)}`);
  if (doc.argumentHint.trim()) {
    fm.push(`argument-hint: ${formatYamlValue(doc.argumentHint)}`);
  }
  if (!doc.modelInvocable) {
    fm.push("disable-model-invocation: true");
  }
  if (!doc.userInvocable) {
    fm.push("user-invocable: false");
  }
  for (const line of doc.extraFrontmatterLines) {
    fm.push(line);
  }
  fm.push("---");

  const parts: string[] = [fm.join("\n")];
  const heading = doc.title.trim() || doc.name.trim() || "Process SOP";
  parts.push(`# ${heading}`);

  if (doc.intro.trim()) {
    parts.push(doc.intro.trim());
  }

  for (const section of doc.sections) {
    const h = section.heading.trim();
    const b = section.body.trim();
    if (!h && !b) continue;
    parts.push(h ? `## ${h}${b ? `\n\n${b}` : ""}` : b);
  }

  return `${parts.join("\n\n")}\n`;
}

/** Only the selected template becomes draft content. Keep IDs and command names stable. */
export function processSkillTemplates(t: (key: keyof Messages["sop"]) => string): ProcessSkillTemplate[] {
  return [
    {
      id: "metrology-analysis",
      label: t("metrologyTitle"),
      summary: t("metrologySummary"),
      suggestedName: "metrology-check",
      doc: {
        description: t("metrologyDescription"),
        argumentHint: t("metrologyHint"),
        modelInvocable: true,
        userInvocable: true,
        extraFrontmatterLines: [],
        title: t("metrologyTitle"),
        intro: t("metrologyIntro"),
        sections: [
          {
            id: "sec-0",
            heading: t("steps"),
            body: t("metrologySteps"),
          },
          {
            id: "sec-1",
            heading: t("criteria"),
            body: t("metrologyCriteria"),
          },
          {
            id: "sec-2",
            heading: t("report"),
            body: t("metrologyReport"),
          },
        ],
      },
    },
    {
      id: "excursion-triage",
      label: t("excursionTitle"),
      summary: t("excursionSummary"),
      suggestedName: "excursion-triage",
      doc: {
        description: t("excursionDescription"),
        argumentHint: t("excursionHint"),
        modelInvocable: true,
        userInvocable: true,
        extraFrontmatterLines: [],
        title: t("excursionTitle"),
        intro: t("excursionIntro"),
        sections: [
          {
            id: "sec-0",
            heading: t("steps"),
            body: t("excursionSteps"),
          },
          {
            id: "sec-1",
            heading: t("criteria"),
            body: t("excursionCriteria"),
          },
          {
            id: "sec-2",
            heading: t("report"),
            body: t("excursionReport"),
          },
        ],
      },
    },
    {
      id: "shift-handover",
      label: t("handoverTitle"),
      summary: t("handoverSummary"),
      suggestedName: "experiment-handover",
      doc: {
        description: t("handoverDescription"),
        argumentHint: t("handoverHint"),
        modelInvocable: true,
        userInvocable: true,
        extraFrontmatterLines: [],
        title: t("handoverTitle"),
        intro: t("handoverIntro"),
        sections: [
          {
            id: "sec-0",
            heading: t("steps"),
            body: t("handoverSteps"),
          },
          {
            id: "sec-1",
            heading: t("report"),
            body: t("handoverReport"),
          },
        ],
      },
    },
  ];
}

import { helpHref, isHelpPage, type HelpLanguage } from "./pages";

/*
 * What a help page's Markdown may hold besides Markdown (docs/develop/help.md):
 *   {ui:files.newFile}   a button's name, from the message catalog
 *   {assistant}          the assistant's name (ASSISTANT_NAME)
 *   ## Heading {#id}     a section's id, the same in every language
 *   [text](page.md#id)   a link to another help page
 */
const TOKEN = /\{(?:ui:([\w-]+\.[\w-]+)|assistant)\}/g;
const SECTION_ID = /\s*\{#([a-z0-9-]+)\}$/;
const PAGE_LINK = /^(?:([a-z0-9-]+)\.md)?(?:#([a-z0-9-]+))?$/;

export interface HelpSection {
  id: string;
  title: string;
}

export interface HelpOutline {
  title: string;
  /** The page's first paragraph, for the list of pages. */
  summary: string;
  sections: HelpSection[];
  /** The catalog keys of the button names it uses, each once. */
  labels: string[];
}

/** Button names by catalog key, as the reader's screen shows them. */
export type HelpLabels = Record<string, string>;

/**
 * A label as the screen shows it. Some are lower case in the catalog and
 * capitalized by their style; the assistant's own name stays as configured.
 */
export const shownLabel = (text: string, assistantName: string) =>
  text.startsWith(assistantName) ? text : text.charAt(0).toUpperCase() + text.slice(1);

export function helpOutline(markdown: string): HelpOutline {
  const blocks = markdown.trim().split(/\n{2,}/);
  return {
    title: blocks[0].replace(/^# /, ""),
    summary: blocks[1].replace(/\n/g, " "),
    sections: blocks.flatMap((block) => {
      const id = block.startsWith("## ") && SECTION_ID.exec(block)?.[1];
      return id ? [{ id, title: block.slice(3).replace(SECTION_ID, "") }] : [];
    }),
    labels: [...new Set([...markdown.matchAll(TOKEN)].flatMap((match) => match[1] ?? []))],
  };
}

/** A title or summary with its names filled in, as plain text. */
export const helpText = (text: string, labels: HelpLabels, assistantName: string) =>
  text.replace(TOKEN, (_, key?: string) => (key ? (labels[key] ?? key) : assistantName));

export type HastNode = {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
};

/** Fills in the names, gives headings their ids and points links at the help pages, in the rendered page's tree. */
export function helpRehype(options: {
  labels: HelpLabels;
  assistantName: string;
  /** The interface's language, which the button names are in. */
  labelLanguage: string;
  picked: HelpLanguage | null;
}) {
  const { labels, assistantName, labelLanguage, picked } = options;
  const names = (text: string): HastNode[] => {
    const nodes: HastNode[] = [];
    let from = 0;
    for (const match of text.matchAll(TOKEN)) {
      if (match.index > from) nodes.push({ type: "text", value: text.slice(from, match.index) });
      const name = { type: "text", value: match[1] ? (labels[match[1]] ?? match[1]) : assistantName };
      nodes.push(match[1] ? { type: "element", tagName: "strong", properties: { lang: labelLanguage }, children: [name] } : name);
      from = match.index + match[0].length;
    }
    if (from < text.length) nodes.push({ type: "text", value: text.slice(from) });
    return nodes;
  };
  const visit = (node: HastNode) => {
    if (/^h[23]$/.test(node.tagName ?? "")) {
      const last = node.children?.at(-1);
      const id = last?.type === "text" ? SECTION_ID.exec(last.value ?? "") : null;
      if (last && id) {
        last.value = last.value!.slice(0, id.index);
        node.properties = { ...node.properties, id: id[1] };
      }
    }
    if (node.tagName === "a") {
      const link = PAGE_LINK.exec(String(node.properties?.href ?? ""));
      if (link?.[1] && isHelpPage(link[1])) node.properties = { ...node.properties, href: helpHref(link[1], picked, link[2]) };
    }
    node.children = node.children?.flatMap((child) => {
      if (child.type === "text") return names(child.value ?? "");
      visit(child);
      return [child];
    });
  };
  return () => (tree: HastNode) => visit(tree);
}

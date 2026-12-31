// Checks that what points at a docs page points at one that exists.
//
//   node scripts/docs-links.mjs     # exits 1 and lists what doesn't
//
// Three things point at pages:
//   1. A relative link in a Markdown file: its file exists, and its #section is a heading there.
//   2. A mention in code, configuration or prose, such as `docs/README.md` or
//      `docs/README.md#develop`: the same.
//   3. A mention that quotes a section, `docs/README.md, "Develop"`: the page has those words.
// Released CHANGELOG entries keep their wording, so there the text of a link may name a page as
// it was called then. The link's target, and a mention that isn't a link, are still checked.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";

const CHANGELOG = "CHANGELOG.md";
// Markdown whose links aren't the repository's: instructions for Claude, where they are examples
// of what to write, and the manual at /help, which names its own section ids and has its own
// test (tests/unit/help.spec.tsx).
const OTHER_LINKS = /(^|\/)skills\/.*\.md$|^apps\/web\/src\/help\//;
const TEXT = /\.(md|mdx|mjs|js|ts|tsx|py|sql|ya?ml|toml|json|sh|txt|example)$|(^|\/)(Dockerfile|\.env[^/]*)$/;
const MENTION = /(?<![\w:/.-])(?:\.{1,2}\/)*(docs\/[\w./-]+\.(?:md|png))(?:#([\w-]+)|,\s+"([^"]+)")?/g;

/** The files git tracks here, and new ones it doesn't ignore. */
export function repositoryFiles(root) {
  const listed = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], {
    cwd: root,
    encoding: "utf8",
  });
  return listed.split("\0").filter((path) => path && existsSync(join(root, path)));
}

/** Markdown without its fenced code. */
function withoutFences(markdown) {
  return markdown.replace(/^[ \t]*(```+|~~~+)[\s\S]*?^[ \t]*\1[ \t]*$/gm, "");
}

/** The ids GitHub gives a page's headings; a repeated heading gets -1, -2 and so on. */
export function headingIds(markdown) {
  const ids = new Set();
  const seen = new Map();
  for (const [, heading] of withoutFences(markdown).matchAll(/^#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*$/gm)) {
    const id = heading
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\p{M}_\- ]/gu, "")
      .replaceAll(" ", "-");
    const repeats = seen.get(id) ?? 0;
    seen.set(id, repeats + 1);
    ids.add(repeats ? `${id}-${repeats}` : id);
  }
  return ids;
}

/** The relative targets a Markdown file links to. Links shown as code are examples, not links. */
export function relativeLinks(markdown) {
  const text = withoutFences(markdown).replace(/(`+)(?!`)[\s\S]*?[^`]\1(?!`)/g, "");
  return [...text.matchAll(/\]\(<?([^)\s>]+)>?(?:\s+"[^"]*")?\)/g)]
    .map((match) => match[1])
    .filter((target) => !/^([a-z][a-z0-9+.-]*:|\/)/i.test(target));
}

/** Words as they read, whatever the case, the line breaks or the comment markers between lines. */
function words(text) {
  return text.replace(/\s+/g, " ").toLowerCase();
}

/** The docs pages a file's text names, each with the section it names, if any. */
export function mentions(text) {
  const joined = text.replace(/\n[ \t]*(?:\*(?!\/)|\/\/|#+|--)?[ \t]*/g, " ");
  return [...joined.matchAll(MENTION)].map(([, page, id, quoted]) => ({ page, id, quoted }));
}

/** What points at a page or a section that isn't there, one line each; empty when all is well. */
export function problems(root, files = repositoryFiles(root)) {
  const pages = new Map();
  const page = (path) => {
    if (!pages.has(path)) {
      const text = readFileSync(join(root, path), "utf8");
      pages.set(path, { ids: headingIds(text), words: words(text) });
    }
    return pages.get(path);
  };
  const isFile = (path) => existsSync(join(root, path)) && statSync(join(root, path)).isFile();
  const found = new Set();

  for (const file of files) {
    if (!TEXT.test(file) || OTHER_LINKS.test(file)) continue;
    const text = readFileSync(join(root, file), "utf8");

    if (file.endsWith(".md")) {
      for (const target of relativeLinks(text)) {
        const [path, id] = target.split("#");
        const linked = path ? posix.join(posix.dirname(file), decodeURI(path)) : file;
        if (!existsSync(join(root, linked))) found.add(`${file} links to ${target}, which doesn't exist`);
        else if (id && linked.endsWith(".md") && !page(linked).ids.has(id)) {
          found.add(`${file} links to ${target}, but ${linked} has no such section`);
        }
      }
    }
    const named = file === CHANGELOG ? text.replace(/\[[^\]]*\]\([^)]*\)/g, "") : text;
    for (const { page: path, id, quoted } of mentions(named)) {
      if (!isFile(path)) found.add(`${file} mentions ${path}, which doesn't exist`);
      else if (id && !page(path).ids.has(id)) {
        found.add(`${file} mentions ${path}#${id}, but that page has no such section`);
      } else if (quoted && !quoted.split(/\s*(?:\.\.\.|…)\s*/).every((part) => page(path).words.includes(words(part)))) {
        found.add(`${file} mentions ${path}, "${quoted}", but that page doesn't have those words`);
      }
    }
  }
  return [...found];
}

function main() {
  // The repository root, from this script's own path (no import.meta: see below).
  const root = resolve(dirname(process.argv[1]), "..");
  const found = problems(root);
  if (!found.length) {
    console.log("Every link to a docs page, and every mention of one, names a page that exists.");
    return;
  }
  console.error(found.join("\n"));
  console.error("\nPoint each at the page or section that has it now (docs/README.md lists the pages).");
  process.exit(1);
}

// Not import.meta: the unit tests load this module through a CommonJS transform.
if (process.argv[1]?.endsWith("docs-links.mjs")) main();

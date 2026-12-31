import { test, expect } from "@playwright/test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { headingIds, mentions, problems, relativeLinks } from "../../scripts/docs-links.mjs";

/** Links to docs pages, and mentions of them in the code (scripts/docs-links.mjs). */

// Pages that exist only in these tests, written so that the check doesn't read them here.
const DOCS = "docs" + "/";

test("every link to a docs page, and every mention of one, names a page that exists", () => {
  // The unit tests run from the repository root.
  expect(problems(resolve("."))).toEqual([]);
});

test("a heading's id is the one GitHub gives it", () => {
  const page = "# Set `UP` it, *now*\n\n```bash\n# not a heading\n```\n\n## See [the guide](x.md)\n\n## Checks\n\n## Checks\n";
  expect([...headingIds(page)]).toEqual(["set-up-it-now", "see-the-guide", "checks", "checks-1"]);
});

test("links shown as code, and links to other sites, are not checked", () => {
  const page = "[a](a.md#x) `[b](b.md)` [`c`](../c.md) [d](https://example.com/d.md) [e](#e)\n\n```\n[f](f.md)\n```\n";
  expect(relativeLinks(page)).toEqual(["a.md#x", "../c.md", "#e"]);
});

test("a mention may wrap over the lines of a comment", () => {
  const code = `/**\n * Leaving (${DOCS}a.md, "Removing a\n * member"), and\n * ${DOCS}b.md#part\n */`;
  expect(mentions(code)).toEqual([
    { page: `${DOCS}a.md`, id: undefined, quoted: "Removing a member" },
    { page: `${DOCS}b.md`, id: "part", quoted: undefined },
  ]);
  expect(mentions(`https://example.com/${DOCS}a.md`)).toEqual([]);
});

test("deleting a heading fails the check for a file the change doesn't touch", () => {
  const root = mkdtempSync(join(tmpdir(), "docs-links-"));
  const files = [`${DOCS}a.md`, "values.yaml"];
  try {
    mkdirSync(join(root, DOCS));
    writeFileSync(join(root, files[0]), "# A\n\n## Images\n");
    writeFileSync(join(root, files[1]), `# ${DOCS}a.md#images\n`);
    expect(problems(root, files)).toEqual([]);
    writeFileSync(join(root, files[0]), "# A\n");
    expect(problems(root, files)).toEqual([
      `values.yaml mentions ${DOCS}a.md#images, but that page has no such section`,
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a page or a section that is gone is reported, wherever it is named", () => {
  const root = mkdtempSync(join(tmpdir(), "docs-links-"));
  const files: Record<string, string> = {
    [`${DOCS}a.md`]: "# A\n\n## Part one\n\n[ok](b.md) [ok](#part-one) [gone](c.md) [gone](b.md#nope)\n",
    [`${DOCS}b.md`]: "# B\n",
    "code.py": `# ${DOCS}a.md, "Part one"; ${DOCS}a.md#part-one\n# ${DOCS}a.md, "Part two"\n# ${DOCS}a.md#part-two\n# ${DOCS}c.md\n`,
    // Configuration mentions pages too. A link shown as code is an example, not a link.
    "values.yaml": `# (${DOCS}a.md#images). Each service's image is <registry>/<repository>.\n`,
    "guide.md": "| `[text](troubleshooting.md#report)` | A link to another page. |\n",
    // An old entry keeps the name a page had then as the link's text; the target has to work.
    "CHANGELOG.md": `[\`${DOCS}old.md\`](${DOCS}b.md), [c](${DOCS}c.md) and ${DOCS}old.md.\n`,
  };
  try {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    expect(problems(root, Object.keys(files))).toEqual([
      `${DOCS}a.md links to c.md, which doesn't exist`,
      `${DOCS}a.md links to b.md#nope, but ${DOCS}b.md has no such section`,
      `code.py mentions ${DOCS}a.md, "Part two", but that page doesn't have those words`,
      `code.py mentions ${DOCS}a.md#part-two, but that page has no such section`,
      `code.py mentions ${DOCS}c.md, which doesn't exist`,
      `values.yaml mentions ${DOCS}a.md#images, but that page has no such section`,
      `CHANGELOG.md links to ${DOCS}c.md, which doesn't exist`,
      `CHANGELOG.md mentions ${DOCS}old.md, which doesn't exist`,
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

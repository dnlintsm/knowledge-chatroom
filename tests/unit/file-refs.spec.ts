import { test, expect } from "@playwright/test";
import { parseCsv } from "../../apps/web/src/components/workspace/csv";
import {
  blocksForLines,
  lineOffsets,
  numberLines,
  parseFileRef,
  isLocalImage,
  localImagesOnly,
  rootRelativeLinks,
  remarkSoftBreaks,
  sourceLines,
  workspaceNoteImages,
} from "../../apps/web/src/components/workspace/file-refs";

/**
 * The file reference contract (apps/web/src/components/workspace/file-refs.ts) as plain
 * functions, no browser needed. preview.spec.ts clicks references in the app.
 */

test("reads file references", () => {
  const lines = (start: number, end = start) => ({ start, end });
  expect(parseFileRef("notes/welcome.md")).toEqual({ path: "notes/welcome.md" });
  expect(parseFileRef("notes/welcome.md#L12")).toEqual({ path: "notes/welcome.md", lines: lines(12) });
  expect(parseFileRef("notes/welcome.md#L12-L18")).toEqual({ path: "notes/welcome.md", lines: lines(12, 18) });
  // Root-relative targets (what the chat passes on), dot paths and other line forms.
  expect(parseFileRef("/notes/welcome.md#L12-18")).toEqual({ path: "notes/welcome.md", lines: lines(12, 18) });
  expect(parseFileRef("./uploads/sales.csv#L3C2-L4C1")).toEqual({ path: "uploads/sales.csv", lines: lines(3, 4) });
  expect(parseFileRef("notes/welcome.md:7")).toEqual({ path: "notes/welcome.md", lines: lines(7) });
  expect(parseFileRef("notes/welcome.md:7-9")).toEqual({ path: "notes/welcome.md", lines: lines(7, 9) });
  expect(parseFileRef("/notes/my%20note.md#L18-L12")).toEqual({ path: "notes/my note.md", lines: lines(12, 18) });
  // Fragments that name no lines just open the file.
  expect(parseFileRef("notes/welcome.md#try-it")).toEqual({ path: "notes/welcome.md" });
  expect(parseFileRef("notes/welcome.md#L0")).toEqual({ path: "notes/welcome.md" });
  // A folder is still a workspace path; the chat shows it as text, as no file is there.
  expect(parseFileRef("notes/")).toEqual({ path: "notes/" });
});

test("leaves other links alone", () => {
  for (const href of [
    undefined,
    "",
    "/",
    "#L3",
    "https://example.com/notes/a.md",
    "mailto:me@example.com",
    "//example.com/a.md",
    "streamdown:incomplete-link",
  ]) {
    expect(parseFileRef(href), String(href)).toBeNull();
  }
});

test("numbers lines and finds them again", () => {
  expect(numberLines("# Title\r\n\nText")).toBe("1\t# Title\n2\t\n3\tText");
  expect(numberLines(Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join("\n"))).toMatch(/^ 1\tline 1\n/);

  const text = "one\ntwo\nthree";
  const select = (start: number, end: number) => {
    const range = lineOffsets(text, { start, end });
    return range && text.slice(...range);
  };
  expect(select(2, 2)).toBe("two");
  expect(select(2, 9)).toBe("two\nthree");
  expect(select(4, 4)).toBeNull();
});

test("lands on the outermost blocks a range touches", () => {
  // A heading (1), a paragraph (3-4), and list items (6; 7-8 holding a nested 8).
  const blocks = [
    { start: 1, end: 1 },
    { start: 3, end: 4 },
    { start: 6, end: 6 },
    { start: 7, end: 8 },
    { start: 8, end: 8 },
  ];
  expect(blocksForLines(blocks, { start: 4, end: 4 })).toEqual([1]);
  expect(blocksForLines(blocks, { start: 6, end: 8 })).toEqual([2, 3]);
  expect(blocksForLines(blocks, { start: 8, end: 8 })).toEqual([3]);
  // A blank line lands on the block after it; past the last block, on nothing.
  expect(blocksForLines(blocks, { start: 2, end: 2 })).toEqual([1]);
  expect(blocksForLines(blocks, { start: 9, end: 12 })).toEqual([]);
});

test("CSV rows keep their source lines", () => {
  const rows = parseCsv('name,note\n\nada,"two\nlines"\r\nbob,x\n');
  expect(rows.map((row) => row.lines)).toEqual([
    { start: 1, end: 1 },
    { start: 3, end: 4 },
    { start: 5, end: 5 },
  ]);
  expect(rows[1].cells).toEqual(["ada", "two\nlines"]);
});

type Node = {
  type: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: Node[];
  position?: { start: { line: number }; end: { line: number } };
};

const element = (tagName: string, start: number, end = start, children: Node[] = [], href?: string): Node => ({
  type: "element",
  tagName,
  properties: href ? { href } : {},
  children,
  position: { start: { line: start }, end: { line: end } },
});

test("chat links become root-relative, so Streamdown keeps them", () => {
  const targets = ["notes/a.md#L2", ".github/ci.yml", "./b.md", "/c.md", "#top", "https://example.com"];
  const tree: Node = { type: "root", children: targets.map((href) => element("a", 1, 1, [], href)) };
  rootRelativeLinks()(tree);
  expect(tree.children!.map((a) => a.properties!.href)).toEqual([
    "/notes/a.md#L2",
    "/.github/ci.yml",
    "./b.md",
    "/c.md",
    "#top",
    "https://example.com",
  ]);
});

test("legacy image syntax links to known notes and leaves images and linked images intact", () => {
  const note = (src: string) => ({ type: "element", tagName: "img", properties: { src, alt: "note.md" } });
  const local = note("notes/note.md#L2-L3");
  const image = note("/uploads/diagram.png");
  const external = note("https://example.com/note.md");
  const linked = element("a", 1, 1, [note("notes/note.md#L2-L3")], "https://example.com");
  const tree = { type: "root", children: [local, image, external, linked] };
  workspaceNoteImages((href) => parseFileRef(href)?.path === "notes/note.md")(tree);
  rootRelativeLinks()(tree);
  expect(local).toMatchObject({
    tagName: "a", properties: { href: "/notes/note.md#L2-L3" }, children: [{ type: "text", value: "note.md" }],
  });
  expect([image, external, linked.children![0]].map((node) => node.tagName)).toEqual(["img", "img", "img"]);
});

test("preview blocks carry their source lines", () => {
  const code = element("pre", 5, 7);
  const tree: Node = { type: "root", children: [element("h1", 1), element("ul", 3, 3, [element("li", 3)]), code] };
  sourceLines()(tree);
  const [heading, list, wrapper] = tree.children!;
  expect(heading.properties).toEqual({ dataLine: 1, dataLineEnd: 1 });
  expect(list.properties).toEqual({});
  expect(list.children![0].properties).toEqual({ dataLine: 3, dataLineEnd: 3 });
  // Code blocks get a wrapper, as Streamdown drops their attributes.
  expect(wrapper).toEqual({ type: "element", tagName: "div", properties: { dataLine: 5, dataLineEnd: 7 }, children: [code] });
});

test("an image stays on this app or is not fetched on sight (issue #291)", () => {
  for (const src of ["/api/files/uploads/a.png", "uploads/a.png", "./a.png", "../a.png?x=1", "data:image/png;base64,AAAA", " data:image/gif;base64,AA"]) {
    expect(isLocalImage(src), src).toBe(true);
  }
  for (const src of [
    "https://evil.example/p.png?d=secret",
    "http://evil.example/p.png",
    "//evil.example/p.png",
    "/\\evil.example/p.png",
    "\\\\evil.example/p.png",
    "https:evil.example/p.png",
    "javascript:alert(1)",
    "data:text/html,<script>1</script>",
    "blob:https://evil.example/1",
    "ftp://evil.example/p.png",
  ]) {
    expect(isLocalImage(src), src).toBe(false);
  }
});

test("images from other servers become links; local ones and their surroundings stay", () => {
  const img = (src: string, alt?: string) => ({ type: "element", tagName: "img", properties: alt === undefined ? { src } : { src, alt }, children: [] as Node[] });
  const local = img("/api/files/uploads/a.png", "chart");
  const remote = img("https://evil.example/p.png?d=secret", "chart");
  const unnamed = img("//evil.example/p.png");
  const nested = img("https://evil.example/q.png", "");
  const tree: Node = { type: "root", children: [local, remote, unnamed, element("p", 1, 1, [nested])] };
  localImagesOnly()(tree);
  expect(local).toMatchObject({ tagName: "img", properties: { src: "/api/files/uploads/a.png" } });
  expect(remote).toEqual({ type: "element", tagName: "a", properties: { href: "https://evil.example/p.png?d=secret" }, children: [{ type: "text", value: "chart (image)" }] });
  expect(unnamed).toMatchObject({ tagName: "a", children: [{ type: "text", value: "//evil.example/p.png" }] });
  expect(nested).toMatchObject({ tagName: "a", properties: { href: "https://evil.example/q.png" } });
  expect(JSON.stringify(tree)).not.toContain('"src":"https://evil');
});

test("SOP soft breaks split nested text only, leaving code and existing breaks alone", () => {
  const code = { type: "code", value: "a\nb" };
  const inline = { type: "inlineCode", value: "c\nd" };
  const root = { type: "root", children: [
    { type: "strong", children: [{ type: "text", value: "first\r\nsecond\n" }] },
    code, inline, { type: "break" },
  ] };
  remarkSoftBreaks()(root);
  expect(root.children).toEqual([
    { type: "strong", children: [
      { type: "text", value: "first" }, { type: "break" },
      { type: "text", value: "second" }, { type: "break" },
    ] },
    { type: "code", value: "a\nb" }, { type: "inlineCode", value: "c\nd" }, { type: "break" },
  ]);
});

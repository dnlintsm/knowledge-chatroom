import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test, expect } from "@playwright/test";

/**
 * Runs the scripts written in .github/workflows/ui-preview.yml: the git steps
 * against a bare repository on disk, the comment steps against a fake API.
 */
const workflow = readFileSync(resolve(".github/workflows/ui-preview.yml"), "utf8");
const MARKER = "<!-- ui-preview -->";
const REPO = "acme/app";

/** The `run:` or `script:` text of the step with this id or name. */
function step(label: string) {
  const from = workflow.indexOf(label);
  expect(from, label).toBeGreaterThan(0);
  const [, indent, text] = workflow.slice(from).match(/^( +)(?:run|script): \|\n((?:\1 {2}.*\n|\n)+)/m)!;
  return text.replaceAll(new RegExp(`^${indent}  `, "gm"), "");
}

let dir: string;
test.beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ui-preview-"));
});
test.afterEach(() => rmSync(dir, { recursive: true, force: true }));

function write(path: string, text = "png") {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
}
const git = (...args: string[]) => execFileSync("git", ["-C", join(dir, "remote.git"), ...args], { encoding: "utf8" }).trim();
const published = () => git("ls-tree", "-r", "--name-only", "ui-previews").split("\n");

/** Runs a git step with the remote replaced. Returns its outputs. */
function runGit(label: string, env: Record<string, string>) {
  const remote = join(dir, "remote.git");
  if (!existsSync(remote)) execFileSync("git", ["init", "-q", "--bare", remote]);
  write("gitconfig", `[url "file://${remote}"]\n  insteadOf = https://x-access-token:token@github.com/${REPO}.git\n`);
  write("output", "");
  mkdirSync(join(dir, "work"), { recursive: true });
  execFileSync("bash", ["-c", step(label)], {
    cwd: join(dir, "work"),
    stdio: "pipe",
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: join(dir, "gitconfig"), GIT_CONFIG_SYSTEM: "/dev/null",
      GH_TOKEN: "token", GITHUB_REPOSITORY: REPO, GITHUB_OUTPUT: join(dir, "output"), PREVIEW_BRANCH: "ui-previews", ...env,
    },
  });
  return readFileSync(join(dir, "output"), "utf8");
}
const publish = (pr: number, sha: string) => runGit("id: publish\n", { PR: String(pr), SHA: sha });

test("publishing replaces a PR's images and leaves the other PRs' alone", () => {
  write("work/preview/screenshots/chat/steps-open.png", "one");
  expect(publish(1, "aaaaaaaaaaaa")).toBe(`base=https://raw.githubusercontent.com/${REPO}/ui-previews/pr-1/aaaaaaa\n`);
  publish(2, "bbbbbbbbbbbb");
  publish(1, "cccccccccccc");
  expect(published()).toEqual(["README.md", "pr-1/ccccccc/screenshots/chat/steps-open.png", "pr-2/bbbbbbb/screenshots/chat/steps-open.png"]);
});

test("cleanup removes the closed PRs' images and their history", () => {
  write("work/preview/walkthrough.gif");
  for (const pr of [1, 2, 3]) publish(pr, "aaaaaaaaaaaa");
  runGit("id: remove\n", { CLOSED: "1 3" });
  expect(published()).toEqual(["README.md", "pr-2/aaaaaaa/walkthrough.gif"]);
  expect(git("rev-list", "--count", "ui-previews")).toBe("1");
  // The next publish builds on the replaced branch.
  publish(4, "aaaaaaaaaaaa");
  expect(published()).toEqual(["README.md", "pr-2/aaaaaaa/walkthrough.gif", "pr-4/aaaaaaa/walkthrough.gif"]);
});

type Comment = { id: number; body: string };

/** Runs a github-script step; returns the comments as it leaves them. */
async function runComment(label: string, env: Record<string, string>, { comments = [], files = [] }: { comments?: Comment[]; files?: { filename: string; patch?: string }[] }) {
  const listComments = () => comments;
  const listFiles = () => files;
  const github = {
    paginate: async (list: () => unknown[]) => list(),
    rest: {
      issues: {
        listComments,
        updateComment: async ({ comment_id, body }: { comment_id: number; body: string }) => { comments.find((c) => c.id === comment_id)!.body = body; },
        createComment: async ({ body }: { body: string }) => { comments.push({ id: comments.length + 1, body }); },
      },
      pulls: { listFiles, get: async () => ({ data: { head: { sha: "aaaaaaaaaaaa" } } }) },
    },
  };
  const context = { repo: { owner: "acme", repo: "app" }, serverUrl: "https://github.com", runId: 7, payload: { pull_request: { number: 1, head: { sha: "aaaaaaaaaaaa" } } } };
  // The step runs where preview/ is, and reads process.env.
  const local = { env: { COMMENT_MARKER: MARKER, ...env } };
  const load = (name: string) => {
    if (name !== "fs") throw new Error(name);
    return { existsSync: (p: string) => existsSync(join(dir, "work", p)), readdirSync: (p: string) => execFileSync("ls", [join(dir, "work", p)], { encoding: "utf8" }).split("\n").filter(Boolean) };
  };
  const AsyncFunction = (async () => {}).constructor as FunctionConstructor;
  await new AsyncFunction("github", "context", "core", "require", "process", step(label))(github, context, { notice() {} }, load, local);
  return comments;
}
const ran = {
  IMAGE_BASE: "https://img.example/pr-1/aaaaaaa", RUN_BROWSER: "true", RUN_STORAGE: "false", RUN_PYAGENT: "false",
  OUTCOME_BROWSER: "success", JOB_BROWSER: "success", JOB_STORAGE: "skipped", JOB_PYAGENT: "skipped", ARTIFACT_BROWSER: "https://github.com/artifact",
};

test("the comment groups screens by area, with the ones the PR adds on top", async () => {
  for (const name of ["chat/steps-open", "chat/steps-running", "chat-sharing/shared-copy-phone-zh-tw", "settings/language-ja", "skills/hub-phone", "skills/hub"]) write(`work/preview/screenshots/${name}.png`);
  write('work/preview/screenshots/skills/x" onerror="y.png');
  write("work/preview/walkthrough.gif");
  const files = [
    { filename: "e2e/login.spec.ts", patch: '@@\n+  await shot(small, "chat-sharing/shared-copy-phone-zh-tw");\n-  await shot(page, "chat/steps-open");\n+    await shot(page, "chat/steps-open");' },
    { filename: "docs/develop/testing.md", patch: '+`shot(page, "skills/hub")`' },
  ];
  const [{ body }] = await runComment("name: Update PR comment\n", ran, { files });
  expect(body.startsWith(`${MARKER}\n## UI preview for aaaaaaa`)).toBe(true);
  const [fresh, all] = body.split("### New in this PR")[1].split("### All screens");
  expect(fresh).toContain("**Chat sharing: Shared copy (phone, zh-TW)**");
  expect(fresh.match(/<img /g)).toHaveLength(1);
  expect([...all.matchAll(/<summary>(.+?)<\/summary>/g)].map((m) => m[1])).toEqual(["<b>Chat</b> (2)", "<b>Chat sharing</b> (1)", "<b>Settings</b> (1)", "<b>Skills</b> (2)"]);
  expect(all).toContain('alt="Language (ja)"');
  // A screen comes before its variants, and a phone's is drawn narrower.
  expect([...all.matchAll(/skills\/([\w-]+)\.png" width="(\d+)"/g)].map((m) => [m[1], m[2]])).toEqual([["hub", "400"], ["hub-phone", "200"]]);
  expect(all).toContain('<img src="https://img.example/pr-1/aaaaaaa/screenshots/chat/steps-open.png" width="400" alt="Steps open">');
  expect(body).not.toContain("onerror");
});

test("a long list of screens stays under GitHub's comment limit", async () => {
  for (const area of ["chat", "files", "runs"]) for (let i = 0; i < 150; i++) write(`work/preview/screenshots/${area}/a-screen-with-a-long-name-${i}.png`);
  const [{ body }] = await runComment("name: Update PR comment\n", ran, {});
  expect(body.length).toBeLessThan(65_536);
  expect(body).toContain("Too many to show here, see the artifacts: ");
});

const old = (pr: number) => `${MARKER}\n## UI preview for aaaaaaa\n\n### Walkthrough\n\n<img src="pr-${pr}.gif">\n\n### Screenshots\n\n<details><img src="x.png"></details>\n\nFull-size videos and the Playwright reports: [browser](https://github.com/artifact).`;

/** Runs the comment step of `cleanup` over the branch's folders; `failing` PRs' comments cannot be read. */
async function runCleanup(folders: string[], comments: Record<number, string>, { open = [], failing = [] }: { open?: number[]; failing?: number[] } = {}) {
  const outputs: Record<string, string> = {};
  const warnings: string[] = [];
  const github = {
    paginate: async (list: (args: { issue_number: number }) => unknown, args: { issue_number: number }) => list(args),
    rest: {
      repos: { getContent: async () => ({ data: folders.map((name) => ({ name })) }) },
      pulls: { get: async ({ pull_number }: { pull_number: number }) => ({ data: { state: open.includes(pull_number) ? "open" : "closed" } }) },
      issues: {
        listComments: ({ issue_number }: { issue_number: number }) => {
          if (failing.includes(issue_number)) throw new Error("502");
          return issue_number in comments ? [{ id: issue_number, body: comments[issue_number] }] : [];
        },
        updateComment: async ({ comment_id, body }: { comment_id: number; body: string }) => { comments[comment_id] = body; },
      },
    },
  };
  const core = { setOutput: (name: string, value: string) => { outputs[name] = value; }, warning: (text: string) => warnings.push(text) };
  const AsyncFunction = (async () => {}).constructor as FunctionConstructor;
  await new AsyncFunction("github", "context", "core", "process", step("id: closed\n"))(
    github, { repo: { owner: "acme", repo: "app" } }, core, { env: { COMMENT_MARKER: MARKER, PREVIEW_BRANCH: "ui-previews" } });
  return { numbers: outputs.numbers, warnings };
}

test("every closed PR's comment says its images are gone and keeps the artifact links", async () => {
  write("work/preview/screenshots/chat/steps-open.png");
  write("work/preview/walkthrough.gif");
  const [{ body }] = await runComment("name: Update PR comment\n", ran, {});
  const comments: Record<number, string> = { 1: body, 2: old(2), 3: old(3) };
  // PR 4 has a folder but no comment.
  expect((await runCleanup(["README.md", "pr-1", "pr-2", "pr-3", "pr-4"], comments, { open: [3] })).numbers).toBe("1 2 4");
  for (const pr of [1, 2]) {
    expect(comments[pr]).not.toMatch(/<img|<details|^###/m);
    expect(comments[pr]).toContain("The images were removed when this pull request closed.");
    expect(comments[pr]).toContain("Full-size videos and the Playwright reports: [browser](https://github.com/artifact).");
  }
  expect(comments[3]).toBe(old(3));
});

test("a PR whose comment cannot be updated keeps its images for the next cleanup, and the others go on", async () => {
  const comments: Record<number, string> = { 1: old(1), 2: old(2), 3: old(3) };
  const { numbers, warnings } = await runCleanup(["pr-1", "pr-2", "pr-3"], comments, { failing: [2] });
  expect(numbers).toBe("1 3");
  expect(warnings).toEqual(["PR #2 keeps its images until the next cleanup: 502"]);
  expect(comments[2]).toBe(old(2));
  expect(comments[3]).not.toContain("<img");
  expect((await runCleanup(["pr-2"], comments)).numbers).toBe("2");
  expect(comments[2]).not.toContain("<img");
});

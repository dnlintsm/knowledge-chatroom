import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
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

/** Runs a git step with the remote and `gh` replaced; `closed` are the closed PRs. Returns its outputs. */
function runGit(label: string, env: Record<string, string>, closed: number[] = []) {
  const remote = join(dir, "remote.git");
  if (!existsSync(remote)) execFileSync("git", ["init", "-q", "--bare", remote]);
  write("gitconfig", `[url "file://${remote}"]\n  insteadOf = https://x-access-token:token@github.com/${REPO}.git\n`);
  write("bin/gh", `#!/bin/bash\ncase " ${closed.join(" ")} " in *" \${2##*/} "*) echo closed;; *) echo open;; esac\n`);
  chmodSync(join(dir, "bin/gh"), 0o755);
  write("output", "");
  mkdirSync(join(dir, "work"), { recursive: true });
  execFileSync("bash", ["-c", step(label)], {
    cwd: join(dir, "work"),
    stdio: "pipe",
    env: {
      ...process.env, PATH: `${join(dir, "bin")}${delimiter}${process.env.PATH}`,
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

test("cleanup removes every closed PR's images, also those whose own cleanup never ran, and their history", () => {
  write("work/preview/walkthrough.gif");
  for (const pr of [1, 2, 3]) publish(pr, "aaaaaaaaaaaa");
  expect(runGit("id: remove\n", {}, [1, 3])).toBe("closed=1 3\n");
  expect(published()).toEqual(["README.md", "pr-2/aaaaaaa/walkthrough.gif"]);
  expect(git("rev-list", "--count", "ui-previews")).toBe("1");
  expect(runGit("id: remove\n", {}, [1, 3])).toBe("");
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
  for (const name of ["chat/steps-open", "chat/steps-running", "chat-sharing/shared-copy-phone-zh-tw", "skills/hub-phone", "skills/hub"]) write(`work/preview/screenshots/${name}.png`);
  write('work/preview/screenshots/skills/x" onerror="y.png');
  write("work/preview/walkthrough.gif");
  const files = [
    { filename: "e2e/login.spec.ts", patch: '@@\n+  await shot(small, "chat-sharing/shared-copy-phone-zh-tw");\n-  await shot(page, "chat/steps-open");\n+    await shot(page, "chat/steps-open");' },
    { filename: "docs/testing.md", patch: '+`shot(page, "skills/hub")`' },
  ];
  const [{ body }] = await runComment("name: Update PR comment\n", ran, { files });
  expect(body.startsWith(`${MARKER}\n## UI preview for aaaaaaa`)).toBe(true);
  const [fresh, all] = body.split("### New in this PR")[1].split("### All screens");
  expect(fresh).toContain("**Chat sharing: Shared copy (phone, zh-TW)**");
  expect(fresh.match(/<img /g)).toHaveLength(1);
  expect([...all.matchAll(/<summary>(.+?)<\/summary>/g)].map((m) => m[1])).toEqual(["<b>Chat</b> (2)", "<b>Chat sharing</b> (1)", "<b>Skills</b> (2)"]);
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

test("a closed PR's comment says its images are gone and keeps the artifact links", async () => {
  write("work/preview/screenshots/chat/steps-open.png");
  write("work/preview/walkthrough.gif");
  const comments = await runComment("name: Update PR comment\n", ran, {});
  await runComment("name: Take the removed images out", { CLOSED: "1" }, { comments });
  expect(comments).toHaveLength(1);
  expect(comments[0].body).not.toMatch(/<img|<details|^###/m);
  expect(comments[0].body).toContain("The images were removed when this pull request closed.");
  expect(comments[0].body).toContain("Full-size videos and the Playwright reports: [browser](https://github.com/artifact).");
});

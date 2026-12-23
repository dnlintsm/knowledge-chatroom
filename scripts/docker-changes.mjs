// Decides which demo images a pull request can affect.
//
//   node scripts/docker-changes.mjs            # in CI: writes `images` (JSON) and `compose` to $GITHUB_OUTPUT
//   node scripts/docker-changes.mjs a.py b.ts  # locally: prints them for these paths
//
// Same approach as scripts/ci-changes.mjs: each changed path adds the targets of
// the first rule it matches, and a path no rule matches builds every image, so a
// new input is covered until someone adds a narrower rule. Pushes, manual runs
// and a diff that cannot be computed also build everything.
//
// The rules follow what each Dockerfile copies:
// - app (Dockerfile): the pnpm manifests, packages/contracts, apps/web.
// - api: the uv workspace, packages/knowledge, services/api (with its
//   migrations and built-in plugins).
// - agent, lab-tools, mcp-template, papers-mcp: the uv workspace, packages/knowledge, their service.
// `compose` is the `docker compose config` check of the compose files.
//
// The no-rule fallback only covers paths no rule matches. A file under a directory
// that already has a rule (say apps/web/** or a skipped e2e/**) follows that rule,
// so when a Dockerfile starts copying something new, add or move a rule here and a
// case in tests/unit/docker-changes.spec.ts in the same change.
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { matches } from "./ci-changes.mjs";

export const IMAGES = ["app", "api", "agent", "lab-tools", "mcp-template", "papers-mcp"];
export const TARGETS = [...IMAGES, "compose"];

const NODE = ["app"];
const PYTHON = ["api", "agent", "lab-tools", "mcp-template", "papers-mcp"];

// [path pattern, targets]. Patterns: `dir/**` (anything below), or an exact path.
export const RULES = [
  // Not read by any image build.
  ["docs/**", []],
  ["README.md", []],
  ["CHANGELOG.md", []],
  ["LICENSE", []],
  ["SECURITY.md", []],
  ["CONTRIBUTING.md", []],
  ["AGENTS.md", []],
  ["CLAUDE.md", []],
  ["e2e/**", []],
  ["tests/**", []],
  ["examples/**", []],
  ["pyrefly-baseline.json", []],
  // This workflow builds everything; the other workflows build nothing here.
  [".github/workflows/docker.yml", TARGETS],
  [".github/**", []],
  // Build context and compose.
  [".dockerignore", TARGETS],
  ["Dockerfile", NODE],
  // The agent image's sandbox test runs with both files' options.
  ["docker-compose.yml", ["agent", "compose"]],
  ["docker-compose.scripts.yml", ["agent", "compose"]],
  // The Helm chart reads no image build and is not part of compose.
  ["infra/helm/**", []],
  ["infra/**", ["compose"]],
  ["apps/web/**", ["app"]],
  ["packages/contracts/**", NODE],
  ["package.json", NODE],
  ["pnpm-lock.yaml", NODE],
  ["pnpm-workspace.yaml", NODE],
  // The uv workspace.
  ["packages/knowledge/**", PYTHON],
  ["pyproject.toml", PYTHON],
  ["uv.lock", PYTHON],
  ["services/api/**", ["api"]],
  ["services/agent/**", ["agent"]],
  ["services/lab-tools/**", ["lab-tools"]],
  ["services/mcp-template/**", ["mcp-template"]],
  ["services/papers-mcp/**", ["papers-mcp"]],
];

/** What to build for these changed paths: { images: string[], compose: boolean }. */
export function affectedImages(paths) {
  const run = new Set();
  for (const path of paths) {
    const rule = RULES.find(([pattern]) => matches(pattern, path));
    for (const target of rule ? rule[1] : TARGETS) run.add(target);
  }
  return { images: IMAGES.filter((image) => run.has(image)), compose: run.has("compose") };
}

export function allImages() {
  return { images: [...IMAGES], compose: true };
}

// The merge commit's first parent is the base branch tip (see ci-changes.mjs).
// --no-renames lists both sides of a rename, so a moved file counts for both places.
function changedPaths() {
  const out = execFileSync("git", ["diff", "--name-only", "--no-renames", "HEAD^1", "HEAD"], { encoding: "utf8" });
  return out.split("\n").filter(Boolean);
}

function main() {
  const args = process.argv.slice(2);
  if (args.length) {
    console.log(JSON.stringify(affectedImages(args), null, 2));
    return;
  }
  let result;
  let reason;
  if (process.env.GITHUB_EVENT_NAME !== "pull_request") {
    result = allImages();
    reason = `Event ${process.env.GITHUB_EVENT_NAME ?? "unknown"}: building every image.`;
  } else {
    try {
      const paths = changedPaths();
      if (!paths.length) throw new Error("empty diff");
      result = affectedImages(paths);
      reason = `${paths.length} changed path(s):\n\n${paths.slice(0, 50).map((p) => `- \`${p}\``).join("\n")}${paths.length > 50 ? "\n- …" : ""}`;
    } catch (error) {
      result = allImages();
      reason = `Could not determine the changed paths (${error.message}): building every image.`;
    }
  }
  const lines = [`images=${JSON.stringify(result.images)}`, `compose=${result.compose}`];
  console.log(lines.join("\n"));
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join("\n")}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    const table = TARGETS.map((t) => `| ${t} | ${(t === "compose" ? result.compose : result.images.includes(t)) ? "build" : "skip"} |`).join("\n");
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Affected images\n\n| Target | |\n| --- | --- |\n${table}\n\n${reason}\n`);
  }
}

// Not import.meta: the unit tests load this module through a CommonJS transform.
if (process.argv[1]?.endsWith("docker-changes.mjs")) main();

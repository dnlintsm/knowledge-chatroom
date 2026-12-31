import { test, expect } from "@playwright/test";
import { affectedSuites, allSuites } from "../../scripts/ci-changes.mjs";

const none = { node: false, python: false, browser: false, storage: false, pyagent: false };

test("documentation-only changes skip every suite", () => {
  expect(affectedSuites(["docs/develop/ci.md", "README.md", "CHANGELOG.md"])).toEqual(none);
  // The project's own guides and templates, outside docs/.
  expect(affectedSuites([
    "SECURITY.md", "CONTRIBUTING.md", "AGENTS.md", "CLAUDE.md", "REVIEW.md",
    ".github/pull_request_template.md", ".github/ISSUE_TEMPLATE/bug_report.md",
  ])).toEqual(none);
  // The settings reference is compared with the code by a unit test.
  expect(affectedSuites(["docs/operate/settings.md"])).toEqual({ ...none, node: true });
  // The Helm chart and its workflow: helm.yml checks them, no app suite does.
  expect(affectedSuites(["infra/helm/knowledge-chatroom/values.yaml", ".github/workflows/helm.yml"])).toEqual(none);
  // A workflow is not documentation: it still runs everything.
  expect(affectedSuites([".github/workflows/quality.yml"])).toEqual(allSuites());
});

test("Python services run only the E2E suites that start them", () => {
  expect(affectedSuites(["services/papers-mcp/papers_mcp/server.py"])).toEqual({ ...none, python: true });
  expect(affectedSuites(["services/mcp-template/mcp_template/server.py"])).toEqual({ ...none, python: true });
  expect(affectedSuites(["services/api/api/app.py"])).toEqual({ ...none, python: true, storage: true });
  expect(affectedSuites(["services/agent/agent/app.py"])).toEqual({ ...none, python: true, storage: true, pyagent: true });
  expect(affectedSuites(["uv.lock"])).toEqual({ ...none, python: true, storage: true, pyagent: true });
  expect(affectedSuites(["packages/knowledge/src/knowledge_chatroom/api.py"])).toEqual({ ...none, python: true, storage: true, pyagent: true });
});

test("api's migrations and built-in skills run every suite", () => {
  for (const path of ["services/api/migrations/024_example.sql", "services/api/plugins/tldr/skills/tldr/SKILL.md"]) {
    expect(affectedSuites([path]), path).toEqual(allSuites());
  }
});

test("suites from several paths add up", () => {
  expect(affectedSuites(["services/api/x.py", "services/agent/y.py", "docs/README.md"])).toEqual({ ...none, python: true, storage: true, pyagent: true });
});

test("anything without a rule runs every suite", () => {
  for (const path of ["apps/web/src/app/page.tsx", "packages/contracts/openapi/storage.yaml", ".github/workflows/quality.yml", "e2e/login.spec.ts", "scripts/ci-changes.mjs", "pnpm-lock.yaml", "new-dir/file"]) {
    expect(affectedSuites([path]), path).toEqual(allSuites());
  }
  // A prefix match needs the directory separator.
  expect(affectedSuites(["docs-site/index.html"])).toEqual(allSuites());
  expect(affectedSuites(["services/api-v2/app.py"])).toEqual(allSuites());
});

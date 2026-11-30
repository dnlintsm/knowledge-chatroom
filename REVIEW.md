# Review instructions

These tune Claude Code Review for this repository. General project rules live in
[AGENTS.md](AGENTS.md) (which `CLAUDE.md` imports); treat a change that breaks one of them
as a finding even if it is not repeated here. [SECURITY.md](SECURITY.md) says what each
role and process is trusted with: a change that breaks one of its statements is a
vulnerability.

This is a multi-tenant workspace. The costly bugs here are one person seeing or changing
what they should not, Claude doing more than the person chatting could, and a write that
silently replaces someone else's work. Review for those first.

## What Important means here

Report as Important only findings that would, if merged:

- let a user, Claude, a pipeline key or an outside service read, change or learn about
  something its rights do not cover (another workspace, another user's chats or memory,
  a node they cannot see, a restricted node's content);
- lose or silently overwrite data, or leave storage inconsistent (a database row without
  its bytes, a write that names nothing it replaces);
- break a contract the UI, agent or outside clients rely on (an OpenAPI route, status code
  or field changed in one place only);
- turn a required CI gate red or leave it pending on PRs that should pass;
- crash or hang a service, or exhaust the database pool.

Naming, style, structure and refactoring suggestions are Nit at most. A missing test for
a bug fix is Important only when the fix touches access, storage or the contract;
otherwise it is a Nit.

## Cap the nits

Report at most five Nits per review. Prefer none over weak ones.

## Evidence

- A claim about what code does needs a `file:line` in the source, not an inference from a
  function's name. Many helpers here have narrow, documented behaviour
  (`workspaceFetch`, `Session.scoped`, `agent_refusal`); read them before saying a caller
  is wrong.
- "Not found instead of forbidden" is deliberate (see Access below). Do not report a 404
  for a node the caller cannot see as a wrong status.
- Before reporting a missing check, look for it one layer down: api-py checks access in
  `Session` and again with Postgres row-level security, and the web app forwards to
  api-py rather than checking access itself.

## Do not report

- Anything CI already enforces: ESLint, TypeScript errors, Ruff lint and format, Pyrefly
  findings, the settings reference check (`scripts/settings-check.mjs`), generated-model
  drift (`datamodel-codegen --check`).
- Generated files: `packages/contracts/src/generated/**` and
  `packages/knowledge-py/src/knowledge_chatroom/api.py`. Review the spec change
  (`packages/contracts/openapi/storage.yaml`) instead.
- Lockfiles (`pnpm-lock.yaml`, `uv.lock`) and `pyrefly-baseline.json`, except to say a
  baseline entry was added instead of fixing a new finding.
- `CHANGELOG.md` not being updated: it is written at release time.
- Known limits listed in SECURITY.md (no server-side session revocation, no Origin check,
  skill-script sandbox limits) unless the change makes them worse.
- Test code that deliberately breaks a production rule to test it (mock agents and the
  test OIDC provider under `e2e/`, fixtures that sign tokens directly).

In `docs/**`, `examples/**` and `scripts/` other than the CI scripts named below, report
only near-certain, clearly harmful problems (a wrong command that would delete data, a
doc that tells people to share `AUTH_SECRET`).

## Always check: access and identity (api-py, agent-py, MCP services)

- Files, nodes, experiments, runs, proposals and search go through `Session`
  (`services/api-py/api_py/session.py`). A new query on those tables outside it is
  Important. Every other route first calls `identify` and `workspaces.resolve`, and runs
  its queries as that user (`session.scoped`). Administration tables (membership,
  pipelines) use the app's own connection only after an explicit role check.
- A node or experiment the caller cannot see answers 404, never 403, and its name, path
  or existence does not leak through error text, counts, search results or audit output.
- A restricted node stops grants from above it, including Owners' and Admins' root
  grants. New listing, search, export or copy paths must respect that.
- Chats and personal memory belong to one user. Workspace Owners and Admins do not read
  them; flag any route or query that lets them.
- Login state comes only from `AUTH_MODE`. A missing secret or key must refuse requests;
  code that falls back to "no login" or to the built-in owner when a setting is absent is
  Important.
- Identity tokens are checked by the one shared function, not re-implemented. Only the UI
  and api-py hold `AUTH_SECRET`; anything else gets `KNOWLEDGE_PUBLIC_KEY` and can only
  verify.
- Emails are trusted only when the provider verified them, and are shown only to Owners
  and Admins. `/access/users` answers `UserSummary`.
- Role checks that guard a change re-read the caller's role under the same lock as the
  change.

## Always check: what Claude and pipelines may do

- Claude acts with the rights of the person chatting. In a knowledge node its writes are
  proposals. It never accepts proposals, shares, changes roles, restricts nodes, deletes
  files, or archives, deletes or restores experiments. A new storage route or tool must be
  covered by `agent_refusal` in `services/api-py/api_py/storage_routes.py`, and by
  `pipeline_refusal` for pipeline keys.
- Pipeline keys stay inside their places and operations, never reach change streams, and
  are stored only as hashes.
- A storage token carries its workspace (`ws`). A tool call or MCP request without it
  writes to the wrong workspace.
- Tokens must not travel further than their target: no following redirects with the
  storage token, no tokens or API keys in URLs, error messages, logs or chat text.
- Text Claude reads (files, search results, papers, tool output, MCP answers) is
  untrusted. A new tool that brings content in must count as outside content, so memory
  changes after it go to the inbox (`read_outside_content` in `api_py/chats.py`).
- Files Claude Code would read as instructions (`CLAUDE.md`, `.claude/`, `.mcp.json`)
  stay out of the working-folder copy.
- Outbound fetches built from untrusted input (paper links, MCP URLs) are validated
  before they are made.

## Always check: storage

- A write names what it replaces: editor saves send `If-Match`, proposal accepts send the
  `{sha256, base}` the reviewer saw. A new write path that overwrites blindly is
  Important.
- Bytes go to the object store before the database row, outside the transaction.
- No database connection is held across an object-store, embedding or model call. The
  pool has ten connections; holding one across a slow call is Important.
- Files served from storage keep the sandbox headers. A new type served inline must be
  checked against `shown_inline` in `api_py/paths.py`; HTML and SVG never render inline
  unsandboxed.
- Request bodies are read with a size limit (`read_body`).
- Migrations (`services/api-py/migrations/NNN_*.sql`) are new numbered files. Applied
  migrations are tracked by name, so editing an existing one never runs on a deployed
  database: flag it as Important. New tables holding workspace content get row-level
  security policies like their neighbours. A migration must work on a database that
  already has data.

## Always check: web app (`apps/web`)

- Every request the page sends to `/api/*` (except `/api/auth/*`) carries the workspace,
  through `workspaceFetch` (`apps/web/src/lib/workspace-request.ts`) or `apiFetch`
  (`server-files.ts`, which also sends an expired session to sign in). A plain `fetch`
  of a workspace route fails `e2e/workspaces.spec.ts` in the required `preview` gate, and
  the failure repeats on retry, so it looks like a flaky storage test. Calls that are not
  about one workspace (listing or creating workspaces, the platform inventory, `/api/auth/me`)
  are the existing exceptions; a new exception needs a reason.
- A place is the root, a node, or an experiment (`x:<id>`). A pending save keyed by file
  path alone, a save that is not flushed when the place changes, or a late response that
  writes into another place's files is Important.
- Unsaved edits and saves in flight win over incoming change events.
- `useWorkspace()` and `useWorkbench()` keep their shape for existing consumers.
- Types for API answers are the generated ones (`components["schemas"][...]`), chosen by
  the route that sends them. A hand-written interface next to an existing schema is a Nit;
  one that disagrees with the spec is Important.
- Rendered markdown does not load images from other servers; user or file content is not
  injected as HTML.
- A UI change adds a `shot()` step to `e2e/preview.spec.ts` or the storage specs (Nit if
  missing).

## Always check: contract (`packages/contracts`)

- `openapi/storage.yaml` is the source of truth. A route, status code or field that
  changes in api-py must change in the spec, in the conformance suite
  (`packages/contracts/conformance/`) and in both generated models in the same PR. Any
  one of these changed without the others is Important.

## Always check: CI, settings and images

- Required checks on `main` are the gate jobs `checks`, `python` and `preview`. Renaming
  or removing one, or making one path-filtered, leaves every PR waiting and needs a
  ruleset change: Important unless the PR says the ruleset is being updated.
- `scripts/ci-changes.mjs` maps changed paths to suites. A new top-level directory or a
  narrowed rule needs a case in `tests/unit/ci-changes.spec.ts`. A rule that skips a suite
  a path can in fact affect (for example, api-py changes not running storage E2E) is
  Important.
- `scripts/docker-changes.mjs` must change with the Dockerfiles: an image that newly
  copies a path needs that path in its rule (`docker-changes.spec.ts`).
- `publish` in `ui-preview.yml` is the only job with a write token, and it must not run
  code from the PR.
- A new setting gets a row in `docs/settings.md` and, when people are meant to set it, an
  entry in `.env.example`. A removed or renamed setting gets a row in `MIGRATIONS` in
  `scripts/env-upgrade-plan.mjs`. Missing the migration row is Important (deployments
  silently lose the setting); the others are Nits because CI catches most of them.
- A change that moves what a role or process is trusted with updates SECURITY.md.

## Tests

- Never accept a skipped, disabled or loosened test to get a green run. Report it as
  Important unless the PR explains why the test was wrong and fixes it.
- A bug fix comes with a test that failed before it.
- api-py storage tests skip without `TEST_DATABASE_URL` and `S3_ENDPOINT`. If a PR changes
  storage, access, memory or skills and its description only reports a local `pytest`
  run, say that the storage tests and conformance suite were not run (Nit; the `python`
  gate runs them).
- Tests use `alice@example.com` and `bob@example.com`. Real names, emails or secrets in
  code, tests, fixtures or commits are Important.

## Comments and docs

- Comments say what the code does and why. Issue numbers or "step N of the port" as the
  explanation are a Nit.

# Pull request review

Start with the failure that would matter most here. Can this change show one person's
data to another, give an agent more authority than its user, or discard someone's work?
Use [AGENTS.md](AGENTS.md) for project conventions and [SECURITY.md](SECURITY.md) for
the rights of each actor. Apply the sections below when the diff touches that behavior.

## When to leave a finding

1. Read the PR's intent and compare the change with its base. Follow the changed path
   from a real caller to the code that enforces the rule. Read the helper, its callers
   and the nearest test before claiming a check is missing.
2. Point to the smallest relevant changed hunk. Give the actor or input, the condition
   that triggers the problem, and its observable consequence. Cite the supporting
   `file:line` when the decisive behavior is elsewhere. Suggest the smallest correction
   or regression assertion that would address it. A demonstrated code path is sufficient.
3. Compare the same case on the base branch. An old bug newly reachable through the PR
   counts as introduced. Keep a serious, independently verified old bug separate as
   **Pre-existing**. When a claim depends on an unknown deployment setting or product
   decision, check the documented configurations or ask the specific question.
4. Group occurrences that share one cause and fix. On another review of the same PR,
   check the current head and existing threads before repeating a finding. A clean diff
   can have zero findings.

| Level | When to use it here |
| --- | --- |
| **Important** | The change breaks a supported flow or trust boundary, loses data, breaks a client or deployed upgrade, or makes a required gate hang or pass while relevant checks are skipped. Name who is affected and how. Include a test gap at this level when an access, storage or public-contract fix leaves the specific regression untested. |
| **Nit** | A concrete, non-blocking improvement, such as a missing regression assertion for a low-impact fix. Report at most five per review. Omit personal preferences and speculative refactors. |
| **Pre-existing** | The same failure was already reachable under the same conditions on the base branch. Describe its scope separately from changes needed for this PR. |

## Identity, access and agent authority

- Trace a request through the web proxy, identity verification, workspace resolution and
  the relevant `Session` operation in `api`. Content queries need scoped access and
  auditing. For administrative queries, find the explicit role check. Check the
  authorization again under the mutation lock when a concurrent role change matters.
  App-level authorization must hold in supported deployments where row security is off.
- For a visibility change, try a member of another workspace and a member of this one
  without a grant. Hidden nodes and experiments return 404. Check lists, counts, search,
  copies, and run inputs as well as direct reads. Restricted nodes stop grants inherited
  from above. Owners and Admins may see restricted-node names and access rosters in the
  administrative inventory. Reading the content still requires access. Chats and
  personal memory stay private to their user, including from Owners.
- In OIDC mode, missing verification material must refuse the request. Only the UI and
  `api` hold `AUTH_SECRET`. Check that delegated credentials bind the intended user,
  audience and workspace, and that a redirect or diagnostic cannot disclose a credential.
  A login matched by email needs provider verification. Check email visibility against
  the response schema and the caller's role.
- For a new storage operation, trace both `agent_refusal` and `pipeline_refusal` in
  `services/api/api/storage_routes.py`. Knowledge-node edits by either actor are
  proposals. Approval, access management and destructive operations belong to authorized
  humans. Check both the source and destination of a copy. Pipeline access is bounded by
  its owner's current rights, its places and its operations. Experiment upload has an
  explicit grant. Keys cannot open change streams.
- Check a pending request at revocation or handover. A request already accepted may
  finish. The next request must use current authority, and every old key must fail after
  handover. Only key hashes are stored. Run provenance records the actor and authority
  the server accepted. Older runs can lack that record.
- Follow new tool output through `read_outside_content` to the memory inbox. Files, MCP
  responses and search results can carry untrusted text. Keep instruction files out of
  the agent's working-folder copy. Check outbound destinations before fetching untrusted
  URLs. Follow the private reporting process in SECURITY.md for sensitive details.

## Writes, concurrency and browser state

- Follow an editor save after a second writer changes the file. The save must carry the
  version read (`If-Match`), and conflict handling must preserve the local edit. Check
  create-only paths separately. Proposal acceptance must name the proposal and base the
  reviewer saw. Retrying a failed or interrupted operation must preserve these checks.
- Trace a failure between the object store and PostgreSQL. Store bytes before publishing
  the database row. Release the database connection before object-store, embedding or
  model calls. Check that a partial multi-row change cannot become visible as complete.
- Requests with file content need a size bound. Check both app-served files and signed
  object-store links against the inline MIME policy (`shown_inline`). Preserve sandboxing
  for untrusted content and prevent rendered Markdown from fetching external images.
- In the browser, trace the originating workspace and place (root, node or experiment)
  through scheduling, sending and handling a response. Use `apiFetch` or `workspaceFetch`
  for workspace requests and `workspaceUrl` for links or streams that cannot set headers.
  Auth and workspace discovery have different scope. `e2e/workspaces.spec.ts` checks
  that each request observed from a workspace page names, by header or query parameter,
  the workspace that sent it. Check two places with the same filename, a switch during
  a save, and a change event during a dirty edit. The pending save must flush to its
  original place and a late result must not replace the new view.
  Check existing consumers when changing `useWorkspace()` or `useWorkbench()`.

## Contracts, upgrades and delivery

- Trace a changed route, field or status from the handler through
  `packages/contracts/openapi/storage.yaml` to the generated TypeScript and Python
  models (`packages/contracts/src/generated/storage-api.ts` and
  `packages/knowledge/src/knowledge_chatroom/api.py`), the client that consumes it
  and the conformance assertion. Verify the actual wire response, including a relevant
  error or absent field. An unchanged generated file is expected when the generator
  output is identical. The finding should name the mismatch or missing coverage.
- Exercise a schema change against an existing installation and its stored rows.
  Migrations are tracked by filename. Put changes needed by deployed databases in a new
  numbered migration and check workspace-content tables for applicable row policies.
  Check renamed or removed settings against `scripts/env-upgrade-plan.mjs` and published
  settings against `docs/operate/settings.md` and `.env.example`.
- Follow an affected path through `scripts/ci-changes.mjs`, the workflow job and its gate.
  The documented required contexts are `checks`, `python` and `preview`. They must report
  on docs-only PRs and detect an unexpectedly skipped suite. Check path-rule tests and
  image rebuild rules when a Dockerfile begins copying a new path. The write-enabled
  preview publisher must treat PR artifacts as data and execute trusted code only.
- For a change to the rights of a role or process, compare implementation, tests and
  SECURITY.md. For user-visible UI changes, check the preview walkthrough for the
  changed state. A missing screenshot is generally a Nit.

## Test evidence and noise

- A bug fix needs an assertion that fails for the old behavior and passes with the fix.
  Look for an existing test that covers it. Report a disabled test or weakened
  assertion when it would let the regression pass. At an access boundary, check a
  denied actor as well as an allowed one. For a race, check the order of events.
- Inspect the actual suite and outcome on this head. `services/api` storage tests can skip
  without `TEST_DATABASE_URL` and `S3_ENDPOINT`. The `python` gate can exercise those
  tests with both services. API conformance runs in the separate Storage workflow.
  A green gate alone establishes neither result. If evidence is unavailable, say which
  case is unverified and why it matters.
- Omit diagnostics already covered by lint, types, formatting, generation or the settings
  check. Review the source of generated changes. Review lockfiles, type baselines,
  fixtures and snapshots when the change itself introduces a runtime dependency,
  suppresses a real finding, exposes private data or masks a regression. The changelog
  is maintained at release time.
- For docs, examples and scripts, prioritize commands users will execute, unsafe
  defaults and broken deployment or recovery instructions. Revisit a documented
  security limitation when the diff widens its reach. Keep comments focused on behavior.

## Examples for calibration

- **Important** if a pipeline handover updates the owner but keeps a second live key.
  The former key holder's next request would run with the new owner's access. Revoke
  all existing keys in the ownership transaction and check both old keys afterward. The existing regression case is in
  `services/api/tests/test_pipelines.py`.
- **No finding** when an Owner sees a restricted node's name in the documented inventory.
  Check the content endpoint independently. Returning file bytes there without a grant
  would be Important.
- **Nit** if a user-visible empty state changes, the behavior is covered, and the
  walkthrough still captures only a populated list. Capture the empty state in the
  existing preview step.

## Maintaining these rules

When a review misses a regression or reports a false positive repeatedly, record the
smallest rule that distinguishes the two cases. Check its wording against one PR or
test that should trigger it and one nearby case that should pass. Keep role definitions
in SECURITY.md and project-wide conventions in AGENTS.md so each has one source.

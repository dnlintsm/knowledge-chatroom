# File storage

Workspace files can live in Postgres + an S3-compatible object store instead of
the browser (see issue #4). It is optional; without
`DATABASE_URL` the app runs as before.

For local setup, see [Development](../develop/setup.md).

- **Postgres** (15 or newer) holds the file tree, every version of every file, and who
  wrote it (`services/api/migrations`). Migrations run when the Python API
  server starts, under an advisory lock; with `MIGRATIONS=off` it waits for another
  process to apply them instead: another server, or `python -m api.migrate` as a deploy
  step. Until then `/health` answers 503 with `database: "behind"`.
- **Object store** holds the bytes, keyed by their sha256, so identical content is
  stored once and old versions stay readable. Any S3-compatible store works:
  SeaweedFS or Garage self-hosted, or AWS S3, Cloudflare R2, Backblaze B2.
- **API**: the API server serves `/files` and Next.js forwards `/api/files/*` to it.
  `GET /api/files` lists files, `GET|PUT|DELETE /api/files/<path>` reads, writes
  (request body = bytes) and deletes one, `PATCH /api/files/<path>` with `{"path": ...}`
  renames it within the same place (history kept; 412 when the name is taken),
  `?versions` returns its history, `?version=<id>` reads one of that file's own versions
  (any other id is a 404), and
  `GET /api/files?watch` streams every change as server-sent events (Postgres
  LISTEN/NOTIFY, so it works across processes). A stream never skips a change: when it
  can't check one against the user's access, falls 1000 changes behind, or the server's own
  events connection breaks, it ends, and the browser reconnects and lists the files again.
  A `PUT` with `If-None-Match: *` only creates
  (412 if the file exists), and one with `If-Match: "<sha256>"` only replaces that version
  (412 with the version it is now). `PUT`, `PATCH` and `DELETE` need write access to the place (403
  otherwise); files have no permissions of their own beyond that. Login is optional (see below); keep the API server's and chat agent's ports private in either mode.
- **Knowledge tree**: files live at the workspace root or in a node of a tree whose levels
  are data (`node_types`, seeded as tech › module › loop › process). Nodes are stored with
  Postgres `ltree`, and the database checks that each node sits exactly one level below its
  parent. Each node has its own files. `GET|POST /api/nodes` lists and adds nodes,
  `GET|PATCH|DELETE /api/nodes/<id>` reads (with its ancestors), renames and deletes one
  (with everything below it), and every `/api/files` route takes `?node=<id>`. A node can be
  restricted (`/api/nodes/<id>/restriction`), which stops grants above it from reaching it;
  `/api/nodes/<id>/access` says who can open a node and why
  ([Restricted Knowledge nodes](../specs/restricted-knowledge.md)).
- **Experiments**: anyone who can view a node (usually a process) can fork it into an
  experiment. The experiment gets its own copy of the node's file list, pointing at the same
  stored bytes, and from then on every change, by the user or by Claude, stays in the
  experiment. Anyone with a role at the workspace root can also start one there, which
  starts empty (`015_runs.sql`). Each execution of it is a [Run](runs.md). It records a hypothesis, parameters and results as JSON, so the experiments on
  one node compare side by side. A draft is seen only by its author; shared and archived ones
  by everyone who can view the node; only the author changes it, and an archived one is read
  only until restored. Its `state` (ready, running, done, failed) says how far its latest Run got.
  `GET|POST /api/experiments` lists (optionally `?node=<id>`, or `?node=root`) and forks
  (`nodeId: null` for the root), `GET|PATCH|DELETE /api/experiments/<id>` reads, changes and deletes
  one (`GET /api/experiments?deleted=1` and `POST /api/experiments/<id>/restore` undo a delete,
  [Run evidence](../specs/run-evidence.md)), and every `/api/files` route takes `?experiment=<id>`. In the Knowledge view,
  experiments sit under their node (root ones under Workspace) with their status and state,
  and the Experiment tab holds the details and a comparison table. Its author brings its results to the node by proposing them (below).
- **Proposed changes**: a change to a node's file can wait for review instead of landing at
  once (`008_proposals.sql`). Claude's edits in a node arrive this way, as do the skills
  Claude writes at the workspace root (`skills/<name>/`), and so does an
  experiment's work when its author proposes it from the Experiment tab (only files the
  experiment changed, so a proposal never undoes someone else's later work on the node).
  Anyone who can view a node may propose; editors there accept or reject in the Proposed
  changes tab, which shows each one as a diff against the file as it is now, and accepting
  writes it as the file's next version, credited to whoever proposed it. Proposing again
  revises your open proposal. So that nobody accepts something they haven't seen, an accept
  names what its reviewer looked at (`{sha256, base}`: the proposed content, and the file it
  was compared with): if the proposal was revised or the file changed meanwhile, the answer is
  409, nothing is written, and the tab loads the diff again. `GET /api/proposals` lists open ones (`?node=`,
  `?experiment=`, `?status=`), `PUT /api/files/<path>?node=<id>&propose` proposes, `POST
  /api/proposals {experimentId, paths?, note?}` promotes an experiment, and `POST
  /api/proposals/<id>/accept|reject|withdraw` decides.
- **Search**: every text file is indexed when it is written (`006_search.sql`): its text is
  split into passages and stored once per distinct content, so versions, experiment copies and
  duplicates share one entry. `GET /api/search?q=<text>` finds the files you can read whose
  words (with their forms, so etch finds etching) or exact text (part numbers, CJK) or path
  match, with the passage that matched. `&scope=<node id>` keeps to one node and everything
  below it, and `&near=<node id>` or `&experiment=<id>` ranks files near there first. Files
  stored before search existed are indexed in the background when the API server starts. The
  Search view in the left rail searches as you type and opens a result where it lives.
- **Search by meaning**: with pgvector in Postgres (the `docker compose` image has it), a
  small multilingual embedding model (`Xenova/multilingual-e5-small`, MIT) runs inside the
  API server, so nothing leaves your server. It downloads once (about 120 MB, to
  `~/.cache/knowledge-chatroom/models` or `EMBEDDING_CACHE_DIR`), then embeds every passage
  in the background, and search also finds passages close in meaning ("chamber wall
  buildup" finds "polymer deposition on the liner"), marked "Similar meaning". Word
  matches still rank first; "quotes" or -word ask for exact words only. Without pgvector,
  or with `EMBEDDING_MODEL=off`, search matches words. Changing `EMBEDDING_MODEL` re-embeds
  everything. To use a model you host (behind LiteLLM, vLLM or Ollama) or an online API
  (OpenRouter, OpenAI) instead, set `EMBEDDING_BASE_URL` to its OpenAI-compatible base
  (`…/v1`), `EMBEDDING_API_KEY`, and `EMBEDDING_MODEL` to the name it knows; optional
  `EMBEDDING_DIMENSIONS` asks for shorter vectors. pgvector indexes up to 2000 dimensions,
  so longer vectors are compared one by one (fine for small workspaces). Each model scores
  similarity differently, so tune `SEARCH_MIN_SIMILARITY` (default 0.5, 0.82 for E5).
  A search embeds its query before it takes a database connection and waits at most 10
  seconds for it, then matches words only, so a slow embeddings API can't use up the pool.
  When servers with different models share a database (a rolling change of
  `EMBEDDING_MODEL`), the one whose model is no longer the recorded one stops embedding
  and searches by words until it is restarted with the same model.
- **Access**: users belong to groups in an org tree (company › dept › team), and a grant
  gives a user or group a role on a node and everything below it, or on the whole
  workspace. Roles are additive: viewer reads; editor also writes and deletes files (a deleted
  file keeps its history) and adds and renames nodes; owner also deletes nodes and manages
  grants. Whoever adds a node becomes its owner, so they can delete or share what they
  made. A grant to a group covers members of its sub-groups too.
  The API (`/api/access`: users, groups and members, grants, audit log) and Claude's tools
  check access in one place (`services/api/api/session.py`), and every change is written to
  `audit_log` with who made it and whether Claude made it for them. Without login there is
  one built-in user who owns everything, so nothing changes for a single-user setup.
- **Login** (optional): set `AUTH_MODE=oidc`, `AUTH_SECRET` (the same value for the app and the agent, at least
  32 characters, e.g. `openssl rand -hex 32`) and an OpenID Connect provider (`OIDC_ISSUER`,
  `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` if the client has one; Keycloak, Authentik, Google,
  Entra ID and others work). Register `<APP_URL>/api/auth/callback` as the redirect URI, and
  set `APP_URL` (required in production; https unless on localhost). `AUTH_MODE=local` runs
  without login; a production server with neither refuses to start rather than guess
  (`packages/contracts/src/auth-mode.ts`). Users then sign in before the workspace
  opens; `api` keeps the sign-in (`services/api/api/login_sessions.py`), the app names it in a signed
  cookie and signs each request it forwards to the agent
  (`X-Knowledge-User`, valid for five minutes), so the agent port must stay private. The first
  person to sign in owns the workspace and shares nodes from the title bar's Share button
  (people show up there once they have signed in). A workspace's Owners and Admins also get an
  **Admin** panel next to Share (`apps/web/src/components/workspace/admin.tsx`): its members with
  their last activity and their access (set in place), the groups and their members, the
  pipelines, the changes in the audit log by kind and by who made them, and the workspace's
  name and archiving. Viewers get the files read only, and
  Claude's tools in a chat act as the person chatting.
- **Pipelines** (`PIPELINES=on`): work that runs on its own (an import, a nightly
  analysis) gets a named pipeline with keys instead of a person's login
  ([Pipeline identities](../specs/pipeline-identities.md)). A pipeline acts for its owner, narrowed to
  its places and operations (`services/api/api/pipelines.py`, and `Session.reaches`
  for the places). The web app takes a key as `Authorization: Bearer kcp_...` on the files,
  nodes, experiments, runs, search and proposals routes only, and forwards it as
  `X-Knowledge-Pipeline` (`apps/web/src/lib/agent-proxy.ts`). api-py looks the key's hash up
  on every request, so a revoked key, a revoked pipeline or an owner who left stops the next
  one. Each Run records what started it, what it ran as and what authorized it
  (`provenance.execution`), and the audit log credits the pipeline.
- **Database-enforced access**: file and node queries made for a user run in Postgres as
  the restricted role `knowledge_user`, with row-level security policies
  (`services/api/migrations/004_row_security.sql`, `005_experiments.sql` for
  experiments and `006_search.sql` for indexed text) that apply the same grants. If a
  check in the app were ever missed, Postgres would still refuse. The migration creates the
  role when the database user may (`CREATEROLE` or superuser, as with `docker compose`);
  otherwise the API server logs that row-level security is off, `/health` answers
  `rowSecurity: "off"`, and an admin can enable it with
  `CREATE ROLE knowledge_user NOLOGIN; GRANT knowledge_user TO <app user>;` before the next
  start. With `ROW_SECURITY=required` the server doesn't serve storage in that state: `/health`
  answers 503 until the role is granted (it checks again every few seconds).
  The server grants the role its privileges only when its database account owns the tables;
  otherwise `python -m api.migrate` does, with the schema's account, and the server checks
  them and refuses storage while one is missing. `ROW_SECURITY_ROLE` names another restricted
  role that the database's admins manage; nothing is granted to it. The app's own work
  outside a user's transaction (indexer, learner, workspace lookups) runs as the login, which
  sees every row: as the tables' owner by default, or through the `<table>_service` policies
  (`038_service_policy.sql`, `current_user = session_user`) for an account that only reads
  and writes data. A user's transaction has switched role, so only the per-user policies
  apply to it.
- **Reports** (`services/api/api/reports.py`, `047_reports.sql`, `048_report_chats.sql`): problems and ideas people
  send from inside the app, for the platform admins ([Reports](../operate/reports.md)). They belong to
  no workspace, and their screenshots are kept apart from files so they can be deleted. One about a chat reply
  can carry its question and answer, which the browser sends when the person ticks them.
- **Notifications** (`services/api/api/notifications.py`, `050_notifications.sql`): what happened that
  involves one person, for the bell ([Notifications](../specs/workspaces.md#notifications)). A row is
  written in the transaction of what it tells about and holds only ids; what a line says is read with
  the access its reader has now.
- **Download links**: set `S3_PUBLIC_URL` to the object store's address as browsers reach it
  (e.g. `http://localhost:8333` with `docker compose`, or `https://s3.<region>.amazonaws.com`)
  and images and other binary files download straight from the store. After the access
  check, the API answers with a redirect to a signed link that works for five minutes.
  Text files are still served by the app, which the editor reads them through.
  The editor pane shows images, PDFs, audio and video from those links; when the
  browser can't load one (the store unreachable from the browser, or a format it can't
  show, like HEIC) it says so and offers Open and Download instead of a broken image.
- **Claude** gets `list_nodes`, `create_node`, `list_files`, `read_file`, `search_files`,
  `write_file`, `edit_file`, `list_experiments`, `create_experiment`, `start_run`, `finish_run`,
  `update_experiment` and `propose_experiment` tools on the chat agent
  (`services/agent/agent/workspace.py`), so it works with files even when no browser tab is open.
  The file tools take a `node` or an `experiment`; the chat context says where the user is,
  and inside an experiment Claude writes only there. `read_file` takes `offset`/`limit` in
  lines (and `column` for lines longer than one read) and returns at most 50,000 characters
  per call, saying where to continue, so long
  files are read in pages. `edit_file` replaces one exact piece of text (or every occurrence
  with `replaceAll`) instead of rewriting the whole file, which keeps chats within smaller
  models' windows (issue #126); in a node, edits in a row build on Claude's open proposal.
  Its writes are versions authored by the
  agent; in a knowledge node they are proposed changes until someone accepts them.
- **UI**: on load the workspace checks `/api/files`. If it answers, files load from the
  server, edits save there (debounced), and the change stream brings in Claude's writes and
  edits from other tabs. Without login, the first visit to an empty server uploads this
  browser's files.
  A save names the version it replaces (`If-Match` with the sha256 last seen), so two people
  editing one file don't overwrite each other: the second save answers 412, the editor keeps
  the edits unsaved and asks which version to keep (Compare shows both), and the other one
  stays in the file's history. A write without `If-Match` (an upload, Claude's writes, an
  API client that doesn't send it) replaces the file as before.
  The place switcher at the top of the Files view opens the Knowledge view, which shows
  the tree (with the Experiments view beside it); clicking a node moves the workspace
  there (the title bar shows where you are), and each node keeps its own open tabs.
  If it doesn't answer, everything stays in localStorage and the browser-side file tools
  are used instead. That fallback is only for a page with no server behind it: when the
  user is signed in, or the server named the workspace, the page keeps loading, says
  "Storage unreachable" and asks again every few seconds, so edits are never made to a
  browser copy that would not be uploaded.
- **Tests**: `pnpm test:conformance` and the api-py tests require `TEST_DATABASE_URL` and
  `S3_ENDPOINT`; they reset a disposable test database. See [Testing](../develop/testing.md).

## File previews

Markdown, code and CSV/TSV previews use the editor pane's width. Markdown stops at 1440 px
to keep long lines readable. Wide tables scroll horizontally inside the preview.
The button beside Preview / Edit switches to a narrow reading column (768 px). The browser
remembers the choice across files and workspaces.

## File contracts and validation

`packages/contracts/src/files.ts` and `packages/contracts/src/storage-contract.ts` have no React, database or SDK
imports. File metadata and committed events use one transport definition on both
sides; the browser validates lists, PUT responses and SSE messages before use.
Transport timestamps are date strings, with hashes and sizes.
Local files hold numeric timestamps and text or binary data/HTTP URLs instead.

The storage API's HTTP contract (`/files`, `/nodes`, `/experiments`, `/search`,
`/proposals`, `/chats`, `/access`), and that of the API server's other routes
(`/memory`, `/skills`, `/hub`, `/tools`, `/suggest`, `/identity/public-key`, `/health`), is written
down in
`packages/contracts/openapi/storage.yaml`, the source of truth that a Python storage
service has to match (issue #169). `pnpm -C packages/contracts openapi` generates
`src/generated/storage-api.ts` from it, and the Quality workflow fails when that file
is out of date. The chat run itself (`POST /`) is AG-UI's contract, not this one.
`pnpm test:conformance` checks the running API server's real
answers against the spec, operation by operation ([Testing](../develop/testing.md)). Python gets
pydantic models from the same spec: `knowledge_chatroom.api` in `packages/knowledge`,
written by `uv run datamodel-codegen` there, one model per schema and one per operation's
inline request or answer (`ListChatsResponse`, `SetSkillModeRequest`). The Quality workflow
fails when they are out of date, and the Storage tests workflow parses every request and
answer of the conformance run into them. When a route changes, change the spec, regenerate
the TypeScript and Python models and change the conformance suite in the same PR.

Path normalization, kinds and MIME inference are shared. SVG is intentionally
readable as text by agent tools, while browser previews/uploads retain image URLs.
Both sides use the same helper with an explicit SVG policy. Unknown event variants
are ignored; reconnect still refreshes the server list.

Local workspace/tab payloads are structurally validated. Invalid local file data
is rejected and preserved under `knowledge-chatroom.workspace.v1.invalid` before
replacement; if that backup cannot be written, the original value is retained.
Valid existing v1 files/tabs remain compatible, including the read-only flag older versions saved
(now ignored).

`workspace/save-scheduler.ts` owns debounce timers, ordered per-place/path write
chains, in-flight/failed protection, observed server hashes (each save names the one it
replaces) and save conflicts: a file whose save was refused is protected like a failed
draft, and nothing more is sent for it, until the user keeps their copy or takes the server's. The provider injects
its current mode/place/files and the PUT transport; the scheduler has no React or
HTTP imports. Pure tests use a controlled clock and delayed/failing writes. The
provider retains storage bootstrap, SSE routing and reconciliation, which depend
on navigation and the current UI state. `flush()` captures pending content before
navigation; `settle()` additionally waits and rejects unresolved/failed saves
before fork/archive/promote operations.

`file-focus.ts` holds pure selection, citation/reveal and open-count transitions.
`use-file-focus.ts` clears selection when the active tab changes, including changes
caused by close/delete/resync. Opening even the same citation creates a fresh
reveal signal; editing its file invalidates its line range. Navigation clears
selection/reveal without resetting the open counter. The provider keeps the public
`selection`, `setSelection`, `reveal` and `openCount` fields unchanged.

`use-place-navigation.ts` owns location state, per-place tab restoration and the
flush-before-switch sequence. Its pure `place-navigation.ts` coordinator rejects
older list responses once a newer move is requested. `use-workspace-catalog.ts`
owns tree/experiment/proposal/account metadata and catalog refreshes.
`workspace-context.ts` derives the current experiment/node, lineage and UI role
from that metadata, including read-only archived experiments. Account fetching
remains in storage bootstrap so its existing cancellation and seeding policy stay
together. SSE routing and feature commands still orchestrate these smaller units
through the provider; `useWorkspace()`/`useWorkbench()` remain unchanged.

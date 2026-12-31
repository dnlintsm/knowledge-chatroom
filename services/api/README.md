# Python API server

The app's HTTP API in Python, on FastAPI: storage, access, skills, memory, search, chat
history and every route but the chat itself, which `services/agent` runs.

api-py is the API at `LOCAL_AGENT_URL`. `pnpm dev` and the demo run it with the Python
chat agent (`services/agent`). `GET /health` checks this API's storage readiness,
unknown routes return 404, and storage that is still starting returns 503.

PostgreSQL and S3 are required for storage, skills and persisted history. api-py
applies the SQL migrations itself. Without a database, the UI can still
use browser-local files and chat, but skills and persisted history are unavailable.
With no `MCP_SERVERS`, api-py serves an empty tools menu.

What it serves:

| Area | Routes | Code |
| --- | --- | --- |
| Health | `GET /health`: `{"status":"ok"}` when the database and storage are ready, 503 with what isn't | `app.py` |
| Access and the knowledge tree | `/access` (people, groups, grants, the admin panel's lists, the audit log) and `/nodes` (the knowledge tree) | `storage_routes.py`, `session.py`, `access.py`, `nodes.py` |
| Files | `/files` at the workspace root and in nodes: list, read, versions, write, rename, delete, and `?watch` (server-sent change events). | `storage_routes.py`, `files.py`, `blobs.py`, `text_index.py`, `events.py`, `paths.py` |
| Experiments | `/experiments` (create, fork, runs with inputs, finish, rerun, status, delete) and an experiment's files (`/files?experiment=`) | `storage_routes.py`, `experiments.py`, `run_report.py`, `session.py` |
| Proposals and uploads | Proposals: `PUT /files/<path>?propose`, `/proposals` (list, content, accept, reject, withdraw, promote an experiment) and the multipart `POST /experiments/upload` | `storage_routes.py`, `proposals.py`, `uploads.py`, `session.py` |
| Search | `GET /search` (words through Postgres full-text search, meaning through pgvector) and the search indexer: indexing files stored before search existed, and embedding passages with the local model (ONNX Runtime) or an `EMBEDDING_*` API | `storage_routes.py`, `search.py`, `semantic.py`, `app.py` |
| Chat history | `/chats`: each user's chat history (list, open, replay a chat's runs, save a finished run, rename, archive, delete), theirs alone and out of storage tokens' reach. `/chats/<id>/share` and `/shared-chats`: read-only copies shared with people and groups | `storage_routes.py`, `chats.py`, `chat_shares.py`, `session.py` |
| Notifications | `/notifications`: each user's own, from every workspace they are in (list, mark read), out of storage tokens' reach | `notifications.py` |
| Skills and the skill hub | `/skills` (lists, modes at three levels, `/skills/used` for a run's uses, .zip export and import, delete), `/plugins` (the same modes for a whole plugin) and the skill hub `/hub` (publish, install, fork, diff, verify, yank, reports) | `skills_routes.py`, `skills.py`, `skill_catalog.py` |
| Outside tools | `/tools`: the chat's "+" menu (`MCP_SERVERS` entries with a `ui` block) and the app's calls to their `ui.tools` as the signed-in user, while `MCP_SERVERS` is set here | `tools.py` |
| Personal memory | `/memory`'s own notes (read, write, restore, archive, delete), `/memory/settings`, the inbox's accept and reject, `/memory/activity` with Undo, and `/memory/export`, with `MEMORY=on` | `memory_routes.py`, `memory.py` |
| Shared memory and memory packs | The memory overview (`GET /memory`), shared notes at the workspace, a node or a group (share, edit, delete, modes, proposals and their decisions), and memory packs (`/memory/packs`, `/memory/installs`: publish, install, fork, uninstall, verify, yank) | `memory_routes.py`, `shared_memory.py`, `memory_packs.py` |
| Memory import, and memory for chat runs | `/memory/import`: pasted memory, `.md` files and `.zip` exports into the inbox, with plain text sorted into notes by the small model (`llm.py`). `/memory/agent` for a chat run or a remote backend's run: the prompt's memory section and the `memory_*` and `chats_*` tools, with search by meaning when the embedding model is set here | `memory_import.py`, `llm.py`, `memory_agent.py` |
| Learning from chats | The background learner: chats quiet for `MEMORY_IDLE_MINUTES` are read by the small model, which adds, updates or deletes notes (with Undo) or, in Ask first, proposes them | `memory_learn.py`, `app.py` |
| Workspaces | `/workspaces` (list, create, members, exact-email lookup, add a member), and the workspace of every storage, memory and skills request: the `X-Knowledge-Workspace` header, `?workspace=` or a token's `ws` claim, with membership checked each time ([design](../../docs/specs/workspaces.md)). | `workspaces.py`, `storage.py` |
| Identity keys, MCP tokens and suggestions | `GET /identity/public-key` (the key outside services verify tokens with), `POST /identity/mcp-tokens` (a remote backend's run tokens traded for its MCP servers' tokens, or for the login provider's own by token exchange) and `POST /suggest` (the chat's follow-up chips: one small-model call, answered as AG-UI events) | `server_routes.py`, `mcp_tokens.py`, `token_exchange.py`, `refresh_tokens.py`, `suggest.py` |

Behind them:

- **Who is asking** (`identity.py`). The local user without login. With login, the
  `X-Knowledge-User` token, or an `X-Knowledge-Storage` token for Claude acting through
  an outside service, acting as Claude for that user. Tokens are signed
  and checked byte for byte as `packages/contracts/src/identity-token.ts` does
  (`tokens.py`). The first person to sign in to a new deployment owns the default
  workspace, once (`sign_in_memberships` in `023_workspace_members.sql`).
- **The permission core** (`session.py`). Roles come from `effective_role` in SQL, and
  `need()` refuses with the same messages: a node you can't see is "not found", and too
  low a role is "You can only view here; this needs editor access".
- **Row-level security** (`db.as_user()`). Node queries run as `knowledge_user` with
  `app.user_id` set.
- **Files** (`files.py`, `blobs.py`). Bytes go to the same S3-compatible bucket, keyed by
  their sha256, and each write adds a version and the full-text index of its text
  (`text_index.py`). Path rules follow
  `packages/contracts/src/files.ts` (`paths.py`). Binary files get a five-minute signed
  link when `S3_PUBLIC_URL` is set.
- **Experiments and runs** (`experiments.py`, `run_report.py`). Only an experiment's
  author changes it or its files, and an archived one is read only. A run's `report.md`
  front matter is written as `JSON.stringify` writes it, numbers included, so a report
  reads the same as one the TypeScript server wrote.
- **Search** (`search.py`, `semantic.py`). Words and meaning are ranked together. The
  indexer runs here. Embeddings give the same vectors under the same model id as the
  TypeScript server did, so upgrading doesn't re-embed. The local model,
  `Xenova/multilingual-e5-small` by default, is the ONNX file transformers.js loads (`onnx/model_quantized.onnx`), run with
  ONNX Runtime and cached under `EMBEDDING_CACHE_DIR` (default
  `~/.cache/knowledge-chatroom/models`).
- **Skills** (`skill_catalog.py`, `skills.py`). SKILL.md front matter, the file limits,
  the publish scan and the hub's version fingerprints are those the TypeScript server had.
  Lists sort as JavaScript's `localeCompare` sorts them (`collation.py`: the Unicode
  Collation Algorithm with CLDR's root table, the one Node's ICU uses), so skills keep
  their order, and a version's fingerprint stays the same. The built-in skills ship in the built-in plugins, `services/api/plugins/<plugin>/skills/`.
- **Plugins** (`plugin_catalog.py`). Folders in Claude Code's plugin layout
  (`.claude-plugin/plugin.json` + `skills/`); `GET /plugins` groups the user's skills and the
  `MCP_SERVERS` servers as plugins, `PUT /plugins/{id}` sets a plugin's mode (for everyone,
  you or one chat; `plugin_settings`, `chat_plugin_settings`), and `GET /plugins/run` gives a
  chat run its skills and the servers not off for the user (each server's config with
  `${VAR}` unfilled, for the agent to fill, and `chipOn` for a chip saved with the chat).
- **Outside tools** (`tools.py`). `MCP_SERVERS` is read here only (agent-py gets it from
  `GET /plugins/run`), and a call goes out with the MCP Python SDK, on a connection of its own, with the
  tokens a chat run's call would carry: the user's identity for `forwardIdentity`, signed
  for `mcp:<server>`, and a storage token for `storageAccess`.
- **Change events** go out and come in on the same `LISTEN/NOTIFY` channel (`events.py`),
  so each server process's file watch tells browsers about changes made by any of them,
  each to the people who may see it.

## Migrations

api-py applies the SQL migrations (`services/api/migrations`, `MIGRATIONS_DIR`)
as it starts (`db.migrate`): the ones not applied yet, in order, in one transaction,
recorded in `schema_migrations`, under an advisory lock, so two servers starting at once
never both apply one. Then it checks the database:

- **The same migrations:** it serves its routes.
- **Some not applied yet:** it applies them, and tries again every 2 seconds while the
  database is down or a migration fails (the error is logged; nothing of a failed run is
  kept). Its storage routes answer 503 until then.
- **Migrations it doesn't know:** the database is newer than this server, so it
  refuses to start.

With `MIGRATIONS=off`, it only waits for another process to apply them. It also waits when
its database account may not change the schema (one for data only, beside an account that
owns the schema): `python -m api.migrate` then applies them with `MIGRATION_DATABASE_URL`
([deployment guide](../../docs/operate/deployment.md#separate-schema-and-data-accounts)).

## Run it

You need Python 3.14+ and [uv](https://docs.astral.sh/uv/). `pnpm dev` at the
repository root runs it on :8000 with the chat agent on :9300 and the UI. On its own:

```bash
cd services/api
uv run python -m api.app          # http://127.0.0.1:8000
```

| Variable | Default | What it does |
| --- | --- | --- |
| `API_PY_HOST`, `API_PY_PORT` | `127.0.0.1`, `8000` | Where it listens. |
| `DATABASE_URL` | unset | Postgres. Only api-py connects to it. Unset means no storage. |
| `AUTH_MODE`, `AUTH_SECRET` | | Login: `oidc` with the app's `AUTH_SECRET`, or `local` for none. One of them is required: with neither, api-py refuses to start (`pnpm dev` passes `local`). Without login, a request signed for a user is answered 401. |
| `MIGRATIONS_DIR` | `services/api/migrations` | The migrations to apply and expect. |
| `MIGRATIONS` | unset | `off`: don't apply the migrations, wait for another process to. Otherwise api-py applies them, when its database account may change the schema. |
| `MIGRATION_DATABASE_URL` | unset | Read only by `python -m api.migrate`: the account that owns the schema, beside a `DATABASE_URL` for data only. |
| `ROW_SECURITY`, `ROW_SECURITY_ROLE` | `optional`, `knowledge_user` | `required` refuses storage while Postgres can't enforce access; `ROW_SECURITY_ROLE` names a restricted role the database's admins manage instead of `knowledge_user` (and implies `required`). |
| `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_FORCE_PATH_STYLE`, `S3_PUBLIC_URL` | | The blob store. Only api-py reads these. |
| `MAX_UPLOAD_BYTES` | `52428800` (50 MB) | The largest file one upload may add. |
| `HUB_ADMINS`, `SKILL_SCRIPTS` | unset | Who moderates the skill hub (and verifies memory packs), and `on` when skills' scripts run (set it on agent-py too, which runs them). |
| `BUILTIN_PLUGINS_DIR` | `services/api/plugins` | The built-in plugins and their skills (`/app/plugins` in the image). |
| `BUILTIN_SKILLS_DIR` | unset | More built-in skills in the layout before plugins (`<name>/SKILL.md`), each a plugin of its own. |
| `MEMORY` | unset | `on`: each user's memory. Off disables `/memory`. agent-py does not read it. |
| `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`, `MEMORY_MODEL`, `SUGGESTIONS_MODEL`, `CLAUDE_MODEL` | unset | The small model that makes the chat's follow-up chips, sorts imported plain-text memory into notes and learns from chats. Without a key, the chips' request ends with an error (no chips), and imported text waits in the inbox as one note. |
| `MEMORY_LEARN`, `MEMORY_IDLE_MINUTES` | unset, `10` | `MEMORY_LEARN=off` stops learning from chats, which otherwise runs here once a chat has been quiet that many minutes. |
| `MCP_SERVERS` | unset | The outside MCP servers, for the "+" menu and for chat runs (`GET /plugins/run`). Unset serves an empty `/tools` menu. |
| `TOOLS_CALL_TIMEOUT_MS`, `STORAGE_TOKEN_SECONDS` | `120000`, `3600` | How long a "+" menu call may take, and how long its storage token lasts. |

`pnpm dev` reads the repository's `.env`. Keep its port private.

With Docker, the demo's `api` service builds `services/api/Dockerfile` and runs
beside `agent-py`.

## Rules kept from JavaScript

The API began as a TypeScript server, and some of its rules are still JavaScript's. They are
this API's own behaviour now, kept on purpose: stored data was made with them, or callers
get answers shaped by them. `tests/test_javascript_rules.py` and `tests/test_request_body.py`
hold them in place.

| Rule | Where | What depends on it |
| --- | --- | --- |
| Numbers in a body are doubles, and are written as JavaScript writes them | `request_body.py`, `run_report.py` | Runs' stored parameters and results, and the front matter of their reports |
| Text lengths and cuts count UTF-16 units; trimming takes JavaScript's white space | `text_index.py`, `paths.py` | The search chunks already indexed, and every length limit the UI also checks |
| Lists of files and skills sort as `localeCompare` does | `collation.py` | Hub versions' fingerprints: another order would make an unchanged skill a new version |
| A name or number of another type is read as `String()` and `Number()` read it | `memory.py`, `skills_routes.py` | Error messages, and `version` given as text |
| Upload parts are files, fields or skipped as busboy decided | `uploads.py` | `POST /experiments/upload` clients, such as scripts that send `application/octet-stream` |
| An empty body, an array and a leading byte order mark differ by route | `request_body.py`, `memory_routes.py`, `skills_routes.py` | The 400 answers in the conformance suite |

New code needs none of this unless it touches that data. Changing a rule means moving what
depends on it in the same pull request.

## Tests

```bash
uv run pytest -q
TEST_DATABASE_URL=postgres://knowledge:knowledge@localhost:5432/postgres uv run pytest -q
```

The second form also runs the database tests. They need a Postgres where the test may
create and drop databases. The file tests also need an S3-compatible store: add
`S3_ENDPOINT` (and `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`); each test makes a bucket
of its own. `pnpm test:conformance` and `pnpm test:e2e:storage` and
`:login` run against api-py.

# Development setup

Use Node 26 LTS from `.nvmrc` and install the pinned package manager with
`npm install --global pnpm@12.18.0` (Node 26 has no bundled Corepack).
`pnpm install --filter @knowledge-chatroom/web... --filter @knowledge-chatroom/contracts`
installs the frontend and shared contracts from `pnpm-lock.yaml`; CI adds `--frozen-lockfile`.
The repository root `.env` is shared by the frontend and Python services.

Copy `.env.example` to `.env`, run `uv sync --all-packages --locked`, and set
`ANTHROPIC_API_KEY` for real chat. `pnpm dev` / `pnpm dev:python` starts the UI on 3000,
the Python API (`services/api`) on 8000, and the Python chat agent
(`services/agent`) on 9300.
Storage, built-in skills and persistent chat history require PostgreSQL and S3;
without them the UI still supports browser-local files and chat without skills.

`pnpm dev:ui`, `pnpm dev:api` and `pnpm dev:agent` run the services separately;
set `AGENT_URL=http://127.0.0.1:9300` when starting the UI separately.
`GET http://localhost:8000/health` reports readiness of the Python API and its storage.

After an upgrade, `pnpm env:check` compares `.env` with `.env.example`: settings a
release removed or renamed, new settings, and ones `.env.example` doesn't know. Only
names are printed. `pnpm env:upgrade` backs up `.env` to `.env.backup-<time>`,
comments out removed settings, applies renames, and appends new settings commented out
with their explanations. `--env` and `--example` point it at other files, e.g.
`node scripts/env-upgrade.mjs --env /srv/knowledge/.env`. A release that removes or renames a
setting adds a row to `MIGRATIONS` in `scripts/env-upgrade-plan.mjs`.

## Runtime versions

The frontend runs on Node 26 LTS (`.nvmrc`) and the Python services require Python 3.14
(`.python-version`). `uv sync --all-packages --locked` uses the version in `.python-version`.

## Optional server storage

```bash
docker compose up -d
```

The compose file pins PostgreSQL/pgvector and SeaweedFS by verified image digest.
Uncomment the workspace storage values in `.env.example` when copying to `.env`:
`DATABASE_URL`, `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`,
`S3_SECRET_ACCESS_KEY`, `S3_FORCE_PATH_STYLE` and `S3_PUBLIC_URL`. Local defaults
are documented there and in `infra/seaweedfs/s3.json`.

Migrations run when the Python API server (api-py) starts. PostgreSQL stores metadata/history; the object
store holds content keyed by SHA-256. Keep both volumes to retain the workspace.
`docker compose down` stops services without deleting volumes.

Without `DATABASE_URL`, files stay in localStorage and the title bar says
"This browser". With working storage it says "Saved"; save failures appear in the
UI. To isolate storage tests from personal files, create disposable databases as
shown in [Testing](testing.md).

## Runs, rules and semantic search

A run is an experiment with a report (`report.md`), so runs need server storage.
`RULES_API_URL` configures the server-side rules provider; when
unset, the built-in mock answers and the file says its rules are a sample. Actions, and what may happen to the generated rules file,
follow the user's role in the run. See [Architecture](../architecture/overview.md).

With pgvector, semantic search downloads a local embedding model on first use
and caches it under `EMBEDDING_CACHE_DIR` or `~/.cache/knowledge-chatroom/models`.
`EMBEDDING_MODEL=off` disables embeddings while retaining keyword search.
Changing the model re-embeds the corpus. See `.env.example` for the default model,
and for `EMBEDDING_BASE_URL` to use an OpenAI-compatible embeddings API (LiteLLM,
OpenRouter, OpenAI) instead of the local model.

## Models and chat suggestions

`CLAUDE_MODEL` picks the chat model. To use a gateway (LiteLLM, OpenRouter) set
`ANTHROPIC_BASE_URL`; model ids that are not `claude-*` are passed through as
written, e.g. `openai/gpt-5.1`. Extended thinking for non-Claude models depends on
the gateway: enable reasoning there (LiteLLM `reasoning_effort`, OpenRouter
reasoning settings), since the agent's adaptive thinking request is dropped by
most proxies.

Each chat is one Claude engine session that compacts (summarizes) its history before it
outgrows the model's context window. For a model the engine doesn't know, such as a local
model behind `ANTHROPIC_BASE_URL`, it has to guess that window: set
`CLAUDE_CODE_MAX_CONTEXT_TOKENS` to the model's real window, and if chats still fail with
a context-length error, compact earlier with `CLAUDE_CODE_AUTO_COMPACT_WINDOW` (tokens) or
`CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` (percent of the window). They are read by the agent;
docker compose passes them through when set. Claude changes files with `edit_file` (one
exact replacement) and reads them in pages of at most 50,000 characters, so changing a
large file doesn't put the whole file into the history again.

The chips under the chat start from what is open (summarize the file, analyze the
run's report, search similar experiments with server storage). After each reply
the agent's `POST /suggest` makes one small-model call for follow-ups:
`SUGGESTIONS_MODEL` (default `claude-haiku-5-5`, or `CLAUDE_MODEL` when that is
not a Claude model). `CHAT_SUGGESTIONS=static` on the UI keeps the first-round chips
and makes no extra calls. See [Chat suggestions](../architecture/overview.md#chat-suggestions).

Each answer's thinking and tool calls fold into one "Worked for 14s · 5 steps" line above it.
The steps button in the chat header switches a user to Detailed (every step open, with its
arguments and result); `CHAT_STEPS=detailed` on the UI makes that the default. See
[Agent steps in the chat](../architecture/overview.md#agent-steps-in-the-chat).

## Skills

Built-in skills ship in the built-in plugins, `services/api/plugins/<plugin>/skills/`; with server storage, the API also serves
workspace skills from `skills/<name>/SKILL.md` and skills installed from the hub. Users choose Auto, Manual, or Off, for
themselves or one chat; editors of the workspace root set the default for everyone.
Slash commands run only enabled skills; used skills appear beneath the answer.
`AGENT_PY_WORKDIR` sets the chat agent's per-user working directory; with server
storage it also holds a read-only copy of the user's files that Claude searches with
Read/Glob/Grep (`AGENT_WORKDIR=off` turns it off; see
[Working folder](../architecture/overview.md#working-folder)).
Skills are instructions; embedded shell commands are not executed. With
`SKILL_SCRIPTS=on` (for both api-py and agent-py, which `pnpm dev` gives the same `.env`) the
chat agent runs skills' scripts in the SDK's sandbox, which needs bubblewrap and socat
(`apt-get install bubblewrap socat`; macOS has its own) on the agent host. With both
installed, `services/agent/tests/test_sandbox.py` runs real scripts in it; see
[Skill scripts](../architecture/overview.md#skill-scripts). `HUB_ADMINS`
(emails or login subjects, comma-separated) names who may verify hub skills and
dismiss reports; without login the built-in user is an admin. See
[Architecture](../architecture/overview.md#skills) for the behavior and limits.

## Outside MCP servers

For a shared gateway, see the [LiteLLM template and publishing guide](../../examples/litellm-mcp/README.md).

`MCP_SERVERS`, set on the API server, connects the agent's chat runs (through
`GET /plugins/run`) to MCP servers beside its own tools, for example
a Python server holding the tools of an existing agent (#60). Its value is JSON,
or a path to a JSON file, shaped like Claude's `.mcp.json`:

```json
{"mcpServers": {
  "lab": {"url": "http://localhost:9100/mcp", "forwardIdentity": true, "storageAccess": true,
          "headers": {"Authorization": "Bearer ${LAB_TOKEN}"}},
  "local": {"type": "stdio", "command": "python", "args": ["tools.py"]}
}}
```

`type` is `http` (the default), `sse` or `stdio` (give stdio servers absolute paths:
runs with skills start in their own folder). `${VAR}` in `headers` and `env`
reads the agent's environment, so secrets stay out of the file. Every tool of a
configured server runs without asking, as `mcp__<name>__<tool>`; a server that is
down is left out and the chat carries on. With login on, `forwardIdentity` sends
the run's signed user as the `X-Knowledge-User` header (`v2.<payload>.<Ed25519
signature>`, valid for an hour; verify it with the public key from the agent's
`GET /identity/public-key` as in `packages/knowledge/src/knowledge_chatroom/identity.py`,
and check its `aud` is `mcp:<name>`). Give the server that public key, never
`AUTH_SECRET`: with the key it can check tokens but not sign them. The token is
signed for that server only, and the agent refuses it, so a server can't call the
agent's own APIs as the user.

`storageAccess` gives a server workspace files (#88): each run also sends an
`X-Knowledge-Storage` token, which the server passes on unchanged to the storage
API (`/files`, `/nodes`, `/experiments`, `/search`, `/proposals` on this agent
server). Requests with it are Claude acting for the signed-in user. They get that
user's access and nothing more, with the same limits as Claude's own file tools:
writes in a knowledge node (and to skills at the root) need `?propose`, and
nothing is renamed, deleted, reviewed or shared (experiments included). The activity log credits them to
Claude, `via` `mcp:<name>`. The token lasts `STORAGE_TOKEN_SECONDS` (default an
hour), and only the storage API takes it. Servers must not connect to the database
or object store directly: the app's connection owns the tables, so row security
doesn't apply to it, and presigned links skip every check.

`tokenExchange` is for a server that takes the login provider's access tokens. Chat runs and
the menu's buttons send it one for the signed-in user, or don't call it
([MCP servers](../integrate/mcp-servers.md#tokens-the-chatroom-gets-from-keycloak)).

A `ui` block puts a server under **Plugins** in the chat's "+" menu (#151):

```json
"papers": {"url": "http://localhost:9200/mcp", "forwardIdentity": true, "storageAccess": true,
           "ui": {"label": "Search papers", "chip": "Papers", "icon": "book-open",
                  "mode": "auto", "tools": ["search_papers", "get_paper", "save_paper"]}}
```

Picking it puts a chip (`chip`, default `label`) above the message box. The chip stays on
for that chat (remembered in the browser) until the user removes it. While it is on, every
run carries it as `forwardedProps.knowledge_chatroom.tools`, and the agent adds a prompt
line telling Claude to answer with that server's tools. With `"mode": "auto"` (the default)
Claude has the tools in every run anyway. With `"manual"` they are left out of runs
without the chip. `icon` is a lucide name (`book-open`, `globe`, `search`,
`database`; otherwise a wrench). `tools` lists the tools the app itself may call for the
signed-in user, as the paper cards' Save button does:

| Route (API server, `/api/tools` in the app) | Answer |
| --- | --- |
| `GET /tools` | `{tools: [{server, label, chip, description, icon, mode, callable}]}` |
| `POST /tools/<server>/<tool>` with `{arguments: {...}}` | `{result, text}`: the tool's structured content (or the JSON in its text). `422 {error}` is the tool's own error, `403` a tool not in `tools`, `502` a server that is down. |

The call reaches the server with the same `X-Knowledge-User` and `X-Knowledge-Storage`
headers a chat run sends, so the server sees the same person either way. A call that takes
longer than `TOOLS_CALL_TIMEOUT_MS` (default 120000) fails. `ui` needs an http or sse
server. [services/papers-mcp](../../services/papers-mcp/README.md) is the paper search server
for it; `docker compose --profile papers` runs it next to the demo.

`memoryAccess` gives a server the user's memory in the chat that calls it (#93):
in runs where memory is on, each run also sends an `X-Knowledge-Memory` token
(aud `memory`, with the chat's `thread` and `node`; without login an unsigned
`local.` token). The server passes it to `GET /memory/agent` (the memory prompt
and the `memory_*` tools with JSON schemas) and `POST /memory/agent/tools/<tool>`.
It reads like Claude in that chat; every change waits in the user's Memory inbox
or goes to a shared note's editors, and shows under the reply while the run goes.
Incognito chats and memory turned off get no token, and each call checks again.

[examples/python-agent](../../examples/python-agent/README.md) is a complete sample:
a Python agent's prompt moved into a skill and its tools into an MCP server, with
the forwarded user checked and tests. Start there when bringing a Python agent in.
Its server is `services/lab-tools`. New Python services go in `services/<name>` as members
of the repository's uv workspace, and use `knowledge_chatroom` (`packages/knowledge`) for
the forwarded user, workspace files and memory instead of copying that code.
[services/papers-mcp](../../services/papers-mcp/README.md) is another one: paper
search, with workspace writes through `storageAccess`.

To write a new server, copy [services/mcp-template](../../services/mcp-template/README.md):
it checks the forwarded user, pages its results and names what each write replaces.
[MCP servers](../integrate/mcp-servers.md) has the rules every server meets, and when a tool belongs
in a server of this repository rather than a vendor's.

## Remote agent backend

The chat can use an agent from a separate backend instead of this repo's own:
set `AGENT_URL` to its base URL, and every chat run goes to
`${AGENT_URL}/agent/report`. This repo's API server keeps serving storage,
skills and the follow-up chips at `LOCAL_AGENT_URL` (default `http://localhost:8000`,
which `pnpm dev` starts), and turns its own chat off. Each run tells the backend who the user is and
where they are in `forwardedProps.knowledge_chatroom`. What the backend receives and
must do is in [Remote agent backend](../integrate/remote-agent.md).

This repo's own Python backend, `services/agent`, runs beside the others with
`pnpm dev:python` (it needs [uv](https://docs.astral.sh/uv/)): the UI, api-py and
the Python agent on `http://127.0.0.1:9300`, with `AGENT_URL` pointing there. With login
on, give it api-py's public key from `GET /identity/public-key` as
`KNOWLEDGE_PUBLIC_KEY` in `.env`. See its [README](../../services/agent/README.md).

`AGENT_URL` used to be the address of this repo's agent server. If your `.env` still
has `AGENT_URL=http://localhost:8000`, remove it, or rename it to `LOCAL_AGENT_URL`.

## Optional login

Set `AUTH_MODE=oidc` and the same `AUTH_SECRET` (at least 32 characters) for Next.js and the agent.
Generate one with `openssl rand -hex 32`. Configure `OIDC_ISSUER`, `OIDC_CLIENT_ID`
and, for confidential clients, `OIDC_CLIENT_SECRET`. Register
`<APP_URL>/api/auth/callback` with the provider; set `APP_URL` to the external UI URL.
The issuer and `APP_URL` must use https unless they are on localhost; set
`AUTH_ALLOW_HTTP=true` to test with an http provider elsewhere. A user's email is kept
only when the provider marks it verified (`email_verified`), because `PLATFORM_ADMINS`,
`HUB_ADMINS`, `WORKSPACE_CREATORS` and adding people by email match on it; for a provider
that verifies emails but sends no such claim, set `OIDC_ASSUME_EMAIL_VERIFIED=true`. Login
subjects (`<issuer>|<subject>`) always work in those lists. The first person to
sign in owns the default workspace. Without login (`AUTH_MODE=local`, or neither
`AUTH_MODE` nor `AUTH_SECRET` under `pnpm dev`), one built-in user owns it. The Python
services need the mode spelled out: `pnpm dev` passes `AUTH_MODE=local` for them when
`.env` sets no login, and started any other way they refuse to start without it. The [Deployment guide](../operate/deployment.md) covers the private agent boundary.

Chat history needs nothing extra: each user's chats are kept by the API server, in
Postgres with `DATABASE_URL` and in memory without it ([Architecture](../architecture/overview.md#chat-history)).
`CPK_INTELLIGENCE_API_KEY` is optional and keeps threads in CopilotKit Intelligence
instead. Its browser gate is resolved at build time, so rebuild after changing it for a
production run.

## Dependency security

`pnpm audit` checks the whole workspace. Patched transitive versions are pinned in
`pnpm-workspace.yaml` (`overrides`, which apply to every package), and the UI's
`@ag-ui/core` is a direct dependency pinned to 1.0.5, so CopilotKit's peers resolve to the
same version as the UI's `@ag-ui/client`:

| Where | What |
| --- | --- |
| `pnpm-workspace.yaml` `overrides` | `@hono/node-server`, `body-parser`, `follow-redirects`, `graphql-scalars`, `katex`, `parse5`, `sharp` and `undici` |
| `apps/web/package.json` | `@ag-ui/core` 1.0.5, the version of the UI's `@ag-ui/client` |
| Root `package.json` | `zod` 3, the UI's version. `@ag-ui/client` takes Zod as a peer, and without it the unit tests would get a second copy of the client, built on Zod 4 |

When updating these dependencies, recheck the overrides and run the build and tests
before removing any. The `undici`, `graphql-scalars` and `parse5` overrides cross an upstream
major-version range, so also test what relies on them: any enabled provider or integration,
and HTML and math in chat answers (`parse5`).

The UI still uses Zod 3, directly and through CopilotKit, which declares a Zod 3 range.
It is affected by [GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5)
and has no compatible patched 3.x release. Monitor upstream for a compatible
upgrade; forcing Zod 4 across that dependency tree can break the app. On shared
deployments, configure request-size limits at the reverse proxy according to the
files and requests the deployment needs. This reduces exposure to oversized
inputs but is not a substitute for upgrading the affected dependency.

`@hono/node-server` comes in through CopilotKit's MCP packages. The override takes it to
1.19.18, the last 1.x fix; [GHSA-rmxm-3fg6-px4f](https://github.com/advisories/GHSA-rmxm-3fg6-px4f)
is fixed only in 2.x, which those packages don't accept yet. It concerns `serveStatic`,
which this app doesn't use.

Those two advisories are listed under `auditConfig.ignoreGhsas` in `pnpm-workspace.yaml`,
so `pnpm audit --prod` passes while they are the only ones. The **JavaScript dependency
audit** workflow runs it weekly and on pull requests that change a `package.json` or the
lockfile, and fails on any advisory not listed there. When an upgrade fixes one, remove
it from the list in the same PR.

## Dependency updates

[Dependabot](../../.github/dependabot.yml) opens pull requests on Mondays: one with the minor
and patch updates of the pnpm workspace, one with those of the uv workspace, one for GitHub
Actions, one for the compose images, and a separate one for each major version. It waits
until a release is a week old. Security updates don't wait; an administrator switches those
on under Settings → Advanced Security.

It doesn't cover everything. Move these by hand:

- the base images and the uv version in the Dockerfiles, which are build arguments, and the
  uv and pnpm versions the workflows install;
- the copies of the Postgres and SeaweedFS digests outside `docker-compose.yml`: the
  Storage and UI preview workflows, and the Helm chart's `values.yaml`;
- the Debian release in the Postgres tag (`pg16-bookworm`). A newer one brings another C
  library, which can sort text differently, so an existing volume needs its text indexes
  rebuilt (`REINDEX DATABASE`) and `ALTER DATABASE … REFRESH COLLATION VERSION`;
- the `overrides` in `pnpm-workspace.yaml`;
- `rxjs`, in the root and `apps/web`: the exact version `@ag-ui/client` depends on. A second
  copy gives the UI's chat runner an `Observable` that CopilotKit's types refuse.

Actions run from a fixed commit, with the version in a comment (`uses: owner/action@<sha> # v4`),
because a tag can be moved to other code. Dependabot updates both. For a new action, use the
commit its release tag points to; a unit test refuses a tag.

## Troubleshooting

- Connection errors: check `GET /health` on the Python API (port 8000) and on the chat
  agent (port 9300), and the API key for chat.
- Dependency errors: select Node 26, stop dev/test servers, then run `pnpm install`.
- Test port in use: stop your existing server or override the E2E ports listed in
  [Testing](testing.md). The runner intentionally refuses to reuse an unknown server.
- S3 writes failing after multiple test buckets: SeaweedFS reserves volumes per
  bucket. Reuse the dedicated test bucket across test databases or configure more
  volume capacity; inspect the object-store logs for writable-volume errors.

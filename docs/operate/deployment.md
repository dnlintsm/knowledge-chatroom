# Deployment

## Demo stack

`docker compose --profile demo up --build` builds the Node 26 UI from the root
`Dockerfile` (target `app`), the Python API from `services/api/Dockerfile`, and
the Python chat agent from `services/agent/Dockerfile`. PostgreSQL and SeaweedFS
provide storage. `app` sends chat runs to `agent-py:9300` and everything else to `api`.

The UI (3000), object store (8333, for signed binary downloads), and PostgreSQL
(5432, for local development) are published on the host. Python services stay on the
compose network. The demo runs without login and reads model, memory, embeddings
and `MCP_SERVERS` settings from `.env`. Search models are cached in `api-models`.
For a shared deployment, change the storage credentials, stop publishing 5432,
and configure login as below.

Optional profiles start sample MCP servers next to the demo: `papers`
(`services/papers-mcp`, paper search) and `python-sample` (`services/lab-tools`, from `examples/python-agent`). Add
the profile and the matching `MCP_SERVERS` line from `docker-compose.yml` to `.env`, using
service names such as `http://papers:9200/mcp` rather than localhost.

The `python-agent` profile remains an alias for selecting the Python chat service.

## Production

On Kubernetes, the Helm chart in `infra/helm/knowledge-chatroom` sets up what this section
describes: see [Kubernetes](kubernetes.md).

Use Node 26 LTS for frontend build and runtime. Install pnpm 12.18.0 explicitly
(`npm install --global pnpm@12.18.0`), then run:

```bash
pnpm install --frozen-lockfile --filter @knowledge-chatroom/web... --filter @knowledge-chatroom/contracts
pnpm check:web
pnpm build
```

The standalone output (`apps/web/.next/standalone`, with `apps/web/server.js`
inside it) runs with `node apps/web/server.js`; include `.next/static` and `public`
as the Dockerfile does.

Deploy `api` (`services/api`) and `agent` (`services/agent`) separately with the locked Python dependencies.
Point the UI's `LOCAL_AGENT_URL` at `api` and `AGENT_URL` at `agent`. Point
`agent`'s `LOCAL_AGENT_URL` and MCP servers' `KNOWLEDGE_STORAGE_URL` at `api`.
`api` applies migrations, serves the API directly, and checks its own storage readiness.
PostgreSQL and S3 are required for skills, shared storage and persistent chat history.
`AGENT_URL` unset means `agent` at `http://127.0.0.1:9300`. (`AGENT_URL=local` posts the
chat to `LOCAL_AGENT_URL`, which only the e2e mock agent serves.)

Give `api` the settings for everything it serves (its
[README](../../services/api/README.md) lists each one): `DATABASE_URL`, the `S3_*`
settings and `MAX_UPLOAD_BYTES` for storage; `EMBEDDING_*`, `SEARCH_MIN_SIMILARITY` and a
writable `EMBEDDING_CACHE_DIR` for search; `HUB_ADMINS` and `SKILL_SCRIPTS` for skills;
`MEMORY`, `MEMORY_LEARN` and `MEMORY_IDLE_MINUTES` for memory; and `ANTHROPIC_API_KEY` (or
`ANTHROPIC_AUTH_TOKEN`), `ANTHROPIC_BASE_URL`, `MEMORY_MODEL`, `SUGGESTIONS_MODEL` and
`CLAUDE_MODEL` for the follow-up chips and memory's small model. `MCP_SERVERS` goes
to `api` only: it serves the chat's "+" menu from it and gives each chat run its servers
(`GET /plugins/run`), which `agent` then connects to. The menu's servers must be reachable
from both, and a variable named as `${VAR}` in a server's headers or `env` must be set on
`agent` too, since `agent` fills it in. `agent` also needs the chat
model's settings (`ANTHROPIC_*`, `CLAUDE_MODEL`); see its
[README](../../services/agent/README.md).

Set `WORKSPACE_CREATORS` on `api` to limit who may create workspaces.
Name people in these lists by login subject (`<issuer>|<subject>`) where you can. An
email matches only when the login provider marked it verified; a provider that verifies
emails but sends no `email_verified` claim needs `OIDC_ASSUME_EMAIL_VERIFIED=true` on the
UI, or its users have no email here at all (the UI logs a line at each such sign-in).
`PLATFORM_ADMINS` names the first [platform admins](../specs/workspaces.md#platform-admins), who can
inspect the [workspace inventory](../specs/workspaces.md#workspace-inventory) at `/platform` (also
from the workspace switcher and Settings) and recover an Owner when a workspace's Owners can
no longer sign in; nobody is one by default. They also read what people
[report from inside the app](reports.md), at `/platform/reports`, so name at least one before
inviting testers. They add others on that page, without a restart.
Taking someone out of the setting doesn't remove the role if they were also added there.

Expose the UI through HTTPS and keep both Python service ports private. For login,
set `AUTH_MODE=oidc`, OIDC settings, `APP_URL`, and the same `AUTH_SECRET` on the UI
and `api`. Give `agent` and outside MCP servers only `api`'s public key from
`GET /identity/public-key` as `KNOWLEDGE_PUBLIC_KEY`, never the signing secret.
For a single-user deployment set `AUTH_MODE=local` on every service.

No service guesses the mode from a missing setting. The UI's production build and `api`
refuse to start with neither `AUTH_MODE` nor `AUTH_SECRET`. `agent` and the MCP servers
refuse to start with neither `AUTH_MODE` nor `KNOWLEDGE_PUBLIC_KEY`; with `AUTH_MODE=oidc`
and no key they start, but refuse the chatroom's tokens, so every call from it, until the key
is set. A mismatch is refused
too: `api` without login answers 401 to a request the UI signed for a user, instead of
treating it as the built-in owner, and so do `agent` and the MCP servers. After deploying
with login, check that `api` answers a request without an identity with 401.

The first person to sign in owns the default workspace. Signing in joins nobody else to a
workspace: everyone after that sees a page saying they aren't in one yet (and can create
their own, unless `WORKSPACE_CREATORS` limits who may) until an Owner or Admin adds them by
their email. Owners and Admins see an **Admin** button next to Share, the one place to manage
a workspace: its members and when they were last active, workspace roles, groups and their
members, pipelines, what changed and who changed it, and its name. A removed role applies on the user's next request, and they stay signed in.

A sign-in lasts a week. `api` keeps it in the database, so it can end sooner: people sign out
in Settings, in one browser or everywhere, and an Owner signs a member out everywhere in
**Admin**, for a lost laptop or someone who left. Disable a leaver at the login provider
first, or they can sign in again.

Using the app doesn't extend the week, and there is no shorter limit for an idle browser.
Signing out ends the sign-in here, not at the login provider, so signing in again may ask for
no password. To end everyone's sign-in at once, change `AUTH_SECRET` on the UI and `api`
together, then give `agent` and the MCP servers the new `KNOWLEDGE_PUBLIC_KEY`.

## After deploying: settings that must agree

Each process reads its own environment, so these are easy to set on one and miss on
another. Check them after every deployment that changes configuration.

| Setting | Must be the same on | If it isn't |
| --- | --- | --- |
| `AUTH_MODE` | the UI, `api`, `agent`, every MCP server | A service without login refuses the requests the UI signs (401), or the other way round |
| `AUTH_SECRET` | the UI and `api`, and nowhere else | `api` refuses every request as not signed in |
| `KNOWLEDGE_PUBLIC_KEY` | `agent`, and every MCP server that gets the chatroom's tokens: `api`'s key from `GET /identity/public-key` | `agent` refuses every run, and a server every call with a chatroom token in it. A call with only an access token (`MCP_CALLER_TOKENS`) doesn't need the key. It changes whenever `AUTH_SECRET` does |
| `OIDC_ISSUER` | the UI and every MCP server with `MCP_CALLER_TOKENS=oidc` or `either` | The server refuses every access token, or takes one person for two users |
| `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` | the UI and `api`, when a server in `MCP_SERVERS` has [`tokenExchange`](../integrate/mcp-servers.md#tokens-the-chatroom-gets-from-keycloak) | `api` refuses to start without them. With another client's, the provider refuses the refresh tokens and every run gets `REAUTH_REQUIRED` or `TOKEN_SERVICE_UNAVAILABLE` |
| `REFRESH_TOKEN_KEYS` | every `api` instance | An instance without the key a sign-in was encrypted with answers `REAUTH_REQUIRED` |
| `${VAR}` named in `MCP_SERVERS` | `api` (for the "+" menu's buttons) and `agent` (for chat runs) | A server refuses the calls from the side that lacks it |
| `SKILL_SCRIPTS` | `api` and `agent` | Skill pages say scripts run when they don't, or the reverse |
| `CLAUDE_MODEL`, `ANTHROPIC_*` | `api` and `agent`, unless you mean them to differ | Follow-up chips and memory use another model or key than the chat |
| `STORAGE_TOKEN_SECONDS` | the UI and `api` | Tokens for outside tools expire sooner or later than intended |
| `ASSISTANT_NAME` | the UI and `agent` | The UI shows one name while the assistant introduces itself with another |

Addresses point one way: the UI's `LOCAL_AGENT_URL` and `agent`'s `LOCAL_AGENT_URL` at
`api`, the UI's `AGENT_URL` at `agent`, each MCP server's `KNOWLEDGE_STORAGE_URL` at
`api`. `DATABASE_URL` and the `S3_*` settings belong to `api` only.

Then check, with login on:

1. `GET /health` on `api` answers 200, with `rowSecurity: "on"` if you rely on Postgres
   enforcing access.
2. A request to `api` with no identity (`GET /files`) answers 401.
3. Signing in through the UI lists your files, and a chat message gets a reply.

## Tell people how to start

Send new people the app's address together with the troubleshooting page's. That page opens
without signing in, so they can read it when signing in is what fails. A message to copy, with
your own address in place of `https://chatroom.example.com`:

> You can now use Knowledge Chatroom at https://chatroom.example.com. Sign in with your work
> account.
>
> New to it? Start with https://chatroom.example.com/help/first-10-minutes
>
> Can't sign in, or something isn't working? See
> https://chatroom.example.com/help/troubleshooting

> 你現在可以使用 Knowledge Chatroom：https://chatroom.example.com 。請用公司帳號登入。
>
> 第一次使用？請從這裡開始：https://chatroom.example.com/help/first-10-minutes?lang=zh-TW
>
> 無法登入或遇到問題？請見：https://chatroom.example.com/help/troubleshooting?lang=zh-TW

Signing in puts nobody in a workspace, so also add them to one (Admin, People).
[The help pages](../develop/help.md) describes the manual.

## HTTPS

The app has no built-in TLS: the UI (3000) and the object store (8333) speak plain
HTTP. Put a reverse proxy such as Caddy or nginx in front with your certificate:

```
knowledge.example.com:443 {
	tls /certs/fullchain.pem /certs/privkey.pem
	reverse_proxy app:3000
}

# Signed downloads: its own port, not a path, because the link signs host and path.
knowledge.example.com:8443 {
	tls /certs/fullchain.pem /certs/privkey.pem
	reverse_proxy s3:8333
}
```

Then set `APP_URL=https://knowledge.example.com` on the UI (session cookies become
Secure, and the OIDC redirect URI is `$APP_URL/api/auth/callback`). Set it without login
too when the proxy changes the `Host` header: the app refuses changes that don't come from
its own address. For binary files, pick one:

- **Keep the store private (simpler)**: leave `S3_PUBLIC_URL` unset on `api` and drop
  the second block. Images, PDFs and other binary files then stream through the app after
  the same access check. Each file passes through `api` in one piece (uploads are
  capped by `MAX_UPLOAD_BYTES`, 50 MB by default) and there are no range requests, so
  long videos can't seek.
- **Signed links to the store**: keep the second block and set
  `S3_PUBLIC_URL=https://knowledge.example.com:8443` on `api`. Left at
  `http://localhost:8333`, previews break on an https page as mixed content.
  The store's origin has none of the sandboxing the app puts on files it serves, so `api`
  signs a link to open in place only for pictures (not SVG), PDF, audio and video; any other
  binary file is a download, and text, HTML and SVG are served by the app. A store on its
  own site (another registrable domain) is safer still than another port of the app's host:
  a page there can't send the app's cookies.

`LOCAL_AGENT_URL` (and `AGENT_URL`, if set) stay on the private network and
`AUTH_ALLOW_HTTP` stays unset. Stop publishing 3000 and 8333 directly. With nginx,
add `proxy_buffering off;` for the UI so the `/api/files?watch` event stream isn't
held back; Caddy streams it as is. Set a request-size limit at the proxy that fits
your largest upload (`client_max_body_size` in nginx, `request_body { max_size }` in
Caddy); see [Dependency security](../develop/setup.md#dependency-security) for why.

## Storage and upgrades

Persist PostgreSQL and the S3 bucket together; files and their versions reference
content hashes in the bucket. Set database/object-store credentials for `api`.
Replace compose's local credentials before using shared infrastructure. Set
`S3_PUBLIC_URL` to the address reachable by browsers when using signed binary
downloads; signed links expire after five minutes. Without it, binary files are served
through the app like text (see [HTTPS](#https)). `MAX_UPLOAD_BYTES` (default 52428800,
50 MB) caps one file. An experiment upload (`POST /experiments/upload`) is held in memory
until it is written, so its files together may be at most four times that, and 2,000 in
number. Other request bodies have fixed limits: 64 KiB for JSON, 32 MiB for a chat run.

Migrations (`services/api/migrations`) apply when the Python API server starts
(`MIGRATIONS=off` makes it wait for another process to apply them: run
`uv run --locked python -m api.migrate` in `services/api` with `DATABASE_URL` as a
deploy step, or `python -m api.migrate` in the `api` image). Back up database metadata and blob contents
before a migration or service upgrade. The database account needs migration
privileges, or the migrations run as a deploy step with another account (see
[Separate schema and data accounts](#separate-schema-and-data-accounts)). `004_row_security.sql` establishes the restricted `knowledge_user`
role when permitted; `005_experiments.sql` extends those policies to experiments.
When the database account can't create or use that role, access is checked by the app
only, and `/health` says `rowSecurity: "off"`. Set `ROW_SECURITY=required` to make that
a failed health check instead of a log line.
If startup reports RLS is off, an administrator must create/grant that role as
documented in [Architecture](../architecture/overview.md) and restart. Verify its enabled state
for deployments that depend on database-enforced access.

### Separate schema and data accounts

Some database admins keep the account that changes the schema (DDL) apart from the one
the application runs as (DML), and create every role and grant themselves. The API server
supports this: it never changes the schema or grants anything from an account that may not.

What the admins provide, with example names:

| Role | Kind | Used for |
| --- | --- | --- |
| `app_owner` | NOLOGIN group | Owns the database's schema, tables, functions and sequences. |
| `app_migrator` | LOGIN, member of `app_owner` | `python -m api.migrate`. Its sessions must act as `app_owner` (`ALTER ROLE app_migrator SET role = app_owner`, or `options=-c role=app_owner` in its connection string), so what the migrations create belongs to the group. |
| `app_rw` | NOLOGIN group | `SELECT, INSERT, UPDATE, DELETE` on tables and `USAGE, SELECT` on sequences, through `ALTER DEFAULT PRIVILEGES FOR ROLE app_owner`, plus `USAGE` on the schema. Also the role each signed-in user's queries switch to, so row-level security applies. |
| `app_login` | LOGIN, member of `app_rw` | The API server (`DATABASE_URL`). No `BYPASSRLS` needed, and no default role (`ALTER ROLE ... SET role`): its own work relies on being itself. |

The admins also install the `ltree`, `pg_trgm` and `vector` extensions, and must not leave
`CREATE` on the schema to `PUBLIC` (Postgres 14 and older grant it by default).

Then:

- **Migrate step** (before each new server version starts): run `python -m api.migrate` with
  `MIGRATION_DATABASE_URL` set to the migrator's connection string,
  `ROW_SECURITY_ROLE=app_rw`, and the same `EMBEDDING_*` settings as the server. It applies
  the migrations and sets up the column for search by meaning; with a local model it loads
  the model once to measure its vectors, so give it `EMBEDDING_CACHE_DIR` too.
- **Server**: `DATABASE_URL` with the app login and `ROW_SECURITY_ROLE=app_rw`. Don't give it
  `MIGRATION_DATABASE_URL`. It sees that its account may not change the schema and waits
  (storage routes answer 503) until the migrate step is done, then checks that `app_rw` has
  every privilege it needs. If one is missing, it refuses storage and logs which; it looks
  again every few seconds, so a grant from the admins takes effect without a restart.
  A different `EMBEDDING_MODEL` (or size) than the migrate step's keeps search on words, with
  a log line, until the migrate step runs with it.

Check `GET /health` answers `{"status": "ok", "rowSecurity": "on"}`.

With the default `knowledge_user` instead of an admins' role, the migrate step grants it its
privileges; the admins only create it and grant it to the app login
(`CREATE ROLE knowledge_user NOLOGIN; GRANT knowledge_user TO app_login;`).

**Upgrading from earlier releases (`api_py` / `agent_py` rename):** the Python service
directories and importable packages are now `services/api` (`api`) and `services/agent`
(`agent`), and the Python runtime requirement is Python 3.14. Update any deploy step or
container command override that invoked `python -m api_py.migrate`, `python -m api_py.app`,
or `python -m agent_py.app` to `python -m api.migrate`, `python -m api.app`, and
`python -m agent.app` (and update build paths from `services/api-py` / `services/agent-py`
to `services/api` / `services/agent`). Existing `API_PY_*` / `AGENT_PY_*` environment
variables, `/var/lib/agent-py`, and the compose `agent-py` service name are unchanged.

Image digests in compose and CI are intentionally pinned. Update a tag and its
verified multi-platform digest together, rerun the storage tests and storage/
login E2E, and review the migration/runtime impact in a separate PR.

`/health` confirms the HTTP server is alive; it does not prove storage migrations
or bucket access have finished. Verify authenticated storage operations after
startup. CI's live provider smoke test is opt-in; required mock tests establish
application behavior without promising provider availability.

The chat agent keeps a copy of each user's readable files in their run folder
(`agent`'s `AGENT_PY_WORKDIR`; default a temp folder) for Claude's Read/Glob/Grep: give that folder disk for up to `AGENT_WORKDIR_MAX_MB`
(default 500) per active user and workspace, or set `AGENT_WORKDIR=off` on it. A folder
nobody has used for `AGENT_WORKDIR_IDLE_HOURS` (default 24) is removed as other runs start. `agent` fetches
the copy through `api`; binary files `api` serves as store links (`S3_PUBLIC_URL`) come from
that link, so make it reachable from `agent` too, or they are left out. See
[Working folder](../architecture/overview.md#working-folder).

### Repair older saved chat messages

Some older chats include a copy of the model's workspace note in a saved user
message. The repair command uses the original run events to identify recoverable
copies. It updates the saved runs and the transcript used by history, search and
recall. Chats with no matching event evidence keep their existing message text.
This includes some results normalized by the agent SDK and notes from runs whose
events were never saved. The repair also keeps any leading space previously
added to prevent a slash command from running, since that space could have been
part of the user's input. It removes the separate workspace context field from
recognized legacy run starts. If you need to investigate text left in an older
message after repair, the database backup retains the original run events.

Use the API service's `DATABASE_URL` with the database owner or a role that can
read and update all chat rows. With [separate schema and data accounts](#separate-schema-and-data-accounts),
use the migrator's connection string: the app login is subject to row-level security,
which the command refuses. From `services/api`, count the proposed changes
with `uv run --locked python -m api.repair_chat_history`. In the API container,
run `python -m api.repair_chat_history`.

Before applying the repair, back up the database, upgrade the chat agent and
web app, pause chat traffic and let in-flight turns finish. Then add `--apply`
to the command. Reload any tabs that had a chat open before the upgrade
before sending another message so the next turn uses the repaired history. If you
are also upgrading to a version that stores message changes separately from run
events, apply the repair before the upgraded app accepts new turns. The command
warns when its scan includes runs with separately stored snapshots, since it can
repair only the copies stored inline.

Each chat is repaired in one transaction. An interrupted run can be rerun. To
schedule smaller batches, use `--limit 100` and pass the last scanned chat ID to
the next invocation as `--after CHAT_ID`. The command reports counts and, for a
limited batch, the last scanned ID. It keeps chat names and timestamps intact.

### What the chat agent keeps across restarts

Claude remembers a chat because each run resumes the chat's Claude Code session. Two
things on `agent`'s disk make that work, and both must outlive the process:

| Path | What it holds |
| --- | --- |
| `AGENT_PY_WORKDIR` (`/var/lib/agent-py` in the image) | Each chat's link to its session and its memory review state, under `.sessions/`, beside the run folders |
| Claude Code's home, `~/.claude` (`/home/agent/.claude` in the image) | The sessions' transcripts: every turn of every chat |

Mount a volume on each (the compose demo does). Set `AGENT_PY_WORKDIR` to a fixed folder:
its default is a new temp folder at every start, which keeps nothing. Without them a chat
still works after a restart, but Claude starts it afresh, knowing none of its earlier
turns, while the UI still shows them (`api` keeps the chat's history for display).
The transcripts hold what users and Claude said, including file contents Claude read:
protect that volume as you protect the database. Claude Code sweeps old transcripts
itself (its `cleanupPeriodDays` setting); a chat whose transcript is gone starts afresh too.

Run one `agent`, or give every replica the same two volumes and route a chat to one of
them at a time: a run only waits for another run of the same user when both are in the
same process.

### Skill scripts

Skill scripts are off unless the chat agent has `SKILL_SCRIPTS=on`: `agent` runs them
(`agent/scripts.py`), and `api` needs the same setting so the skill pages say they
run. A script can do only what [Skill scripts](../architecture/overview.md#skill-scripts) lists, and
a command fails when its sandbox can't start; it never runs without one.

`agent` needs:

- **bubblewrap and socat.** The `agent` image has them; on a host, install both packages.
- **The interpreters the skills use.** The image has Python, which the built-in `analysis`
  skill needs, and the usual shell tools. Build your own image on it for others.
- **In a container, permission to create namespaces.** Container runtimes refuse it by
  default. `docker-compose.scripts.yml` turns scripts on for the demo with the options it takes:

  ```bash
  docker compose -f docker-compose.yml -f docker-compose.scripts.yml --profile demo up --build
  ```

  With `docker run`, they are `--security-opt seccomp=unconfined --security-opt
  apparmor=unconfined --security-opt systempaths=unconfined`, and keep `--cap-drop ALL
  --security-opt no-new-privileges` beside them. They open more of the host's kernel to the
  agent's container, so give them to that container only. For Kubernetes, see
  [Skill scripts there](kubernetes.md#skill-scripts).
- **On Ubuntu 23.10 and later, two settings on the host.** Allow user namespaces, and on
  releases that load a profile for bubblewrap (26.04 does), turn that profile off. It applies
  to the container's bubblewrap too, even with `apparmor=unconfined`, and takes away what the
  sandbox needs to start; commands then fail with "nested userns is capability-restricted".

  ```bash
  sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0
  sudo ln -s /etc/apparmor.d/bwrap-userns-restrict /etc/apparmor.d/disable/
  sudo apparmor_parser -R /etc/apparmor.d/bwrap-userns-restrict
  ```

  Put the `sysctl` in `/etc/sysctl.d/` to keep it after a restart. Both open something for
  every program on that host, so use a host (or a node pool) of the agent's own when others
  run untrusted programs there.
- **A memory and CPU limit on the container.** The sandbox has none, so a script can use
  whatever the agent can. The compose file sets 4 GB and 2 CPUs (`AGENT_MEMORY_LIMIT`,
  `AGENT_CPU_LIMIT`) for the agent and its scripts together. A script can also fill the
  disk under `AGENT_PY_WORKDIR` and `/tmp`: put a size on those volumes.

Scripts read their run folder and the system's programs, nothing else. Name an interpreter
or data folder outside `/usr` (such as `/opt/node`) in `SKILL_SCRIPTS_ALLOW_READ`. Paths in
`SKILL_SCRIPTS_DENY_READ` stay closed inside what is open.

# knowledge-chatroom

A workspace where people and Claude organize technical knowledge and experiments together.

Files, notes and reports are on the left, the open one is in the middle, and Claude is on the
right, reading what you have open. Shared knowledge lives in a tree, experiments branch off it,
and what Claude or an experiment wants to change there waits for someone to accept it.

![The workspace: files on the left, an open note with the cited row highlighted, and Claude's answer with its sources on the right](docs/assets/workspace.png)

## Features

**Knowledge**

- **A knowledge tree** with files at every level. By default its levels are tech, module, loop
  and process.
- **Reviewed changes.** Claude's edits to a node, and results proposed from an experiment,
  arrive as diffs that an editor accepts or rejects.
- **Search** by words, path or meaning. Search by meaning uses pgvector with a local embedding
  model, or any OpenAI-compatible embeddings API.

**Experiments**

- **Experiments and Runs.** An Experiment is a question, with a hypothesis and planned
  parameters. Each Run is one execution of it, and keeps its parameters, results, and the
  inputs and files as they were.
- **Compare** Runs side by side, **rerun** one with the inputs it recorded, and **discuss** the
  results beside them.
- **Pipelines**: revocable keys for programs that record Runs on their own.

**Working with Claude**

- **Answers in context.** Claude sees the open file and the lines you select, can read, write
  and edit the files you can access, and cites files you can click.
- **Questions and steps.** Claude can ask you before it goes on, in a card with choices. Its
  thinking and tool steps fold into one line you can open.
- **Chats that stay.** Your chats are saved on the server. With login on, you can share a
  read-only copy with people and groups in the workspace.
- **Memory (experimental).** With `MEMORY=on`, Claude keeps short notes about you across chats.
  Only you see them, and you can undo, edit or turn them off. A workspace, node or group can
  have shared notes too.

**Skills, tools and models**

- **Plugins** bundle skills and the MCP servers they use. Set each to Auto, Manual or Off, run a
  skill with `/name`, write your own in the studio, and share them on the hub or as `.zip` files.
- **Your own tools**, connected as MCP servers. [Paper search](services/papers-mcp/README.md)
  (OpenAlex and arXiv) and [a Python agent's tools](examples/python-agent/README.md) are included
  as examples.
- **Other models**, through an Anthropic-compatible gateway such as LiteLLM or OpenRouter, local
  models included.

**Running it for a team**

- **Workspaces** with Owners, Admins and Members, groups, view and edit access for each part of
  the tree, and restricted nodes. Sign-in works with any OpenID Connect provider.
- **Admin pages** for people, groups and activity, plus announcements and problem reports sent
  from inside the app.
- **English, Traditional Chinese and Japanese** interface.

## Screenshots

**Compare experiments:** parameters and results side by side, next to the knowledge tree.

![An experiment under its process in the knowledge tree, with its results, runs, discussion and a comparison table](docs/assets/experiments.png)

**Review changes:** read each proposed edit before it reaches a knowledge node.

![Proposed changes showing file diffs with Withdraw, Reject and Accept buttons](docs/assets/review-changes.png)

**Plugins:** choose what Claude can use, for yourself, one chat or everyone.

![The Plugins view with the papers plugin open: its modes, its skill and its MCP server](docs/assets/plugins.png)

The screenshots show the real app with sample data and a mock agent.
[How to refresh them](docs/assets/README.md).

## Quick start

### Run the demo with Docker

The whole stack (UI, API, chat agent, PostgreSQL and an S3-compatible store) in one command:

```bash
cp .env.example .env           # then set ANTHROPIC_API_KEY for chat
docker compose --profile demo up --build
```

Open <http://localhost:3000>. Sample files are added on first visit and kept
in the `postgres-data`/`s3-data` volumes; `docker compose --profile demo down -v`
starts over. There is no login: one built-in user owns everything. Before other people use
it, read [Deployment](docs/operate/deployment.md).

Two optional profiles add sample MCP servers: `--profile papers` (paper search) and
`--profile python-sample` (the Python agent's tools). Each also needs the `MCP_SERVERS`
line from the comment above its service in `docker-compose.yml`, copied into `.env`.

### Run from source

You need **Node 26 LTS** (`.nvmrc`) and [uv](https://docs.astral.sh/uv/), which installs the
Python version in `.python-version`.

```bash
npm install --global pnpm@12.18.0
cp .env.example .env           # then set ANTHROPIC_API_KEY for chat
pnpm install --filter @knowledge-chatroom/web... --filter @knowledge-chatroom/contracts
uv sync --all-packages --locked
pnpm dev                       # UI :3000, API :8000, chat agent :9300
```

Open <http://localhost:3000>. This much gives you files kept in your browser, and chat. The
rest depends on what you turn on:

| Turn on | To get |
| --- | --- |
| Storage: `docker compose up -d` and the storage values in `.env` | Files on the server, the knowledge tree, experiments, search by meaning, skills and saved chats |
| Login: `AUTH_MODE=oidc`, with storage | Several people, with sharing and access for each |
| Memory: `MEMORY=on`, with storage | Claude's notes across chats |

[Development setup](docs/develop/setup.md) has the values for each.

### Upgrading

After pulling a new version, compare your `.env` with `.env.example`, then follow the
"Upgrading" steps for each version in the [CHANGELOG](CHANGELOG.md):

```bash
pnpm env:check              # removed, renamed and new settings; prints no values
pnpm env:upgrade            # applies it, after backing up .env
```

## Documentation

[docs/README.md](docs/README.md) lists every page. The ones to start with:

| If you want to | Read |
| --- | --- |
| Run it for other people | [Deployment](docs/operate/deployment.md), [Kubernetes](docs/operate/kubernetes.md) and [Settings](docs/operate/settings.md) |
| Change the code | [Development setup](docs/develop/setup.md), [Testing](docs/develop/testing.md) and [Architecture](docs/architecture/overview.md) |
| Connect your own tools or agent | [MCP servers](docs/integrate/mcp-servers.md) and [Remote agent backend](docs/integrate/remote-agent.md) |
| Know the rules behind a feature | [The specs](docs/README.md#specs), such as [Workspaces](docs/specs/workspaces.md) |

To contribute, read [CONTRIBUTING.md](CONTRIBUTING.md): the checks to run, what a pull
request needs, and a map of the repository. [SECURITY.md](SECURITY.md) says how to report a
vulnerability and what each role and process is trusted with. Coding agents start from
[AGENTS.md](AGENTS.md).

## How it is built

A Next.js UI (`apps/web`) is the only public process. Behind it, a Python API (`services/api`)
keeps files, access, skills and memory in PostgreSQL and an S3-compatible store, and a Python
chat agent (`services/agent`) runs the Claude Agent SDK. The chat uses
[CopilotKit](https://docs.copilotkit.ai) over [AG-UI](https://docs.ag-ui.com), so it can also
talk to [an agent of your own](docs/integrate/remote-agent.md).
[Architecture](docs/architecture/overview.md) has the diagram, and
[CONTRIBUTING.md](CONTRIBUTING.md#project-map) the map of the repository.

## Origin and license

MIT — see [LICENSE](LICENSE). Based on CopilotKit's
[claude-sdk-typescript starter](https://github.com/CopilotKit/CopilotKit/tree/main/examples/integrations/claude-sdk-typescript).

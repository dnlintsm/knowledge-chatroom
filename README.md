# knowledge-chatroom

An AI-assisted workspace for organizing technical knowledge and experiment reports.

Browse a run, read its report, and work with Claude using the files and selected text
as context. Keep notes in a knowledge tree, compare experiments, and review proposed
changes before bringing them into shared knowledge. The goal is to make technical
work easier to find, understand, and reuse.

## Features

- **Experiments** — list and compare experiments in the Experiments view (open it from the place switcher above the file tree), all of them or
  a node's, then open one with its files, report, parameters, results, and chat together.
- **Work with Claude in context** — discuss the open file or selected lines; follow
  file citations back to the editor and let Claude read, write and edit the files you
  can access. Suggestion chips under the chat offer next steps based on what is open
  and what Claude just did. Each answer's thinking and tool steps fold into one
  "Worked for 14s · 5 steps" line, which opens to show every step.
- **Search papers** — pick **Plugins → Search papers** in the chat's "+" menu to search OpenAlex
  and arXiv, then save a paper to the workspace or ask about it from its card
  ([paper search server](services/papers-mcp/README.md)).
- **Bring your own tools and models** — connect the agent to outside MCP servers,
  for example the Python tools of an existing agent
  ([example](examples/python-agent/README.md)), and run any model behind an
  Anthropic-compatible gateway such as LiteLLM or OpenRouter, local models included.
- **Reuse skills** — choose Auto, Manual, or Off for each skill (for everyone, for
  yourself, or one chat), invoke it with `/name`, and see which skills a conversation used.
  Share them through the skill hub, which checks each version and shows what an update
  changes, or as `.zip` files that work in Claude Code too.
- **Personalized memory (experimental)** — with `MEMORY=on`, Claude keeps short notes
  about you across chats (who you are, how you like to work, your ongoing projects) that
  only you see. Every change shows under the reply with Undo, notes keep their versions,
  and incognito chats leave memory alone. Claude also learns from chats once they go
  quiet; with "Ask first", each change waits for your review.
  - **Shared memory**: notes for the whole workspace, a knowledge node or a group, which
    Claude reads but only proposes changes to. Teams can publish and install them as
    memory packs on the hub.
  - **Import and recall**: paste in your memory from ChatGPT or Claude. Claude can look
    back through your earlier chats and, with an embedding model, find notes by meaning.
- **Run common actions** — generate a run's rules (through the same controls used by
  Claude) or open similar processes from the Actions block.
- **Compare experiments** — fork a knowledge node, record hypotheses, parameters,
  and results, and compare experiments side by side.
- **Review proposed changes** — inspect diffs for Claude's edits to knowledge nodes
  and changes promoted from experiments, then accept or reject them.
- **Find related knowledge** — search by words, paths, or similar meaning using a
  local embedding model (or an OpenAI-compatible embeddings API such as LiteLLM or
  OpenRouter) when pgvector is available.
- **Choose storage and sharing** — start with browser-local files, or use versioned
  PostgreSQL/S3 storage with optional OIDC login and viewer/editor/owner access.
  Workspace owners manage people, roles and groups in the Admin panel.
- **Keep your chats** — each user's chat history is saved on the server, so chats can be
  reopened, renamed or archived after a reload or restart. With login on, share a read-only
  copy of one with people and groups in the workspace.

## Screenshots

**Focus on a run:** files on the left, the report in the middle, and Claude on the right.

![Focused run with a file tree, experiment report, Claude chat, and run actions](docs/assets/workspace.png)

**Compare experiments:** keep hypotheses, parameters, and results alongside the knowledge tree.

![Knowledge tree and experiment details with a side-by-side results comparison](docs/assets/experiments.png)

**Review changes:** inspect proposed edits before accepting them into a knowledge node.

![Proposed changes showing file diffs with Accept, Reject, and Withdraw controls](docs/assets/review-changes.png)

These are real UI captures with sample data and a mock agent. Capture sources and
refresh instructions are in [the screenshot guide](docs/assets/README.md).

## Quick start

### Run the demo with Docker

The whole stack (UI, agent, PostgreSQL and an S3-compatible store) in one command:

```bash
cp .env.example .env           # then set ANTHROPIC_API_KEY for chat
docker compose --profile demo up --build
```

Open <http://localhost:3000>. Sample notes and runs are added on first visit and kept
in the `postgres-data`/`s3-data` volumes; `docker compose --profile demo down -v`
starts over. There is no login: one built-in user owns everything.

Two optional profiles add sample MCP servers: `--profile papers` (paper search) and
`--profile python-sample` (the Python agent's tools). Each also needs the `MCP_SERVERS`
line from the comment above its service in `docker-compose.yml`, copied into `.env`.
The demo uses the Python chat agent (`services/agent`) by default.

### Run from source

Use **Node 26 LTS** (`.nvmrc`) and the pinned pnpm version. Node 26 does not bundle
Corepack. Add an Anthropic API key to `.env` for real chat.

```bash
npm install --global pnpm@12.18.0
cp .env.example .env
pnpm install --filter @knowledge-chatroom/web... --filter @knowledge-chatroom/contracts
uv sync --all-packages --locked
pnpm dev                       # UI :3000, Python API :8000, Python chat agent :9300
```

`pnpm dev` (also `pnpm dev:python`) needs [uv](https://docs.astral.sh/uv/).
It starts `api` and `agent`. Storage, skills and persistent chat history need
PostgreSQL and S3 below.

Open <http://localhost:3000>. Without server storage, files stay in your browser. Runs,
the knowledge tree, sharing and memory need it: `docker compose up -d` starts
PostgreSQL and the object store, and [Development](docs/development.md) covers the
`.env` values for storage and the optional login.

### Upgrading

After pulling a new version, compare your `.env` with `.env.example`, then follow the
"Upgrading" steps for each version in the [CHANGELOG](CHANGELOG.md):

```bash
pnpm env:check              # removed, renamed and new settings; prints no values
pnpm env:upgrade            # applies it, after backing up .env
```

## Documentation

Start with the guide that matches what you want to do:

| Guide | What it covers |
| --- | --- |
| [Development](docs/development.md) | Local setup, environment variables, models, outside MCP servers, storage, and login |
| [Architecture](docs/architecture.md) | Runs, skills, actions/rules, file APIs, experiments, search, and access |
| [Testing](docs/testing.md) | Fast checks, disposable integration services, E2E modes, and CI |
| [Deployment](docs/deployment.md) | Production build, private agent routing, authentication, HTTPS, and storage |
| [Kubernetes](docs/kubernetes.md) | The Helm chart: images, secrets, migrations Job, Ingress, and the agent's volumes |
| [Settings](docs/settings.md) | Every environment variable each process reads, with its default |
| [Remote agent backend](docs/remote-agent.md) | Using an agent from a separate backend (`AGENT_URL`): what it receives and must do |
| [CI merge gates](docs/ci.md) | The checks required before a PR merges, and preview limits |
| [UI design system](docs/design/SYSTEM.md) | Theme tokens, shared `components/ui/` primitives, layout/dialog conventions, and UI state checklist |
| [Help pages](docs/help.md) | The user manual inside the app at `/help`: who can open it, its languages, and how to write a page |
| [Reports](docs/reports.md) | "Report a problem" inside the app: what is sent, who reads it, and how long it is kept |
| [Workspaces (design)](docs/workspaces.md) | The design behind workspaces, shipped in 0.3.0: membership roles, the operation matrix, and isolation |

Two examples show how to bring outside tools in as MCP servers:
[Python agent](examples/python-agent/README.md) (an existing agent's tools and prompt) and
[paper search](services/papers-mcp/README.md) (OpenAlex and arXiv, with the chat's "+" menu).

To contribute, read [CONTRIBUTING.md](CONTRIBUTING.md): the checks to run, what a pull
request needs, and a map of the repository. [SECURITY.md](SECURITY.md) says how to report a
vulnerability and what each role and process is trusted with. Coding agents start from
[AGENTS.md](AGENTS.md).

<details>
<summary><strong>How pull request previews work</strong></summary>

UI preview CI builds the app and runs deterministic browser, server-storage, and
login tests. Screenshots and a walkthrough GIF appear in a sticky PR comment;
videos, traces, and reports are attached as artifacts. Required coverage uses a
mock agent; live provider smoke tests are opt-in.

Temporary preview images on the `ui-previews` branch are removed when a PR closes.
The README screenshots in `docs/assets/` remain part of the repository.

</details>

## Origin and license

MIT — see [LICENSE](LICENSE). Based on CopilotKit's
[claude-sdk-typescript starter](https://github.com/CopilotKit/CopilotKit/tree/main/examples/integrations/claude-sdk-typescript).

<details>
<summary><strong>Upstream documentation</strong></summary>

- [Claude Agent SDK](https://docs.claude.com/en/api/agent-sdk/overview)
- [CopilotKit](https://docs.copilotkit.ai)
- [AG-UI](https://docs.ag-ui.com)
- [Next.js](https://nextjs.org/docs)

</details>

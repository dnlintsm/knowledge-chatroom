# Architecture

The browser renders a Next.js workspace. CopilotKit's runtime route connects to an AG-UI
chat agent: by default the Python chat agent (`services/agent`, port 9300), which runs
the Claude Agent SDK. With `AGENT_URL` set, the chat goes to a remote backend's
`/agent/report` instead ([Remote agent backend](../integrate/remote-agent.md)), and each run carries the
user and their place in `forwardedProps.knowledge_chatroom`.
The Python API server (`services/api`, at `LOCAL_AGENT_URL`) serves storage, skills,
memory, chat history and every route but the chat itself, and applies the database
migrations. The chat agent holds no database or object-store connection: its per-user
file, node and experiment tools call api-py's HTTP API as the signed-in user.
`apps/web/src/lib/agent-proxy.ts` forwards storage requests and attaches a signed identity
when login is enabled. Browser state and authenticated storage access meet in
`apps/web/src/components/workspace/store.tsx`; pane commands live in `workbench.tsx`.

```mermaid
flowchart LR
  Browser --> Next[Next.js UI and API proxy]
  Next --> Api[Python API server]
  Next --> Agent[Python chat agent]
  Next -.->|AGENT_URL| Remote[Remote chat backend]
  Agent --> Claude[Claude Agent SDK]
  Agent --> MCP[Outside MCP servers]
  Agent -->|storage, skills, memory| Api
  Api --> PG[(PostgreSQL metadata and versions)]
  Api --> S3[(S3 content bytes)]
  PG --> Events[LISTEN / NOTIFY]
  Events --> Browser
```

The UI (`apps/web`) and `packages/contracts` form one pnpm workspace with one lockfile;
`pnpm install` at the root installs both. The Python services and `packages/knowledge`
form one uv workspace (`uv.lock`). The starter's charts remain
under `apps/web/src/hooks`; they are separate from
the knowledge workspace's persistence responsibilities.

## The pages

| Page | What it covers |
| --- | --- |
| [Skills and plugins](skills-and-plugins.md) | Skills and their modes, scripts, the working folder, the hub, and plugins with their MCP servers |
| [Experiments and Runs](runs.md) | An Experiment and its Runs: in the app, by Claude, and as stored; the Actions block |
| [Chat](chat.md) | The workbench contract, suggestions, steps, question cards, tool chips, file references, and chat history |
| [Memory](memory.md) | Notes about each user, shared memory, packs, and learning from chats |
| [File storage](storage.md) | Files, nodes, proposals, search, access, login, and the file contracts |

## Boundaries when changing code

Preserve `useWorkspace()` and `useWorkbench()` consumers while extracting internal
logic. Place identifiers distinguish root, node and experiment (`x:<id>`); never
key a pending save only by file path. Navigation must flush the place being left,
and late network responses must not overwrite another place's files. Local edits
and in-flight writes take priority over incoming SSE updates.

Experiments are persisted forks of a node's file list (or empty, at the workspace root). A Run
is one execution of an experiment ([Experiments and Runs](runs.md)).
Coordinate changes with the feature PR stack before introducing new semantics.

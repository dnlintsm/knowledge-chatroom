# Python chat agent

The chatroom's chat agent in Python, on the
[AG-UI adapter for the Claude Agent SDK](https://pypi.org/project/ag-ui-claude-sdk/)
(`ag_ui_claude_sdk`) and FastAPI. The app reaches it through `AGENT_URL`, as any
remote backend ([docs/integrate/remote-agent.md](../../docs/integrate/remote-agent.md)); this repo's
Python API server (`services/api`) serves storage, skills and memory on
`LOCAL_AGENT_URL`.

It chats with
the app's own tools (workbench panes, and the browser's file tools while
files live only in the browser), tells the model where the user is on every run, and
works on the workspace's files on the server through the storage API, including
starting and finishing runs, with the user's skills, their memory, the outside MCP
servers and tool chips, a working folder and, when allowed, skills' scripts. The
follow-up chips after each reply come from the API server's `/suggest`, so this agent
doesn't write them.

## Run it

Python 3.14+ and [uv](https://docs.astral.sh/uv/). With the app, from the repository root:

```bash
uv sync --all-packages
pnpm dev:python                      # UI :3000, Python API :8000, this agent :9300
```

`pnpm dev:python` reads the repository's `.env` for this agent too and sets the app's
`AGENT_URL` to it. To run it on its own (`pnpm dev:agent` does the same with the
`.env`):

```bash
cd services/agent
uv run python -m agent.app        # http://127.0.0.1:9300
```

and point the app at it in `.env` (`AGENT_URL=http://127.0.0.1:9300`) before `pnpm dev`.

With Docker, the `python-agent` profile builds `services/agent/Dockerfile` and runs it
beside the demo (the Claude Agent SDK brings its own Claude Code, so no Node.js):

```bash
docker compose --profile demo up --build
```

Claude Code needs credentials as usual (`ANTHROPIC_API_KEY`, or `ANTHROPIC_BASE_URL`
for a gateway) in this server's environment.

| Variable | Meaning |
| --- | --- |
| `ASSISTANT_NAME` | Display name of the chat assistant in its system prompt and run attribution (default `Claude`). Give the web app the same value. |
| `CLAUDE_MODEL`, `ANTHROPIC_MODEL` | The model: `CLAUDE_MODEL`, else `ANTHROPIC_MODEL` (default `claude-sonnet-5`). |
| `CHAT_MODELS` | Additional model IDs that this deployment allows in the chat picker, comma-separated. `GET /agent/models` advertises these IDs and the default. |
| `AUTH_MODE` | `local` for no login, `oidc` for login. Required unless `KNOWLEDGE_PUBLIC_KEY` is set: with neither, the agent refuses to start (`pnpm dev` passes `local` when `.env` sets no login). |
| `KNOWLEDGE_PUBLIC_KEY` | With login on: the API server's `GET /identity/public-key`. Runs then need the app's signed `X-Knowledge-User`, and are refused when it names another user than the run's. With `AUTH_MODE=oidc` and no key, every run is refused. Without login, leave it unset. |
| `LOCAL_AGENT_URL` | The API server, as for the app (default `http://localhost:8000`). |
| Variables named as `${VAR}` in the API server's `MCP_SERVERS` | Filled in from this agent's environment: each run gets its MCP servers from the API server (`GET /plugins/run`) with `${VAR}` unfilled, so a secret in a header or `env` never travels with them. This agent doesn't read `MCP_SERVERS` itself. |
| `AGENT_RUN_TIMEOUT_SECONDS` | Stop a run after this long (default `1800`; `0` = never). |
| `AGENT_PY_WORKDIR` | Where each user's working folder goes (one per user and workspace, with one run at a time in it: a second chat's run waits), holding their skills and the workspace copy, and where each chat's link to its Claude Code session is kept (`.sessions/`). Set it to a folder that outlives the process, or Claude forgets every chat at a restart (default: a new empty temp folder). Keep it out of this repository: Claude Code describes its working folder to the model. |
| `AGENT_WORKDIR` | `off`: no workspace copy in the working folder, and no Read/Glob/Grep or `save_file`. |
| `AGENT_WORKDIR_MAX_MB`, `AGENT_WORKDIR_MAX_FILE_MB` | The copy's size caps (default 500 and 25): smallest files first, larger ones left out. |
| `AGENT_WORKDIR_IDLE_HOURS` | A user's run folder is removed after this long without a run (default 24, at least 1; `0`: never). |
| `SKILL_SCRIPTS` | `on`: skills' scripts run, in Claude Code's sandbox (needs bubblewrap and socat). Set it on api-py too. |
| `SKILL_SCRIPTS_ALLOW_READ` | Absolute paths scripts may read besides their run folder and the system's programs, comma-separated. |
| `SKILL_SCRIPTS_DENY_READ` | Absolute paths scripts can't read even inside those, comma-separated. |
| `AGENT_PY_HOST`, `AGENT_PY_PORT` | Where it listens (default `127.0.0.1:9300`). Keep it on a private network: only the Next.js server calls it. |

## How it works

- `agent/app.py`: `POST /agent/report` and `GET /health`. It checks who the run is
  for before the model starts.
- `agent/sessions.py`: each chat's link to its Claude Code session, kept on disk so a
  chat is resumed after a restart or a long pause. Useful only with the transcripts in
  Claude Code's home (`~/.claude`): see
  [what the chat agent keeps](../../docs/operate/deployment.md#what-the-chat-agent-keeps-across-restarts).
- `agent/adapter.py`: `ClaudeAgentAdapter` with the chatroom's per-run handling.
  The adapter keeps one Claude session per chat and builds its options once, so the
  system prompt stays fixed and each run's `context` (open file, selection, node,
  experiment) and shared state go in a `<workspace>` note in front of the user's
  message, only when they changed (`agent/place.py`). A run that goes on after a
  browser tool such as `openRun` has no user message, so the note follows that tool's
  result. The session counts as having a note once the engine ends the turn that
  brought it. After a run that failed or was stopped, the next message brings its note
  again: Claude may then see it twice, which is better than answering without it.
  Each run goes on in a task of its own and `run()` passes its events on, so a caller
  that leaves (Stop in the chat closes the request, and so does a dropped connection)
  cannot cut the engine's shutdown short. The run's engine is ended (`agent/engine.py`):
  a message it has not taken yet is taken back; otherwise it is interrupted, which makes
  Claude Code drop the request it has at the model, stop waiting to ask again, and leave
  a tool call; then the SDK closes the process (end of input, and SIGTERM, then SIGKILL,
  for one that does not go). Only that run's own engine is touched, through the handle
  the run holds: nothing is looked up by name. The chat and the run folder stay taken
  until the engine is gone, so the next message, or the user's other chat, starts after
  it and never beside it. With the real Claude Code that is well within a second of
  Stop, and some 12 seconds for a process that does not react at all.
  The adapter drops the browser's raw `forwardedProps` before passing the
  input to the SDK. A model chosen in `knowledge_chatroom.model` is checked against
  the server's allowed model IDs. Claude Code's built-in tools are off.
- `agent/transcript.py`: what of the SDK's messages and events reaches the chat. The
  `<workspace>` note stays out of the run's echo of the user's message. When a call to
  the model's API fails for good, Claude Code writes the error itself as an assistant
  message (`API Error: ...`, marked `error` by the SDK) before it ends the turn: that
  message is dropped, so the failure is the run's `RUN_ERROR` only, and what was
  streamed of an answer before it stays in the chat and in `MESSAGES_SNAPSHOT` as it
  was. It is told by the SDK's mark, never by its text.
- `agent/workspace.py`: the workspace tools (`list_nodes`, `create_node`, `list_files`, `read_file`,
  `search_files`, `write_file`, `edit_file`, `list_experiments`, `create_experiment`, `start_run`,
  `finish_run`, `update_experiment`, `propose_experiment`). A new experiment
  starts with `POST /experiments/runs`, another Run of it with `POST /experiments/{id}/runs`, and a Run
  finishes with `POST /runs/{id}/finish`, which record the
  chat, model, skill and tool versions in the run's report.md front matter. Each call goes to the
  storage API with the run's `X-Knowledge-Storage` token, so Claude acts for the
  signed-in user: only what they can reach, writes in a knowledge node and to skills
  as proposals, no renaming, deleting or sharing. Without login there is no token and
  the API answers as the local user, so files Claude writes show as the user's.
  `agent/text.py` numbers lines and applies exact edits.
- `agent/skills.py`: the run's skills. Each run asks the API server which skills the
  user has in this chat (`GET /plugins/run`, with the run's token: built-in, hub and
  workspace skills that aren't off, with their files), writes them to the user's own
  folder under `AGENT_PY_WORKDIR` (`.claude/skills/`, only when the set changed) and
  starts there with just those skills: auto ones Claude may pick, manual ones only by
  `/name`. Only `/name` for one of them stays a command (`/clear` and the like go as
  text), and a run with `/name` gets its workspace note after the command. Each skill
  used goes to the chat as a `skill_used` event and to the usage history
  (`POST /skills/used`). `!` commands in a SKILL.md never run, and there is no shell
  unless skills' scripts are on (below).
- `agent/workdir.py`: the working folder. At the start of each run the user's folder gets
  `workspace/`, a read-only copy of every file they can read in the run's workspace
  (`root/`, `nodes/<tech>/<module>/...`, `experiments/<title> (<id>)/`, and `.places.json`
  mapping folders to ids and roles), fetched through the storage API with the run's
  token; only changed files are downloaded. Claude gets Read, Glob and Grep, which a
  hook confines to the folder, a prompt section about it, and `save_file` for files a
  script made there. An experiment Claude starts gets its inputs copied to
  `run-inputs/<id>/`. When the copy can't be made (or `AGENT_WORKDIR=off`), any old one
  is removed and the run has none of this.
- `agent/scripts.py` and `agent/keyproxy.py`: skills' scripts. With `SKILL_SCRIPTS=on`, a run whose skills include one with scripts
  (`needsExecution`) gets Bash in Claude Code's sandbox: no network, writes only in the
  user's run folder (not its skills or the files Claude Code reads as instructions), reads
  only there, in the system's program folders and in `SKILL_SCRIPTS_ALLOW_READ`. This
  checkout or `/app`, its home, `AGENT_PY_WORKDIR`'s other folders, the usual secret
  mounts and `SKILL_SCRIPTS_DENY_READ` stay unreadable inside those too. The
  Python SDK only adds to the environment Claude Code inherits, so every variable but
  the basics (`PATH` without the virtualenv, `HOME`, the locale, the model settings) is
  passed empty, and the run gets a stand-in API key that only a proxy inside agent-py
  accepts, on 127.0.0.1, which sends requests on to Anthropic with the real key. The host
  needs bubblewrap and socat, which the image has (and, in a container, permission to
  create namespaces: [Deployment](../../docs/operate/deployment.md#skill-scripts)) plus the
  interpreters the skills use; a command fails when the sandbox can't start.
- `agent/memory.py`: the user's memory in the chat. With the run's `X-Knowledge-Memory` token (the app
  sends one per run; memory needs `MEMORY=on` on the API server), each run asks
  `/memory/agent` for the memory section of the system prompt and the `memory_*` and
  `chats_*` tools, which run there. Changes are made with Undo until the run uses any
  other tool, then wait in the user's inbox (a `PreToolUse` hook marks the run). Each
  note read or changed goes to the chat as a `memory` event. Incognito chats and memory
  turned off get none of it.
- `agent/mcp.py`: the MCP servers the API server gives the run (`GET /plugins/run`, from
  its `MCP_SERVERS`), with `${VAR}` filled from this agent's environment. Each run connects to them with every tool allowed,
  leaves out a `"mode": "manual"` server unless its chip is on, and tells Claude to use
  the servers whose chips are on. For `forwardIdentity`, `storageAccess` and
  `memoryAccess` it trades the run's storage and memory tokens for the server's own at
  the API server (`POST /identity/mcp-tokens`), since it holds no `AUTH_SECRET`. It asks
  only for the servers the run connects to.
- `agent/prompt.py`: the system prompt.

## Tests

```bash
uv run --package agent-py pytest services/agent
```

They swap Claude Code for a fake (`tests/conftest.py`), so they need no key. The fake
answers every query unless a test scripts turns that go wrong, one per query to come:
`claude.script(claude.start_failure(), claude.answer())` fails a chat's first run and
answers its second. `start_failure()` raises before any output, `api_error()` reports an
API failure (with `partial=`, after some output), `interrupted()` raises after some
output, `stalled()` waits after some output until `claude.release()` so the test can
stop the run, and `empty()` ends the turn with no text (`tests/test_failures.py`).
`tests/test_interrupted_answer.py` replays what a real Claude Code sent the SDK when the
API failed after part of an answer, recorded in `tests/interrupted_answer.json`.

[The routing test set](evals/README.md) runs written requests on a real model and counts which
skill or tool the agent picks. It is run by hand; `tests/test_evals.py` tests it with a scripted model.

`pnpm test:e2e:python`, from the repository root, runs the chat in the browser against
this agent with the real Claude Code and a scripted model (`e2e/mock-anthropic.mjs`):
a reply, a browser tool and its result, a `/tldr` skill and the follow-up chips
(`e2e/python-agent.spec.ts`), and an answer the API interrupts, which keeps what was
streamed while it runs and when the chat is reopened (`e2e/mock-interrupted-answer.spec.ts`).
See [Testing](../../docs/develop/testing.md). CI runs it too.

The scripted model and the mock agent (`e2e/mock-agent.mjs`) can make a turn go wrong
too. Put `[[mock-failure:<mode>]]` in the user's message: `start` fails before any
output, `interrupted` fails after part of an answer, `cancel` sends part of an answer
and then leaves the response open until the caller closes it (Stop), and `empty` ends
normally with no text. Only the newest message counts, so the next one without the
marker is answered as usual. The top of each file says what is sent in each mode, and
`e2e/mock-failures.spec.ts` checks it.

Stop has tests of its own. `tests/test_stop_engine.py` has an engine with a process
that outlives its reader, the way the real one does, and hangs up on requests as a Stop
does: the engine is gone, nothing is written afterwards, the next message waits for it,
and other chats and users are left alone. `e2e/mock-stop-engine.spec.ts` runs with
`pnpm test:e2e:python`: Stop while an answer streams, and Stop while Claude Code waits to
ask a refusing model again, checked against the scripted model's own list of requests
(`GET /requests`). The scripted model has turns to press Stop in, `[[mock-stop:<mode>]]`:
refused again and again (`status-529`, `status-500`, `status-429`), refused four times
and then answered (`late-answer`, `late-tool`), a slow answer (`slow`), no answer at all
(`silent`), and a tool call (`tool`).

# Remote agent backend

The chat pane can talk to an agent that runs in a separate backend (for example
Python with `ag_ui_claude_sdk`) instead of this repository's own chat agent
(`services/agent`, itself such a backend). This page is the contract between the app and
a backend: what the app sends, and what the backend has to do.

## Turning it on

| Variable (Next.js server) | Meaning |
| --- | --- |
| `AGENT_URL` | The backend's base URL: every chat run is posted to `${AGENT_URL}/agent/report`. Unset, it is the Python chat agent (`services/agent`) at `http://127.0.0.1:9300` (issue #264). `AGENT_URL=local` posts it to `LOCAL_AGENT_URL`, which only the e2e mock agent serves. |
| `LOCAL_AGENT_URL` | This repo's API server, `services/api` (default `http://localhost:8000`). It always serves storage (`/files`, `/nodes`, `/experiments`, `/search`, `/proposals`, `/access`), skills and the skill hub, so keep running it with storage. Before this change `AGENT_URL` held this address. |

With `AGENT_URL` set:

- **Chat**: runs go to the backend (`apps/web/src/lib/agent-target.ts`, `apps/web/src/agent.ts`).
- **Follow-up chips**: still from this repo's API server. After each reply the app
  posts the conversation to `${LOCAL_AGENT_URL}/suggest`, which needs only the messages,
  so the backend doesn't have to write them. That server needs a model for it (its
  `ANTHROPIC_API_KEY`, or `SUGGESTIONS_MODEL` behind a gateway); `CHAT_SUGGESTIONS=static`
  on the app keeps the first-round chips instead.
- **This repo's API server**: serves storage, skills, memory and the follow-up chips as
  before; it has no chat route of its own.
- **Skills**: the Plugins view and the `/` menu still list this repo's skills, but they
  reach the backend only if it asks for them: `GET ${LOCAL_AGENT_URL}/plugins/run?thread=<id>`
  with the run's `X-Knowledge-Storage` token returns the skills that run gets, with their
  files (and its MCP servers, step 8), and `POST /skills/used` adds a use to the history, as
  `services/agent` does (`agent/skills.py`). `GET /skills/run` still answers with the skills
  alone, for one more release. Otherwise a message such as `/tldr RF power` arrives as plain text.
- **Memory** (`MEMORY=on` on the API server): the Memory view works the same, and the
  backend gets the user's memory in the chat only if it asks for it with the run's
  `X-Knowledge-Memory` token (below), as `services/agent` does (`agent/memory.py`).
  The API server keeps learning from chats once they go quiet, whichever agent served them.
- **The browser**: works the same. It still talks only to the Next.js app (`/api/copilotkit`).

The variable names come from the code (`apps/web/src/lib/agent-target.ts`). The backend is called only
by the Next.js server, never by the browser. Keep it on a private network like the agent port.

## The request

```
POST ${AGENT_URL}/agent/report
Content-Type: application/json
Accept: text/event-stream
X-Knowledge-User: v2.<payload>.<signature>     (only with login)
```

The body is an AG-UI `RunAgentInput`, and the answer is an AG-UI event stream (server-sent
events), as any AG-UI agent serves it. `add_claude_fastapi_endpoint(app, adapter,
path="/agent/report")` does both. The fields of the body:

| Field | What it holds |
| --- | --- |
| `threadId` | The chat. It stays the same for every run of one conversation; **New chat** starts another. |
| `runId` | This run. |
| `messages` | The whole conversation so far, including tool calls and their results. |
| `tools` | The browser's tools (below). The model may call them, and the browser runs them. |
| `context` | What the user sees: the open file with numbered lines, the selection, the file list, the focused run and its report (below). |
| `state` | Shared state. The app keeps none of its own, so it is usually empty. |
| `forwardedProps.knowledge_chatroom` | Who the user is and where they are (below). |

`forwardedProps` can also carry CopilotKit's own keys, e.g. `a2uiCatalogAvailable`.

### `forwardedProps.knowledge_chatroom`

Sent with every run, the first one of a chat included. The browser fills in the place
(`apps/web/src/components/workspace/use-chatroom-props.ts`). The Next.js server then sets `user`
from the signed-in session (`apps/web/src/agent.ts`), replacing anything the browser sent. Types:
`apps/web/src/lib/chatroom-props.ts`.

```json
{
  "version": 2,
  "user": {
    "id": "https://login.example.com/realms/knowledge|8f2c…",
    "email": "ana@example.com",
    "name": "Ana",
    "signed_in": true
  },
  "storage": "server",
  "node": {
    "id": "6d0e…", "name": "Endpoint control", "type": "loop",
    "path": [
      { "id": "1a2b…", "name": "Etch", "type": "tech" },
      { "id": "3c4d…", "name": "Module 3", "type": "module" },
      { "id": "6d0e…", "name": "Endpoint control", "type": "loop" }
    ]
  },
  "experiment": {
    "id": "9f8e…", "node_id": "6d0e…", "title": "Lower RF power, 40 W",
    "status": "draft", "state": "done", "can_change": true, "report": "report.md"
  },
  "selected_path": "report.md",
  "tools": ["papers"]
}
```

| Key | Meaning |
| --- | --- |
| `version` | `2`. Raised when a field changes meaning or goes away; new fields may appear without it. Version 2 dropped `run_dir`: a run is now an experiment. |
| `user.id` | The login's stable id, `"<issuer>|<subject>"` from OpenID Connect. Without login (`AUTH_MODE=local`) it is `"local"` with `signed_in: false`: one built-in user who owns everything. `user` is `null` when the server couldn't tell who the run is for; refuse such runs. |
| `storage` | `"server"`: files live in the storage API on `LOCAL_AGENT_URL`. `"local"`: only in the user's browser, so only the browser's file tools can reach them. `"loading"`: the workspace hadn't loaded yet. |
| `node` | The knowledge node the user is in, with `path` from the top level down to it. `null` = the workspace root. |
| `experiment` | The experiment (run) the user is working in, a sandbox on `node` with its own copy of the node's files, or at the workspace root (`node_id` null). When set, file work belongs here, not in the node. `state` is how far the run got (`ready`, `running`, `done`, `failed`), `report` its report's path in it (`null` until it has one), and `can_change` is false when the user isn't its author or it's archived. |
| `selected_path` | The file open in the middle pane. `null` when a non-file tab is open, such as the experiments table. |
| `tools` | The tool chips the user turned on in this chat from the "+" menu: names of MCP servers in this repo's `MCP_SERVERS` that have a `ui` block, e.g. `"papers"` for paper search. Empty when none is on. See step 8 below. Added without a new `version`. |
| `model` | Optional model ID selected in this chat. The app shows the picker when `GET /agent/models` returns `{ "default": "<id>", "models": ["<id>", "<another-id>"] }`. The backend validates the selection against its own allowed models before passing it to the SDK. |

The app keeps the model selection per chat for the lifetime of the workspace page. Reloading the page or opening the chat on another device starts with the backend's default model.

Paths are relative to the place: the experiment when there is one, else the node, else the
workspace root. That is how the storage API (`/files/<path>?node=` or `?experiment=`) and file
references (below) name files.

**Trust**: the browser's place values are hints for the run. Use them to choose where to
look, but enforce access with the user, as the storage API does. `user` is set by the
Next.js server. Trust it only if the backend can't be reached by anyone but that server;
otherwise verify `X-Knowledge-User` (next section) and check that it names the same user.

### `X-Knowledge-User`

Sent only with login on (`AUTH_SECRET` set). The Next.js app signs it with a key pair
derived from `AUTH_SECRET`, and it is valid for 5 minutes:

```
v2.<base64url JSON {sub, email, name, sid, exp}>.<base64url Ed25519 signature of "v2.<payload>">
```

- **Verifying it**: with the public key only. The API server gives it at
  `GET ${LOCAL_AGENT_URL}/identity/public-key` (`{"alg": "Ed25519", "key": "<base64url>"}`)
  and logs it at startup; pin it in the backend's config as `KNOWLEDGE_PUBLIC_KEY`. Don't
  give the backend `AUTH_SECRET`: whoever holds it can sign for any user.
  `packages/knowledge/src/knowledge_chatroom/identity.py` is a Python verifier. Call
  `verify(token, public_key(KNOWLEDGE_PUBLIC_KEY), audience=None)`: the app's header has no
  `aud`. `sub` is the same value as `user.id`. `sid` is the sign-in the token came from, on
  this and the two tokens below: the API server refuses them (401) once it has ended, for
  instance when the user signs out during a run.
- **Older backends** that verify `v1` tokens (HMAC with `AUTH_SECRET`) no longer work:
  the app and agent only make `v2` tokens, and `IDENTITY_FORMAT=v1` was removed after 0.2.0.
- **Calling this repo's storage API**: use the `X-Knowledge-Storage` token below. The
  `X-Knowledge-User` header still works there for its 5 minutes, but a change made with it is
  recorded as the user's own, not Claude's, and skips the review Claude's node edits get.

### `X-Knowledge-Storage`

Sent with `X-Knowledge-User` when login is on, for the storage API at `LOCAL_AGENT_URL`
(`/files`, `/nodes`, `/experiments`, `/search`, `/proposals`) and the run's skills
(`/plugins/run`, `/skills/run`, `/skills/used`; the other `/skills`, `/plugins` and `/hub`
routes refuse it). Pass it on
unchanged. It is
the same token format with `aud` `storage` and `via` `remote`, valid for
`STORAGE_TOKEN_SECONDS` (default an hour) so a long run keeps access. Requests with it act as
Claude for the signed-in user, in the workspace the run started in (its `ws` claim, issue #226;
a token without one is refused, 401):

- Only what that user can read or edit.
- Writes in a knowledge node (and to skills at the workspace root) need `&propose`, as below.
  Anything else is refused with 403.
- No renaming, deleting, reviewing proposals, sharing or archiving experiments, or managing
  access.
- The activity log credits them to Claude, `via` `remote`.

Only the storage API accepts it: it can't start chat runs. Don't read the database or object
store directly instead. The app's connection owns the tables, so row security doesn't apply
to it.

### `X-Knowledge-Memory`

Sent on every run, for the user's memory in this chat through `/memory/agent` at
`LOCAL_AGENT_URL`. It has `aud` `memory`, `via` `remote`, the run's `thread` and `node`, its
workspace `ws` when the page named one, and lasts as long as the storage token. Without login it is `local.<base64url JSON>` with the same
claims, accepted only by an API server without login. Pass it on unchanged:

- `GET /memory/agent` gives `{prompt, tools}`: the system prompt's memory section (with the
  index of the user's notes) and the `memory_*` and `chats_*` tools with their JSON schemas.
  404 means memory is off on the server, 403 that it is off for the user or the chat is
  incognito: run without it.
- `POST /memory/agent/tools/<name>?run=<runId>&tainted=0|1` runs one with its arguments and
  answers `{text, isError, events, tainted}`. The server checks memory is still on at each
  call (403 once it isn't).
- **Tainted runs**: Claude's changes are made with Undo while memory is on, and wait in the
  user's Memory inbox once the run has used any tool but memory's (a file, a skill, an outside
  server), so content from those can't steer later chats. Mark the run yourself before each
  such tool (`agent/memory.py` does it in a `PreToolUse` hook), pass `tainted=1` from then
  on, and keep `tainted` from each answer: reading a shared note or a past chat sets it. A run
  that continues after a browser tool (its result is the last message) starts tainted, with one
  exception: the question card, `askUser`, whose result is the user's own answers. Don't mark
  the run for it, and start the run that continues with its answers as tainted as the run that
  asked ended. Keep that across the pause (`agent/sessions.py`, `mark_questions`), and when you
  don't know how the asking run ended, start tainted. Once a run of a chat was tainted, start
  the chat's later runs tainted too, across restarts (`mark_review`): the API server sees the
  tools a chat used in its saved messages, but not what a run's context held. Record a new
  chat as clean on its first run, and start a chat with earlier turns but no record tainted.
- **Events**: send each of `events` to the chat as an AG-UI `CUSTOM` event named `memory`, for
  the "Used / Updated" line under the reply, where the user can undo a change.

An outside MCP server's memory token (`memoryAccess`, `via` `mcp:<name>`) gets only the
`memory_*` tools, and its changes always wait in the inbox.

## What the backend must do

1. **Serve the route.** Accept `POST /agent/report` and stream AG-UI events: `RUN_STARTED`
   first, then `RUN_FINISHED`, or `RUN_ERROR` with a message the chat can show. On a failure
   answer with `RUN_ERROR`, not a broken stream. The error belongs in `RUN_ERROR` alone:
   leave what was streamed of an answer as it was, and don't send the error as an
   assistant message or in `MESSAGES_SNAPSHOT`, which the chat shows and saves as the answer.
2. **Check the user.** With login on, refuse runs without a valid `X-Knowledge-User`, or
   with `user` null.
3. **Pass the browser's tools through.** Offer every tool in `tools` to the model. When the
   model calls one, end the run with that tool call; the browser runs it and starts the next
   run with the result as a `tool` message. `ag_ui_claude_sdk` does this as
   `mcp__ag_ui__<name>`. The browser's tools are:
   - **Workbench**: `openWorkspaceFile`, `showPane`, `hidePane`, `listRuns`,
     `openRun`, `listActions`, `runAction`.
   - **Files**, only while `storage` is `"local"`: `listWorkspaceFiles`, `readWorkspaceFile`,
     `writeWorkspaceFile`, `editWorkspaceFile`.
   - **Questions**: `askUser`, the question card (1 to 4 questions with choices). Its result
     is JSON: `answers` with each question's chosen labels and the user's own words, or
     `skipped`. Call it alone in its turn: the run ends on it and resumes with the answers.
   - **Charts**: `pieChart` and `barChart`, drawn in the chat.
4. **Give the model each run's context.** Its workspace entry has the open file (each line
   starts with its line number and a tab), the selection, the files where the user is, `run`
   with its report, and `currentNode`/`currentExperiment`. It changes between runs of one chat
   as the user opens files and moves around, so the model must see the current one on every
   run (see the notes on `ag_ui_claude_sdk` below).
5. **Bring file tools when `storage` is `"server"`.** The browser's file tools are off then,
   so the model needs the backend's own. Use this repo's storage API with the run's
   `X-Knowledge-Storage` token. The API enforces the first two rules; the last one is
   for your tools and prompt:
   - **Writes in a knowledge node are proposals**: `PUT /files/<path>?node=<id>&propose`, so
     the node's editors review them.
   - **Writes in an experiment or at the root** change the file directly.
   - **Experiments**: inside one, write only there, never to its node.
   - **Runs**: start one with `POST /experiments/runs` (its inputs, and what you know about
     it as `provenance`: chat, model, skill) and finish it with `POST /experiments/{id}/finish`,
     so its report.md front matter records where it came from.

   `services/agent/agent/workspace.py` is this repo's version, to copy from.
6. **Cite files the way the chat can open them.** A Markdown link to the file's path in the
   place, with GitHub-style lines: `[report.md:12-18](report.md#L12-L18)`.
   The chat opens it in the middle pane (`apps/web/src/components/workspace/file-refs.ts`). Teach it in
   the system prompt, as `services/agent/agent/prompt.py` does, and number lines in file content your
   tools return, the same way. Links to working-folder copies or other places show greyed out.
7. **Optional**: report each skill a run uses as an AG-UI `CUSTOM` event named `skill_used`
   (`{skill, source, trigger}`), as this repo's agent does, to show it beneath the answer,
   and give the model the user's memory with the run's `X-Knowledge-Memory` token (above).
8. **Honour tool chips.** The chat's "+" menu lists the MCP servers in this repo's
   `MCP_SERVERS` that have a `ui` block (`GET /tools` on `LOCAL_AGENT_URL`), and
   `knowledge_chatroom.tools` names the ones whose chip is on. `GET /plugins/run` (above)
   gives each of the run's servers as `{name, plugin, mode, access, label, chip, chipOn,
   config}`: `config` is Claude Code's entry for it with `${VAR}` left for you to fill from
   your own environment, `access` the tokens it gets, `label` set for a server in the "+"
   menu, and `chipOn` true when its chip is saved as on for this chat (with server storage
   the app keeps chips with the chat, so count a server as chipped when it is in
   `knowledge_chatroom.tools` or has `chipOn`). A server the user turned off isn't in the
   answer, and `mode` is the one the user's choices give. It can also hold a hub plugin's
   own server, once a hub admin approved it at its URL: such a server has no `label`, its
   `config` has no `${VAR}`, and `access` is only what the admin granted, so give it no more
   tokens than `access` names. Use the answer rather than a copy of `MCP_SERVERS`. For each
   server you run:
   - **Connect to the same MCP server, under the same name.** For paper search that is
     `papers` (`services/papers-mcp`), so its tools reach the chat as
     `mcp__papers__search_papers` and friends. The chat shows paper cards for any
     `mcp__<server>__search_papers`, `related_papers` and `get_paper` result in the paper
     tool format (`services/papers-mcp/papers_mcp/models.py`).
   - **When its chip is on, tell the model to use it** for this message, as this repo's
     agent does: one line such as `The user turned on "Papers" for this chat: answer with
     the mcp__papers__ tools.` A server with `"mode": "manual"` should only be offered
     while its chip is on.
   - **Forward the user** to it as this repo's agent does (`forwardIdentity`,
     `storageAccess`, `memoryAccess`), so the server knows who is asking and can save to
     the workspace. Without `AUTH_SECRET`, get those tokens from
     `POST ${LOCAL_AGENT_URL}/identity/mcp-tokens` with the run's `X-Knowledge-Storage` and
     `X-Knowledge-Memory` headers and `{"servers": {"<name>": ["identity", "storage",
     "memory"]}}`: it answers `{"tokens": {"<name>": {"identity": ..., ...}}}`, for the same
     user and chat, expiring no later. Send them as `X-Knowledge-User`,
     `X-Knowledge-Storage` and `X-Knowledge-Memory`. `services/agent` does this in
     `agent/mcp.py`, with the servers `GET /plugins/run` gives.

   - **Send the login provider's token**, if you can, to a server with
     [`tokenExchange`](mcp-servers.md#tokens-the-chatroom-gets-from-keycloak). Such servers
     are only in the answer to `GET /plugins/run?supports=tokenExchange`, with `exchange` in
     `access`. Ask for the kind `exchange` at `POST /identity/mcp-tokens`, beside the others in
     `access`. The answer then has `exchanged: {"<name>": {outcome, accessToken, expiresAt}}`,
     also when it is a 503, or a 401 because the sign-in or the run is over. A 401 for a
     missing run token, or one of another kind, has only `error`: take that as
     `REAUTH_REQUIRED` for every server. Such a server gets its other tokens only beside an
     `ISSUED` one, so ask for them together. Only `ISSUED` has a token:

     | `outcome` | What to do |
     | --- | --- |
     | `ISSUED` | Send `Authorization: Bearer <accessToken>`, and start no request with it after `expiresAt`. Ask again for a new one |
     | `REAUTH_REQUIRED` | The user must sign in again |
     | `PERMISSION_DENIED` | The user may not use this server. Asking again won't help |
     | `RUN_EXPIRED` | The run's storage token has expired. Only a new run gets tokens |
     | `TOKEN_SERVICE_UNAVAILABLE` | The login provider can't be reached or the database didn't answer, or the deployment is set up wrong (the API server's log says which). It may work later |
     | `NOT_CONFIGURED` | `MCP_SERVERS` has no such server with `tokenExchange` |

     A 503 means the sign-in can't be checked right now, and no server gets any token.

     **Without `ISSUED`, don't contact the server at all**, not even to list its tools, and run
     without it. Send the token to that server's own address only (follow no redirect to another
     host), and never log it. Say `supports=tokenExchange` only if all of this holds.

     A run can outlast a token, and Claude Code keeps the headers a server had when it
     connected. This repo's agent puts a relay between them that renews the token
     (`agent/relay.py`). Answer a call that gets no token with a JSON-RPC error, not a 401,
     which makes Claude Code look for an OAuth server.

     To show the user why, send an AG-UI `CUSTOM` event named `server_unavailable` with
     `{"server": "<name>", "label": "<ui.label or name>", "outcome": "<outcome>"}`, once for
     each server and reason. The chat shows it beneath the answer, with a way to sign in again
     for `REAUTH_REQUIRED`.

   The "+" menu and the paper cards' buttons (`POST /tools/<server>/<tool>`) always go
   through this repo's API server, so they work the same with a remote backend.

## With `ag_ui_claude_sdk` (Python)

`services/agent` is this repo's own Python backend, built this way (issue #176); its
`agent/adapter.py` and `agent/app.py` do what this section describes.

`ClaudeAgentAdapter` keeps one Claude session per `threadId`. It builds that session's
options with `build_options(input_data)` on the thread's first run, and again, resuming the
same session from its working folder, on each run that carries tools. The chat always sends
its browser tools, so in practice each run gets fresh options: keep the working folder the
same for the chat (agent-py uses one per user), or the session can't be resumed. A client
that sends no tools keeps the first run's options. So the first run, which already carries
`knowledge_chatroom`, is where to set the session up for the user and place:

```python
import os

from fastapi import Depends, FastAPI, HTTPException, Request
from ag_ui_claude_sdk import ClaudeAgentAdapter, add_claude_fastapi_endpoint

from knowledge_chatroom.identity import caller, login_from_env  # packages/knowledge

PROPS = "knowledge_chatroom"
# AUTH_MODE=local for no login; with login, KNOWLEDGE_PUBLIC_KEY is the API server's
# GET /identity/public-key. With neither set this raises: a missing key is not "no login".
LOGIN = login_from_env(os.environ)


def require_user(request: Request):
    # With login on, only runs the Next.js app signed get through.
    if caller(dict(request.headers), LOGIN, audience=None) is None:
        raise HTTPException(401, "Sign in first")


class ReportAdapter(ClaudeAgentAdapter):
    def build_options(self, input_data=None, thread_id=None, **kwargs):
        options = super().build_options(input_data, thread_id=thread_id, **kwargs)
        chatroom = ((input_data.forwarded_props or {}) if input_data else {}).get(PROPS) or {}
        # Your code: tools that act for this user in this place, and the prompt
        # lines saying where they are and how to cite files.
        options.mcp_servers = {**(options.mcp_servers or {}), "workspace": workspace_tools(chatroom)}
        options.system_prompt = f"{options.system_prompt or ''}\n\n{place_prompt(chatroom)}"
        return options


app = FastAPI()
add_claude_fastapi_endpoint(
    app,
    ReportAdapter(name="report", options={"model": "claude-sonnet-5"}),
    path="/agent/report",
    dependencies=[Depends(require_user)],
)
```

Notes (checked against `ag_ui_claude_sdk` 0.2.2):

- **Drop `forwardedProps` before the adapter sees them.** They come from the browser, and
  the adapter turns whitelisted keys (`ALLOWED_FORWARDED_PROPS`: `model`, `resume`,
  `max_budget_usd`, ...) into SDK options, so a browser could pick the model or resume
  another chat's Claude session. Read `knowledge_chatroom` yourself, then pass the run on
  with `forwarded_props={}`, as `services/agent` does.
- **The warning is expected.** The adapter applies only whitelisted `forwarded_props` keys
  (`ALLOWED_FORWARDED_PROPS`) as SDK options. It logs "Ignoring non-whitelisted
  forwarded_prop" for `knowledge_chatroom` (and `a2uiCatalogAvailable`) and otherwise leaves
  them alone; read them yourself as above.
- **Options, and with them `context`, are built once per thread.** The adapter appends
  `context` (and `state`) to the system prompt inside `build_options`, so later runs of the
  same chat don't show the model the file the user has open now, their new selection or a
  new place. Each run's `forwardedProps` and `context` are current, though. Bring them to the
  model per run: for example override `run()` to put a short "the user now has … open"
  note, built from this run's `context` and `knowledge_chatroom`, in front of the last user
  message (this repo's `WorkspaceAgentAdapter.run` rewrites that message in the same way for
  slash commands).
- **Tool chips change in the middle of a chat**, like the place: read
  `knowledge_chatroom.tools` on every run (in `run()`, next to the "the user now has … open"
  note), not only in `build_options`.
- **Tools should take the place as a parameter**, as `services/agent/agent/workspace.py` does with
  `node`/`experiment`, rather than fix it when the session starts: the user can move to
  another node, experiment or run in the middle of a chat.
- **The tool names change.** Your tools arrive as `mcp__<server>__<tool>`. The chat shows
  each call as a card with its name and arguments, through `useDefaultRenderTool` in
  `apps/web/src/hooks/use-generative-ui-examples.tsx`. A tool can get its own card with
  `useRenderTool` and its full name.

## Checking a backend

`e2e/mock-agent.mjs` answers `POST /agent/report` the same way it answers `POST /`, and
`GET /last-run` returns the last run's input. To see what the app sends, start it with
`AGENT_PORT=9000 node e2e/mock-agent.mjs` and set `AGENT_URL=http://localhost:9000` for
the UI. After a message, `curl localhost:9000/last-run` shows the run input, with
`forwardedProps.knowledge_chatroom` in it.

To test a backend built on the Claude Agent SDK without a key, point its
`ANTHROPIC_BASE_URL` at `e2e/mock-anthropic.mjs` (`MOCK_MODEL_PORT`, default 9500): it
streams scripted turns, and `GET /last-request` shows what the engine sent the model.
`pnpm test:e2e:python` runs the chat this way against `services/agent`
([Testing](testing.md)).

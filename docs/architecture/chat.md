# Chat

How the chat pane works beside the files: what it suggests and shows, what Claude can ask, and how
chats are kept.

## Workbench contract

Everything that moves panes goes through one typed API, `useWorkbench()`
(`apps/web/src/components/workspace/workbench.tsx`): title bar buttons, the icon rail, the phone pane
switcher, file references in answers, and Claude's open-file tools.

| Part | Does |
| --- | --- |
| `panes.isOpen / show / hide / toggle(pane)` | `"explorer"`, `"editor"` or `"chat"`; on phones `show` switches to that pane |
| `panes.resize / resetSize(pane, width)` | splitter drags, clamped to each pane's range |
| `sidebar.select / show(view)` | the icon rail (`select` on the active view collapses the panel) |
| `editor.open(path, lines?)` | opens a file or a built-in tab, optionally at cited lines |
| `chat.newThread() / focus()` | starts an empty conversation / puts the cursor in the chat |
| `notify(message, level)` | a short notice in the corner |

Claude drives the same contract through frontend tools: `showPane` / `hidePane`,
`listRuns` / `openRun`, `openWorkspaceFile`, and `listActions` / `runAction`. `runAction`
goes through the Actions block's runner with the user's role, and only runs actions marked
`agentInvocable` (Generate Rules is; Similarity isn't, since process rankings are
available only to signed-in users). `openRun` moves the workspace into another run, and the conversation carries
on. Moving between runs and places goes through the workspace (`enterExperiment`,
`enterNode`); the workbench keeps the URL in step.

The layout itself is plain data changed by a reducer (`layout.ts`), so its rules are unit
tested (`tests/unit/workbench.spec.ts`), and a test fails if anything outside the workbench starts
keeping its own pane state.

## Chat suggestions

The chips under the chat come in two rounds. Before the first message they follow what is
open (`apps/web/src/components/workspace/chat-suggestions.ts`): summarize the open file, draft a note,
analyze the open run's report, and, with server storage, search for similar experiments.
After each reply CopilotKit asks a separate `suggester` agent for follow-ups. The chat agent
can't serve that request, because CopilotKit forces a single tool call and the Claude Agent SDK
would run a whole turn with file tools, so the API server's `POST /suggest` (`services/api/api/suggest.py`)
makes one Messages API call on a small model with the conversation and the workspace context,
and streams back only that tool call. Nothing is stored and no tools run. The browser freezes
the first-round chips once the chat starts, since any change would reload the follow-ups.
`CHAT_SUGGESTIONS=static` on the UI leaves the suggester out. With a remote backend
(`AGENT_URL`) the suggester stays on this repo's API server, since it needs only the messages.

## Agent steps in the chat

Each turn's thinking, tool calls and narration ("Let me read the file") fold into one block
above the answer (issue #154): "Worked for 14s · 5 steps", with a live status line ("Reading
notes/x.md…") and a timer while the run lasts. `groupSteps()` in
`apps/web/src/components/workspace/agent-steps.ts` makes the rows that CopilotKit's `groupMessages`
renders: a turn's answer is its last assistant message with text, and the steps before it go
into the block (while the turn runs, text that came with tool calls is narration). The block
(`agent-steps-view.tsx`) always renders its messages, inside a context the step renderers read:
the thinking row, narration and the generic tool row (`apps/web/src/components/tool-rendering.tsx`) hide
while the block is closed, so paper cards, charts and a tool waiting for the user still
show. Follow-up chips sit under the message list and are not affected.

The chat header's steps button, and the same choice in Settings (`StepsModeProvider`), switch
between Compact (closed blocks) and Detailed (the latest turn's block open with every tool's
arguments and result, earlier turns collapsed), per user in `localStorage`; `CHAT_STEPS=detailed`
on the UI makes Detailed the default. Durations come from the events' `timestamp`, which the chat
runner (`apps/web/src/lib/chat-runner.ts`) sets on every event it streams and saves, so a chat reopened
from the history still says how long its steps took.

## Questions in the chat

Claude can ask the user before it goes on (issue #397). `askUser` is a browser tool
(`apps/web/src/components/workspace/question-card.tsx`, registered with CopilotKit's
`useHumanInTheLoop`) shaped like Claude Code's AskUserQuestion: 1 to 4 questions, each with a
short header and 2 to 4 choices, single or multi-select, and an "Other" box on every question.
The card stays open in the chat until the user sends their answers or skips; the answers go back
as the tool's result, JSON with each question's chosen labels and the user's own words
(`questions.ts`). Once answered, the card folds into a summary of the answers, read back from that
result, so a chat reopened from the history shows them too.

The agent treats it like any browser tool (`ag-ui-claude-sdk`): Claude's call is deferred, the
run ends, and the next run resumes the same SDK session with the result. The deferral is saved
with the session, so a card left unanswered can still be answered after a reload (CopilotKit
restores a human-in-the-loop call that has no result). The SDK resumes one pending browser tool
at a time, which is why the tool's description and the system prompt ask Claude to put every
question into one call and make no other tool call in that turn. The card shows Claude's text as
plain text, and the answers are the user's own words, so they don't count as outside content for
memory's inbox guard: the agent's taint hook (`NEUTRAL_TOOLS`), the run that continues after the
card (`after_outside_tool` in `adapter.py`) and the saved chat's check (`read_outside_content` in
`services/api/api/chats.py`, by the tool's whole name) all leave it out, while anything else the
chat read still counts. Once a run of a chat has read outside content, from a tool or from its
context (an open file, say), every later run of the chat starts tainted too, since that text stays
in the conversation: the agent keeps this beside the chat's saved session, so it holds across
reloads and restarts (`mark_review` in `sessions.py`). The record is read on every check, so
replicas that share the folder agree. A new chat is recorded clean on its first run; a chat with
earlier turns and no record (one from before this was kept) starts tainted, since what it read is
not known. The run with the answers continues the run
that asked, so it starts as that one ended: the agent notes which questions were asked from a clean
run (`mark_questions`), and answers to a question it has no such note for start tainted. CopilotKit's own
design guidelines for generated UI, which `openGenerativeUI` adds to every run's context, are not
workspace text (`APP_GUIDANCE` in `place.py`).

## Tool chips and paper search

Outside MCP servers whose `MCP_SERVERS` entry has a `ui` block show up in the chat's
"+" menu (issue #151). The API server lists them at `GET /tools` and
runs single calls for the app's buttons at `POST /tools/<server>/<tool>`
(`services/api/api/tools.py`, proxied as `/api/tools`), only for tools the block lists.
Picking one puts a chip above the message box. With server storage a chip on is the chat's
mode for the server's plugin set to Auto (`PUT /plugins/{id}` with scope `chat`), so it
follows the chat to other browsers, and `GET /plugins/run` marks the server `chipOn` for that
chat; chips a browser kept for a chat before move to the server when the chat opens. Without
server storage the chips stay in the browser (`apps/web/src/components/workspace/tool-chips.ts`,
`tool-menu.tsx`). Either way they are sent with every run as
`forwardedProps.knowledge_chatroom.tools`, and the agent then tells Claude to answer with
the tools of each server whose chip is on. The agent doesn't read `MCP_SERVERS`: each run asks the API server for its
skills and servers (`GET /plugins/run`, with the run's storage token), and fills in `${VAR}`
in a server's headers and `env` from its own environment. The configuration is in
[Development](../develop/setup.md#outside-mcp-servers).

Paper search (`services/papers-mcp`) is the first such server. Results of its
`search_papers`, `related_papers` and `get_paper` tools render as paper cards
(`apps/web/src/components/workspace/paper-cards.tsx`) with **Save to workspace** (a `save_paper`
call through `/api/tools`, a proposal inside a knowledge node), **Ask about this**, **PDF**
and **Page**. The built-in `paper-search` skill gives Claude the same steps without the chip.

## File references in answers

Claude's answers can point at a file, or at lines in it, and a click opens them in the middle
pane. A reference is a plain Markdown link to the workspace path, with a GitHub-style line
fragment (the format Claude Code uses in IDEs):

| Claude writes | A click opens |
| --- | --- |
| `[welcome.md](notes/welcome.md)` | the file |
| `[welcome.md:12](notes/welcome.md#L12)` | the file at line 12 |
| `[welcome.md:12-18](notes/welcome.md#L12-L18)` | the file at lines 12–18 |

Paths are relative to the place the user is in (the experiment, else the node, else the
workspace root), as the file list shows them; lines are 1-based and inclusive. The preview
highlights the paragraphs, list items, table rows or code blocks the lines belong to, and the
editor selects the lines themselves. Links to files that aren't in the workspace show greyed
out, and web links work as before.

Claude learns the format from the system prompt (`services/agent/agent/prompt.py`), and file content
reaches it with numbered lines (the open file in context, and `read_file`), so it can
cite them. The contract lives in `apps/web/src/components/workspace/file-refs.ts`, whose parser also
accepts `#L12-18` and `notes/welcome.md:12`.

## Chat history

Each user's chats are kept on the server, so they come back after a reload or a restart
(issue #91). The chat pane's history button lists them, newest first, named after the first
question; each can be opened again, renamed, archived or deleted.

- `apps/web/src/lib/chat-runner.ts` is the CopilotKit runtime's runner. A live run streams from memory
  (so reconnecting mid-run works); when it finishes, its compacted AG-UI events and the
  messages after it are saved. Opening a chat replays its saved runs in chronological
  batches. The chat displays the latest 12 turns first. **Show earlier messages**
  reveals older turns in groups of 12. The runtime keeps the complete conversation
  for edits, tools and later replies, so the total replay still grows with the history.
- Every saved run has a beginning and one end, so a reopened chat says what happened to each
  turn. A run that fails before the agent opens it (the agent is unreachable or refuses, or
  the run is stopped first) is still saved with `RUN_STARTED` and the user message it added,
  followed by its one `RUN_ERROR`. A stopped run ends with `RUN_FINISHED` and
  `outcome: {"type": "cancelled"}`, and a run the agent finished with
  `outcome: {"type": "success"}`. A `RUN_FINISHED` without `outcome` was saved before this:
  a stop could be saved that way, so it is never read as an empty reply.
  `apps/web/src/lib/chat-turn-outcome.ts` reads a chat's events, streamed or replayed, into
  turns (a turn can span several runs, when the browser answers a tool call) and how each
  ended. It also reads the runs saved before.
- The runner logs one line per run when it ends, `[chat] run {...}`, on stdout (stderr when
  the run failed): the run's id, the agent, the model the browser asked for (`null` for the
  agent's default), `outcome` (`completed`, `empty`, `cancelled` or `error`), the error's
  code and class, whether the agent opened the run, whether it continued a turn, whether it
  had text, how many tool calls, whether it was saved, and how long it took. It holds no
  message text, tool argument or result, error message, user or chat id.
- What the Python chat agent logs during a run starts with `[run <id>]`, the same id
  (`services/agent/agent/run_log.py`). A run that ends with an error gets a line with its code.
- The Python chat agent adds workspace context to the model's input. Its AG-UI events
  echo the original user text and attachments so the chat history preserves what the user sent.
- `apps/web/src/lib/chat-store.ts` saves them through the API server's `/chats` API
  (`services/api/api/chats.py`) when
  it has storage, else in this process's memory (lost on restart, still one history per
  user).
- Starting a run reads the last run ID and current message IDs. Its saved `RUN_STARTED`
  event holds the new messages. In PostgreSQL, each distinct snapshot message is kept once
  per chat, in `chat_snapshot_messages`. The API restores each snapshot's message order
  and membership before replay. Older runs with complete events are also readable.
  Upgrade all API instances before sending chats from the updated web app. The
  migration is additive. Once the upgraded API writes snapshot references, run
  history needs an API version that can read them.
- `apps/web/src/lib/chat-routes.ts` answers the runtime's thread routes (`/api/copilotkit/threads…`)
  for the signed-in user; `apps/web/src/components/workspace/chat-history.tsx` is the list.
- A chat belongs to the user who started it. Nobody else lists, opens, continues or stops it,
  workspace owners included; with row-level security Postgres enforces this too. Storage
  tokens (MCP servers, remote backends) can't reach chats. The follow-up chips' `suggester`
  runs are not kept.
- A user can share a read-only copy of a chat with people and groups in its workspace
  (issue #465, `services/api/api/chat_shares.py`, `044_chat_shares.sql`). The copy lives in
  `chat_shares`, apart from the chat, so the owner-only rule above does not change.
  `shared_messages` builds it from the saved messages and keeps only what it knows is fine to
  share: the user's text, each turn's answer (its text after the last step, so a turn
  stopped during a step has none) and the names of its steps. `GET /chats/<id>/share` previews it, and `PUT` names the preview's
  `version` and the share it `replaces`, by id and revision, so nobody shares messages they
  haven't seen. The copy stays as it was until the owner makes a new one. `chat_shares_with`
  is the one rule for who a copy is shared with, used by the queries and by row-level
  security; a copy closes while its owner isn't a member of the workspace. In the web app,
  `chat-share-dialog.tsx` shares, and `shared-chat-view.tsx` shows a copy in the chat pane
  while the URL names one (`?shared_chat_id=`). It renders someone else's text as untrusted:
  no raw HTML, and images only as links.
- With `CPK_INTELLIGENCE_API_KEY` set, CopilotKit Intelligence keeps threads instead.

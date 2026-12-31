# Personalized memory

With `MEMORY=on` and server storage, Claude keeps short notes about each user across chats
(issue #93, experimental). A note is markdown with a name, a one-line description and a
type (`profile`, `preference`, `project`, `feedback`, `reference`), the same shape as Claude
Code's memory files and `SKILL.md`.

- `services/api/api/memory.py` keeps them (tables from `018_memory.sql`). Each note belongs
  to one user; nobody else reads it, workspace owners included, and with row-level security
  Postgres enforces this too. Every change is a version. Claude's changes and reads are also
  `memory_events`, which is what Undo works from. When Claude deletes a note, it is only
  archived; when the user deletes one, it is gone for good, with its versions.
- `services/agent/agent/memory.py` gives a chat run the user's memory, unless memory is off for them
  or the chat is incognito. The system prompt gets an index of the notes (one line each,
  the most recently used first, within 6,000 characters). Claude gets `memory_view`,
  `memory_search`, `memory_save`, `memory_edit` and `memory_delete`. Each read or change
  goes to the browser as an AG-UI custom event `memory`.
- `services/api/api/memory_routes.py` serves `/memory`, the user's own notes, settings, undo and
  `.zip` export. The app forwards `/api/memory` to it. Without `MEMORY=on` or storage it
  answers 404, and the app hides memory.
- `apps/web/src/components/workspace/memory.tsx` has the Memory view (list, on/off, export), the note
  editor in the middle pane (versions, restore, archive, delete) and the line under the
  chat input. That line shows what Claude used and changed this turn, with Undo, and the
  incognito toggle.
- Learning (`019_memory_learning.sql`). Memory mode is `on`, `ask` or `off`. In `ask`
  mode, and in any run that has used a tool other than the memory tools (a `PreToolUse`
  hook marks the run, since files, web pages and MCP results may carry injected text),
  Claude's saves, edits and deletes become proposals in `memory_inbox` instead. The user
  accepts or rejects them in the Memory view; accepting applies the change against the
  version it was made on, or reports a conflict. Three more cases count as having read
  outside content, because the text is in the conversation without a tool call in that run:
  the run's context holds workspace text (the open file, a selection, an experiment's
  details or report; `agent/place.py`), an earlier run of the same chat used such a
  tool (api-py reads the chat's saved messages, so a backend can't forget to say so), and
  an Auto shared note is in the prompt. In practice a save made directly, with Undo, is
  one from a chat about the user's own words.
- `services/api/api/memory_learn.py` is the background learner. Every minute it picks chats idle
  for `MEMORY_IDLE_MINUTES` (default 10) and at most 3 days old, not incognito, whose
  owner has memory on or ask, and asks a small model (`MEMORY_MODEL`, else the follow-up
  chips' model) for at most 5 changes to the notes, covering new facts, duplicates,
  contradictions and stale notes. Changes apply directly in `on` mode (with Undo, listed
  under "Recent changes by Claude") or go to the inbox in `ask` mode. A chat in which
  Claude read outside content is learned from as in `ask` mode, since its replies may
  repeat text from there.
  `memory_learned_chats` records how far each chat was learned. The same row is the
  claim that keeps two API server processes off one chat, and it carries the error when a
  try fails: a failed or abandoned try is retried every 30 minutes for 6 hours after the
  chat went quiet, then given up. `MEMORY_LEARN=off` turns it off.
- Shared memory (`020_shared_memory.sql`, `services/api/api/shared_memory.py`): notes for
  the workspace, a knowledge node (and everything below it) or a group (and its
  sub-groups). `shared_memory_rank` decides who reads and edits each place from the
  grants: anyone with a grant in the workspace reads its notes and editors of the
  workspace root edit them; a node's readers and editors likewise; a group's members
  (and workspace owners) read and edit its notes, in the group's own workspace only. A run gets the workspace's notes, its
  user's groups' and those of the node the user is in and the nodes above it (the
  browser's place in `forwardedProps`). Each note is Auto (in the prompt's index),
  Manual (only `memory_search` finds it) or Off, for everyone (set by its editors) and
  per person. Claude addresses a shared note as `shared:<id>`; reading one counts as
  outside content for the inbox guard, and `memory_save`, `memory_edit` and
  `memory_delete` on one, or `memory_save` with `scope: workspace | node`, only propose:
  someone who edits the place accepts or rejects it in the Memory view, and accepting
  credits the author. A person shares one of their own notes by copying it (a
  snapshot, checked before it goes): directly where they edit, else as a proposal.
- Memory packs (`021_memory_packs.sql`, `services/api/api/memory_packs.py`): a place's
  own shared notes published to the hub (one per deployment, like skills) as immutable,
  numbered versions, by an owner of the workspace who edits the place. Whoever publishes a name first owns it; unchanged notes add no
  version, and each version is scanned like a skill. A place's editors
  install a pack pinned to a version: its notes become the place's shared notes with
  `pack_install_id` set, Manual for everyone, and read-only (the API and Claude's
  proposals refuse to change them). Moving the install to another version updates the
  notes in place and keeps their modes; uninstalling deletes them; forking clears
  `pack_install_id` so they become the place's own. Hub admins (`HUB_ADMINS`) verify
  versions; the publisher or an admin yanks one, which keeps existing installs but blocks
  new ones. Each of these is in the audit log (`pack.publish`, `pack.install`, ...), with
  the place it was done in. The Memory view lists installs, and the hub opens in the middle pane.
- Import (`services/api/api/memory_import.py`, `POST /memory/import`): notes with front matter
  (this app's `.zip` export, Claude Code memory files) are read as they are; other text,
  such as ChatGPT's or Claude's memory pasted in, goes to `MEMORY_MODEL`, which sorts it
  into notes and merges it with the user's own (at most 30). Every note goes to the
  inbox (`source = 'import'`), never straight into memory. Without a model the text
  becomes one note.
- Outside MCP servers (`memoryAccess`, `/memory/agent` in `services/api/api/memory_agent.py`):
  a run with memory sends such servers an `X-Knowledge-Memory` token naming the user,
  the chat and its node. With it, a server gets the chat's memory prompt and runs the
  same `memory_*` tools as Claude, with the run marked as having read outside
  content, so every change waits in the inbox. Events reach the browser through the
  live run of that chat (`trackLiveRun`).
- Search by meaning (`services/api/api/memory_agent.py`): when the API server runs an embedding
  model for file search (`storage.semantic` is ready), `memory_search` also lists notes
  close in meaning that the words missed, under "Close in meaning". Note vectors are
  kept in the server's memory only (an LRU of 5,000, keyed by the model and the note's
  text), so nothing derived from private notes is stored and a changed note is simply
  embedded again. With `EMBEDDING_BASE_URL` the notes' text (up to 2,000 characters each)
  goes to that API to be embedded: api-py warns about it at startup, and the Memory panel
  names the host (`searchSentTo` in `GET /memory`).
- Past chats (`search_chats` and the chat lines in `services/api/api/chats.py`): runs with
  memory and chat history get `chats_search` (the user's own chats with the query's
  words in their name or in what the user and Claude said, tool output left out) and
  `chats_read` (a chat in parts of 12,000 characters). Incognito chats and the chat
  asking are never results. Using either marks the run as having read outside content,
  since earlier chats may hold text from files or web pages. Outside MCP servers don't
  get these tools.
- Not yet: suggesting notes become skills or knowledge nodes.

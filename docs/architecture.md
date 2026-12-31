# Architecture

The browser renders a Next.js workspace. CopilotKit's runtime route connects to an AG-UI
chat agent: by default the Python chat agent (`services/agent`, port 9300), which runs
the Claude Agent SDK. With `AGENT_URL` set, the chat goes to a remote backend's
`/agent/report` instead ([Remote agent backend](remote-agent.md)), and each run carries the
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

This page first describes the workspace features (skills, runs, actions, the chat),
then [file storage](#file-storage) and its access rules, and finally the
[boundaries to keep](#boundaries-when-changing-code) when changing code.

## Workspace features

### Skills

Skills are `SKILL.md` folders in the [Claude Code / Agent Skills](https://docs.claude.com/en/docs/agents-and-tools/agent-skills/overview)
layout. Claude gets the built-in ones (in the built-in [plugins](#plugins), `services/api/plugins/`), skills installed from the
[skill hub](#skill-hub), and the workspace's own `skills/<name>/` and `plugins/<name>/skills/<name>/`
at the root (with [file storage](#file-storage)); a workspace skill hides a hub or built-in one of the same name.
In the **Plugins** view (the rail's puzzle icon) each one is set to:

- **Auto:** Claude uses it when it fits, and `/name` runs it.
- **Manual:** only when you type `/name` in the chat.
- **Off:** not available.

The Plugins view filters by MCP (plugins with servers), Skills (including those
in MCP plugins), or Auto (your effective settings before chat overrides). With six or more
skills and servers in total, search by name, slash command, description, argument hint or
server label. Filters leave drafts and pending reviews visible.

Each sidebar card shows a plugin's (or standalone workspace skill's) name, a one-line
summary, component badges (skills, MCP status, scripts), source label, and a 2-state
On/Off switch. Selecting a card opens the **Plugin Inspector** tab (`::plugin:<id>`) in
the middle pane with full scope controls, a two-column breakdown of bundled skills and MCP
servers, and package actions (Export, Publish, Update diff, Fork, Remove or Delete).
**Browse hub** opens the **Plugin Hub** (`::plugin-hub`) in the middle pane as a
master-detail catalog (stacked with a Back button on narrow screens) for browsing,
installing, diff review, and Hub Admin MCP server approvals.

A mode can be chosen at three levels in the Plugin Inspector, and the most specific one
applies: **for everyone** (set by editors and owners of the workspace root; shown read-only
to members), **yours** (with "(default)" to go back), and **this chat**. Turning a plugin
Off from the sidebar switch sets the plugin Off for you and clears conflicting active
per-skill overrides; turning it back On restores defaults when they enable it. Modes are
kept by the skill's name or plugin id, and go when the skill is deleted or uninstalled.
Installing from the hub also clears any left under the names it adds, so a hub skill
starts Manual; updating an install (except for skills it drops) and forking it keep them.
Anyone who can read a skill can use it; adding or changing one
takes edit access to the workspace's `skills/` (or `plugins/`) folder. When Claude writes a skill, or
any file under `plugins/`, it becomes a proposed change that someone with edit access accepts, and
Claude never turns skills on or off.
Clicking **Edit in Studio** (or any bundled skill) inside the Plugin Inspector—or clicking **New plugin** in the Plugins sidebar—opens the unified **Plugin Studio** tab in the middle pane (`GET /api/plugins/<id>/detail`), presenting an SOP-first editor with progressive disclosure for Package info and MCP servers, supporting files, safety scan flags, diffs, and raw Source beside the chat, and syncing unsaved edits to Claude as `openPlugin`. Standalone legacy `skills/<name>/` folders remain editable in-place via **Skill Studio** (`GET /api/skills/<name>/detail`, `openSkill`) with one-click upgrade to an Agent Plugins 1.0 package under `plugins/<name>/` (retiring the standalone folder once saved or approved so the upgraded plugin takes effect). SOP fields keep spaces and line breaks while you type. The read-only SOP view and `SKILL.md` previews show single line breaks. Other Markdown files keep normal paragraph wrapping. Before an editor approves a proposed skill (whether standalone under `skills/<name>/` or bundled under `plugins/<plugin>/skills/<name>/`), its author can pin their own draft snapshot for one chat (`PUT|DELETE /api/skills/<name>/try`, `034_skill_draft_trials.sql`) to test `/name` in that chat only; non-editor drafts never run scripts.

Typing `/` in the chat lists the skills you can run; the line under the
input says which skills are on and which ones the current turn used. By default skills are
instructions only: no shell, and `!` commands in a SKILL.md are not run. The chat agent copies
each user's skills into their run folder (under `AGENT_PY_WORKDIR`, default a temp
folder), and only `/name` for one of those skills reaches the SDK as a command.

#### Skill scripts

A deployment can let skills run the scripts they ship (`scripts/`, `*.py`, `*.sh`, ...) with
`SKILL_SCRIPTS=on` on the chat agent (`services/agent/agent/scripts.py`). A run whose skills include one with scripts then
gets the SDK's Bash tool, always inside the SDK's sandbox (bubblewrap on Linux, which the agent
host must have; the run fails rather than run a command unsandboxed):

- **No network**: commands can't reach the internet, other hosts or the agent's own ports.
- **Files**: writes only in the user's run folder, and not to its skills, its workspace copy
  (below) or the files the SDK reads as instructions there (`CLAUDE.md`, `CLAUDE.local.md`,
  `.mcp.json`), and in a temp folder that only runs in that folder share. Reads are limited to
  those, the system's programs and libraries (`/usr`, `/bin`, `/lib` and a few files in `/etc`)
  and what `SKILL_SCRIPTS_ALLOW_READ` names (comma-separated absolute paths). The agent's own
  folder (code, `.env`), its home (including the SDK's chat history), other users' run folders,
  the usual secret mounts (`/run/secrets`, `/var/run/secrets`, `/etc/secrets`) and
  `SKILL_SCRIPTS_DENY_READ` stay closed even inside those. Other processes,
  the agent's included, aren't visible. On macOS, which is for development, only this last
  list is closed and the rest of the disk can be read.
- **No instructions**: a `CLAUDE.md` or rules file a script leaves in a subfolder is not read
  (`claudeMdExcludes`).
- **No limits of its own**: CPU, memory and disk are the container's
  ([Deployment](deployment.md#skill-scripts)).
- **No secrets**: the run's environment keeps only basics such as `PATH`, `HOME`, the locale and
  the model, so no `DATABASE_URL`, `AUTH_SECRET`, S3 or proxy settings. The SDK itself needs an
  API key, and its commands would inherit it, so the run gets a stand-in key that only a proxy
  inside the agent accepts (`agent/keyproxy.py`, on 127.0.0.1); the proxy sends requests on
  to Anthropic with the real key. The Python SDK can only add to the environment Claude Code inherits from agent-py, so agent-py passes every other
  variable as an empty string, and drops its own virtualenv from `PATH`.

Commands run without a permission prompt because they're sandboxed; `!` commands in a SKILL.md
stay off. The Plugins view marks a skill with scripts with a terminal icon when they run, and a
warning when they don't. Python or other interpreters the scripts need must be installed on the
agent host.

#### Working folder

With file storage, each user's run folder also holds `workspace/`, a read-only copy of every
file that user can read in the workspace (`services/agent/agent/workdir.py`), so the SDK's built-in tools work on
the workspace like on a local project:

- **Layout**: `workspace/root/` is the workspace root, `workspace/nodes/<tech>/<module>/...`
  the knowledge nodes by name (child nodes as subfolders), `workspace/experiments/<title> (<id>)/`
  each experiment the user can see. `workspace/.places.json` maps each folder to its node or
  experiment id and the user's role, and lists files left out.
- **Sync**: at the start of each run, through the user's own session (the same permission checks
  and row security as the file tools; agent-py goes through the storage API with the run's
  token). Only files whose content changed are downloaded; deleted
  ones are removed. It is a snapshot: changes made during a run show up in the next one.
  A run Claude starts in the turn gets its linked inputs copied to `run-inputs/<run id>/`
  (the exact versions the run read, which the snapshot may predate); the next sync drops
  them, since the run's own folder then holds them.
  `AGENT_WORKDIR_MAX_MB` (default 500) caps the copy, smallest files first, and
  `AGENT_WORKDIR_MAX_FILE_MB` (default 25) leaves out larger files.
  Files Claude Code would take for its own instructions wherever it finds them are left
  out too (`CLAUDE.md`, `CLAUDE.local.md`, `.mcp.json`, and anything under a `.claude`
  folder): in the copy they would be a member's text speaking as the server. Claude still
  reads them as ordinary files with `read_file`.
  A run folder that no run has used for `AGENT_WORKDIR_IDLE_HOURS` (default 24) is removed
  when another run starts, so a copy doesn't stay on disk long after its user stopped
  chatting, or lost access. The next run makes a fresh one.
  One run at a time works in a run folder: a run in a second chat of the same user and
  workspace waits for the first to end (Stop in the waiting chat ends the wait), because
  each run rewrites the folder's skills, copy and `run-inputs/`. Stop in the running chat
  ends that run's Claude Code process: it drops the request it has at the model and asks
  nothing more, and the chat and the folder are free once it is gone (within a second;
  some 12 seconds for a process that does not react), so a message sent right after Stop
  never runs beside the old one. Runs of other users, and
  of the same user in another workspace, are in other folders and don't wait.
  With login, a run's tokens are signed when it is sent, so it waits for at most half of
  the life they have left (30 minutes with the default `STORAGE_TOKEN_SECONDS`) and then
  ends asking for the message to be sent again.
- **Tools**: Claude gets Read, Glob and Grep, which a hook confines to the run folder (links out
  of it included), since they don't run in the sandbox. Bash still comes only with skill scripts,
  sandboxed as above; scripts can read `workspace/` but not change it.
- **Writing back**: changes still go through `write_file` / `edit_file`, so the user's role decides,
  writes in a node or to skills become proposals and every write is a version. `save_file` stores
  a file a script made in the run folder (a plot, a CSV) the same way.

`AGENT_WORKDIR=off` turns the copy and those tools off.

### Skill hub

With file storage, a deployment has one hub (`011_skill_hub.sql`; since `036_hub_plugins.sql` its
tables are `hub_plugins`, `hub_plugin_versions`, `plugin_installs` and `hub_plugin_reports`), opened
with **Browse hub** in the Plugins view. Each entry is a [plugin](#plugins): a workspace plugin
(`plugins/<name>/`, published from its header with all its skills), or one workspace skill published
on its own, which is a one-skill plugin. A version's `layout` says which (`plugin` or `skill`); every
version published before plugins is a skill, and everything below applies to both:

- **Publish** (owners of the workspace root) snapshots a workspace skill or plugin as the next numbered
  version. A version never changes: its files are stored as blobs by content hash, and
  publishing unchanged files adds no version. Whoever publishes a name first owns it on the hub.
- **Install** (editors) pins a version for the whole workspace. Hub skills start as **Manual**,
  so someone else's instructions reach Claude only when a user runs `/name`, until someone
  makes them Auto. A newer version shows as **Update to vN** on the skill's row.
- **Fork** (editors) copies the installed version into `skills/<name>/` (a plugin into
  `plugins/<name>/`) to change it there, and removes the install it replaces.
- **Export** downloads any skill as a `.zip` in the Agent Skills layout (`<name>/SKILL.md`, ...),
  which Claude Code reads too; **Import .zip** (editors) adds one as `skills/<name>/`, asking
  before it replaces a folder that exists. A skill may have up to 200 files and 5 MB.

Trust (`012_hub_trust.sql`) helps people decide what to install:

- **Publish check**: each version is scanned as it's published (`services/api/api/skills.py`) for
  scripts, links and network commands, large or binary files, hidden text (invisible characters,
  HTML comments, long encoded runs) and instructions such as "ignore previous instructions" or
  "don't tell the user". Flags show on the hub and before an update; they warn, they don't block,
  and a clean check doesn't mean a skill is safe.
- **Verified**: hub admins mark a version as checked. Admins are the users listed in
  `HUB_ADMINS` (emails or login subjects), plus the built-in user when there is no login. A new
  version starts unverified.
- **Reports**: anyone can report a skill; its publisher and the hub admins see open reports, and
  admins dismiss them. Each person has one open report per skill.
- **Yank**: a skill's publisher or an admin can yank a version. It can't be newly installed,
  and "latest" skips it; workspaces that have it keep it working, with a warning to update or
  remove it.
- **Update diffs**: **Update to vN** first shows the file-by-file diff and the new version's
  flags, and updates only when confirmed.

Claude has no tools for the hub: installing, publishing and forking are the user's own
actions. `GET /api/hub?q=` lists and searches (each entry says its `kind` and `skills`),
`GET /api/hub/<name>?version=` shows a version's SKILL.md (a plugin's README.md, else its first
skill's), `POST /api/hub {skill}` or `{plugin}` publishes, `PUT|DELETE /api/hub/<name>/install` installs
(`{version?}`) or removes, `POST /api/hub/<name>/fork` forks, and `GET /api/skills/<name>/export`
and `POST /api/skills/import?replace=1` move `.zip` files. For trust:
`GET /api/hub/<name>/diff?from=&to=`, `POST /api/hub/<name>/verify {version, verified}`,
`POST /api/hub/<name>/yank {version, yanked, reason?}`, `POST /api/hub/<name>/reports
{reason, version?}`, `DELETE /api/hub/<name>/reports?id=` and, for a plugin's own servers,
`POST /api/hub/<name>/servers {server, url, approved, access?}`.

### Plugins

A plugin is what people switch on: skills and the MCP servers they use, in one folder in
[Claude Code's plugin layout](https://code.claude.com/docs/en/plugins) (issue #360):

```
papers/
  .claude-plugin/plugin.json   {"name": "papers", "description": "...", "chatroom": {"servers": {"papers": {}}}}
  skills/paper-search/SKILL.md
```

`chatroom.servers` names the deployment's servers (`MCP_SERVERS`) the plugin's skills use. A hub
plugin may also bring servers of its own in `.mcp.json`; those wait for a hub admin's approval
([below](#a-plugins-own-servers)), so only the operator and the hub admins decide what Claude
connects to. The built-in plugins are in `services/api/plugins/` (`BUILTIN_PLUGINS_DIR`), one
per built-in skill, plus `papers`, which joins the `paper-search` skill with the `papers`
server. `GET /plugins` (`services/api/api/plugin_catalog.py`) lists a user's plugins:

| Source | What it holds |
| --- | --- |
| Built-in | its skills (unless a hub or workspace skill of the same name hides them) and the servers it names; one `MCP_SERVERS` lacks is marked as not configured |
| Deployment | each `MCP_SERVERS` server no built-in plugin names, on its own |
| Hub | each installed hub plugin with its skills (a skill published on its own is a plugin of its own) and its own servers, approved or awaiting approval |
| Workspace | each `plugins/<name>/` folder with a `.claude-plugin/plugin.json`, and the `skills/` folder as one plugin named `skills` |

Each skill in `GET /skills` names its plugin (`plugin`, e.g. `builtin:papers`). Without file
storage there are no skills to serve, but the "+" menu still works, so `GET /plugins` then
lists only the plugins with a configured server. A deployment that set `BUILTIN_SKILLS_DIR` (a
folder of skill folders, as before plugins) keeps those skills, each as a built-in plugin of
its own. The Plugins view groups the skills under their plugin and shows each plugin's servers and whether they
are in the "+" menu; the `/` menu names the plugin beside a skill whose name differs from it.

A plugin has the same modes as a skill (Auto, Manual, Off) at the same three levels: everyone
in the workspace (editors set it), you, and one chat (`PUT /plugins/{id}`, kept in
`plugin_settings` and `chat_plugin_settings`). A plugin's mode reaches each of its skills
and servers: across levels the chat's wins, then yours, then everyone's, and at one level a
skill's own choice wins over its plugin's. With no choice anywhere, a skill has its default
and a server its `ui.mode` (Auto without one). For a server, Auto means its tools are in
every run, Manual only in chats where its chip is on, and Off in no run and not in the "+"
menu. `GET /plugins/run` (below) leaves out what is off. The workspace's own
`skills/` folder (`workspace:skills`) has no switch in the UI, so nobody turns off all of the
team's skills by accident. One set before still applies, and the Plugins view and Settings
show it with a way to clear it.

A workspace's own plugins are its `plugins/<name>/` folders (`workspace:<name>`;
the name `skills` is the `skills/` folder's), supporting both **Agent Plugins 1.0** (root
`plugin.json` + optional `mcp.json`) and **Claude Code's layout** (`.claude-plugin/plugin.json` +
optional `.mcp.json`); when both manifests are present, root `plugin.json` takes precedence.
Their skills are `skills/<name>/` inside them; a skill whose name `skills/` or an earlier plugin
(by folder) already has is left out. Their `chatroom.servers` is not read for deployment servers,
and the servers in their `mcp.json` / `.mcp.json` are listed but never run:
they run once the plugin is published to the hub and a hub admin approves them. Files under `plugins/` are of kind
`skill`, so Claude's changes to them are proposals, as under `skills/`. "Import .zip" in the
Plugins view (`POST /skills/import`) takes a plugin in either Agent Plugins 1.0 or Claude Code
layout as well as a skill: a zip with `plugin.json` or `.claude-plugin/plugin.json` at its top or
in one folder goes to `plugins/<name>/`, each
`commands/<name>.md` becomes the skill `skills/<name>/SKILL.md` with `disable-model-invocation: true`
(a slash command people start, as Claude Code's commands are), and a plugin with `hooks/`,
`hooks.json`, `.lsp.json`, or `hooks`, `mcpServers` or `lspServers` in `plugin.json` is refused,
since this app runs none of them (its MCP servers belong in `mcp.json` or `.mcp.json`). Each
plugin's Export (`GET /plugins/{id}/export`) downloads it as a `.zip`: a workspace or hub plugin as
its folder is, any other as a `plugin.json` and its skills. `GET /plugins/{id}/detail` returns a
plugin's files, detected manifest format (`agent-plugins`, `claude-code`, or `none`), and safety
scan flags for **Plugin Studio** (`::plugin-studio` / `::plugin-studio:<id>`), where users author
new Agent Plugins 1.0 packages (manifest, bundled SOP skills, and remote MCP servers), edit
workspace plugins, review proposals, and inspect read-only built-in or hub packages.

#### A plugin's own servers

A plugin's `mcp.json` (Agent Plugins 1.0, optional `$schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json"`,
`type: "streamable-http" | "http" | "sse"`, normalized to `"http"` for Claude Agent SDK runs) or
`.mcp.json` (`{"mcpServers": {"<name>": {"type": "http" | "sse", "url": "...",
"headers": {...}}}}`, at most 8) declares MCP servers of its own. `chatroom.servers` (or
`extensions.chatroom.servers` / `extensions["io.knowledge-chatroom"].servers` in Agent Plugins 1.0
`plugin.json`) may ask for the user's tokens for each: `{"<name>": {"access": ["identity",
"storage", "memory"]}}`. Only remote servers with a literal URL and headers are accepted on
import and publish: a command (`stdio`), `${VAR}`, duplicate case-insensitive headers, or an
`X-Knowledge-*` header is refused, since those would run on, read, or speak for the agent's host,
and stay with `MCP_SERVERS`.

On the hub (`037_hub_server_approvals.sql`) such a server is held: it is in no run and gets
no token until a hub admin approves that server of that plugin at that exact URL, granting at
most the tokens a version asks for (`POST /api/hub/<name>/servers {server, url, approved,
access}`). A version that moves it to another URL waits again. Each hub entry counts its
servers awaiting approval (`serversAwaiting`), and `GET /api/hub?awaiting=servers` lists those
entries, which admins open with **Servers to approve** in the hub browser; a version's page
shows its servers with what they ask for and were granted. An installed plugin's approved
servers join `GET /plugins/run` while the plugin is Auto (they have no "+" menu entry, and new
installs start Manual), each with the tokens both granted and asked for by the installed
version, and never under a name `MCP_SERVERS` or another plugin already uses. The API server
doesn't call them itself.

### Runs are experiments

A **run** is an experiment (see Experiments below) with a report: its `report.md`. There
is no separate run folder or mode (issue #82):

- The **Experiments** view (from the place switcher at the top of the Files view) lists
  the runs where you are and below it. At the
  workspace root that is every run you can see, so the app name in the title bar goes there.
  **+** starts a run where you are (a fork of the node's files, or an empty run at the root),
  and **Compare** opens the **Runs** tab: one row per Run, grouped by experiment, with its
  state, place, who started it and every parameter and result as a column (an experiment
  that hasn't run is one row). Archived Runs show only when asked for.
- The experiment panel lists its **Runs**, newest first (`runs-section.tsx`). **New run**
  starts one from the planned parameters, editable first, while none is running. Opening a
  Run shows the parameters it ran with, its results (recorded with **Finish run** while it
  runs), where it came from, and its files as recorded, each readable as it was and marked
  when the working copy differs. From there: **Run again**, **Rerun as your own**,
  **Archive** and **Delete** (with Undo, and **Recently deleted** under the list).
- Opening a run moves the workspace into it and opens its report, unless one of its files is
  already open. Claude gets it as `currentExperiment`, with its state and report.
- A run's **state** says how far it got (ready, running, done, failed), apart from its
  **status**, which says who sees it (draft, shared, archived).
- The run you're in is in the URL (`/?experiment_id=<id>`), so links open a run directly and
  back/forward move between runs. A link to one that isn't there, or isn't shared with you,
  shows a no-access page that names nothing about it, and drops out of the URL once you go
  somewhere else. A link without a workspace (`/?experiment_id=`) opens in the workspace
  of yours that the run is in. Links made before `experiment_id` (`?experiment=<id>`)
  still open their run and are rewritten to `?experiment_id=`; old `?run=` links are dropped.

- **Runs Claude starts** (`create_experiment`, `services/api/api/session.py` `start_run`)
  begin in state running. The files the run works from are its **inputs**: each is linked
  in under `inputs/`, at the version it had then and sharing its stored bytes, so
  later changes to the original don't change what the run read, and promoting the run never
  proposes them back. Starting one needs view access where it goes and read access to each
  input; it is a draft of the signed-in user's, and Claude writes only into runs that user
  authored. `finish_run` records the results and ends it (done or failed).
- **Provenance**: the run records who started it and when, the chat it came from, the
  model, the skill it followed (name, source, hub version, and a hash of its files), the
  agent and Claude Agent SDK versions, and each input's original place, version and
  SHA-256 (`experiments.provenance`, migration `016_run_provenance.sql`; set by the agent
  only, never by the API). The run's `report.md` carries the same record in its front
  matter, refreshed when the results are set (`services/api/api/run_report.py`), and the
  run panel shows it under **Provenance**, with the inputs to open. While it runs, each
  version of its `models/general_rules.md` that its agent or a tool reads is recorded
  (`GET /runs/<id>/reads`), and at the end the record keeps those reads and the
  version present then, so it says which Rules were read (see
  [run-evidence.md](run-evidence.md)).
- **Reruns** (`create_experiment` with `rerunOf`, `Session.rerun`): a new run in the same
  place with the old run's parameters and hypothesis, and its inputs read from its `inputs/`
  at the content (SHA-256) its provenance records, even if they were edited since (#187),
  unless changed (including `node`, to rerun elsewhere; `inputs` reads files at their current
  versions). A recorded input that is gone fails the rerun rather than read other content. The old run stays as it ended; a finished run can't be
  finished again with other results. The new run's provenance and front matter name the old
  one (`rerun_of`) by id only, since the old run may be a draft its viewers can't see; the
  panel links back to it for those who can see it.
- **Analysis** is the built-in `analysis` skill (`services/api/plugins/analysis/skills/analysis/`, Auto by default):
  Claude starts a run with the user's files as inputs, reads them from the run, writes the
  report from `reference/report-template.md` and records the results. With
  `SKILL_SCRIPTS=on` it can also profile the run's copy of CSV inputs with its
  `scripts/profile.py` (plain Python 3: per-column counts, missing values, numeric statistics,
  top values) and save what
  scripts make into the run. Long analyses still run within one chat turn; background jobs
  with progress are a later step.

Runs need server storage; a browser-only workspace has none.

Input drift, reading past versions, recording which Rules a run read, and restoring deleted
Experiments are specified in [run-evidence.md](run-evidence.md) (#267).
Making a Run its own record under an Experiment, and importing a folder as an Experiment, are
specified in [experiment-runs.md](experiment-runs.md). In storage, a **Run** is now its own
record (`runs`, migration `029_runs.sql`, `services/api/api/runs.py`):

- Each Run has a number in its Experiment, an optional label, the parameters it ran with,
  its results, state and provenance, and the Rules reads made while it ran (`run_reads.run_id`).
  The Experiment's own `params` are its planned parameters.
- When a Run finishes, it records every file of the Experiment as it is then (path, version,
  SHA-256, size). File versions never change, so the record keeps pointing at what the run read
  and wrote while the working files stay editable; nothing is copied. `GET /runs/<id>/files/<path>`
  serves a recorded version.
- A finished Run can't change, for anyone: a trigger refuses its parameters, results, state,
  provenance and record. Its label, archiving and deletion can still change.
- One Run of an Experiment runs at a time (a partial unique index); a second start answers 409
  with the number of the one running, since runs share the working files.
- Who sees and works on Runs follows the Experiment (row security through `experiment_access`).
  Deleting is a soft delete with restore, refused while the run is running. Claude starts and
  finishes Runs but doesn't archive, delete or restore them.
- The migration gives every Experiment in state running, done or failed a Run 1 with its
  parameters, results, provenance and reads; a finished one's record is taken then and marked
  `migration`. A rerun's `rerunOf` also names the Run 1 it reran (`{id, run}`).
- `POST /experiments/runs` makes an Experiment and its Run 1 together, and
  `POST /experiments/<id>/inputs` links files into an Experiment (and its running Run). An
  Experiment's `state`, `results` and `provenance` mirror its latest live Run's, and
  `latestRun` is that Run's id. A `PATCH` to done or failed with no running Run,
  and an upload marked finished, add a finished Run. Results typed into an Experiment before
  it ever ran become a finished Run 1, labelled "Recorded by hand", when its first Run starts,
  so the new Run doesn't replace them.
- A finish ends the Run it was meant for (`experiments.finish_target`, under the Experiment's
  row lock): `POST /runs/<id>/finish` names it, and a `PATCH` of the Experiment's state ends the
  running Run only when the caller started it. A
  repeat of how the caller's latest finished Run ended is a retry, answered without change, so
  a finish retried after someone starts the next Run doesn't end that one (409 `running`).
- Run changes reach the event stream as `{op: "run", change, id, experiment, node}`, followed
  by the Experiment's update event, for whoever can see the Experiment.
- **Import folder as Experiment** (`POST /experiments/import`, `api/imports.py`) makes an
  Experiment of a folder already in the workspace without sending its bytes again: each file
  is copied in at its path relative to the folder, sharing its stored bytes and starting a
  history of its own; a `params.json` at the folder's top gives the planned parameters.
  `?preview` answers what it would do. **Move** also deletes the files it imported (never
  ones left out; a file changed since the listing stops the import, 412), and a
  **pointer** leaves an `EXPERIMENT.md` there naming the Experiment, never in place of one
  the folder keeps (412, `exists`; Move takes the folder's own in); both need edit access
  where the folder is. A folder in a restricted node imported to outside it needs Full access
  on that node. Storage tokens can't import. In Files, a folder's **Import as Experiment**
  button opens the preview (`import-folder-dialog.tsx`): title, hypothesis, destination,
  who sees it, the planned parameters, the files with their sizes and any left out, and a
  note when a restriction travels; Move and the pointer are off, saying why, without edit
  access. Importing moves you into the new Experiment.

### Actions

When the current place has actions, the Files view ends with a foldable **Actions** block
(like VS Code's Outline and Timeline sections):

| Action | Place | Role | Does |
| --- | --- | --- | --- |
| **Generate Rules** → **Open Rules** | Experiment | editor to generate, viewer to open | without the run's `models/general_rules.md`: asks the rules API once, writes the file and opens it; once it exists: opens it. Deleting the file brings back Generate Rules |
| **Similarity** | Process node (when `SIMILARITY_PROVIDER` is configured) | viewer | opens the **Similar processes** tab for the current process node |

Actions are entries in one registry (`apps/web/src/components/workspace/actions.tsx`), each with an
id, an optional `applies(ctx)` predicate, the role it needs, whether Claude may run it, a
`view(ctx)` that gives its label, icon and state, and a `run(ctx)` that acts only through the
workbench contract and the file API. One runner serves the block and Claude: it refuses disabled,
unauthorized or already-running actions, so a double click never runs one twice.

The role is the user's role in the run: editor for its author while it isn't archived, viewer
for everyone else who can see it. A viewer sees Generate Rules disabled, with a tooltip saying
why, and Claude acting for them gets the same refusal. The server checks again: any write,
rename or delete needs editor.

#### Rules API

Generate Rules gets JSON from `GET /api/rules?run=<title>&experiment=<id>` (the run's title
and experiment id). The Next.js server forwards that to `RULES_API_URL` (`GET
<url>?run=<title>&experiment=<id>`), so the API's address stays off the browser. Without
`RULES_API_URL` it answers with a built-in mock (`apps/web/src/lib/rules-mock.ts`), which is also served
at `/api/mock/rules`. The mock's answer has `"sample": true`, so the file opens with a **Sample output**
note, the notice says the rules aren't results from the experiment, and so does what Claude gets back.
The answer looks like this:

```json
{ "run": "etch-2026-10-01", "generatedAt": "2026-10-08T00:00:00.000Z",
  "rules": [{ "id": "R1", "title": "…", "condition": "…", "action": "…", "confidence": 0.93 }] }
```

A fixed transform (`apps/web/src/components/workspace/rules.ts`, unit tested) turns it into a markdown
table. It is an ordinary file of the run, so roles decide what happens to it, as for every
file: the run's author (while it isn't archived) may edit, rename or delete it, and everyone
else who can see the run may read it. Claude acts with the user's role, and never deletes
files. Once the file is gone, the action reads Generate Rules again and asks the API afresh.

While the file exists, the API isn't called again. The button is disabled while it works, and a lock
shared by the browser's tabs, plus a check with the server just before the call, stops a
second tab from asking again. The write only creates (`If-None-Match: *`), so even two
browsers can't overwrite the file.

### Workbench contract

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

### Chat suggestions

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

### Agent steps in the chat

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

### Questions in the chat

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

### Tool chips and paper search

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
[Development](development.md#outside-mcp-servers).

Paper search (`services/papers-mcp`) is the first such server. Results of its
`search_papers`, `related_papers` and `get_paper` tools render as paper cards
(`apps/web/src/components/workspace/paper-cards.tsx`) with **Save to workspace** (a `save_paper`
call through `/api/tools`, a proposal inside a knowledge node), **Ask about this**, **PDF**
and **Page**. The built-in `paper-search` skill gives Claude the same steps without the chip.

### Chat history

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

### Personalized memory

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

### File previews

Markdown, code and CSV/TSV previews use the editor pane's width. Markdown stops at 1440 px
to keep long lines readable. Wide tables scroll horizontally inside the preview.
The button beside Preview / Edit switches to a narrow reading column (768 px). The browser
remembers the choice across files and workspaces.

### File references in answers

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

## File storage

Workspace files can live in Postgres + an S3-compatible object store instead of
the browser (see issue #4). It is optional; without
`DATABASE_URL` the app runs as before.

For local setup, see [Development](development.md).

- **Postgres** (15 or newer) holds the file tree, every version of every file, and who
  wrote it (`services/api/migrations`). Migrations run when the Python API
  server starts, under an advisory lock; with `MIGRATIONS=off` it waits for another
  process to apply them instead: another server, or `python -m api.migrate` as a deploy
  step. Until then `/health` answers 503 with `database: "behind"`.
- **Object store** holds the bytes, keyed by their sha256, so identical content is
  stored once and old versions stay readable. Any S3-compatible store works:
  SeaweedFS or Garage self-hosted, or AWS S3, Cloudflare R2, Backblaze B2.
- **API**: the API server serves `/files` and Next.js forwards `/api/files/*` to it.
  `GET /api/files` lists files, `GET|PUT|DELETE /api/files/<path>` reads, writes
  (request body = bytes) and deletes one, `PATCH /api/files/<path>` with `{"path": ...}`
  renames it within the same place (history kept; 412 when the name is taken),
  `?versions` returns its history, `?version=<id>` reads one of that file's own versions
  (any other id is a 404), and
  `GET /api/files?watch` streams every change as server-sent events (Postgres
  LISTEN/NOTIFY, so it works across processes). A stream never skips a change: when it
  can't check one against the user's access, falls 1000 changes behind, or the server's own
  events connection breaks, it ends, and the browser reconnects and lists the files again.
  A `PUT` with `If-None-Match: *` only creates
  (412 if the file exists), and one with `If-Match: "<sha256>"` only replaces that version
  (412 with the version it is now). `PUT`, `PATCH` and `DELETE` need write access to the place (403
  otherwise); files have no permissions of their own beyond that. Login is optional (see below); keep the API server's and chat agent's ports private in either mode.
- **Knowledge tree**: files live at the workspace root or in a node of a tree whose levels
  are data (`node_types`, seeded as tech › module › loop › process). Nodes are stored with
  Postgres `ltree`, and the database checks that each node sits exactly one level below its
  parent. Each node has its own files. `GET|POST /api/nodes` lists and adds nodes,
  `GET|PATCH|DELETE /api/nodes/<id>` reads (with its ancestors), renames and deletes one
  (with everything below it), and every `/api/files` route takes `?node=<id>`. A node can be
  restricted (`/api/nodes/<id>/restriction`), which stops grants above it from reaching it;
  `/api/nodes/<id>/access` says who can open a node and why
  ([Restricted Knowledge nodes](restricted-knowledge.md)).
- **Experiments**: anyone who can view a node (usually a process) can fork it into an
  experiment. The experiment gets its own copy of the node's file list, pointing at the same
  stored bytes, and from then on every change, by the user or by Claude, stays in the
  experiment. Anyone with a role at the workspace root can also start one there, which
  starts empty (`015_runs.sql`). An experiment with a report is a run (above). It records a hypothesis, parameters and results as JSON, so the experiments on
  one node compare side by side. A draft is seen only by its author; shared and archived ones
  by everyone who can view the node; only the author changes it, and an archived one is read
  only until restored. Its `state` (ready, running, done, failed) says how far the run got.
  `GET|POST /api/experiments` lists (optionally `?node=<id>`, or `?node=root`) and forks
  (`nodeId: null` for the root), `GET|PATCH|DELETE /api/experiments/<id>` reads, changes and deletes
  one (`GET /api/experiments?deleted=1` and `POST /api/experiments/<id>/restore` undo a delete,
  [Run evidence](run-evidence.md)), and every `/api/files` route takes `?experiment=<id>`. In the Knowledge view,
  experiments sit under their node (root ones under Workspace) with their status and state,
  and the Experiment tab holds the details and a comparison table. Its author brings its results to the node by proposing them (below).
- **Proposed changes**: a change to a node's file can wait for review instead of landing at
  once (`008_proposals.sql`). Claude's edits in a node arrive this way, as do the skills
  Claude writes at the workspace root (`skills/<name>/`), and so does an
  experiment's work when its author proposes it from the Experiment tab (only files the
  experiment changed, so a proposal never undoes someone else's later work on the node).
  Anyone who can view a node may propose; editors there accept or reject in the Proposed
  changes tab, which shows each one as a diff against the file as it is now, and accepting
  writes it as the file's next version, credited to whoever proposed it. Proposing again
  revises your open proposal. So that nobody accepts something they haven't seen, an accept
  names what its reviewer looked at (`{sha256, base}`: the proposed content, and the file it
  was compared with): if the proposal was revised or the file changed meanwhile, the answer is
  409, nothing is written, and the tab loads the diff again. `GET /api/proposals` lists open ones (`?node=`,
  `?experiment=`, `?status=`), `PUT /api/files/<path>?node=<id>&propose` proposes, `POST
  /api/proposals {experimentId, paths?, note?}` promotes an experiment, and `POST
  /api/proposals/<id>/accept|reject|withdraw` decides.
- **Search**: every text file is indexed when it is written (`006_search.sql`): its text is
  split into passages and stored once per distinct content, so versions, experiment copies and
  duplicates share one entry. `GET /api/search?q=<text>` finds the files you can read whose
  words (with their forms, so etch finds etching) or exact text (part numbers, CJK) or path
  match, with the passage that matched. `&scope=<node id>` keeps to one node and everything
  below it, and `&near=<node id>` or `&experiment=<id>` ranks files near there first. Files
  stored before search existed are indexed in the background when the API server starts. The
  Search view in the left rail searches as you type and opens a result where it lives.
- **Search by meaning**: with pgvector in Postgres (the `docker compose` image has it), a
  small multilingual embedding model (`Xenova/multilingual-e5-small`, MIT) runs inside the
  API server, so nothing leaves your server. It downloads once (about 120 MB, to
  `~/.cache/knowledge-chatroom/models` or `EMBEDDING_CACHE_DIR`), then embeds every passage
  in the background, and search also finds passages close in meaning ("chamber wall
  buildup" finds "polymer deposition on the liner"), marked "Similar meaning". Word
  matches still rank first; "quotes" or -word ask for exact words only. Without pgvector,
  or with `EMBEDDING_MODEL=off`, search matches words. Changing `EMBEDDING_MODEL` re-embeds
  everything. To use a model you host (behind LiteLLM, vLLM or Ollama) or an online API
  (OpenRouter, OpenAI) instead, set `EMBEDDING_BASE_URL` to its OpenAI-compatible base
  (`…/v1`), `EMBEDDING_API_KEY`, and `EMBEDDING_MODEL` to the name it knows; optional
  `EMBEDDING_DIMENSIONS` asks for shorter vectors. pgvector indexes up to 2000 dimensions,
  so longer vectors are compared one by one (fine for small workspaces). Each model scores
  similarity differently, so tune `SEARCH_MIN_SIMILARITY` (default 0.5, 0.82 for E5).
  A search embeds its query before it takes a database connection and waits at most 10
  seconds for it, then matches words only, so a slow embeddings API can't use up the pool.
  When servers with different models share a database (a rolling change of
  `EMBEDDING_MODEL`), the one whose model is no longer the recorded one stops embedding
  and searches by words until it is restarted with the same model.
- **Access**: users belong to groups in an org tree (company › dept › team), and a grant
  gives a user or group a role on a node and everything below it, or on the whole
  workspace. Roles are additive: viewer reads; editor also writes and deletes files (a deleted
  file keeps its history) and adds and renames nodes; owner also deletes nodes and manages
  grants. Whoever adds a node becomes its owner, so they can delete or share what they
  made. A grant to a group covers members of its sub-groups too.
  The API (`/api/access`: users, groups and members, grants, audit log) and Claude's tools
  check access in one place (`services/api/api/session.py`), and every change is written to
  `audit_log` with who made it and whether Claude made it for them. Without login there is
  one built-in user who owns everything, so nothing changes for a single-user setup.
- **Login** (optional): set `AUTH_MODE=oidc`, `AUTH_SECRET` (the same value for the app and the agent, at least
  32 characters, e.g. `openssl rand -hex 32`) and an OpenID Connect provider (`OIDC_ISSUER`,
  `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` if the client has one; Keycloak, Authentik, Google,
  Entra ID and others work). Register `<APP_URL>/api/auth/callback` as the redirect URI, and
  set `APP_URL` (required in production; https unless on localhost). `AUTH_MODE=local` runs
  without login; a production server with neither refuses to start rather than guess
  (`packages/contracts/src/auth-mode.ts`). Users then sign in before the workspace
  opens; `api` keeps the sign-in (`services/api/api/login_sessions.py`), the app names it in a signed
  cookie and signs each request it forwards to the agent
  (`X-Knowledge-User`, valid for five minutes), so the agent port must stay private. The first
  person to sign in owns the workspace and shares nodes from the title bar's Share button
  (people show up there once they have signed in). A workspace's Owners and Admins also get an
  **Admin** panel next to Share (`apps/web/src/components/workspace/admin.tsx`): its members with
  their last activity and their access (set in place), the groups and their members, the
  pipelines, the changes in the audit log by kind and by who made them, and the workspace's
  name and archiving. Viewers get the files read only, and
  Claude's tools in a chat act as the person chatting.
- **Pipelines** (`PIPELINES=on`): work that runs on its own (an import, a nightly
  analysis) gets a named pipeline with keys instead of a person's login
  ([Pipeline identities](pipeline-identities.md)). A pipeline acts for its owner, narrowed to
  its places and operations (`services/api/api/pipelines.py`, and `Session.reaches`
  for the places). The web app takes a key as `Authorization: Bearer kcp_...` on the files,
  nodes, experiments, runs, search and proposals routes only, and forwards it as
  `X-Knowledge-Pipeline` (`apps/web/src/lib/agent-proxy.ts`). api-py looks the key's hash up
  on every request, so a revoked key, a revoked pipeline or an owner who left stops the next
  one. Each Run records what started it, what it ran as and what authorized it
  (`provenance.execution`), and the audit log credits the pipeline.
- **Database-enforced access**: file and node queries made for a user run in Postgres as
  the restricted role `knowledge_user`, with row-level security policies
  (`services/api/migrations/004_row_security.sql`, `005_experiments.sql` for
  experiments and `006_search.sql` for indexed text) that apply the same grants. If a
  check in the app were ever missed, Postgres would still refuse. The migration creates the
  role when the database user may (`CREATEROLE` or superuser, as with `docker compose`);
  otherwise the API server logs that row-level security is off, `/health` answers
  `rowSecurity: "off"`, and an admin can enable it with
  `CREATE ROLE knowledge_user NOLOGIN; GRANT knowledge_user TO <app user>;` before the next
  start. With `ROW_SECURITY=required` the server doesn't serve storage in that state: `/health`
  answers 503 until the role is granted (it checks again every few seconds).
  The server grants the role its privileges only when its database account owns the tables;
  otherwise `python -m api.migrate` does, with the schema's account, and the server checks
  them and refuses storage while one is missing. `ROW_SECURITY_ROLE` names another restricted
  role that the database's admins manage; nothing is granted to it. The app's own work
  outside a user's transaction (indexer, learner, workspace lookups) runs as the login, which
  sees every row: as the tables' owner by default, or through the `<table>_service` policies
  (`038_service_policy.sql`, `current_user = session_user`) for an account that only reads
  and writes data. A user's transaction has switched role, so only the per-user policies
  apply to it.
- **Reports** (`services/api/api/reports.py`, `047_reports.sql`, `048_report_chats.sql`): problems and ideas people
  send from inside the app, for the platform admins ([Reports](reports.md)). They belong to
  no workspace, and their screenshots are kept apart from files so they can be deleted. One about a chat reply
  can carry its question and answer, which the browser sends when the person ticks them.
- **Download links**: set `S3_PUBLIC_URL` to the object store's address as browsers reach it
  (e.g. `http://localhost:8333` with `docker compose`, or `https://s3.<region>.amazonaws.com`)
  and images and other binary files download straight from the store. After the access
  check, the API answers with a redirect to a signed link that works for five minutes.
  Text files are still served by the app, which the editor reads them through.
  The editor pane shows images, PDFs, audio and video from those links; when the
  browser can't load one (the store unreachable from the browser, or a format it can't
  show, like HEIC) it says so and offers Open and Download instead of a broken image.
- **Claude** gets `list_nodes`, `create_node`, `list_files`, `read_file`, `search_files`,
  `write_file`, `edit_file`, `list_experiments`, `create_experiment`, `start_run`, `finish_run`,
  `update_experiment` and `propose_experiment` tools on the chat agent
  (`services/agent/agent/workspace.py`), so it works with files even when no browser tab is open.
  The file tools take a `node` or an `experiment`; the chat context says where the user is,
  and inside an experiment Claude writes only there. `read_file` takes `offset`/`limit` in
  lines (and `column` for lines longer than one read) and returns at most 50,000 characters
  per call, saying where to continue, so long
  files are read in pages. `edit_file` replaces one exact piece of text (or every occurrence
  with `replaceAll`) instead of rewriting the whole file, which keeps chats within smaller
  models' windows (issue #126); in a node, edits in a row build on Claude's open proposal.
  Its writes are versions authored by the
  agent; in a knowledge node they are proposed changes until someone accepts them.
- **UI**: on load the workspace checks `/api/files`. If it answers, files load from the
  server, edits save there (debounced), and the change stream brings in Claude's writes and
  edits from other tabs. Without login, the first visit to an empty server uploads this
  browser's files.
  A save names the version it replaces (`If-Match` with the sha256 last seen), so two people
  editing one file don't overwrite each other: the second save answers 412, the editor keeps
  the edits unsaved and asks which version to keep (Compare shows both), and the other one
  stays in the file's history. A write without `If-Match` (an upload, Claude's writes, an
  API client that doesn't send it) replaces the file as before.
  The place switcher at the top of the Files view opens the Knowledge view, which shows
  the tree (with the Experiments view beside it); clicking a node moves the workspace
  there (the title bar shows where you are), and each node keeps its own open tabs.
  If it doesn't answer, everything stays in localStorage and the browser-side file tools
  are used instead. That fallback is only for a page with no server behind it: when the
  user is signed in, or the server named the workspace, the page keeps loading, says
  "Storage unreachable" and asks again every few seconds, so edits are never made to a
  browser copy that would not be uploaded.
- **Tests**: `pnpm test:conformance` and the api-py tests require `TEST_DATABASE_URL` and
  `S3_ENDPOINT`; they reset a disposable test database. See [Testing](testing.md).


## Boundaries when changing code

Preserve `useWorkspace()` and `useWorkbench()` consumers while extracting internal
logic. Place identifiers distinguish root, node and experiment (`x:<id>`); never
key a pending save only by file path. Navigation must flush the place being left,
and late network responses must not overwrite another place's files. Local edits
and in-flight writes take priority over incoming SSE updates.

Experiments are persisted forks of a node's file list (or empty, at the workspace root). A
run is an experiment with a report; there is no other kind of run.
Coordinate changes with the feature PR stack before introducing new semantics.

## File contracts and validation

`packages/contracts/src/files.ts` and `packages/contracts/src/storage-contract.ts` have no React, database or SDK
imports. File metadata and committed events use one transport definition on both
sides; the browser validates lists, PUT responses and SSE messages before use.
Transport timestamps are date strings, with hashes and sizes.
Local files hold numeric timestamps and text or binary data/HTTP URLs instead.

The storage API's HTTP contract (`/files`, `/nodes`, `/experiments`, `/search`,
`/proposals`, `/chats`, `/access`), and that of the API server's other routes
(`/memory`, `/skills`, `/hub`, `/tools`, `/suggest`, `/identity/public-key`, `/health`), is written
down in
`packages/contracts/openapi/storage.yaml`, the source of truth that a Python storage
service has to match (issue #169). `pnpm -C packages/contracts openapi` generates
`src/generated/storage-api.ts` from it, and the Quality workflow fails when that file
is out of date. The chat run itself (`POST /`) is AG-UI's contract, not this one.
`pnpm test:conformance` checks the running API server's real
answers against the spec, operation by operation ([Testing](testing.md)). Python gets
pydantic models from the same spec: `knowledge_chatroom.api` in `packages/knowledge`,
written by `uv run datamodel-codegen` there, one model per schema and one per operation's
inline request or answer (`ListChatsResponse`, `SetSkillModeRequest`). The Quality workflow
fails when they are out of date, and the Storage tests workflow parses every request and
answer of the conformance run into them. When a route changes, change the spec, regenerate
the TypeScript and Python models and change the conformance suite in the same PR.

Path normalization, kinds and MIME inference are shared. SVG is intentionally
readable as text by agent tools, while browser previews/uploads retain image URLs.
Both sides use the same helper with an explicit SVG policy. Unknown event variants
are ignored; reconnect still refreshes the server list.

Local workspace/tab payloads are structurally validated. Invalid local file data
is rejected and preserved under `knowledge-chatroom.workspace.v1.invalid` before
replacement; if that backup cannot be written, the original value is retained.
Valid existing v1 files/tabs remain compatible, including the read-only flag older versions saved
(now ignored).

`workspace/save-scheduler.ts` owns debounce timers, ordered per-place/path write
chains, in-flight/failed protection, observed server hashes (each save names the one it
replaces) and save conflicts: a file whose save was refused is protected like a failed
draft, and nothing more is sent for it, until the user keeps their copy or takes the server's. The provider injects
its current mode/place/files and the PUT transport; the scheduler has no React or
HTTP imports. Pure tests use a controlled clock and delayed/failing writes. The
provider retains storage bootstrap, SSE routing and reconciliation, which depend
on navigation and the current UI state. `flush()` captures pending content before
navigation; `settle()` additionally waits and rejects unresolved/failed saves
before fork/archive/promote operations.

`file-focus.ts` holds pure selection, citation/reveal and open-count transitions.
`use-file-focus.ts` clears selection when the active tab changes, including changes
caused by close/delete/resync. Opening even the same citation creates a fresh
reveal signal; editing its file invalidates its line range. Navigation clears
selection/reveal without resetting the open counter. The provider keeps the public
`selection`, `setSelection`, `reveal` and `openCount` fields unchanged.

`use-place-navigation.ts` owns location state, per-place tab restoration and the
flush-before-switch sequence. Its pure `place-navigation.ts` coordinator rejects
older list responses once a newer move is requested. `use-workspace-catalog.ts`
owns tree/experiment/proposal/account metadata and catalog refreshes.
`workspace-context.ts` derives the current experiment/node, lineage and UI role
from that metadata, including read-only archived experiments. Account fetching
remains in storage bootstrap so its existing cancellation and seeding policy stay
together. SSE routing and feature commands still orchestrate these smaller units
through the provider; `useWorkspace()`/`useWorkbench()` remain unchanged.

# Skills and plugins

What Claude can be given in a workspace: skills, the hub they are shared through, and plugins,
which join skills with the MCP servers they use.

## Skills

Skills are `SKILL.md` folders in the [Claude Code / Agent Skills](https://docs.claude.com/en/docs/agents-and-tools/agent-skills/overview)
layout. Claude gets the built-in ones (in the built-in [plugins](#plugins), `services/api/plugins/`), skills installed from the
[skill hub](#skill-hub), and the workspace's own `skills/<name>/` and `plugins/<name>/skills/<name>/`
at the root (with [file storage](storage.md)); a workspace skill hides a hub or built-in one of the same name.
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
Clicking any skill inside the Plugin Inspector (or **New skill**) opens the **Skill Studio** tab in the middle pane
(`GET /api/skills/<name>/detail`), showing its SOP sections, supporting files, safety scan
flags, diffs and raw `SKILL.md` beside the chat, and syncing unsaved edits to Claude as
`openSkill`. SOP fields keep spaces and line breaks while you type. The read-only SOP view
and `SKILL.md` previews show single line breaks. Other Markdown files keep normal paragraph
wrapping. Before an editor approves a proposed skill, its author can pin their own draft
snapshot for one chat (`PUT|DELETE /api/skills/<name>/try`, `034_skill_draft_trials.sql`) to
test `/name` in that chat only; non-editor drafts never run scripts.

Typing `/` in the chat lists the skills you can run; the line under the
input says which skills are on and which ones the current turn used. By default skills are
instructions only: no shell, and `!` commands in a SKILL.md are not run. The chat agent copies
each user's skills into their run folder (under `AGENT_PY_WORKDIR`, default a temp
folder), and only `/name` for one of those skills reaches the SDK as a command.

### Skill scripts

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
  ([Deployment](../operate/deployment.md#skill-scripts)).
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

### Working folder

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

## Skill hub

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

## Plugins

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

### A plugin's own servers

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

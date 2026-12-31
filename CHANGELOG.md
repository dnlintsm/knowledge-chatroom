# Changelog

## 0.6.0

You can share a chat with people in your workspace, report a problem without leaving the app,
and read announcements in it. Platform admins are managed in the app, and a workspace in one
Admin panel. MCP servers can take Keycloak access tokens, and the app gets one for each user.
Plugins have a studio, a calmer sidebar and the Agent Plugins 1.0 layout. A reply that fails,
stops or comes back empty says so in its place. Six database migrations run on start.

### Upgrading from 0.5.0

- Back up the database and the bucket first. Six migrations run when the API server starts,
  `044_chat_shares.sql` to `049_announcements.sql`. They add tables, and change nothing
  about who can read what.
- Upgrade `api`, `agent` and the UI together, or `api` first. Until they are too, an older
  `agent` can't finish an experiment it created, and an older UI doesn't show which Rules a
  run read, since both use routes this release removes.
- These routes are gone, as 0.5.0 announced:

  | Removed | Use instead |
  | --- | --- |
  | `POST /experiments/{id}/finish` | `POST /runs/{id}/finish` |
  | `GET /experiments/{id}/reads` | `GET /runs/{id}/reads` |
  | `GET /skills/run` | `GET /plugins/run`, with a chat run's storage token |

  An Experiment's new `latestRun` field is the id of its latest Run, also in the answer that
  starts one. A remote backend that followed step 5 of [docs/remote-agent.md](docs/integrate/remote-agent.md) finishes its runs
  by the old route, so change it before you upgrade.
- Claude's `set_experiment_results` tool is gone with them: `finish_run` does the same by the
  Run's id. If a skill of your own names the old tool, change it.
- **What stays, although 0.5.0 said it would go.** `POST /experiments/runs` and
  `POST /experiments/{id}/inputs`, because nothing else starts an Experiment with its inputs
  and first Run in one step, or adds inputs to a Run that is going; they are no longer marked
  deprecated. An Experiment's `state`, `results` and `provenance`, which its lists show. And
  the move of saved browser state into the default workspace, because it also carries over the
  notes of an app that ran without server storage until now.
- If `ROW_SECURITY_ROLE` names a role your database's admins manage, and it doesn't get
  privileges on new tables by default
  ([Deployment](docs/operate/deployment.md#separate-schema-and-data-accounts)), grant it
  `SELECT, INSERT, UPDATE, DELETE` on `chat_shares`, `SELECT, INSERT, DELETE` on
  `chat_share_access`, and `SELECT, INSERT` on `reports` and `report_attachments`. Storage
  isn't served (503) until it has them.
- Reports need a reader: name at least one person in `PLATFORM_ADMINS`. In a bucket that keeps
  versions, deleting a report's screenshots for good needs `s3:ListBucketVersions` and
  `s3:DeleteObjectVersion`.
- Taking someone out of `PLATFORM_ADMINS` no longer removes the role if they were also added
  on the page: remove them there too.
- Set `tokenExchange` on a server in `MCP_SERVERS` only once every `api` is on 0.6.0; an older
  one ignores it and calls the server without the user's token. People who signed in before
  you turn it on sign in once more.
- `papers-mcp`, `lab-tools` and servers copied from `mcp-template` now refuse a call, with
  login on, when its storage or memory token is invalid or names another user than the call
  (#463). The app's own calls always carry one user's tokens.
- `pnpm env:check` lists the new optional settings: `MCP_CALLER_TOKENS`, `OIDC_AUDIENCE`,
  `OIDC_OFFLINE_ACCESS`, `REFRESH_TOKEN_KEYS` and `REPORT_RETENTION_DAYS`.
  `pnpm env:upgrade` appends them commented out. No setting was removed.

### Added

- **Sharing a chat** (#465): **Share** in a chat's header gives people and groups in the
  workspace a read-only copy, at a link. It holds your messages, the final answers and the
  names of the steps, and never tool results, thinking, attachments or memory. You see exactly
  what they will see first, and can update the copy, change who has it or stop sharing. Chat
  history has "Shared with me". An answer can quote a file its reader can't open, and nothing
  detects that, so the preview is the safeguard. Not offered when `CPK_INTELLIGENCE_API_KEY`
  keeps the chats.
- **Report a problem** (#471): a button above Settings sends the platform admins a problem or
  an idea, with up to three screenshots and technical details you can leave out. A reply that
  failed has a **Report** link, which can add that question and answer if you tick it, and a
  page that crashed offers one too. **My reports** shows what became of yours. Admins handle
  them at `/platform/reports`, with a status, the version it was fixed in, a private note, and
  a draft to paste into a GitHub issue. Nothing is sent outside your deployment. Screenshots
  and chat text are deleted `REPORT_RETENTION_DAYS` (90) after a report is closed. See
  [Reports](docs/operate/reports.md).
- **Announcements** (#476): platform admins write a short message for everyone, Info or
  Maintenance with its times, and it shows as a banner on every open page until it ends. Closing
  one closes it for you everywhere.
- **Platform admins in the app** (#472): the ones `PLATFORM_ADMINS` names add and remove others
  on `/platform`, by the email they signed in with. Its Activity lists who changed what. It
  opens from the workspace switcher ("Platform admin", before "Workspace inventory") and from
  Settings.
- **MCP servers can take Keycloak access tokens** (#451): `MCP_CALLER_TOKENS` on a first-party
  server accepts the chatroom's tokens (the default), the login provider's access tokens, or
  either, so other clients can call it as a signed-in user.
- **The app gets those tokens for each user** (#451): with `tokenExchange` in a server's
  `MCP_SERVERS` entry, chat runs and the "+" menu call it with the user's own access token, and
  renew it during a long run. Without a token the server isn't contacted, and the answer says
  why beneath. It needs login, a database, the `OIDC_*` settings and `REFRESH_TOKEN_KEYS` on
  `api`. `OIDC_OFFLINE_ACCESS=true` on the UI keeps it working after the provider's session
  ends. See [MCP servers](docs/integrate/mcp-servers.md#tokens-the-chatroom-gets-from-keycloak).
- **Plugin Studio** (#469): make and edit a whole plugin beside the chat: its manifest, its
  skills and its MCP servers, with compare, review, export and publish
  (`GET /plugins/{id}/detail`).
- **Agent Plugins 1.0** (#469): plugins with `plugin.json` and `mcp.json` import, export and
  publish as well as Claude Code's layout. New ones made in the studio use it unless you choose
  the other.
- The app's version is at the bottom of Settings (#479).

### Changed

- **One Admin panel for a workspace** (#472): People, Groups, Pipelines, Activity and Settings
  (rename, archive). People can be searched. Activity is filtered by kind and by who, and goes
  back page by page instead of ending at the latest 200 (`before`, `actor` and `next` on
  `GET /access/audit`).
- **Failed, stopped and empty replies say so in the chat** (#445, #446, #448), live and when it
  is reopened: a short note in place of the reply, or under the part that arrived. Error details
  stay in the logs. A reply you stopped no longer looks like a failure.
- **Plugins in the sidebar are one line each** (#464) with a single on/off switch. A click opens
  the plugin in the middle pane, with its modes, skills, servers and actions. The hub opens
  there too.
- **Similarity is under Actions** (#461) at the bottom of the sidebar on a process, and "New
  chat" is no longer there; it stays in the chat's header.
- The chat header no longer has a second "Hide chat" button (#475).
- What the agent logs during a run starts with `[run <id>]`, and a run that fails gets a line of
  its own (#487).
- Expired sign-ins are deleted every hour, not only when someone signs in (#467).
- An Experiment has `latestRun`, and Claude's `create_experiment` and `list_experiments` give it.

### Fixed

- **Stop ends Claude's work** (#450): before, it only closed the connection, and the engine could
  go on asking the model for minutes and write into the chat late. A message sent right after
  Stop now waits for the old run to be gone.
- An interrupted reply keeps the part that arrived, instead of being replaced by the raw error
  (#449).
- A message whose reply failed before it began is kept in the saved chat (#446).
- After a failed or stopped reply, Claude gets the current state of the workspace again with your
  next message (#447).
- A chat run asks for the user's tokens only for the MCP servers it uses (#462).
- The Memory menu in the composer opens above its button and closes on a click outside (#480).
- The search box's focus ring is no longer cut off by the panel's header (#470).

### Dependencies

- CopilotKit 1.93.1 and AG-UI 1.0.6 (#453), `next` 16.5.3 and `next-intl` 4.17.4 (#454), `mcp`
  2.4.0, `ag-ui-claude-sdk` 0.3.1 and `fastapi` 0.168.3 (#455), `ws` 8.23.4 (#488),
  `concurrently` 10 (#458), and the bundled SeaweedFS 4.59 (#452). `PyJWT` is new, for the MCP
  servers (#463).

### Known limitations

- `tokenExchange` was tried with Keycloak 26.7 only (#467).
- The memory learner reads only the recent part of a long chat (#295).

## 0.5.0

Skills and MCP servers come together as plugins, which a workspace can write, import and
share on the hub, and Skill Studio is a place to write skills as process SOPs. The app speaks
English and Traditional Chinese, Claude can ask you questions in a card, and long chats
reopen faster. A sign-in can be ended, and there is a Helm chart for Kubernetes. The legacy
workspace fallback ends in this release (#345), as 0.3.0 and 0.4.0 announced: requests and
tokens name their workspace, and signing in joins nobody to the default workspace. Thirteen
database migrations run on start.

### Upgrading from 0.4.0

- Back up the database and the bucket first. Thirteen migrations run when the API server
  starts, `032_sign_in_bootstrap_only.sql` to `043_similarity_result_time.sql` (two are
  numbered 034). The ones that need something from you are described below.
- Upgrade `api` first, or `api`, `agent` and the UI together: the new `agent` gets each run's
  skills and MCP servers from it (#360), and the new UI a chat's saved message ids (#356).
- Requests that name no workspace are refused (400, "Name a workspace"). The app always
  names one; a script or client of your own that calls the storage, memory, skills or
  pipelines routes must send `X-Knowledge-Workspace: <workspace id>` (or
  `?workspace=<id>`). `GET /workspaces` lists the ids. Pipeline keys and the app's
  storage and memory tokens already name theirs.
- A storage or memory token without a `ws` claim is refused (401), and
  `POST /identity/mcp-tokens` makes nothing from one. Every token the app has minted since
  0.3.0 carries `ws`, and none lives longer than a day, so only a token you sign yourself
  is affected: sign it again with the workspace's id as `ws`.
- Migration `032_sign_in_bootstrap_only.sql` runs on start: signing in no longer makes
  anyone a Member of the default workspace. The first person to sign in on a new deployment
  still becomes its Owner. Anyone else sees a page saying they aren't in a workspace yet
  until an Owner or Admin adds them (Admin, People, "Add a member", by the email they signed
  in with), so add people before you share with them. Members who joined by signing in
  before this keep their membership, which gives no content access; remove them in People
  if they shouldn't be there.
- Chats started before this release have no record of what they read, so Claude's memory
  changes in them wait in the Memory inbox for review. Chats started after the upgrade save
  directly until they read outside content (an open file, a tool's result).
- Saved browser state from before workspaces still moves into the default workspace once;
  that move goes in 0.6.0.
- The built-in skills moved into built-in plugins (#360): `services/api/skills/<name>/` is
  now `services/api/plugins/<plugin>/skills/<name>/`, read from `BUILTIN_PLUGINS_DIR` (the
  image sets it to `/app/plugins`). A deployment that sets `BUILTIN_SKILLS_DIR` to a folder
  of its own skills keeps them with no change: each becomes a built-in plugin of its own,
  and one with the name of a shipped skill replaces it. The image no longer has
  `/app/skills`, so drop `BUILTIN_SKILLS_DIR=/app/skills` if you copied it from an older
  image's settings.
- `MCP_SERVERS` is read by the API server only (#360): each chat run gets its MCP servers
  from it (`GET /plugins/run`), so the chat agent needs no copy and ignores one. Keep the
  setting on `api`, and on `agent` keep each variable a server names as `${VAR}` in its
  headers or `env`, since `agent` still fills those in. A deployment that set
  `MCP_SERVERS` on `agent` alone must move it to `api`. A remote backend that read its own
  copy can keep doing so, or switch to `GET /plugins/run` ([docs/remote-agent.md](docs/integrate/remote-agent.md), step 8).
- Migrations `033_chat_snapshot_messages.sql` and `034_skill_draft_trials.sql` run on start:
  they add tables for saved chat messages and for trying a skill draft in one chat. Existing
  chats keep working as they are.
- Some older chats show a copy of Claude's workspace note inside your own messages. New ones
  don't (#354). To clean the old ones, run `python -m api.repair_chat_history`, which only
  counts them until you add `--apply`; see
  [Repair older saved chat messages](docs/operate/deployment.md#repair-older-saved-chat-messages)
  for the order to do it in (#355).
- Migration `034_plugin_settings.sql` runs on start: it adds the tables that keep plugin
  modes (for everyone, for each user, and for each chat). Nothing changes until someone sets
  one. With server storage, the "+" chips a browser kept for a chat move to the server the
  next time that chat opens there; chips for chats never opened again are dropped.
- Migration `035_plugin_folders.sql` runs on start: files under a workspace's top-level
  `plugins/` folder become skill files, as under `skills/`. Claude's changes to them are now
  proposals, and the app lists them with the skills. A notes folder of your own named
  `plugins/` at the workspace root changes kind too; move it elsewhere if it isn't a plugin.
- Migration `036_hub_plugins.sql` runs on start: the hub's tables are renamed for plugins
  (`hub_skills` is `hub_plugins`, `hub_skill_versions` is `hub_plugin_versions`,
  `skill_installs` is `plugin_installs`, `hub_skill_reports` is `hub_plugin_reports`). Every
  hub skill stays as it was, a one-skill plugin with the same versions, installs,
  verifications, yanks and reports. Queries of your own against the old table names need
  the new ones.
- Migration `037_hub_server_approvals.sql` runs on start: it adds the table of MCP servers
  that hub admins approved for hub plugins. Nothing runs from it until a hub admin approves
  a server; `MCP_SERVERS` and its servers are unchanged.
- Migration `038_service_policy.sql` runs on start: each table with row-level security gets
  a `<table>_service` policy so the API server's own work outside a signed-in user's
  transaction sees every row when its database account doesn't own the tables (#362).
  Where one account owns them, as by default, nothing changes.
- Migration `039_guards_for_any_restricted_role.sql` runs on start: the triggers that guard
  experiments and their comments recognize a user's own queries by the role switch rather
  than by the name `knowledge_user`, so they also hold under `ROW_SECURITY_ROLE` (#362).
- Migration `040_group_notes_in_workspace.sql` runs on start: a group's shared notes and
  packs belong to the group's own workspace only (#294).
- Only owners of the workspace publish memory packs, as for skills (#294); before, anyone
  who edited a place could. An editor who published a pack can still yank its versions,
  but adds new ones only as an owner. `GET /memory/packs` adds `canPublish`.
- `knowledge_user`'s privileges are granted by `python -m api.migrate`, and by the server only
  when its database account owns the tables (#362). The server now checks them at start and
  refuses to serve storage (503, with the missing privileges in its log) instead of serving
  queries that fail. A deployment where `DATABASE_URL`'s account isn't the tables' owner and
  `rowSecurity` was `"on"` runs `python -m api.migrate` with the owner's account once.
- Changes sent from another site's page are refused (403), with login on or off. Behind a
  proxy that changes the `Host` header, set `APP_URL` to the address people open. Scripts
  are not affected.
- Migration `041_login_sessions.sql` runs on start, and everyone signs in once more:
  sign-ins are kept in the database now, and cookies from before name none. Upgrade `api`
  before or together with the UI; until both are new, a sign-in may have to be repeated.
- Migrations `042_similarity.sql` and `043_similarity_result_time.sql` run on start: they add
  the table that queues and keeps process similarity rankings (#441). It stays empty until
  `SIMILARITY_PROVIDER` is set.
- The run routes 0.4.0 deprecated (`POST /experiments/runs`, `/experiments/{id}/finish`,
  `/reads` and `/inputs`), and an Experiment's `state`, `results` and `provenance`, stay one
  more release. 0.4.0 said this one would remove them; 0.6.0 will.
- The compose file and the chart's bundled database move to Postgres 16.16 with pgvector 1.0.0,
  still on Debian 12 (#421). An existing volume works as it is and keeps the pgvector 0.8
  extension until you run `ALTER EXTENSION vector UPDATE` in it.
- If you set `MCP_SERVER_URL`: an MCP app's widget can now reach only the origins its server
  lists in `_meta.ui.csp` (#434).
- `pnpm env:check` lists six new optional settings: `ASSISTANT_NAME`, `MIGRATION_DATABASE_URL`,
  `ROW_SECURITY_ROLE`, `SIMILARITY_PROVIDER`, `SKILL_SCRIPTS_ALLOW_READ` and
  `UI_DEFAULT_LOCALE`; `pnpm env:upgrade` appends them commented out. No setting was removed.

### Added

- **Sign-ins that can be ended** (#64): signing out ends the sign-in itself, so a copied
  cookie stops working too. Settings has "Sign out everywhere", and a workspace's Owners can
  sign a member out everywhere from Admin. Running chats lose access to files when the
  sign-in behind them ends; what they said is still saved.
- **Shortcuts for hiding files** (#377): Settings, Appearance lists the file types found where
  you are, hidden ones too, and a click hides or shows a type. A folder in Files has "Hide
  this folder", which says which folders and how many files it hides before you confirm, and
  can be undone from the notice or in Settings.
- **English and Traditional Chinese** (#399): Settings, Appearance has a Language choice, kept
  in this browser. It changes the page in place, with your open file and drafts as they were.
  `UI_DEFAULT_LOCALE` (`en` or `zh-TW`) sets the default for everyone else. What people and
  Claude wrote isn't translated, nor are some error details from the API
  ([Interface language](docs/develop/i18n.md)).
- **Skill Studio** (#367): a skill opens in a tab beside the chat as a process SOP (when to
  use it, inputs, steps, output), as a diff or as the raw `SKILL.md`. Start from the current
  chat, a template or questions from Claude, and ask Claude to change one section. **Try draft**
  runs your own draft in one chat before an editor approves it
  (`GET /skills/{name}/detail`, `PUT|DELETE /skills/{name}/try`).
- **Similar processes** (#441), off until `SIMILARITY_PROVIDER` is set: on a process node, Files
  has **Similarity**, which ranks the 5 to 50 most similar processes by the dimensions you
  choose. The search runs in the background, and its ranking is kept for 24 hours. `mock` gives
  sample names; real rankings need a Python module of your own. Everyone who can open the
  process sees the same names, also ones outside their access, so turn it on only where that is
  fine. See [Process similarity](docs/operate/similarity.md) (`GET|POST /nodes/{id}/similarity`).
- **Your own name for the assistant** (#357): `ASSISTANT_NAME`, the same on the UI and `agent`,
  replaces "Claude" in the app and tells Claude its name.
- **Hidden files** (#371, #379): Files has **Hide technical files**, off at first, which hides
  logs, `.jsonl` files and dotfiles and says how many are hidden. Settings, Appearance changes
  which file types and folders it hides, for you in this workspace.
- **Download** (#400): the open file and each file in Files can be downloaded, with edits you
  haven't saved yet.
- **Search and filters in Plugins** (#387): from six skills and servers on, a search box, and
  filters for MCP, Skills and Auto.
- **LiteLLM gateway example** (#419): `examples/litellm-mcp` puts a team's MCP server behind a
  LiteLLM gateway, with a guide to publishing it as a plugin. It hasn't been run against a live
  gateway.
- **MCP server rules and template** (#439): [docs/mcp-servers.md](docs/integrate/mcp-servers.md) says when
  a tool belongs in a first-party server, a team server behind the LiteLLM gateway or a
  vendor's, and the rules every server meets (who is calling, tool schemas and annotations,
  paged results, writes that name what they replace). `services/mcp-template` is a server that follows them, with a test for each:
  copy it to start a new one. `knowledge_chatroom.storage` gains `read()`, which returns a
  file's ETag, and `write(if_match=..., create_only=...)`, which raises `Conflict` instead
  of overwriting a newer version.
- **Questions in the chat** (#397): Claude can ask you before it goes on. When a choice
  changes the result and the workspace doesn't settle it, Claude opens a card in the chat
  with up to four questions, each with a few choices and a box for your own answer. Its turn
  waits for you, and carries on with your answers once you send them, also after a reload.
  Answered cards show your answers, also in a chat reopened from the history. The starter's
  meeting-scheduling demo card is gone. Your answers don't send Claude's memory changes to
  the inbox, unless the turn that asked had read outside content.
- **A chat that read outside content keeps memory changes waiting**: once a turn had an open
  file, a selection or an experiment's report in its context, Claude's memory changes in
  every later turn of that chat wait in the inbox too, also after a reload or a restart of
  the agent. Before, only that turn's did.
- **Memory saves directly again in a clean chat**: CopilotKit's design guidelines for
  generated UI, which every chat run carries, counted as workspace text, so every memory
  change from the browser waited in the inbox. They no longer count.
- **Helm chart** (#374): `infra/helm/knowledge-chatroom` deploys the UI, `api` and `agent`
  to Kubernetes, with a Job for the migrations (the schema owner's login reaches only the
  Job), an Ingress for the UI only, volumes for the agent's sessions, and an optional
  bundled Postgres and SeaweedFS for trials. See [Kubernetes](docs/operate/kubernetes.md).
- **Settings** (#372): a gear at the bottom of the icon rail opens Settings, one place for
  your own choices: your account and Sign out, the theme (Light, Dark or System, now
  remembered in this browser) and Compact or Detailed agent steps, each skill's and
  plugin's mode for you, and your memory mode with Export. Workspace Owners and Admins open
  the Admin panel from it too. It uses the same API calls as the Plugins and Memory views.
- **Separate schema and data accounts** (#362): the API server runs on a Postgres account for
  data only (DML). It leaves the migrations to `python -m api.migrate`, which reads
  `MIGRATION_DATABASE_URL`, the schema's account, and also sets up search by meaning there.
  `ROW_SECURITY_ROLE` names a restricted role the database's admins manage instead of
  `knowledge_user`, so the app grants nothing. See
  [Separate schema and data accounts](docs/operate/deployment.md#separate-schema-and-data-accounts).
- **Plugins** (#360, step 1): the Skills view is the **Plugins** view. Skills are grouped
  under the plugin they come in, with the MCP servers each plugin uses and whether they are
  in the "+" menu; `GET /plugins` lists them and each skill in `GET /skills` names its
  `plugin`. The built-in `papers` plugin joins the `paper-search` skill with the `papers`
  server and says when `MCP_SERVERS` lacks it. Modes and runs are unchanged.
- **`GET /plugins/run`** (#360, step 2): what a chat run gets, its skills and its MCP
  servers (each with Claude Code's config, `${VAR}` unfilled), in one answer and only for
  a chat run's storage token. `GET /skills/run` still answers for one more release.
- **Plugin modes** (#360, step 2): a plugin can be set to Auto, Manual or Off, for you, for
  everyone (editors) or for one chat (`PUT /plugins/{id}`); it applies to each of its skills
  and MCP servers that have no choice of their own at that level. MCP servers can now be
  turned Off: an off server is in no run and not in the "+" menu. With server storage a "+"
  chip is kept with the chat (the chat's Auto for that plugin), so it follows the chat to
  another browser, and `GET /plugins/run` marks it `chipOn` for agents that don't get
  `knowledge_chatroom.tools`.
- **Workspace plugins** (#360, step 3): a workspace's `plugins/<name>/` folders in Claude
  Code's plugin layout are plugins (`workspace:<name>`) with their skills. "Import .zip"
  takes a Claude Code plugin as well as a skill: its slash commands (`commands/`) become
  skills you start with `/name`, and one with hooks or LSP servers is refused (MCP servers:
  see below). Each plugin has an Export (`GET /plugins/{id}/export`) in the same layout. The
  import answer names the `plugin` it went to and the `commands` converted.
- **Plugins on the hub** (#360, step 3): owners publish a workspace plugin from its header in
  the Plugins view (`POST /hub {plugin}`), and editors install, update, fork and remove it
  as one, with its skills. Verify, yank, reports and update diffs work as for skills. Hub
  listings say each entry's `kind` (skill or plugin) and its `skills`, and a version's
  detail names the file it shows (`page`).
- **A plugin's own MCP servers, approved by hub admins** (#360, step 3): a plugin may
  declare remote MCP servers in `.mcp.json` and ask for the user's tokens for them
  (`chatroom.servers.<name>.access`). Import and publish accept them, but no command,
  `${VAR}` or `X-Knowledge-*` header. On the hub each one waits until a hub admin approves
  that server at its exact URL, granting the tokens it gets (`POST /hub/<name>/servers`); a
  new URL waits again. Hub admins find them with **Servers to approve**
  (`GET /hub?awaiting=servers`, `serversAwaiting` on each entry), and a version's detail lists
  its `servers`. Approved servers of an installed plugin join chat runs while the plugin is
  Auto. In the Plugins view each plugin server says whether it is approved, awaiting
  approval, or (in a workspace plugin) runs only once published and approved; `PluginServer`
  adds `approval` and `url`.

### Changed

- **Long chats open faster** (#352): a chat shows its latest 12 turns, with **Show earlier
  messages** for more, and its history loads in batches. A chat's messages are stored once
  instead of again with every turn.
- **HTML previews run their scripts** (#400), in a sandbox that can't reach the app, your
  sign-in or the API. See [SECURITY.md](SECURITY.md).
- **Previews use the pane's width** (#386): Markdown up to 1440 px, code and tables all of it. A
  button beside Preview / Edit switches to a narrow reading column, which this browser remembers.
- **A shorter "+" menu** (#420): attachments, Plugins and slash commands, with the plugins to
  switch on one step in. Saving a workflow as a skill is `/write-skill` or the Plugins view.
- **The chat can be hidden** (#444) on a wide screen, from its header or the title bar, to give
  the editor its room. A running chat goes on, and this browser remembers the choice.
- **No skills line under the composer** (#444): the skills a turn used show under its answer, and
  a skill's mode for this chat is behind "⋯" on its row in Plugins.
- **Detailed steps open for the latest turn only** (#378); earlier turns fold to one line. A
  block you open or close stays that way.
- **Less in the title bar and around messages** (#348, #353): the theme switch moved to the
  account menu, the active icon in the rail folds the sidebar, and the copy button is smaller
  and sits beside the message.
- **Skill scripts work in the agent image, and read less** (#290, #302). The image now has
  bubblewrap and socat; `docker-compose.scripts.yml` and [`docs/kubernetes.md`](docs/operate/kubernetes.md) have the container
  options and limits scripts need. On Linux a script now reads only its run folder and the system's programs, not the
  rest of the disk. If you have `SKILL_SCRIPTS=on` with an interpreter or data
  outside `/usr` (such as `/opt/node`), name it in the new `SKILL_SCRIPTS_ALLOW_READ`.
- **Sample rules say they are a sample** (#298): without `RULES_API_URL`, Generate Rules writes
  built-in example rules. The file, the notice and Claude's result now say they aren't results
  from the experiment. Files generated before keep their text; delete one and generate it again.
- **The starter's leftovers are gone** (#300): the Task board and Claude's `openTaskBoard` and
  `toggleTheme` tools are removed. Todos on a board were kept with its chat and no longer show;
  copy any you need before upgrading. Theme stays in the title bar and in Settings, and Claude
  can still draw pie and bar charts. The browser tab shows the app's own name and icon.
- **A calmer Plugins panel** (#384): each skill takes two lines, with one switch for your own
  mode. The default for everyone, Export, Publish, Fork and Delete moved behind "⋯". Tools and
  packages come first, then workflows, and from eight skills on the groups fold. The switch for
  all workspace skills at once is gone. One that was set still applies, and is shown with a way
  to clear it. Drafts of skills in `plugins/` folders are listed with the other pending ones.

### Fixed

- **Skill modes go with the skill** (#294): deleting or uninstalling a skill clears its Auto,
  Manual and Off choices for everyone, and installing from the hub clears any left under the
  names it adds. Before, an Auto left from a deleted skill turned on a later hub skill of the
  same name. Updating or forking an install keeps them, except for skills the update drops.
- **Memory packs are audited** (#294): publishing, installing, uninstalling, forking,
  verifying and yanking a pack each add an audit entry, as they do for skills
  (`GET /access/audit?kind=pack`).
- A chat keeps your messages as you wrote them, without the workspace note Claude gets with
  them (#354).
- Skill Studio keeps the spaces and line breaks you type (#385).
- Pressing Enter to confirm a Chinese, Japanese or Korean candidate no longer saves a file's or
  node's name early (#401).
- The model picker opens with a click; it needed the button held down (#444).
- Suggested questions follow the chat you switch to, instead of staying from the last one (#444).
- Deleting a chat asks in the app's own dialog instead of the browser's (#444).
- Listing memory packs reads only each pack's latest version (#391).
- Skill scripts of different users shared one temp folder, and a `CLAUDE.md` a script left in a
  subfolder was read as instructions (#290).

### Dependencies

- `next` 16.5.2, with its December security fixes, CopilotKit 1.93.0 and AG-UI 1.0.5 (#434),
  and fixed releases of the packages the JavaScript and Python audits flagged (#388, #393, #412).
- Major versions: `cryptography` 51, `tokenizers` 1.0, `lucide-react` 1.93, `diff` 9 and
  TypeScript 6 (#426, #429, #437, #433, #435). `psycopg` is 3.3.10 or later (#427), and the
  bundled SeaweedFS is 4.58 (#422).
- Dependabot opens grouped updates every week, and CI's actions are pinned by commit (#412).

### Known limitations

- The memory learner reads only the recent part of a long chat (#295).
- A version of a hub plugin or memory pack can be yanked, not unpublished (#294).

## 0.4.0

Experiments grow up: an Experiment is the question and each Run one execution of it, with
the evidence of what it read and ended with, a discussion, and recovery after a delete.
Knowledge nodes can be restricted, and pipelines let programs that run on their own work
in a workspace for their owner. The chat panel is redesigned. Fixes from a review of the
whole repository tighten login, uploads, memory and concurrent saves. The Python services
lose their `-py` names and need Python 3.14. Six database migrations run on start.

### Upgrading from 0.3.0

- Back up the database and the bucket first. Six migrations run when the API server
  starts, in this order: `026_run_reads.sql`, `027_experiment_restore.sql`,
  `028_restricted_nodes.sql`, `029_runs.sql`, `030_pipelines.sql` and `031_comments.sql`.
  None of them changes who can read what: no node starts restricted, and pipelines are off
  until `PIPELINES=on`.
- Migration `029_runs.sql` splits Runs out of Experiments. Every Experiment keeps its id and
  links. One that is running, done or failed gets a Run 1 holding its parameters, results,
  state, provenance and Rules reads; a finished one's file record is marked as taken at the
  migration, since nobody knows what changed after it finished. One that never ran gets no
  Run. A rerun's `rerunOf` becomes `{id, run}`.
- The Python services are renamed (#347): `services/api-py` is `services/api` (module
  `api`), `services/agent-py` is `services/agent` (module `agent`), and
  `packages/knowledge-py` is `packages/knowledge` (still the `knowledge_chatroom` library).
  Change deploy steps and container commands that run `python -m api_py.migrate`,
  `python -m api_py.app` or `python -m agent_py.app` to `python -m api.migrate`,
  `python -m api.app` and `python -m agent.app`, and build paths to the new folders. The
  `API_PY_*` and `AGENT_PY_*` settings, `/var/lib/agent-py` and the compose `agent-py`
  service keep their names.
- The Python services and the `knowledge-chatroom` library now need Python 3.14 (the images
  use `python:3.14-slim`).
- Set `AUTH_MODE` (or `AUTH_SECRET`) on every Python service (#307). The API server refuses
  to start with neither; it used to refuse only with `NODE_ENV=production`, which its image
  never sets. agent-py, papers-mcp and lab-tools with neither `AUTH_MODE` nor
  `KNOWLEDGE_PUBLIC_KEY` refuse to start, and with `AUTH_MODE=oidc` but no key they refuse
  every call. `pnpm dev` passes `AUTH_MODE=local` when `.env` sets no login, and the compose
  demo sets it on every service.
- With OIDC, an email counts only when the provider marks it verified (`email_verified`).
  If your provider verifies emails but sends no such claim (Microsoft Entra ID, for one),
  set `OIDC_ASSUME_EMAIL_VERIFIED=true` on the app before upgrading; otherwise users lose
  their email as sessions renew, and emails in `HUB_ADMINS`, `WORKSPACE_CREATORS` and
  `PLATFORM_ADMINS` stop matching them.
- Set `AGENT_PY_WORKDIR` to a folder that persists. Each chat's link to its Claude Code
  session is now kept there, so Claude remembers a chat across restarts (#335); with the
  default, a new temp folder at every start, it still forgets. Run folders are removed after
  `AGENT_WORKDIR_IDLE_HOURS` (24) without a run, and rebuilt by the next run.
- The app no longer connects every chat to the starter's Excalidraw MCP app server. To keep
  it, set `MCP_SERVER_URL=https://mcp.excalidraw.com/mcp`.
- `TS_AGENT_URL` is gone, with the forwarding it did (#329). A route the API server doesn't
  serve answers 404, as it already did with the setting unset. `pnpm env:upgrade` comments
  it out.
- `pnpm env:check` lists eight new optional settings: `AGENT_PY_WORKDIR`,
  `AGENT_WORKDIR_IDLE_HOURS`, `CHAT_MODELS`, `MCP_SERVER_URL`, `OIDC_ASSUME_EMAIL_VERIFIED`,
  `PIPELINES`, `PIPELINE_KEY_MAX_DAYS` and `ROW_SECURITY`; `pnpm env:upgrade` appends them
  commented out. [Settings](docs/operate/settings.md) describes every setting each process reads.
- Storage API clients:
  - The run routes from before Runs (`POST /experiments/runs`, `/experiments/{id}/finish`,
    `/reads` and `/inputs`) still work in this release, act on the Experiment's latest Run,
    and are deprecated; so are an Experiment's `state`, `results` and `provenance`, which
    mirror its latest live Run's. Move to the `/runs` and `/experiments/{id}/runs` routes:
    the next release removes them.
  - JSON routes read a body only when it is sent as `Content-Type: application/json`;
    without it they answer 400. The app, agent-py and `knowledge_chatroom` already send it.
  - `GET /access/users` answers `UserSummary`: no `subject`, and `email` only for Owners and
    Admins.
  - `/health` has a new field, `rowSecurity` (`on` or `off`). With `ROW_SECURITY=required`
    the API server refuses storage (503) while Postgres can't enforce access itself.
  - A malformed path or percent-escape answers 400 where some routes answered 500.
- Remote agent backends keep working: forwarded props stay at version 2, with a new
  optional `model`. See [Remote agent](docs/integrate/remote-agent.md) for the model picker.

### Added

- Runs (#267, batch C; [Experiments and Runs](docs/specs/experiment-runs.md)). An Experiment is
  the question and each Run one execution of it, numbered in its Experiment, with its own
  label, parameters, results, state and provenance. Runs work in the Experiment's files and
  only one runs at a time; when a Run finishes it records every file of the Experiment
  (path, version, `sha256`, size) and can't change after that. The Experiment panel has a
  Runs section, a Run view and Compare by Run, and its parameters are the planned ones for
  the next Run. Results typed by hand before any Run become Run 1, "Recorded by hand". New
  routes: `/experiments/{id}/runs`, `/runs` and `/runs/{id}` with finish, rerun, restore,
  reads and files, and `run` change events. Claude gets `start_run` and `finish_run`.
- Import folder as Experiment (#267, batch C): `POST /experiments/import` turns a folder
  already in the workspace into a new Experiment without sending its bytes again, with a
  preview first. A `params.json` at the folder's top gives the planned parameters.
- Run evidence (#267, batch A; [Run evidence](docs/specs/run-evidence.md)).
  `GET /files/<path>?version=<id>` reads one of a file's past versions with the live file's
  access check. A run records which versions of its Rules (`models/general_rules.md`) an
  agent or tool read (`GET /experiments/{id}/reads`). The run panel shows input drift
  ("Content differs from the recorded input", "No longer in inputs/", "Not recorded") with
  **View recorded**, and which Rules were read during the run and at its end.
- Recovering a deleted Experiment (#267, batch A). Deleting one shows **Undo** for eight
  seconds instead of asking first, and the Experiments view has a **Recently deleted** list
  for what you may restore: your own, and for Owners and Admins shared and archived ones
  (`GET /experiments?deleted=1`, `POST /experiments/{id}/restore`).
- Restricted Knowledge nodes (#267, batch B;
  [Restricted Knowledge](docs/specs/restricted-knowledge.md)). A restricted node stops access
  inherited from above: grants on its ancestors and the root no longer reach it or anything
  below it. Sharing on a node lists who can open it and why, and **Restrict** previews who
  and which groups would lose access, with a choice of whom to keep. A workspace Owner can
  take a restricted node over, which is audited and shown on the node. Routes:
  `GET /nodes/{id}/access`, `GET|PUT /nodes/{id}/restriction` and
  `POST /nodes/{id}/takeover`.
- Pipelines (#267, batch D; [Pipeline identities](docs/specs/pipeline-identities.md)), with
  `PIPELINES=on`. A pipeline is a named identity a Member makes so a program that runs on
  its own (a nightly import, a CI job) can work in the workspace for them, narrowed to the
  places and operations (`read`, `write`, `runs`, `upload`) they choose and never past their
  own access. It sends a key as `Authorization: Bearer kcp_…`; keys are shown once, kept
  only as a hash, last 90 days by default (`PIPELINE_KEY_MAX_DAYS`, 365 at most) and are
  checked on every request, so a revoke takes effect at the next one. Its writes in
  Knowledge are proposals, and the audit log, file versions and proposals credit it. The
  Pipelines dialog is in the workspace menu, and every Run records who started it, as whom
  it ran and who authorized it (`provenance.execution`).
- Discussion on Experiments (#267, batch E; [Discussion](docs/specs/discussion.md)). Anyone who
  can see an Experiment can comment on it or on one of its Runs, in threads one level deep,
  while it isn't archived. Authors edit (with earlier versions kept) and delete their own
  comments; the maintainer, and Owners and Admins on a shared Experiment, remove others'.
  Threads can be resolved and reopened, and a thread's conclusion can be proposed back into
  Knowledge as a new file or a section of one. Claude gets `list_comments` (outside content)
  and `propose_conclusion`.
- A no-access page for a link to an Experiment or a node's list you can't open. It reads
  the same whether the target is missing or not shared, and names nothing.
- A model picker in the chat when the backend offers several models (`CHAT_MODELS`,
  `GET /agent/models`).
- `ROW_SECURITY=required` refuses storage while the database user can't use the restricted
  role, and `/health` says whether row security is on (#311).
- [SECURITY.md](SECURITY.md) (how to report a vulnerability, and what each role and process
  is trusted with), [CONTRIBUTING.md](CONTRIBUTING.md), `AGENTS.md`, `REVIEW.md` for
  reviews, issue and pull request templates, and [Settings](docs/operate/settings.md), which a CI
  check compares with the code.

### Changed

- The chat panel is redesigned (#276–#281): your messages on the right, a composer that
  brings workspace context, attachments, skills, tools, memory and the model together,
  follow-up questions above the input that fill an editable draft, numbered citations with
  an Answer / Sources switch, an empty chat that says what Claude can see and do, and purple
  as the app's brand colour. The chat always stays open beside the editor. Knowledge and
  Experiments move from the icon rail to a place switcher at the top of Files; the rail
  keeps Files, Search, Skills and Memory.
- The experiment you're in is in the URL as `?experiment_id=<id>` (was `?experiment=<id>`),
  so `<host>/?experiment_id=<id>` or `<host>/w/<slug>?experiment_id=<id>` opens that
  experiment. Links made with `?experiment=<id>` still open it and are rewritten to the new
  form. The storage API's `?experiment=` parameter is unchanged.
- Saves check what they replace (#310). The editor sends `If-Match` with every save; when
  someone else saved the file in between, nothing is written and a banner offers
  **Compare**, **Use theirs** and **Keep mine**, keeping the other version in the file's
  history. A write without `If-Match` behaves as before. Accepting a proposal sends what its
  reviewer saw and answers 409 if the proposal or the file changed since.
- Memory changes wait in the inbox more often (#307): once a run has read outside content,
  as before, and now also when the chat's saved messages show an earlier run did, when the
  run starts with an open file, a selection or an experiment in its context, or when an
  Auto shared note is in its prompt. The learner treats such a chat as Ask first.
- Two chats of one user in one workspace take turns in their run folder instead of
  rewriting it under each other (#332); Stop in the waiting chat ends the wait.
- Files that Claude Code reads as its own instructions (`CLAUDE.md`, `CLAUDE.local.md`,
  `.mcp.json` and anything under a `.claude` folder) are left out of the run folder's copy
  of the workspace (#337). Claude can still read them with `read_file`.
- A search whose query takes over 10 seconds to embed returns word matches only, and no
  database connection is held while a query is embedded or the object store is read or
  written (#310).
- The memory learner retries a chat it failed on every 30 minutes for 6 hours, and only one
  API server process learns from each chat (#309). The API server warns at startup when
  memory search sends notes' text to an outside embedding API (#331).
- Objects in the store that aren't pictures, PDF, audio or video download instead of
  opening in a tab, and remote images in notes and chat answers show as links (#307).
- When two Owners remove or demote each other at once, the loser is refused as what they
  have become (404 or 403) instead of 409 (#308).
- The web app's API types are the ones generated from the OpenAPI spec (#316, #317), and
  one function checks identity tokens for the API server and outside services (#319).
- `next` 16.4.5 and `hono` 4.13.19; CI audits the JavaScript dependencies (#308).

### Removed

- `TS_AGENT_URL` and the API server's forwarding to an older release's TypeScript server
  (#329), and the docstrings and comments that named the removed TypeScript files or issue
  numbers (#318, #320).
- The default Excalidraw MCP app server (#306): unset, `MCP_SERVER_URL` now means none.

### Fixed

- Claude now remembers a chat after agent-py restarts, is redeployed or sits idle for
  thirty minutes, with a persistent `AGENT_PY_WORKDIR` (#335).
- Two people saving one file no longer silently overwrite each other, and an accept no
  longer writes content its reviewer never saw (#310).
- Login is never guessed from a missing setting: without login, the API server answers 401
  to a request signed for a user instead of treating it as the local owner (#307).
- An email that several accounts share names nobody, and an email the provider leaves out
  clears the stored one (#307).
- `/api/rules` needs a session when login is on (#306).
- papers-mcp keeps `OPENALEX_API_KEY` and `OPENALEX_MAILTO` out of its error messages, and
  fetches a paper's PDF only over https from a public address, checking every redirect,
  with a size and page limit (#306, #307).
- Experiment uploads, `/workspaces`, `/platform` and `/suggest` limit their request bodies,
  and large JSON is parsed off the event loop (#307).
- The storage token is no longer sent on to the object store when reading a binary file
  redirects there (#315).
- A "+" menu tool call stays in the page's workspace instead of writing to the default one
  (#308), and a role change re-reads the caller's role under the workspace lock.
- A finished run's state and results can't be rewritten through `PATCH` (#307).
- Idle run folders are removed (#315), and agent-py reports a run that fails to start.
- Accepting a memory inbox change happens in one transaction, so a crash can't leave it
  accepted without the change (#311). `MIGRATIONS=off` answers 503 until another process
  has applied the migrations, instead of waiting forever.

### Known limitations

- The agent image still has no bubblewrap or socat, so skill scripts (`SKILL_SCRIPTS=on`)
  need agent-py on a host that has them.
- Until a later cut-off release, requests and tokens that name no workspace use the default
  workspace, and every signed-in user becomes a Member of it (with no content access).

## 0.3.0

The backend is Python now: the Python API server (`services/api-py`) and chat agent
(`services/agent-py`) replace the TypeScript agent server, which is gone. Workspaces arrive:
several per deployment, each with its own members (Owner, Admin, Member), screens to create,
switch, rename, archive and leave them, and an inventory for the deployment's admins.
Experiments get a maintainer and collaborators and can be handed over. Files lose their
read-only flag, so roles alone decide who may write. Four database migrations run on start.

### Upgrading from 0.2.3

- Move the backend to Python (issues #169, #176, #190 and #264; the [Deployment](docs/operate/deployment.md)
  guide and the [api-py](services/api/README.md) and
  [agent-py](services/agent/README.md) READMEs have the details). The compose demo does
  all of this; for your own deployment:
  1. Back up the database and the bucket first, as for any release with migrations: api-py
     applies them now. On a newer database than it knows, api-py refuses to start.
  2. Install [uv](https://docs.astral.sh/uv/) and Python 3.12+, or build
     `services/api-py/Dockerfile` and `services/agent-py/Dockerfile`. Build and run the UI
     on Node 26 with pnpm 12.18.0.
  3. Stop the agent server and start api-py at its address. `LOCAL_AGENT_URL` (Next.js) and
     the MCP servers' `KNOWLEDGE_STORAGE_URL` keep pointing there. Leave `TS_AGENT_URL`
     unset. Give api-py the agent server's settings:
     - storage: `DATABASE_URL`, `AUTH_MODE`, `AUTH_SECRET`, the `S3_*` settings and
       `MAX_UPLOAD_BYTES`;
     - search: `EMBEDDING_*`, `SEARCH_MIN_SIMILARITY`, and a writable
       `EMBEDDING_CACHE_DIR`;
     - skills: `HUB_ADMINS` and `SKILL_SCRIPTS`;
     - workspaces: `WORKSPACE_CREATORS` and `PLATFORM_ADMINS`;
     - the "+" menu: `MCP_SERVERS`, `TOOLS_CALL_TIMEOUT_MS`, `STORAGE_TOKEN_SECONDS`;
     - memory and the follow-up chips: `MEMORY`, `MEMORY_LEARN`, `MEMORY_IDLE_MINUTES`,
       `ANTHROPIC_API_KEY` (or `ANTHROPIC_AUTH_TOKEN`), `ANTHROPIC_BASE_URL`,
       `MEMORY_MODEL`, `SUGGESTIONS_MODEL` and `CLAUDE_MODEL`.
  4. Start agent-py on a private address with the model settings, `MCP_SERVERS`,
     `SKILL_SCRIPTS` and `SKILL_SCRIPTS_DENY_READ` if scripts are on (with bubblewrap and
     socat on its host), the `AGENT_WORKDIR*` settings and an `AGENT_PY_WORKDIR` with disk
     for the working folders, `LOCAL_AGENT_URL` pointing at api-py and, with login on,
     `KNOWLEDGE_PUBLIC_KEY` from api-py's `GET /identity/public-key`. Set the app's
     `AGENT_URL` to it, or leave it unset if agent-py runs at `http://127.0.0.1:9300` next
     to the app.

  This release no longer has the TypeScript agent server, so there is no falling back to
  its chat: stay on 0.2.3 until the Python chat agent works for you. `pnpm env:check`
  can't spot this change, since it comes from settings your `.env` doesn't have.
- Four migrations run when api-py starts, in this order; none of them changes who can read what:
  `022_drop_read_only.sql`, `023_workspace_members.sql`, `024_workspace_departures.sql` and
  `025_experiment_maintainers.sql`. Back up the database and the bucket first (step 1 above).
- Migration `022_drop_read_only.sql` drops `files.read_only`. Files that were read-only (rules
  files, linked inputs, locked skill files) become ordinary files when it runs.
- Migration `023_workspace_members.sql` adds workspace memberships and fills them from
  today's access: root owners (directly or through groups) become Owners, anyone else with
  a grant, or with their own chats, memory or skill settings in the workspace, becomes a
  Member, and the local user owns every workspace. No grant changes. Requests that name
  no workspace, and tokens without a `ws` claim, keep using the default workspace until
  a cut-off release that this changelog will name.
- Migration `024_workspace_departures.sql` records who was removed from a workspace or left
  it, so signing in doesn't add them back to the default workspace. It starts empty.
- Migration `025_experiment_maintainers.sql` makes every existing Experiment's author its
  maintainer, with no collaborators.
- Storage API: `PUT /files` no longer reads `X-Read-Only`, `GET /files/<path>` no longer sends
  `X-File-Read-Only`, and `FileInfo` and 403 errors no longer carry `readOnly`. Clients that
  relied on them should check the user's role instead. Deleting a skill no longer refuses
  because one of its files is read-only.
- The repository is a pnpm workspace with a new layout (issue #164), so commands and paths
  change: run `pnpm install` and `pnpm <script>` instead of npm (`npm run env:check` is
  `pnpm env:check`), the UI is in `apps/web`, the Python services in `services/`
  (`api-py`, `agent-py`, `papers-mcp`, `lab-tools`), the shared code in `packages/`, and
  `deploy/` is `infra/`. Compose profiles keep their names; update your own scripts and
  compose overrides that name the old paths.
- `pnpm env:check` lists four new optional settings: `TS_AGENT_URL`, `WORKSPACE_CREATORS`,
  `PLATFORM_ADMINS` and `RECOVERY_IDLE_DAYS`; `pnpm env:upgrade` appends them commented out.
  It also flags `AGENT_HOST`, `AGENT_PORT`, `SKILLS_RUN_DIR` and `SEARCH_INDEXER`, which only
  the TypeScript agent server read, and comments them out. api-py listens on
  `API_PY_HOST`/`API_PY_PORT` (`127.0.0.1:8000` outside its image) and agent-py on
  `AGENT_PY_HOST`/`AGENT_PY_PORT` (`127.0.0.1:9300`).
- Remote agent backends keep working: forwarded props stay at version 2. The run's storage
  and memory tokens now carry its workspace (`ws`), so a backend that uses them stays in the
  workspace the run started in without any change ([Remote agent](docs/integrate/remote-agent.md)).

### Added

- The Python API server, `services/api-py` (FastAPI; issue #190, phase 3 of #169). It serves
  the whole storage API at the address the agent server had (`LOCAL_AGENT_URL`), with the
  same answers, refusals, audit entries, row-level security and change events: people,
  groups and grants, the knowledge tree, files with versions and the `?watch` stream,
  experiments, runs, proposals and `POST /experiments/upload`, search and its indexer, chat
  history, skills and the skill hub, the "+" menu's `/tools` (when `MCP_SERVERS` is set for
  it), memory with import, `/memory/agent` and the learner (with `MEMORY=on`), the follow-up
  chips (`POST /suggest`), `GET /identity/public-key` and `POST /identity/mcp-tokens`. It
  applies the SQL migrations under the same lock as before (`MIGRATIONS=off` waits for
  another process instead) and refuses to start on a newer database than it knows. Search
  embeds with the same local model (through ONNX Runtime) or `EMBEDDING_*` API as before,
  giving the same vectors, so nothing is re-embedded; the compose `api` service caches the
  model in a new `api-models` volume. Memory import, the learner and the chips use the
  `ANTHROPIC_*` and model settings it is given. `TS_AGENT_URL` forwards routes it doesn't
  know to an older release's agent server, for comparisons; unset by default.
- The Python chat agent, `services/agent-py` (FastAPI and `ag_ui_claude_sdk`; issue #176,
  phase 2 of #169, and #264). The app sends chats to it at `AGENT_URL`, by default
  `http://127.0.0.1:9300`. It has everything the TypeScript chat had: the app's tools, the
  user's open file and place on every run, file and run tools over the storage API with the
  run's storage token, the user's skills (auto and manual modes, `/name`, `skill_used`
  events and usage history), the user's memory (the memory prompt, the `memory_*` and
  `chats_*` tools and `memory` events), the outside MCP servers in `MCP_SERVERS` with the
  chat's tool chips; the follow-up chips come from api-py. With `SKILL_SCRIPTS=on`, skills'
  scripts run in Claude Code's sandbox as before: no network, writes only in the
  user's run folder (not its skills), agent-py's own folder, its home, other users' folders,
  the usual secret mounts and `SKILL_SCRIPTS_DENY_READ` unreadable, and an environment with
  no secrets. The run talks to Anthropic with a stand-in key through a proxy inside agent-py
  on 127.0.0.1 (`agent_py/keyproxy.py`), which sends on the real one; the host needs
  bubblewrap and socat, plus the interpreters the skills use. The working folder works as
  before: at the start of each run, the user's folder under `AGENT_PY_WORKDIR` gets
  `workspace/`, a read-only copy of every file they can read in the run's workspace, which
  Claude searches with Read, Glob and Grep, confined to that folder; `save_file` stores a
  file from it in the workspace, and an experiment Claude starts gets its inputs in
  `run-inputs/<id>/`. `AGENT_WORKDIR=off`, `AGENT_WORKDIR_MAX_MB` and
  `AGENT_WORKDIR_MAX_FILE_MB` work as before. Binary files served as store links
  (`S3_PUBLIC_URL`) are fetched from that link, so it must be reachable from agent-py, or
  those files are left out of the copy.
- Routes for chat backends outside this repo, which the Python chat agent uses too
  (issue #176):
  - `POST /experiments/runs` (`{nodeId?, title?, hypothesis?, params?, inputs?, rerunOf?,
    provenance?}`) starts a run with its inputs linked read-only and a report.md whose front
    matter records where it came from, and `POST /experiments/{id}/finish`
    (`{results, state?: done|failed}`) finishes it;
  - `GET /skills/run?thread=<id>` lists the skills a run gets in that chat (mode, source,
    files in base64), and `POST /skills/used` (`{thread, run?, skill, trigger}`) records a
    use;
  - `POST /identity/mcp-tokens` trades the run's `X-Knowledge-Storage` (and
    `X-Knowledge-Memory`) tokens for its outside MCP servers' tokens (`forwardIdentity`,
    `storageAccess`, `memoryAccess`): same user, chat and workspace, expiring no later, so a
    backend needs no `AUTH_SECRET`.

  All of them take the run's storage token. For each run with `AGENT_URL` the app also sends
  an `X-Knowledge-Memory` token for that chat (`via` `remote`; unsigned `local.` form without
  login), with which `/memory/agent` treats the backend as Claude in the chat: the past-chat
  tools too, changes made with Undo until the run has used another tool (`?tainted=1`), and
  each tool answer lists the notes it read or changed (`events`, `tainted`).
- The storage API's HTTP contract as an OpenAPI spec (`packages/contracts/openapi/storage.yaml`),
  covering every route, with TypeScript types and Python models (`knowledge_chatroom.api` in
  `packages/knowledge-py`, with the `api` extra for pydantic) generated from it, and a
  conformance suite (`pnpm test:conformance`) that calls every operation against a running
  backend and checks each answer against the spec and the Python models. CI keeps the spec,
  the generated code and the server in step (issue #169).
- `pnpm test:e2e:python` (also in CI) runs the chat against the Python chat agent with a real
  Claude Code engine and a scripted model (`e2e/mock-anthropic.mjs`), so it needs no key.

- File explorer toolbar (#162, #163): **New file** opens a path box (each folder has a
  hover **+** to start there; names without an extension get `.md`), plus **Filter files**,
  **Reveal** the open file, **Refresh** and **Collapse all**. It replaces the **New note**
  button.
- Upload an experiment with its files in one request: `POST /experiments/upload`
  (`/api/experiments/upload` through the UI) takes `multipart/form-data` with a `meta`
  part, `{id, path, title, hypothesis?, params?, results?, state?}`, and one part per file,
  named by its path in the experiment. `id` is the experiment's id, chosen by the caller (a
  UUID; 409 when any experiment ever had it). `path` names a knowledge node at every level,
  as `"Tech/Module/Loop/Process"` or a list; an empty name means a node called `None`
  (`"Etch/Module 3//"`), and nodes that don't exist yet are added, which needs editor access
  where they go. The experiment holds only the uploaded files, not a copy of its node's, and
  everything is written in one transaction, so a failed upload leaves nothing behind. Each
  file is limited by `MAX_UPLOAD_BYTES`, as for `PUT /files`, and `meta` to 256 KiB; the body
  is read as it streams in, so an oversized part is refused without being held in memory.
  Storage tokens can't use it.

  ```bash
  curl -X POST http://localhost:8000/experiments/upload \
    -F 'meta={"id":"0b8f6c2e-3d1a-4f5b-9c7e-2a4d6e8f0a1b","path":"Etch/Module 3/Endpoint/Recipe tuning","title":"Higher RF"}' \
    -F 'report.md=@./report.md' -F 'data/metrics.csv=@./metrics.csv'
  ```
- Workspaces on the backend (issue #226, step 4 of [the design](docs/specs/workspaces.md)): any
  signed-in user can create a workspace and becomes its Owner, with Full access on its root.
  Owners and Admins add people who have signed in, looked up by exact email, as Member or
  Admin with a starting access of none, Can view or Can edit. New routes: `GET`/`POST
  /workspaces`, `GET /workspaces/<id>`, `GET`/`POST /workspaces/<id>/members` and `GET
  /workspaces/<id>/lookup`. Every storage, memory and skills request runs in one workspace,
  chosen by the `X-Knowledge-Workspace` header, the `?workspace=` parameter or a token's
  `ws` claim; with none of them, the default workspace. Nodes, files, experiments,
  proposals, grants, groups, chats, memory, search and `?watch` streams stay in their
  workspace, and membership is checked on every request.
- Chat runs keep the workspace they start in (issue #226, step 4b), named the same way as
  other requests: Claude's file, memory and past-chat tools, the run's skills and its
  working copy are that workspace's, and the storage and memory tokens for outside MCP
  servers carry its `ws` claim. Each of Claude's tool calls checks again that the user still
  belongs to the workspace. `/memory/agent` takes the workspace from the token. The memory
  learner learns from every workspace's chats.
- The app works in one workspace at a time (issue #226, step 5): its page is `/w/<slug>`,
  and `/` and links made before workspaces (such as `/?experiment=<id>`) go to `/w/default`
  with their query. Every call the page makes names its workspace, by the
  `X-Knowledge-Workspace` header or, for the change stream, file links and downloads,
  `?workspace=`, and opening another workspace cancels what was still loading for the old
  one. Chats, the chat history and a remote backend's storage and memory tokens are that
  workspace's. What the browser keeps (open tabs, the last place, folded folders) is kept
  per user and workspace; what it kept before moves into the default workspace once. Layout
  and chat preferences stay the same everywhere. The Python chat agent (`services/agent-py`)
  sends the run's workspace with its storage, skills and memory calls, also without login,
  and api-py's `/identity/mcp-tokens` keeps it in local memory tokens.
- The workspace screens (issue #226, step 6). The root of the breadcrumb is now the
  workspace switcher: the workspace's name (the knowledge tree's root shows it too) and a
  menu of your workspaces, with recent ones first once the list is long, and Create
  workspace. Switching while an edit hasn't saved asks to save (failed saves are tried
  once more), discard or stay. Creating a workspace takes its name, an address made from
  the name that you can edit, and its starting levels (tech, module, loop, process, or
  none), and opens it; `POST /workspaces` takes an optional `slug` for this and answers
  409 when another workspace has it. Owners and Admins add members in the Admin panel, by
  the exact email they signed in with, as a Member or an Admin, with no access, Can view or
  Can edit on the whole workspace; the panel shows who is an Owner or Admin, and is for a
  workspace's Owners and Admins rather than owners of its root. Someone who belongs to no
  workspace is offered to create one, and told that an Owner or Admin adds them to theirs.
  A workspace that doesn't exist or isn't yours shows one page for both, which names
  nothing of the workspace and lists your own. `/` opens the default workspace when you
  belong to it, otherwise your first.
- `WORKSPACE_CREATORS` on the API server limits who may create workspaces (emails or login
  subjects; unset, every signed-in user may, and the local user always may).
  `GET /workspaces` says `canCreate`, and the switcher and onboarding offer Create only
  then (issue #226).
- Share and the Admin panel call the top content access **Full access** instead of
  Owner, so it doesn't read like the Owner workspace role next to it (issue #226).
- Workspace administration on the API server (issue #255, step 2 of [Administration and
  handover](docs/specs/workspaces.md#administration-and-handover)). `PATCH
  /workspaces/{id}/members/{userId}` changes a role: Owners set any role, Admins make a
  Member an Admin or step down themselves, and the last Owner can't be demoted (409);
  transferring ownership is making someone Owner, then stepping down. `DELETE
  /workspaces/{id}/members/{userId}` removes a member (Owners anyone, Admins Members) or,
  with your own id, leaves; with the membership go the person's direct grants and
  memberships of the workspace's groups, and the default workspace no longer adds them back
  when they sign in. `GET .../removal` previews that. `PATCH /workspaces/{id}` renames a
  workspace (Owners and Admins) or archives and restores it (Owners; not the default
  workspace), and `GET /workspaces?archived=true` lists the archived ones you own. Every
  workspace in the answers has a `status`. A chat run whose user is removed or leaves, or
  whose workspace is archived, stops at its next tool boundary: a tool call already running
  ends and keeps its result, then the run ends without another model turn; a later tool
  call, of any kind, is refused. A grant or group membership written while its user is being
  removed goes with them.
- Experiment maintainers and collaborators (issue #255, step 3). An Experiment keeps its
  author as provenance, and has a **maintainer**, who is responsible for it now: its author,
  until they hand it over with `PUT /experiments/{id}/maintainer` (`keepAsCollaborator`
  keeps them on, by default). The maintainer adds and removes **collaborators** with `PUT`
  and `DELETE /experiments/{id}/collaborators/{userId}`, and a collaborator may leave. Both
  must be members who can view its node. Collaborators edit it, its files and its runs, and
  see it while it is a draft; only the maintainer changes its status, deletes it or chooses
  who works on it. Owners and Admins hand over shared or archived Experiments, never drafts.
  Each Experiment says `maintainerId`, `maintainerName`, `maintainerIsMember` and
  `collaborators`, and `mine` now means you maintain it. Removing someone from a workspace
  also ends their collaborator places (`collaborations` in the answer and the preview, which
  lists what they maintain). Storage tokens can't use these routes. Migration
  `025_experiment_maintainers.sql` makes every existing Experiment's author its maintainer,
  with no change in who sees what. Adding a collaborator or a new maintainer holds their
  membership, as grants and group writes do, so a removal at the same moment takes it away
  too; grants and group writes now take the workspace's row first, which also keeps them
  from deadlocking with a removal. An `experiment` change event names in `left` whoever just
  stopped working on it, and they hear it even once they can't see it, so an open draft
  closes for them.
- The workspace inventory and Owner recovery on the API server (issue #255, step 4 of
  [Administration and handover](docs/specs/workspaces.md#workspace-inventory)). `PLATFORM_ADMINS`
  names the deployment's admins (emails or login subjects; in local mode the local user is
  one; nobody by default). `GET /platform/workspaces` lists every workspace, active and
  archived, with its creator, member count, Owners, when it was last used and whether
  someone who signed in lately holds Full access on its root (`RECOVERY_IDLE_DAYS`, 90 by
  default), and no content. `POST /platform/workspaces/{id}/owners` makes someone who has
  signed in an Owner of a workspace whose Owners can no longer sign in, and with
  `fullAccess` gives them alone Full access on its root. Both are audited in that workspace,
  with the admin as the actor; admins can't name themselves, and being one gives no
  membership or content.
- Screens for workspace administration (issue #255, step 5). In the Admin panel's People
  tab, Owners and Admins change each member's role, with only the roles they may set, and
  remove members after a confirmation that says what goes (direct access, groups,
  collaborator places) and lists the shared Experiments they maintain. "Make Owner" on
  someone else asks whether you stay an Owner or become an Admin or a Member, and can
  give them Full access on the workspace root. The workspace switcher has Workspace
  settings (rename, for Owners and Admins; archive, for Owners and never the default
  workspace, after typing its name), Leave workspace, which tells the last Owner to make
  someone else Owner first, and the archived workspaces you own, with Restore. The
  Activity tab now lists membership and workspace changes as well.
- Who works on an Experiment, in its header (issue #255, step 6): "Maintained by Alice",
  "started by Bob" when someone else started it, and its collaborators. Its maintainer
  adds and removes collaborators from the workspace's members and hands it over,
  staying on as a collaborator or not; a collaborator can stop collaborating. A
  maintainer who has left the workspace shows as "No longer a member", and Owners and
  Admins can then hand a shared or archived Experiment over. The read-only reasons name
  the maintainer ("Only Alice and the collaborators can edit this experiment"), and the
  experiment lists show who maintains each one.
- The workspace inventory screen, at `/platform` (issue #255, step 7). For the deployment's
  admins (`PLATFORM_ADMINS`), and linked from their workspace switcher: every workspace,
  active and archived, with who created it, its member count, its Owners and when it was
  last used, and a filter. "Add an Owner" finds someone by the email they signed in with
  (the new `GET /platform/users?email=` on the API server) and can give them Full access
  on the workspace, preselected when nobody active holds it. Anyone else is refused.

### Changed

- The backend is Python (issue #264, phase 4 of #169): `pnpm dev` runs the UI, the Python API
  server and the Python chat agent, so it needs [uv](https://docs.astral.sh/uv/), and the
  compose demo runs the `api` and `agent-py` services. With `AGENT_URL` unset, chats go to
  the Python chat agent at `http://127.0.0.1:9300` (before, to the agent server itself);
  `AGENT_URL=local` sends them to `LOCAL_AGENT_URL`, which only the e2e mock agent serves now.
- The repository is one pnpm workspace (pnpm 12.18.0) and a uv workspace for Python
  (issue #164): `apps/web` (the UI), `packages/contracts` (was `shared/`),
  `packages/knowledge-py` (the `knowledge_chatroom` library the Python services share),
  `services/` for the Python services (`papers-mcp`, moved from `examples/`, and the Python
  agent sample's `lab-tools` server), and `infra/` (was `deploy/`). `examples/` keeps the
  Python agent sample.
- The Python workspace, including the `knowledge-chatroom` library, now requires
  Python 3.12 or later; Python 3.10 and 3.11 are no longer supported.
- The tests no longer need the TypeScript agent server (#264, step 5). `pnpm test:live`
  runs the browser suite with the chat on the Python chat agent and the real model, and
  the mock agent server (or api-py, with `DATABASE_URL` and the S3 settings) for the rest,
  so it needs uv. The conformance suite and the storage and login e2e run against api-py.
- The built-in `analysis` skill profiles CSV files with `scripts/profile.py` (plain
  Python 3) instead of `profile.mjs`, since the Python chat agent's image has no Node. The
  output is the same.
- The UI builds and runs on Node 26 LTS (`.nvmrc`). Node 26 no longer bundles Corepack, so
  install pnpm 12.18.0 yourself (`npm install --global pnpm@12.18.0`). The chat route
  rebuilds its request instead of wrapping Next.js's, which Node 26's `Request` can refuse.
- Workspace membership replaces the root owner grant for administration (issue #226):
  people, groups and the audit log are for the workspace's Owners and Admins, and
  `/access/users` and `/access/people` list the workspace's members, not everyone who has
  signed in. Grants and group memberships are only for members. The first sign-in of a new
  deployment still becomes the owner, but only once: after that, signing in makes nobody
  an owner, even if every signed-in owner is gone. Until a cut-off release, every
  signed-in user is a Member of the default workspace, which gives no content access, as
  before.
- Follow-up chips work with a remote backend (`AGENT_URL`): the app asks this repo's API
  server's `POST /suggest`, which needs only the messages, instead of keeping the
  first-round chips (issue #176).
- Files no longer have a read-only flag: roles alone decide who may write, rename or delete a
  file (a node's or the root's editors, an experiment's author while it isn't archived), the
  same as for everything else. A run's generated `models/general_rules.md` is now an ordinary
  file of the run: its author can edit, rename or delete it, others who can see the run read
  it, and once it is deleted the run's **Open Rules** action turns back into
  **Generate Rules**, which asks the rules API again. An experiment's linked inputs
  (`inputs/…`) can also be changed or deleted by its author now; the run's provenance still
  records the versions it linked.
- The app and Claude call the existing object an **experiment** everywhere: the sidebar's
  **Experiments** view (was Runs), **New experiment**, **Compare experiments**, the compare
  tab, the experiment header and Claude's prompts and tool descriptions (#185). The frontend
  tools keep the names `listRuns` and `openRun`, so saved chats keep working; storage API
  names don't change.
- The experiment list keeps its own scope, in the URL as `?list=<nodeId>` (and `&direct=1`
  for a node's own experiments only), instead of following the place you're in: opening an
  experiment no longer narrows a list of all experiments to its Process. The scope shows as a
  chip with an ✕ back to all, and **Include sub-levels** is on by default. Moving to a node
  in the Knowledge tree or the breadcrumb points the list there (#186).
- Read-only badges say why: view access to the node, someone else's experiment (with its
  author's name), or an archived one, and the experiment shows the step you can take:
  **Restore** for its author, **Rerun as your own** for others who can see it, which starts
  a new experiment of yours. Access refusals from the storage API say what you can do there
  ("You can only view here; this needs editor access") (#187).

### Removed

- The TypeScript agent server (`agent/` in 0.2.3, later `apps/agent`; #264, step 6), with
  its npm scripts, compose service and `agent` image, and its TypeScript storage tests. The
  Python API server and chat agent do everything it did. Its SQL migrations and built-in
  skills moved to `services/api-py/migrations` and `services/api-py/skills`, where
  `MIGRATIONS_DIR` and `BUILTIN_SKILLS_DIR` now default; the api-py image has them where it
  did. Settings only it read, such as `SKILLS_RUN_DIR` and `SEARCH_INDEXER`, do nothing now.
- The starter's A2UI demo tools: `generate_a2ui` and the flight search, the web app's demo
  catalog and its `@copilotkit/a2ui-renderer` dependency (#264, step 4; #74). No app feature
  used them, and the Python chat agent now has everything else the TypeScript one had.
  Charts, questions for the user and the other chat widgets are unchanged.

### Fixed

- A rerun reads its inputs at the content the earlier run recorded again, as it did before
  #175 made `inputs/` editable: it no longer silently picks up an edited copy. If a recorded
  input is gone, or an old record doesn't say what it held, the rerun fails and says which;
  passing `inputs` reads those files at their current versions instead (#187).
- High-severity vulnerabilities in transitive dependencies (body-parser, follow-redirects,
  graphql-scalars, undici) are updated (#160). The UI still needs Zod 3 through CopilotKit,
  which the audit still reports (GHSA-mrhx-c7xc-m3w5); no patched Zod 3 exists yet.
- `POST /experiments/upload` reads part names (the files' paths) as UTF-8. The agent server
  read them as Latin-1, so a file named `métrics.csv` was stored under a garbled path.

### Known limitations

- The agent-py image has no bubblewrap or socat, so with `SKILL_SCRIPTS=on` in the compose
  demo, a run whose skills have scripts fails to start its sandbox. Run agent-py on a host
  that has them to use skill scripts.
- Until a later cut-off release, requests and tokens that name no workspace use the default
  workspace, and every signed-in user becomes a Member of it (with no content access).
- Many docstrings in api-py and agent-py still name the TypeScript file each function was
  ported from (`apps/agent/src/…`); those files are gone. `TS_AGENT_URL` forwarding is
  still there; both go in a cleanup.

## 0.2.3

Search papers from the chat (OpenAlex and arXiv) with a new "+" menu, Papers chip and paper
cards; each answer's thinking and tool steps fold into one "Worked for 14s · 5 steps" line;
and Claude edits files in place instead of rewriting them, so chats fit smaller models.
Nothing is removed or renamed in this release.

### Upgrading from 0.2.2

- No database migrations, no removed or renamed settings, and no breaking changes: pull,
  then rebuild and restart the app and the agent (with Docker,
  `docker compose up --build -d` with the profile you use).
- `npm run env:check` lists four new optional settings: `CLAUDE_CODE_MAX_CONTEXT_TOKENS`,
  `CLAUDE_CODE_AUTO_COMPACT_WINDOW`, `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` and `CHAT_STEPS`.
  `npm run env:upgrade` appends them commented out; nothing changes until you set them.
- Paper search is opt-in: run the `papers` MCP server (`docker compose --profile papers`, or
  `examples/papers-mcp`) and add it to `MCP_SERVERS` with its `ui` block, as in
  `.env.example`. Without it the "+" menu has no Search papers entry.
- Remote agent backends keep working: forwarded props stay at version 2 and only gain an
  optional `tools` field (the chips the user turned on). A Python backend that wants the
  Papers chip follows step 8 in [`docs/remote-agent.md`](docs/integrate/remote-agent.md).

### Added

- Paper search MCP server, `examples/papers-mcp` (#151, #152): `search_papers` (OpenAlex,
  with year, author, venue and open-access filters, sorting and paging), `get_paper`
  (abstract, BibTeX; `openalex:`, `doi:` or `arxiv:` ids, with an arXiv fallback for new
  papers), `read_paper` (open-access PDF text, paged by lines, with section headings),
  `related_papers` (cites, cited by, similar) and `save_paper` (a markdown note at
  `papers/<title>.md` in the current place, optionally with the PDF; a proposal in a
  knowledge node). Callers are checked with the forwarded identity, like the Python agent
  sample. `docker compose --profile papers` runs it, and CI tests it.
- Paper search in the chat (#151, #153). The composer's "+" menu lists MCP tools whose
  `MCP_SERVERS` entry has a `ui` block; **Search papers** turns on a **Papers** chip above
  the message box, kept per chat. Search results show as paper cards (title, authors, venue,
  year, citations, open access, abstract) with **Save to workspace**, **Ask about this**,
  **PDF** and **Page**. The agent serves the menu at `GET /tools` and single tool calls at
  `POST /tools/<server>/<tool>` (proxied as `/api/tools`), only for tools listed in the
  `ui` block. New built-in `paper-search` skill.
- `edit_file` tool, and `editWorkspaceFile` for browser-only workspaces (#126, #127). Claude
  replaces one exact piece of text (or every match with `replaceAll`) and gets the changed
  lines back, instead of reading and rewriting a whole file. Same rules as `write_file`:
  proposals in knowledge nodes and skills, read-only files refused, every write versioned.
- Context-window settings for models the engine doesn't know, such as a local model behind
  `ANTHROPIC_BASE_URL` (#127): `CLAUDE_CODE_MAX_CONTEXT_TOKENS`,
  `CLAUDE_CODE_AUTO_COMPACT_WINDOW` and `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`, passed to the
  agent by docker compose when set.

### Changed

- Each answer's thinking, tool calls and narration fold into one line above the answer,
  "Worked for 14s · 5 steps" (#154, #155). While Claude works it is a live status with a
  timer; clicking it opens the steps, and each step its arguments and result. Paper cards,
  charts, A2UI surfaces, questions for the user and errors stay visible. A **Compact /
  Detailed** button in the chat header switches per user; `CHAT_STEPS=detailed` on the UI
  makes Detailed the default. Durations survive a reload from chat history.
- `read_file` returns at most 50,000 characters per read (was 200,000), so one read stays
  under the engine's limit for a single tool result (#127). Paging with `offset`/`limit`
  works as before.

### Fixed

- From the second turn of a chat, a turn's thinking block disappeared when the reply
  finished (#156, #157).

### Known limitations

- Paper search was tested against recorded OpenAlex and arXiv responses, not the live APIs.
- The steps line doesn't count failed tool calls: the Claude adapter's tool results don't
  say whether a tool failed.

## 0.2.2

Files load faster when the app opens, you can upload files straight into an existing
run and add them as its inputs, a failed Claude run says why, and a new
`npm run env:check` / `npm run env:upgrade` keeps your `.env` in step with each release.
Nothing is removed or renamed in this release.

### Upgrading from 0.2.1

- No database migrations, no new or renamed settings, and no breaking changes: pull,
  then rebuild and restart the app and the agent (with Docker,
  `docker compose up --build -d` with the profile you use).
- Run `npm run env:check` after pulling (#112). It should report nothing to change when
  you come from 0.2.1. When you come from an older release, it lists the settings later
  releases removed (`IDENTITY_FORMAT`, `RUN_DIR_MARKERS`) or renamed (`AGENT_URL` on port
  8000 becomes `LOCAL_AGENT_URL`), and `npm run env:upgrade` applies that after backing up
  `.env`. Still follow the "Upgrading" steps of each release you skip.
- If chat showed "SDK resume/run failed; check the original files, tools, credentials and
  execution configuration.", the chat and the agent log now show the real reason after
  this upgrade (#116).

### Added

- `npm run env:check` and `npm run env:upgrade` for an outdated `.env` (#112). The check
  lists settings a release removed (`IDENTITY_FORMAT`, `RUN_DIR_MARKERS`) or renamed
  (an old `AGENT_URL` on port 8000, in a `.env` without `LOCAL_AGENT_URL`, becomes
  `LOCAL_AGENT_URL`), settings new in
  `.env.example`, and settings `.env.example` doesn't know. The upgrade backs up `.env`
  to `.env.backup-<time>`, comments out removed settings, renames, and appends the new
  settings commented out with their explanations, so nothing else changes until you
  uncomment them. Only names are printed, never values.
- Upload files into an existing run (#114, #115). The run panel has an **Add files**
  section (button and drop zone), and the Runs view an **Add files to ‹run›** button that
  opens it. Files go to the run's `uploads/`; with **Add as run inputs** (on by default)
  each one is also linked read-only under `inputs/` and recorded in the run's provenance,
  so a rerun reads it too. A finished (done or failed) run keeps the inputs it ran with,
  so its files go to `uploads/` only. Only the run's author can add files, and not to an
  archived run. The agent server has a matching `POST /experiments/<id>/inputs`, which
  storage tokens may call too.

### Changed

- Faster page loads with server storage (#118, #119, #120). The file list now comes from
  metadata only, and a text file's content is fetched when it is opened (or when Claude is
  given a run's `report.md`), instead of every text file being downloaded on every page
  load and every move between places. Account, tree, proposals and the last place's
  listing load in parallel. Until storage answers, the side panel shows "Loading files…",
  the editor a spinner and the top bar "Loading files", instead of briefly showing local
  files and swapping them out; a file being fetched shows "Loading ‹name›…" with a retry
  if it fails.

### Fixed

- A failed Claude run says why in the chat and the agent log (for example a bad API key,
  an unknown model or a gateway error) instead of only "SDK resume/run failed; check the
  original files, tools, credentials and execution configuration." (#116, #117).

### Known limitations

- Claude runs that fail only for some non-owner accounts, while the owner's runs work,
  are not fixed yet. With #117 the chat now shows the reason, which should point to the
  cause.

## 0.2.1

Files preview in the editor pane (images, PDFs, audio, video, code, HTML, TSV), the file
tree remembers which folders you collapsed, and two leftovers kept for one release are
removed: `v1` identity tokens and old `xdoe-report/` run folders. Those removals can break
an upgrade, so follow the steps below.

### Upgrading from 0.2.0

- **Check `IDENTITY_FORMAT` first.** `IDENTITY_FORMAT=v1` is gone (#100, #106). Identity,
  storage and memory tokens are only `v2` (Ed25519), and `v1` HMAC tokens are refused. If
  the app or agent still has `IDENTITY_FORMAT=v1` (or any value other than `v2`) set, the
  agent refuses to start and says why: remove the variable from `.env` and the compose
  file, and make sure remote backends and MCP servers verify with the public key from
  `GET /identity/public-key` (see [`docs/remote-agent.md`](docs/integrate/remote-agent.md)). Deployments without outside
  services only need the variable unset, if it was set.
- **Convert old run folders before upgrading** (#107). Folders holding `xdoe-report/` can
  no longer be turned into runs, and a run's report is only its top-level `report.md`.
  Use **Make run** on 0.2.0 for any such folder you still want as a run, then upgrade. A
  run made from one earlier keeps its files, but its report no longer opens by itself:
  rename its `xdoe-report/report.md` to `report.md`. Folders never converted stay
  ordinary folders.
- No database migrations in this release, and no new settings.
- File previews load stored files through their signed S3 links, so `S3_PUBLIC_URL` must
  be reachable from the browser (and https when the app is https). If it isn't, the image
  viewer now says so instead of showing a broken image.

### Added

- Previews in the editor pane (#103, #104). Images get a viewer with Fit / Actual size,
  pixel size and an Open link; PDFs open in the browser's viewer; audio and video play in
  native players; code is highlighted with Preview / Edit like markdown (chat line
  references highlight here too); HTML renders in a fully sandboxed frame with the source
  under Edit; TSV shows as a table like CSV. Anything else shows "No preview" with a
  Download link. More file types get the right MIME type (bmp, ico, avif, apng, tsv, htm,
  common audio and video), and more text extensions (go, rs, java, c/cpp, rb, php, swift,
  log, ini, jsonl, ipynb, vue, svelte and others) can be read by Claude too.
- Folders you collapse in the file tree stay collapsed when you switch views or reload,
  separately for the workspace root, each knowledge node and each run (#109). This is
  kept per browser, like open tabs and the pane layout.

### Fixed

- An image that can't be loaded, or a format browsers don't show (HEIC, TIFF), no longer
  shows a silent broken-image icon; the viewer explains the likely cause and offers Open /
  Download (#103). Files with extensions missing from the MIME table, previously stored as
  `application/octet-stream`, now preview by extension.

### Removed

- The `v1` (HMAC with `AUTH_SECRET`) identity token format and the `IDENTITY_FORMAT`
  setting, kept in 0.2.0 for one release while services moved to the public key.
- The `xdoe-report/` run folder marker (#82): the Runs view's **Make run** list of old run
  folders, `POST /experiments/from-folder`, and `xdoe-report/report.md` as a run's report.
  The sample run folders in the browser-only workspace keep their report at `report.md`.

### Known limitations

- No previews for Office files (docx, xlsx, pptx) or HEIC/TIFF images, which need a
  converter; notebooks show as JSON. Signed links last five minutes, so a long video
  paused past that may need a reload to seek.
- Memory still hasn't been tried with real Claude (#108). Server sessions and CSRF checks
  (#64) and the audit finding in CopilotKit's unused Vertex AI provider (#75) are still
  open.

## 0.2.0

Claude remembers: with `MEMORY=on`, Claude keeps notes about each user that only they
see, learns from quiet chats, finds notes by meaning and searches your past chats, and
shares notes with a workspace, node or group under review. Chat history moves to the
server, one private list per user, and outside services verify users with a public key
and get their own storage tokens.

### Upgrading from 0.1.2

- **Back up Postgres first.** Migrations `017_chats.sql` to `021_memory_packs.sql` run on
  agent start.
- Chats kept before this release are not carried over. Without server storage they were
  only in the app's memory anyway; from now on each user's chats are saved (#91).
- Memory is off until you set `MEMORY=on` (the Docker compose file passes it through),
  and it needs server storage. Learning from chats uses `MEMORY_MODEL` (default: the
  follow-up chips' Haiku), so with memory on expect a small model call per chat once it
  has been quiet for `MEMORY_IDLE_MINUTES` (default 10). `MEMORY_LEARN=off` keeps memory
  but stops learning.
- MCP servers get nothing new unless their `MCP_SERVERS` entry opts in with
  `"storageAccess": true` or `"memoryAccess": true`. Remote backends (`AGENT_URL`) now
  receive an `X-Knowledge-Storage` token with every run.
- Identity tokens (`X-Knowledge-User`) are now signed with a key pair derived from
  `AUTH_SECRET` (`v2`, Ed25519) instead of HMAC with the secret itself (#88). Outside
  services verify them with the public key from the agent's `GET /identity/public-key`
  (also logged at startup), so they no longer need `AUTH_SECRET`. Remote backends and MCP
  servers that verify `v1` tokens: switch to the public key (see [`docs/remote-agent.md`](docs/integrate/remote-agent.md)
  and `examples/python-agent`), or set `IDENTITY_FORMAT=v1` on the app and the agent until
  you do. `IDENTITY_FORMAT=v1` will be removed in the next release.
  Deployments without outside services need no change.

### Added

- Search by meaning over memory, and Claude searching past chats (#93, step 5). When the
  agent runs an embedding model (the one file search uses), `memory_search` also lists
  notes close in meaning to the query. In chats with memory, Claude can find and read
  the user's earlier chats with `chats_search` and `chats_read`; incognito chats are
  never found, and changes to memory after reading a past chat wait in the inbox.
- Memory for Python MCP servers (#93, step 5). With `"memoryAccess": true` in
  `MCP_SERVERS`, runs where memory is on send the server an `X-Knowledge-Memory` token
  for that chat. Through the agent's `/memory/agent` API the server gets the chat's
  memory prompt and the same memory tools as Claude; its changes always wait in the
  user's Memory inbox. The sample Python agent's `recall_user_notes` tool shows how.
- Memory packs and import (#93, step 4). A place's editors publish its shared notes to
  the hub as a memory pack, with numbered versions scanned like skills. Installing one
  in a workspace, node or group adds its notes there pinned to that version, read-only
  and Manual for everyone; installs can move to a newer version, be forked into the
  place's own notes, or be uninstalled. Hub admins verify versions, and publishers or
  admins yank them. "Import memory…" in the Memory view takes another assistant's
  memory (pasted, or a file) or a `.zip` export and puts every note in the inbox for
  review. Migration `021_memory_packs.sql` runs on start.
- Shared memory (#93, step 3). Notes can belong to the whole workspace, a knowledge node
  (and everything below it) or a group, and who reads and edits them follows the grants.
  Every chat gets the workspace's notes, its user's groups' notes and the notes of the
  node the user is in. Each one is Auto (in Claude's memory index), Manual (Claude finds
  it by searching) or Off, for everyone and per person. Claude never changes shared
  notes itself: its changes are proposals that the notes' editors accept or reject in the
  Memory view. "Share a copy" copies one of your own notes there, after you check its
  text, or sends it to the editors for review. Migration `020_shared_memory.sql` runs on
  start.
- Memory learns from chats (#93, step 2). Once a chat has been quiet for 10 minutes, a
  small model reviews it against the user's notes and adds, merges, corrects or retires
  notes (at most 5 changes per chat). A new "Ask first" mode sends every change, from chats
  and from learning, to a review inbox in the Memory view. Turns that read files, web pages
  or other tool output always go through the inbox, so text in them can't quietly rewrite
  memory. The Memory view also lists Claude's recent changes with Undo and marks notes
  unused for 60 days. `MEMORY_LEARN=off` turns learning off; `MEMORY_MODEL` and
  `MEMORY_IDLE_MINUTES` tune it. Migration `019_memory_learning.sql` runs on start.
- Personalized memory, experimental (#93). With `MEMORY=on` and server storage, Claude keeps
  short notes about each user across chats. Every chat's prompt gets an index of them, and
  Claude has memory tools to read, search, save, edit and delete notes. Only that user sees
  their notes, workspace owners included. The Memory view lists them, and each one opens in
  the middle pane to edit, restore an earlier version, archive or delete. Under the chat
  input, a line shows which notes Claude used or changed in the turn, with Undo. A chat can
  be made incognito so that Claude neither reads nor saves memory in it. Memory can be
  turned off per user and exported as a `.zip`. Migration `018_memory.sql` runs on start.
- Chat history is kept per user (#91). Chats survive reloads and restarts: with server
  storage in Postgres (migration `017_chats.sql`, run on start), without it in memory. The
  history button lists your own chats, which you can reopen, rename, archive or delete;
  nobody else sees them, workspace owners included. Before this, without CopilotKit
  Intelligence, chats were kept in the app's memory only, in one list shared by every
  signed-in user.
- Storage tokens for outside services (#88). MCP servers with `"storageAccess": true` and
  remote backends (`AGENT_URL`) get an `X-Knowledge-Storage` token with each run. With it they
  read and write workspace files through the storage API as Claude acting for the signed-in
  user: only that user's files, node writes as proposals, and no renaming, deleting, reviewing
  or sharing. The activity log records these changes as Claude's, with the service they came
  through. Tokens last `STORAGE_TOKEN_SECONDS` (default an hour), so long remote runs keep
  access. The Python sample gains `describe_column`, which reads a CSV from the workspace
  this way.

### Changed

- The AG-UI Claude adapter is 0.0.8 (still on Claude Agent SDK 0.3.296, which it pins).

### Known limitations

- Memory is experimental and hasn't been tried with real Claude yet. Turning notes into
  skills or knowledge nodes is planned for later (#93).
- Background jobs for long runs (#82), server sessions and CSRF checks (#64), and the
  `@fastify/busboy` audit finding in CopilotKit's unused Vertex AI provider (#75) are
  still open.

## 0.1.2

Runs become experiments: the Runs view replaces Traverse, Claude starts runs from your
files with an `analysis` skill and records where every result came from, and the chat
can go to a remote agent backend.

### Upgrading from 0.1.1

- Runs are experiments now (#82). The Traverse view, Focus mode, `?run=` links and
  `RUN_DIR_MARKERS` are gone; a run is an experiment with a `report.md`. Existing run
  folders (holding `xdoe-report/`) are listed in the Runs view, where **Make run** moves
  each into a new experiment with its history. Runs need server storage. Migrations
  `015_runs.sql` and `016_run_provenance.sql` run on start.
- The rules API (`RULES_API_URL`) is now asked `?run=<run title>&experiment=<id>`
  instead of `?run=<folder>`.
- `AGENT_URL` now names a remote agent backend for the chat. This repo's agent server
  moved to `LOCAL_AGENT_URL` (default `http://localhost:8000`). Remove
  `AGENT_URL=http://localhost:8000` from your `.env`, or rename it to
  `LOCAL_AGENT_URL`. The docker demo already sets `LOCAL_AGENT_URL`.
- Back up the database before upgrading, as for any release with migrations.

### Added

- A remote agent backend for the chat (`AGENT_URL`): runs go to
  `${AGENT_URL}/agent/report`, and this repo's own Claude agent and follow-up chips are
  off while storage and skills stay on this repo's server. Every chat run carries the
  user and where they are (node, experiment, open file) in
  `forwardedProps.knowledge_chatroom` (version 2: `experiment` with its `state` and
  `report`, no `run_dir`). See [`docs/remote-agent.md`](docs/integrate/remote-agent.md).
- The Runs view (#82) replaces Traverse: every run here and below, a **+** to start one,
  and a **Runs** tab comparing them by state, place, parameters and results. Runs can
  sit at the workspace root, have a state (ready, running, done, failed), and open from a
  link (`?experiment=<id>`). The app name goes to the workspace root's Runs view.
- Runs Claude starts (#82, step 2): `create_experiment` takes the files a run works from
  as `inputs`, linked in read only under `inputs/` at their current versions, and starts
  the run in state running with a `report.md`. `set_experiment_results` records the
  results and finishes it. Each run records its provenance (who, when, which chat, model,
  skill and tool versions, input versions and hashes) in the report's front matter and in
  the run panel.
- An `analysis` skill (#82, step 3), built in and Auto: Claude analyzes uploaded files as
  a run, with a report template and, with `SKILL_SCRIPTS=on`, a CSV profiling script.
  `create_experiment` takes `rerunOf` to run an earlier run again as a new run with the
  same inputs; the panel links a rerun to its original. A finished run can't be finished
  again with other results.

### Changed

- The app name in the title bar is a home link to the workspace root (#79).
- The chat shows everywhere, so a workspace with no runs can still chat about the
  files where you are (#81).

### Known limitations

- Analyses run within one chat turn; background jobs with progress for long runs are
  still open on #82.
- `npm audit` still reports `@fastify/busboy` (high) through CopilotKit runtime's
  unused Vertex AI provider (#75).
- Login sessions can't be revoked on the server yet (#64).

## 0.1.1

Bring your own tools and models, an admin panel for workspace owners, smarter chat
suggestions, and login that fails closed in production.

### Upgrading from 0.0.1

- Set `AUTH_MODE` (#64, #66): `oidc` for login or `local` for one built-in user. A
  production server with neither `AUTH_MODE` nor `AUTH_SECRET` now refuses to start
  instead of running without login. With login, `APP_URL` is required in production,
  and the issuer and `APP_URL` must use https unless on localhost
  (`AUTH_ALLOW_HTTP=true` for development). The docker demo sets `AUTH_MODE=local`.
- Migrations `013` (whoever adds a knowledge node owns it) and `014_last_seen.sql`
  (`users.last_seen_at` for the admin panel) apply at agent startup. Back up first, as
  for any upgrade.
- Serving over HTTPS: see the new HTTPS section in [`docs/deployment.md`](docs/operate/deployment.md).

### Added

- Admin panel for workspace owners (#67, #68): see everyone who has signed in and
  when they were last active, set their workspace role, create and nest groups and
  manage members, and read recent access changes.
- Outside MCP servers with `MCP_SERVERS`, optionally forwarding the signed-in user
  (#61), and a sample that brings a Python agent in as a skill plus a FastMCP server
  (`examples/python-agent`, #71).
- Chat suggestions (#57): first chips follow what is open (#58), and after each reply
  a small model suggests follow-ups (#59; `SUGGESTIONS_MODEL`,
  `CHAT_SUGGESTIONS=static` to turn off).
- Search by meaning through any OpenAI-compatible embeddings API such as LiteLLM or
  OpenRouter (`EMBEDDING_BASE_URL`, `EMBEDDING_MODEL`, `EMBEDDING_DIMENSIONS`), with
  background re-embedding when the model changes (#55, #56).
- Claude gets a read-only copy of the user's workspace files in its run folder and
  can search it with Read, Glob and Grep; skill scripts can read it, and `save_file`
  stores files they make (`AGENT_WORKDIR=off` to turn off) (#77, #78).
- Rename files from the file list; history and open tabs follow (#72).
- Delete workspace skills from the Skills panel (#54).
- `read_file` pages through long files with `offset`/`limit` (#63).

### Fixed

- Files can be renamed: anyone who can edit a place (workspace owners included) gets a
  Rename button next to Delete in the file list. The file keeps its history and open
  tab; read-only files and names already taken are refused. API: `PATCH
  /api/files/<path>` with `{"path": "<new path>"}`.

### Changed

- Chat history moved into the chat pane, next to New chat; the top-right chat
  button opens the chat with the cursor in the message box (#69, #70).
- Knowledge tree buttons show on touch screens, and whoever adds a node owns it, so
  editors can delete nodes they created (#62).
- Non-Claude model ids behind a gateway are kept as written; the docker demo passes
  `ANTHROPIC_BASE_URL` to the agent (#53).
- Dependencies (#73): CopilotKit 1.79 with AG-UI 1.0, Claude Agent SDK 0.3 with the
  AG-UI adapter 0.0.7, Anthropic SDK 0.135, Next.js 16.4.2, transformers.js 4.3 and
  patch updates across both packages.

### Fixed

- Post-login redirects stay on the app's origin (#65).
- The agent no longer accepts unsigned chat requests when login is on without a
  database (#66).

### Known limitations

- `npm audit` still reports `@fastify/busboy` (high) through CopilotKit runtime's
  Vertex AI provider, which this app doesn't use; no upstream fix yet.
- Login sessions can't be revoked on the server yet: a removed role applies on the
  next request, but the session cookie itself stays valid until it expires (#64).

## 0.0.1 — first demo release

The first tagged version of Knowledge Chatroom: an AI-assisted workspace where you
browse runs, keep a knowledge tree and work with Claude (Claude Agent SDK over
AG-UI, rendered with CopilotKit) on the files you have open.

### Try it

`docker compose --profile demo up --build` with `ANTHROPIC_API_KEY` in `.env`, then
open <http://localhost:3000> (#51). See the README for running from source.

### Workspace

- Three panes: files on the left, preview/editor in the middle, Claude on the right (#3).
- Claude sees the open file and selected lines, and its answers link back to files and
  lines (#6).
- Runs: Traverse to browse them, Focus to work in one; New Chat and Generate/Open
  Rules actions, which Claude can drive too (#13: #14, #16–#19, #32).

### Knowledge and storage

- Versioned file storage on PostgreSQL and any S3-compatible store; files stay in the
  browser when no database is configured (#5, #8).
- Knowledge tree (tech › module › loop › process, levels configurable) with files per
  node (#9).
- Experiments: fork a node, record hypotheses, parameters and results, compare side by
  side (#20).
- Search by words and paths, and by meaning with a local multilingual embedding model
  when pgvector is available (#25, #31).
- Proposed changes: Claude's edits to knowledge nodes and promoted experiments wait for
  review as diffs (#33).

### Access

- Optional OpenID Connect login, users, groups, viewer/editor/owner grants and an
  audit log (#11, #12).
- PostgreSQL row-level security and five-minute signed download links (#15).

### Skills

- Auto, Manual or Off per skill, set for everyone, for yourself or for one chat;
  `/name` to invoke; a status bar of skills each turn used (#34, #35).
- A skill hub per deployment: publish, install, update, fork, `.zip` import/export,
  with publish-time checks, verified versions, reports and update diffs (#37, #38).
- Optional skill scripts in the SDK's sandbox with `SKILL_SCRIPTS=on` (#44).

### Quality

- Locked installs, type checks, lint, unit, storage integration and browser/storage/
  login E2E in CI, with UI previews on every pull request (#2, #10, #22–#24, #26,
  #27, #39, #45).
- Next.js 16.4.0 and patched dependencies, with no known critical advisories (#50).
- Workspace sync hardened against failed saves, reconnects and permission changes
  (#40–#43, #46, #47).

### Known limitations

- Single-user demo defaults: the Docker stack runs without login and with local
  storage credentials. See [`docs/deployment.md`](docs/operate/deployment.md) before sharing it.
- Chat needs an Anthropic API key; search by meaning downloads its model (about
  120 MB) on first start.

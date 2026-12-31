# Security

## Reporting a vulnerability

Please report it privately, not in a public issue or pull request.

Use GitHub's private reporting: on this repository, open the **Security** tab and choose
**Report a vulnerability**. If that button is not there, open an issue that says only that
you have a security report, with no details, and a maintainer will arrange a private
channel with you.

Include what you can of:

- the version or commit, and how it was deployed (Docker demo, from source, with or without login);
- what an attacker needs to start with (no account, a Member, an editor on a node, a server on the private network);
- the steps, and what they could read or change.

There is no bounty. You will get an answer, and credit in the changelog if you want it.

## Supported versions

Fixes go to `main` and the next release. Older releases are not patched; upgrade to the
latest one (see [Upgrading](README.md#upgrading)).

## What is trusted with what

This is the model the code is written against. A behaviour that breaks one of these
statements is a vulnerability; a consequence of one is not.

### Processes and ports

- **Only the web app is public.** The Next.js UI (port 3000) checks the login session and
  is the only process a browser should reach. Put it behind HTTPS
  ([Deployment](docs/operate/deployment.md#https)).
- **The Python services are private.** `services/api` (8000), `services/agent` (9300) and any MCP server
  must be reachable only from the UI and from each other. They do not check a browser
  session. They trust a request because the UI signed who it is for.
- **One exception: an MCP server set to take access tokens** (`MCP_CALLER_TOKENS=oidc` or
  `either`) may also be reached by the MCP clients meant to use it, directly or through a
  gateway. Give it HTTPS and open it to those clients only, not to the internet. It trusts
  such a call because the login provider signed a token for this server and a person. Listing
  its tools needs no token; every tool call does. `services/api` and `services/agent` take no
  access tokens and stay private.
- **Who a request is for** travels as a signed token: the UI signs an identity token
  (`X-Knowledge-User`) with a key derived from `AUTH_SECRET`, which only the UI and `services/api`
  hold. `services/agent` and MCP servers get the public key (`KNOWLEDGE_PUBLIC_KEY`) and can verify
  tokens but not make them. Never give `AUTH_SECRET` to anything else.
- **Sign-ins are kept by `services/api`** (`login_sessions`), for a week at most. The
  session cookie and every identity, storage and memory token made from it name one, and
  `services/api` refuses them once it has ended: by signing out, here or everywhere, or by a
  workspace Owner for a member. A sign-in is for the whole app, so an Owner's sign-out also
  reaches the member's other workspaces, where it only means signing in again. Without a
  database nothing is kept, and a cookie lasts until it expires.
- **The login provider's refresh tokens** are kept by `services/api` only when a server in
  `MCP_SERVERS` has `tokenExchange`, one per sign-in, encrypted with `REFRESH_TOKEN_KEYS`, and
  are deleted with the sign-in, or within an hour after it expires. Whoever has both the
  database and that key can act as those people at the provider until their sessions end there,
  so keep the two apart. The web app passes the token on at sign-in and doesn't keep it. No
  route gives it out.
- **The object store** is private by default. With `S3_PUBLIC_URL` set, browsers fetch
  pictures, PDF, audio and video through short-lived signed links; everything else is served
  or downloaded through the app.
- **PostgreSQL** is reached only by `services/api`. Access rules are checked in the app, and again
  by Postgres row-level security when the database user may use the restricted role
  (`/health` says `rowSecurity`; `ROW_SECURITY=required` refuses to serve without it).
  The server's account may be one for data only (DML): then the schema's account
  (`MIGRATION_DATABASE_URL`) is given only to the `python -m api.migrate` deploy step, and the
  running server can't change the schema or grant privileges. Its work outside a signed-in
  user's transaction sees every row (`038_service_policy.sql`), as the tables' owner does.

### Modes

- **`AUTH_MODE=oidc`**: every request needs a signed-in user. A service that is missing its
  secret or key refuses calls; none of them falls back to "no login".
- **`AUTH_MODE=local`**: there is no login. Everyone who can reach the UI is the same
  built-in user, who owns the workspace. This is for one person on their own machine, or a
  demo. Do not expose it to a network you don't trust.

### People

- **A workspace Member** sees the names of the other members, the nodes shared with them,
  and their own chats and memory. They cannot see another member's chats or personal
  memory. Neither can an Owner.
- **A shared chat** is a read-only copy its owner makes for people and groups in the same
  workspace, after a preview of it. It holds the questions, Claude's answers and the names of
  the steps, never tool arguments or results, thinking, attachments, or steps about memory and
  past chats. Claude's answers can still quote a file or a memory note its viewers can't open,
  and nothing detects that: the owner decides from the preview. The audit log records who
  shared with whom, by id, without the chat's name or text. Claude and pipelines can neither
  share a chat nor read a shared one.
- **Notifications** are each person's own: nobody else reads them, Owners and platform admins
  included, and Claude and pipelines are refused. One is kept as ids only, and what it says is
  read with the access the person has now, so it never names something they can't open.
- **A viewer on a node** reads its files and may propose changes. **An editor** also writes,
  deletes (history is kept), and accepts or rejects proposals. **An owner** of a node also
  deletes it and manages who it is shared with.
- **A workspace Owner or Admin** manages members, roles and groups, and sees members'
  emails and the audit log. They also hand over and restore deleted experiments that were
  shared or archived, never drafts, on nodes they can view.
- **A restricted node** is open only to people given access on it or below it: grants above
  it, including Owners' and Admins' root grants, stop there. Owners and Admins see its name
  and the names and roles of who has access, not its content. Adding someone to a group that reaches inside one
  needs Full access there. An Owner can take one over, which is audited and shown to everyone
  with access. Claude can't restrict, lift or take over a node, or ask who has access.
- **A hub admin** (`HUB_ADMINS`) verifies and yanks skills published to the hub. Skills are
  instructions Claude follows, and with `SKILL_SCRIPTS=on` they include scripts that run in
  the agent's sandbox, so publishing and installing a skill is a trusted act. Memory packs,
  notes Claude reads, are verified and yanked the same way. Only a workspace's owners publish
  either; its editors install skills, and a place's editors install packs there. Hub admins also
  approve the MCP servers a hub plugin brings, for the whole deployment (see below).
- **A platform admin** sees the workspace inventory, which has every workspace's name and its
  Owners' emails, and can make anyone but themselves an Owner with Full access. So two of them
  could make each other Owners. Those the server names (`PLATFORM_ADMINS`) add and remove
  others on `/platform/admins`; the ones added there can't, so the role doesn't spread by
  itself. Any of them can publish an announcement, which everyone who signs in sees above the
  app: plain text and at most one `https` link, so a wrong one misleads people but runs
  nothing. Who published it is shown only to platform admins. Each such change is logged for
  platform admins. They read no workspace content, with
  one exception: what people send them with [Report a problem](docs/operate/reports.md), including
  its screenshots, which may show anything that was on the sender's screen, and the question
  and answer of a failed chat reply when the sender ticks them. A report names the reply's run,
  which finds its lines in the servers' logs but doesn't open the chat. Whoever can set environment
  variables or reach the database can do anything.
- Name people in these lists by login subject. An email is matched only when the login
  provider marked it verified. In `PLATFORM_ADMINS`, one that several accounts have names none
  of them.

### Claude and outside tools

- **Claude acts with the rights of the person chatting**, never more. In a knowledge node
  its edits are proposals that an editor accepts, and so are its changes to the workspace's
  skills and plugins (`skills/` and `plugins/`), since those are instructions it follows. A
  plugin brings no hooks, and a workspace plugin's own MCP servers (`mcp.json` / `.mcp.json`) never run. Claude has no
  tools for the hub, plugin settings or server approval. It cannot accept proposals, share,
  archive, delete or restore experiments or their runs, change roles, or delete files. It
  can start and finish runs of experiments the user works on; a finished run can't be
  changed by anyone. It reads an experiment's discussion and may propose a thread's
  conclusion to the node, but never posts, edits, resolves or removes comments. When an
  author tests their own unapproved skill draft in one chat (`PUT /skills/<name>/try`),
  the user explicitly pins the reviewed file hashes from the browser (storage tokens are
  refused), and non-editor drafts never run scripts.
- **A pipeline** (`PIPELINES=on`) is work that runs on its own with a key. It acts for its
  owner, a member of the workspace, and never past them: only the places (nodes and
  Experiments) and operations (read, write, runs, upload) it was given, with Claude's limits
  as well, except that it may upload Experiments when it has `upload`. Its writes in
  Knowledge are proposals. Only a key's hash is kept, and a key is shown once. Revoking a
  key or a pipeline, or the owner leaving the workspace, stops it at its next request; a
  request already accepted ends as it would have. A handover revokes every key, so a key
  never acts for a new owner, and an archived workspace stops its pipelines until it is
  restored. Keys go only to the storage routes, never to change streams or an
  experiment's discussion, and Claude can't make, see or revoke pipelines.
- **An outside MCP server** (`MCP_SERVERS`) receives the user's identity token and a
  short-lived storage token for the workspace the chat is in. With it, the server can read
  and propose what that user could. Only connect servers you would trust with that.
  Only the API server reads `MCP_SERVERS`; the chat agent gets each run's entries from it
  (`GET /plugins/run`, which answers only a chat run's storage token) with `${VAR}` left
  unfilled, so keep a server's secrets in variables, set where they are used.
- **An MCP server with `tokenExchange`** gets an access token the provider issued for that
  server and the user, only for a run whose sign-in `services/api` still keeps. That is checked
  before and after the provider is asked. When it can't be, the run gets no token for any
  server. The caller names a server; its audience and scopes, and which other tokens it may
  have beside that one, come from `MCP_SERVERS` alone. The entry goes only to an agent that
  says it can send the token, so one that can't never calls the server without it. A token
  already given out works until it expires, minutes later, also after a sign-out.
  Claude Code never holds the token. The agent's relay on 127.0.0.1 adds it to requests to the
  entry's own URL, and takes them only with a credential made for that server in that run,
  which ends with the run.
- **A hub plugin's own MCP server** (its `mcp.json` / `.mcp.json`) is in no run, and gets no token, until a
  hub admin approves that server of that plugin at its exact URL. A version that moves it to
  another URL waits for approval again. The plugin only asks for tokens (identity, storage,
  memory); the admin grants them, and a run gets only the kinds both granted and asked for by
  the installed version. Only remote servers with a literal URL and headers are accepted:
  commands (`stdio`) and `${VAR}`, which would run on or read the agent's host, come only from
  `MCP_SERVERS`. The API server never calls these servers itself (the "+" menu's buttons use
  `MCP_SERVERS` only), and a server named like one of `MCP_SERVERS` is left out of runs. An
  approved server is in a chat's runs only while its plugin is Auto; installs start Manual.
  Approve only a URL you would trust with the tokens you grant.
- **Content Claude reads is not trusted.** Files, search results, papers, comments and tool
  output can contain instructions. Once a chat has read outside content, changes to memory go to
  the user's inbox for approval instead of being saved.
- **Other sites can't make changes through a user's browser.** The UI refuses a change whose
  `Sec-Fetch-Site` or `Origin` header names another site, or a sandboxed page, with login on
  or off (`apps/web/src/lib/request-origin.ts`). Scripts send neither header and need a
  session or a pipeline key as before.
- **Files are untrusted too.** Stored HTML and SVG are served sandboxed, HTML previews in
  the editor run scripts automatically when opened (including files the assistant writes and
  tabs restored on reload) inside an opaque-origin iframe (`sandbox="allow-scripts"`, without
  `allow-same-origin`). The frame cannot read the app's DOM, cookies, storage or API
  responses; with login on, the `SameSite=Lax` session cookie is not sent, and its changes
  are refused like another site's (it sends `Origin: null`). Other non-media
  files download, and markdown does not load images from other servers.
- **An outside embedding API** (`EMBEDDING_BASE_URL`) receives passages of workspace files
  and, with memory on, the text of users' personal notes when Claude searches them. The
  default model runs inside `services/api` and sends nothing out. Only set the address of a
  service you would trust with both.

## Known limits

These are tracked in the open and are not new reports:

- Disabling someone at the login provider doesn't end their sign-in here. It lasts until it
  expires, a week at most, or until an Owner signs them out.
- An identity token already given to an MCP server or a remote agent backend verifies with
  the public key until it expires, up to an hour, also after its sign-in has ended. Those
  services don't ask `services/api`.
- An MCP server that takes the login provider's access tokens (`MCP_CALLER_TOKENS`) checks them
  with the provider's public keys and doesn't ask the provider about each call. A token works
  until it expires, also after its user signs out or is disabled.
- Skill scripts (`SKILL_SCRIPTS=on`) run sandboxed, with no network and only their run folder
  and the system's programs to read. CPU, memory and disk limits are the agent container's,
  shared by every user's scripts. Their sandbox needs a container without Docker's seccomp,
  AppArmor and `/proc` restrictions, so a kernel flaw is easier to reach from there. Leave
  scripts off unless you trust everyone who can publish or edit a skill.

### Process similarity

When enabled, the API sends the four source names and search settings to a trusted
[provider](docs/operate/similarity.md). Enable it only for a catalog whose ranked process
names may be disclosed to **every viewer of the source**, including viewers without
access to the targets. Rankings are shared within a workspace. The API resolves
links against the caller's visible tree on each read. A name alone conveys no
access, and the response does not distinguish a missing target from a hidden one.
Agent storage tokens and pipeline keys cannot use this endpoint.

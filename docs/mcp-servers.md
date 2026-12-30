# MCP servers

How to bring a tool to Claude as an MCP server, and the rules a server meets before it
joins a deployment. [services/mcp-template](../services/mcp-template/README.md) follows
every rule here and has a test for each. Start a new server by copying it
([below](#starting-from-the-template)).

How servers are connected (`MCP_SERVERS`, the "+" menu, tokens) is in
[Development](development.md#outside-mcp-servers). What each server is trusted with is
in [SECURITY.md](../SECURITY.md#claude-and-outside-tools).

## Which way in

A server reaches chat runs in one of three ways. What decides is what the tool touches and
whose credential it uses, not who wrote it.

| | First-party server | Team server through the gateway | Hub plugin server |
| --- | --- | --- | --- |
| Where it lives | `services/<name>/` in this repository, reviewed like any code | A team's own service, registered in the LiteLLM gateway | Anywhere: a plugin's `.mcp.json` names its URL |
| Who connects it | The operator, in `MCP_SERVERS` | The gateway administrator registers it; the operator adds the gateway entry to `MCP_SERVERS` | A hub admin approves that server at that exact URL |
| Transport | http, sse or stdio | http, from the gateway to the server and from the agent to the gateway | http or sse with a literal URL and headers |
| Secrets | `${VAR}`, filled from the agent's environment | One virtual key per server, as a `${VAR}`; upstream credentials stay in the gateway | None beyond the literal headers |
| Chatroom tokens | The ones its `MCP_SERVERS` entry asks for | None | At most the ones the admin grants |
| Who it serves | Each user, as themselves | Everyone in the deployment, as one key | Each user, as the vendor signs them in |
| Examples | `services/papers-mcp`, `services/lab-tools` | [examples/litellm-mcp](../examples/litellm-mcp/README.md) | A vendor's own remote MCP server |

Make it a **first-party server** when it:

- reads or writes workspace files, memory, or needs to know who the user is;
- has a contract with the chat UI (the paper cards look for `mcp__papers__` tools);
- needs stdio, an internal host, or data that must not leave the deployment;
- calls another service with a key the deployment holds (a `${VAR}`).

Put a **team server behind the gateway** when another team runs the service, the data is
something every member of the deployment may read, and the tool needs nothing from the
chatroom: a product catalog, a glossary, a status page. The gateway gives the team one place
to register it, limit its tools and revoke its key without a release of this app.

Use a **vendor's server** through a hub plugin when the vendor already runs one and the
tool needs nothing from the chatroom. Don't rewrite it.

Two designs to turn down in review:

- **An outside server that asks for chatroom tokens.** A server that needs the user's files
  or memory is first-party, or is approved for exactly the tokens it needs. Never forward
  `X-Knowledge-*` headers to a host the deployment doesn't run.
- **Per-user or per-workspace data behind the gateway.** Every chat reaches a gateway
  server with the same virtual key, so the server can't tell users apart and the gateway
  can't attribute calls to one. Data that depends on who asks is a first-party server.
- **A first-party server that stores each user's credentials for another service.** This
  app has no per-user credential store for outside services. Building one inside a tool
  server spreads secrets across processes nobody audits together. Ask for that feature
  instead.

When a feature needs both, split it: one server for the chatroom side, one for the other
service. A skill can use both. Don't build one server that holds every token.

## Rules for every server

These hold for first-party servers, and are what a hub admin checks before approving an
outside one.

### Who is calling

- Serve streamable HTTP. Only first-party servers may use stdio.
- Check every call. Accept only a token issued for this server: a chatroom token's `aud`
  must be `mcp:<name>`, and an OAuth access token's audience must be this server. Refuse
  anything else; a missing or bad token is a refusal, not an anonymous call.
- A valid audience says who a token is for, not what its holder may do. A server that
  guards something of its own checks the scope or role too.
- Behind the gateway the caller is the gateway, not a person. Accept calls only from it: a
  service credential the gateway sends, or a network only it can reach. Such a server knows
  no user, so it serves only what every member may read.
- Never pass the token you received on to another service. When a server calls another
  API, it uses a credential issued for that API. The MCP specification forbids token
  passthrough.

### Tools

- Shape tools around tasks, not around another API's endpoints. Fewer tools with clear
  jobs beat one tool per route.
- The name, description and input schema are what Claude reads. Say when to use the
  tool, what it returns, and its limits. Write them for Claude, in plain sentences.
- Type every argument and bound it: lengths, ranges, enums (`pydantic.Field`). A tool
  without arguments takes `{"type": "object", "additionalProperties": false}`.
- Return a model: the SDK sends it as `structuredContent` with its `outputSchema`, and as
  the same JSON in a text block.
- Annotate every tool with `ToolAnnotations`, honestly: `readOnlyHint`,
  `destructiveHint` (replacing content counts, even behind proposals or `If-Match`),
  `idempotentHint`, `openWorldHint`. The specification calls these hints: a client never
  trusts an outside server's hints to skip a confirmation, only to add one.
- Names, arguments and result shapes are a contract. Pin them in a test
  (`test_tool_list_is_the_contract`), and change them only with the skill or UI that uses
  them.
- Server and tool names match `[A-Za-z0-9_-]{1,64}`. Claude sees `mcp__<server>__<tool>`.

### Results and errors

- Keep each result well under what the agent takes from one tool, about 15k tokens
  (`services/agent/agent/text.py`). Return long content a page at a time, with where the
  next page starts (`offset`, `next_offset`).
- Fail with `ToolError` and a message that tells Claude what to do next ("read it again",
  "give a query"). No stack traces, tokens, keys or internal addresses in messages.
- Put data in results, never instructions. A tool's description and its results reach
  Claude's prompt, and Claude treats them as outside content: once a chat has read them,
  its memory changes wait in the inbox.

### Reaching other hosts

- Give every outgoing request a timeout and a size limit.
- A tool that fetches a URL it was given (from Claude, a search result, a file) checks the
  address after DNS lookup: public addresses only, no redirects followed. Copy
  `services/papers-mcp/papers_mcp/net.py` (`check_public`, `public_address`), or move it
  into `packages/knowledge` when a second server needs it.

## More rules for first-party servers

### Keycloak access tokens

A first-party server takes the chatroom's `X-Knowledge-User` token, signed with the key it
checks with `KNOWLEDGE_PUBLIC_KEY`. An MCP client that isn't
the chatroom can't get one, so a server can also take an access token from the provider
people sign in with. `MCP_CALLER_TOKENS` sets it for each server:

| Value | A call proves its user with |
| --- | --- |
| `chatroom` (default) | `X-Knowledge-User` |
| `oidc` | `Authorization: Bearer <access token>`. `X-Knowledge-User` alone is refused |
| `either` | The access token when the call has an `Authorization` header, else `X-Knowledge-User`. A bad access token is refused, whatever else is sent |

Whichever way, with login a call is for one user. Every chatroom token in it (user, storage,
memory) must be valid and name the user the call proved, or the call is refused before the
tool does anything.

The chatroom sends an access token to a server whose entry has `tokenExchange` (see
[below](#tokens-the-chatroom-gets-from-keycloak)), and `X-Knowledge-User` to one with
`forwardIdentity`. An entry can't have both. With `either`, a gateway must not send its own
credential in `Authorization`: the server would refuse it as a bad access token.

With `oidc` or `either`:

- Set `OIDC_ISSUER` as in the web app, and `OIDC_AUDIENCE` to a client id that only this
  server has. Two servers with one audience could each replay a caller to the other.
- The token must be signed with one of the provider's public keys, be unexpired, and come
  from that issuer for that audience. ID and refresh tokens are refused.
- It must be a person's, and a service account is refused. See the claims below.
- The user is `<iss>|<sub>`, the same as at sign-in.
- An access token opens no workspace. Files and memory still need the chatroom's storage and
  memory tokens.
- `KNOWLEDGE_PUBLIC_KEY` is needed for calls that carry a chatroom token. A server whose
  callers only ever send an access token works without it, and then refuses any call with a
  chatroom token in it.
- For a permission every call needs, set `OIDC_REQUIRED_SCOPES` (with `oidc` only, since a
  chatroom token has no scopes). For one tool, check `require_user(ctx).scopes` or `.roles`:
  the roles are those on this server's own client.
- The server fetches the provider's keys when first needed and every 10 minutes, and for an
  unknown key at most every 30 seconds. When the provider can't be reached it uses the keys it
  has for up to an hour, then refuses.
- A token works until it expires, also after its user signs out. Keep them short: Keycloak's
  default is 5 minutes.

The checks read these claims as Keycloak fills them by default:

| Claim | Where Keycloak gets it | Used for |
| --- | --- | --- |
| `typ` | Keycloak itself: `Bearer`, `ID` or `Refresh` | Telling an access token from the others |
| `sub` | The `basic` client scope | The user |
| `sid` | Keycloak itself, for a token made in a sign-in session | A person signed in. A service account has one too when its client may use refresh tokens, so this alone isn't enough |
| `preferred_username` | The `profile` client scope: the username | Refusing service accounts, whose username is `service-account-<client id>` |
| `resource_access` | The `roles` client scope | `require_user(ctx).roles` |

A token without `sub`, `sid` or `preferred_username` is refused, so keep `basic` and `profile`
on every client whose tokens reach the server, a gateway's included. **Don't map
`preferred_username` to anything but the username, and don't rename a service account's
user**: the server could then take a service account for a person. Another provider's tokens
may lack these claims, and are then refused.

The server doesn't tell clients where to get a token (no OAuth discovery or 401 answer), so a
client must be given one.

### Tokens the chatroom gets from Keycloak

An entry in `MCP_SERVERS` with `tokenExchange` is for a server that takes Keycloak access
tokens, directly or behind a gateway:

```json
"inventory": {"url": "https://gateway.example.com/inventory/mcp",
              "headers": {"x-litellm-api-key": "Bearer ${GATEWAY_KEY}"},
              "tokenExchange": {"audience": "inventory-mcp", "scopes": ["inventory.read"]}}
```

`audience` is the server's `OIDC_AUDIENCE`. `scopes` may be left out. For a chat run or a
"+" menu button, the API server refreshes the user's sign-in at Keycloak and exchanges the
result for a token with that audience (OAuth 2.0 Token Exchange, RFC 8693). An agent asks for
it at [`POST /identity/mcp-tokens`](remote-agent.md#what-the-backend-must-do) with the kind
`exchange`. An agent that doesn't say it can send the token
(`GET /plugins/run?supports=tokenExchange`) isn't given the server.

**Without a token the server isn't called**, not even to list its tools. The chat goes on
without it, with the other servers, and says beneath the answer why: sign in again, no
permission, the answer took too long, or not available right now.

**In a chat run** the token is on every request, and is renewed while the run goes on. Claude
Code never has it: the agent runs a relay on 127.0.0.1, and Claude Code gets the relay's
address with a credential for that one server in that one run. The relay:

- sends requests only to the entry's `url`, and follows no redirect. Give the final address.
- sends each request once. After a dropped connection or a 401 from the server Claude is told,
  and decides whether to call again: the first call may have gone through.
- starts no request after the run's storage token expires (`STORAGE_TOKEN_SECONDS`, an hour by
  default), also when a token would still be good. A call under way may finish.
- closes a stream that only waits for news (a `GET`, or `subscriptions/listen`) when the token
  on it ends, also when the server hasn't answered yet. Claude Code opens it again, with a new
  token; a `subscriptions/listen` only if the server had confirmed it.

**From the "+" menu** one token serves the whole call: the connection, then the tool. If it ends
before the tool is called, the tool isn't called and the person is told to try again. A call
already sent may finish. No redirect is followed here either.

The entry must be an `http` one. An entry with `sse` or `stdio`, with `forwardIdentity`, with an
`Authorization` header or a user name or password in its `url` (they would go where the token
goes) or with a mistake in `tokenExchange` is left out whole, and the API server's log says why. `storageAccess` and `memoryAccess` work
beside it, and the server gets those tokens only along with the access token: the API server
makes none of them for a request that doesn't ask for the exchange, or whose exchange fails.

**Turn it on only when every API server has been upgraded.** One from 0.5.0 or before ignores
`tokenExchange`: it lists the server and gives it to every agent, which then calls it with the
entry's static headers alone. An older agent with a new API server is safe: its runs go without
the server. So:

1. Upgrade every API server, then every agent, and wait until no old API server is left.
2. Set `REFRESH_TOKEN_KEYS` and the `OIDC_*` settings on the API servers, and `tokenExchange`
   in `MCP_SERVERS`.
3. Have people sign in again. A sign-in from before has no refresh token kept, so its runs get
   `REAUTH_REQUIRED`.

To go back to an old version, take the entry out first. An agent up to 0.4.0 reads
`MCP_SERVERS` itself, so leave the entry out of its copy.

With such an entry the API server refuses to start without login, a database, and:

| Setting | Value |
| --- | --- |
| `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` | The same as the web app's |
| `REFRESH_TOKEN_KEYS` | What refresh tokens are encrypted with, e.g. `openssl rand -hex 32`. Never `AUTH_SECRET` |

In Keycloak:

- The web app's client must be confidential, with **Standard token exchange** on.
- It must be able to ask for the audience: a client scope of it, or a client role the user has
  on the server's client, puts the audience in the token. A user without the role gets
  `PERMISSION_DENIED`, so roles are the way to say who may use a server.
- Leave **Allow refresh token in Standard Token Exchange** off. It isn't used.
- **Revoke Refresh Token** may be on. Then a refresh token works once and using it again ends
  the session, so the API servers take turns per sign-in.

**How long a sign-in can get tokens.** The chatroom keeps a sign-in for up to 7 days, but
Keycloak ends a session after 30 minutes without use (SSO Session Idle) and 10 hours in all
(SSO Session Max) by default. After that a run gets `REAUTH_REQUIRED`, though the rest of the
chatroom still works. Either raise those limits, or set `OIDC_OFFLINE_ACCESS=true` on the web
app to ask for a token that outlives the session. That one needs the realm role
`offline_access` on every user: Keycloak refuses the sign-in of a user without it.

**When the provider doesn't answer.** The API server never sends a refresh token twice when the
first time may have counted: with **Revoke Refresh Token** on, Keycloak would take that for
theft and end the session. It can't tell whether that is on. So when a refresh gets no usable
answer (a timeout, a dropped connection, a 5xx, or the API server stopped in the middle), it
forgets the token and the run gets `REAUTH_REQUIRED`. When Keycloak couldn't be reached at all,
or turned the request away, the token is kept and a later run tries again. The API server reads
Keycloak's configuration just before each refresh, so a restart or an outage is mostly noticed
while the token is still safe.

**What ends it.** Signing out of the chatroom, or an Owner ending a member's sign-ins, deletes
the refresh token, and no more access tokens are made. It isn't revoked at Keycloak. An access
token already given out works until it expires, by default within 5 minutes. An expired sign-in
gets no more tokens at once, and is deleted with its refresh token within an hour, while an API
server runs.

**HTTPS.** The gateway or server receives a token that proves who the user is, so use `https`
for its `url` in production. `OIDC_ISSUER` must be `https` too, except on localhost or with
`AUTH_ALLOW_HTTP=true`. For a certificate from your own authority, set `SSL_CERT_FILE` to a
file with that authority's certificate, on the API server (for Keycloak, and for the MCP servers
that the "+" menu's buttons call) and on the agent (for the MCP servers in chat runs). It
replaces the built-in list, so add the public ones if the process also calls public hosts, such
as the Claude API.

**Changing the key.** `REFRESH_TOKEN_KEYS` takes several keys, separated by commas or spaces.
The first encrypts and all of them decrypt.

1. Add the new key at the end, on every API server.
2. Then move it to the front, on every API server.
3. Remove the old one a week later, when every sign-in it encrypted has ended.

If a key leaked, end the sessions in Keycloak as well: a new key doesn't make a stolen refresh
token useless.

### Tokens and access

- Ask for the fewest tokens in `MCP_SERVERS`: `forwardIdentity` always, `storageAccess`
  only for workspace files, `memoryAccess` only for memory.
- Get login state from `knowledge_chatroom.identity.login_from_env`. A missing key refuses
  calls; it never turns login off. Give the server the public key
  (`KNOWLEDGE_PUBLIC_KEY`), never `AUTH_SECRET`.
- With login on, a tool that needs a token it wasn't given says which flag is missing
  instead of carrying on.
- Reach workspace files only through the storage API with the run's storage token
  (`knowledge_chatroom.storage`). Never connect to the database or the object store: the
  storage API is where access is checked and audited.

### Writing

A tool writes with Claude's rights, never more:

- In a knowledge node, a write is a proposal for an editor to accept. `storage.write` does
  this when given a `node`.
- A write names what it replaces. Pass the ETag from `storage.read` as `if_match`, or
  `create_only=True` for a new file. On `storage.Conflict` nothing was written: tell Claude
  to read again. Never overwrite blindly: take only an ETag a read returned, since `*`
  matches any version.
- A tool that replaces whole files needs a read that loses nothing. Refuse what can't be
  returned in full (a line too long for a page) instead of cutting it.
- No tool deletes files, accepts proposals, shares, or changes who has access.

### Running

- Run blocking calls off the event loop (`anyio.to_thread.run_sync`), so one slow request
  doesn't hold up the others.
- Log what happened (which tool, for whom, how long, the outcome), never tokens or the
  content of files, memory or results.
- Each setting the server reads gets a row in its table in [settings](settings.md); the
  settings check compares them. The name setting (`<NAME>_NAME`) must match the server's
  name in `MCP_SERVERS`, since tokens are signed for that name.

### Checks

From the server's folder:

```bash
uv run --locked pytest -q
```

And from the repository root, the lint and type checks that cover every service:

```bash
uv run --locked --no-sync ruff check packages/knowledge services examples
uv run --locked --no-sync pyrefly check --error-stale-baseline
node scripts/settings-check.mjs
```

The template's tests show what each server tests: a call without a user is refused, a
token for another server is refused, a workspace tool without the storage token is
refused, results are paged, a write names what it replaces, a node write is a proposal,
and the tool list is pinned.

## Admitting an outside server

Before approving a hub plugin's server, a hub admin checks:

1. It is the vendor's own server, at the vendor's own https address.
2. It signs users in with OAuth 2.1 and PKCE, and checks token audience.
3. Its tools and their annotations match the rules above. Note the tool list: a later
   version that changes it, or moves the URL, waits for approval again.
4. It gets no chatroom token it doesn't need. Most need none.
5. Where it keeps data, and for how long, is acceptable for the workspaces that will use it.

A gateway administrator checks the same before registering a team server, with one change
to the second point: the server accepts calls only from the gateway. The gateway allows only
the tools the team asked for, and each server gets its own virtual key.

## Starting from the template

1. Copy `services/mcp-template` to `services/<name>`, rename the `mcp_template` package
   and the `MCP_TEMPLATE_*` settings, and replace the tools and their tests.
2. Register the service where the repository lists its Python services:
   - `pyproject.toml`: `known-first-party`, pyrefly's `project-includes` and
     `search-path`, coverage's `source`;
   - `.github/workflows/quality.yml`: `coverage_sources`;
   - `scripts/settings-check.mjs` and a section in `docs/settings.md`;
   - `scripts/ci-changes.mjs` with a case in `tests/unit/ci-changes.spec.ts`, and the
     table in `docs/ci.md`;
   - `scripts/docker-changes.mjs` with a case in `tests/unit/docker-changes.spec.ts`;
   - the project map in `CONTRIBUTING.md`.
3. Run `uv lock`, then the checks above and `pnpm check:web` (it runs the unit specs).
4. Add the server to `MCP_SERVERS` with only the tokens it uses, and, if people run it
   with the demo, a profile in `docker-compose.yml`.

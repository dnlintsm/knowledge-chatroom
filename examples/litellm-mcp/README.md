# Publish a chat tool through LiteLLM

This guide connects a read-only product catalog to the built-in Python agent.
Your team hosts the MCP server. LiteLLM routes requests and controls access.
The chatroom builds its **+** menu from local configuration, so registering a
server in LiteLLM alone won't add it to the menu.

Each configured MCP server that no built-in plugin references becomes a
separate deployment plugin. This example defaults to manual activation.

```text
Chat (+ → Plugins → Search product catalog) → agent-py → LiteLLM /mcp → catalog /mcp → lookup_product
```

**Use the shared virtual key only for data everyone in the chatroom may read.**
The menu doesn't enforce workspace isolation. For data that differs by user, also
[send the user's access token](#a-server-that-knows-its-user). For file access or
writes, design per-user authorization, tenant isolation, and auditing first.

This example forwards no identity, storage, or memory tokens. If a service
needs them, keep its existing connection until you verify that the gateway
forwards each header only to the intended upstream and that the upstream
validates the signature and audience. See [Outside MCP servers](../../docs/develop/setup.md#outside-mcp-servers).

## 1. Prepare the MCP server (developer)

If you already have a Streamable HTTP MCP server, use its URL in step 2.
To try the sample instead, run these commands from the repository root.

```bash
uv sync --locked --all-packages
uv run --locked python examples/litellm-mcp/server.py
```

[server.py](server.py) listens on the loopback interface. Connect MCP Inspector
to `http://127.0.0.1:9700/mcp` and call `lookup_product` with
`{"sku":"DEMO-001"}`. Expect `{"sku": "DEMO-001", "name": "Blue notebook"}`. An unknown
SKU is a tool error, not an empty result.

For deployment, use a private HTTPS URL the gateway can reach. Restrict
incoming connections or require service authentication. Inside a container,
`localhost` refers to that container.

A server of your own follows the rules in [MCP servers](../../docs/integrate/mcp-servers.md):
bounded arguments, honest annotations (`readOnlyHint`), a result model, and tool errors
that tell Claude what to do. A server behind the gateway knows no chatroom user, unless it
gets the [user's access token](#a-server-that-knows-its-user), so it serves only what every
member may read.

## 2. Register the server in LiteLLM (gateway administrator)

1. Merge the `catalog` entry from [litellm.yaml](litellm.yaml) into your existing
   `mcp_servers` map. Set the upstream URL and `allowed_tools`. Keep gateway
   authentication enabled. Store any upstream credentials in the gateway's
   secret manager and reload the configuration.
2. Create a dedicated virtual key limited to `catalog` and its approved tools.
   Never use the master key. The `x-mcp-servers` header selects a route and
   grants no permissions. If your version cannot enforce isolation, use a
   dedicated gateway instance.
3. Connect MCP Inspector to your gateway's MCP endpoint, such as
   `https://gateway.example.com/mcp`. Set both headers from [mcp.json](mcp.json)
   in Inspector, substituting a test key for the placeholder. Verify that
   `tools/list` returns only approved tools. Repeat the sample query using
   the exact tool name returned by the gateway.
4. Repeat the checks without a key, without the routing header, and with an
   unauthorized server selected. Verify that none of these requests exposes
   unauthorized data.

We checked the configuration fields against LiteLLM 1.114.2. Tool name
prefixes may vary by version. See the [LiteLLM MCP documentation](https://docs.litellm.ai/docs/mcp).

## 3. Add the deployment plugin to the chatroom

Copy the `catalog` entry from [mcp.json](mcp.json) into your existing
`mcpServers` map. Update the server name, `x-mcp-servers`, menu label, chip
text, and key variable name. Point `url` at the gateway's MCP endpoint.
Use a separate key for each server.

Keep the literal placeholder `${CATALOG_GATEWAY_KEY}` in the example JSON.
Never commit a key. Hub plugins don't support environment variable expansion
in `.mcp.json`, so keep this file in the deployment configuration.

- Set `MCP_SERVERS` on `api` as JSON or a file path. The built-in `agent-py`
  fetches the configuration from `GET /plugins/run` on each run.
- Set `CATALOG_GATEWAY_KEY` in both services' environments and restart both.
  Each service expands the variable locally. A missing variable becomes an
  empty string.
- Check the effective mode in **Plugins**. Chat, personal, and workspace
  settings can override the default. In `manual` mode, the agent loads the
  tools only when the chip is on. It can then call any tool the connection
  exposes. Setting `ui.tools` to `[]` disables only direct calls from the web app.
- For a [custom remote agent](../../docs/integrate/remote-agent.md), configure the
  connection there and honor the chat's tool selections.

### Try it with Docker Compose

Replace both example URLs and supply `CATALOG_GATEWAY_KEY` through your shell
or secret manager. The [Compose override](compose.yaml) replaces `MCP_SERVERS`,
so merge any existing servers into the JSON file first. Run from the repository root.

```bash
docker compose -f docker-compose.yml -f examples/litellm-mcp/compose.yaml --profile demo up -d --build
```

## 4. Review and release checklist

- [ ] Include the server name, owning team, purpose, data scope, upstream URL,
      approved tools, and key variable name in the PR. Provide sanitized test
      inputs and expected results.
- [ ] Have the gateway administrator verify authorized and unauthorized requests.
      Enable the plugin in staging first.
- [ ] Sign in and check that `GET /api/tools` lists `catalog` with an empty
      `callable` array. This verifies only the menu configuration.
- [ ] In a new chat in manual mode, select **+ → Plugins → Search product catalog**.
      Ask “Use the product catalog to look up DEMO-001.” Verify that the agent
      calls the tool, returns **Blue notebook**, and leaves a matching gateway
      log entry. Remove the **Product catalog** chip and repeat the request.
      Verify that the gateway records no new catalog call.
- [ ] Repeat the checks in production.

To roll back, revoke the dedicated key, remove the chatroom entry, and restart
both services. Check for other consumers before removing the gateway registration.

## A server that knows its user

With Keycloak login, the gateway can pass on who is asking, and the MCP server decides what
that user may see. Two exchanges keep each token good for one service only:

```text
api: the user's sign-in → token for litellm → LiteLLM → token for inventory-mcp → MCP server
```

1. Set up the MCP server to take [Keycloak access tokens](../../docs/integrate/mcp-servers.md#keycloak-access-tokens),
   with `MCP_CALLER_TOKENS=oidc` and `OIDC_AUDIENCE=inventory-mcp`.
2. In Keycloak, make a confidential client `litellm` with **Standard token exchange** on, and
   a client `inventory-mcp`. The web app's client must be able to get a token for `litellm`,
   and `litellm` one for `inventory-mcp`. A user who may not get the second is refused by
   the gateway, not by the chatroom.
3. Merge the `inventory` entry from [litellm.yaml](litellm.yaml) into the gateway's
   configuration, and make a virtual key limited to `inventory`.
4. Add the server to the chatroom's `mcpServers`:

   ```json
   "inventory": {
     "type": "http",
     "url": "https://gateway.example.com/mcp",
     "headers": {
       "x-litellm-api-key": "Bearer ${INVENTORY_GATEWAY_KEY}",
       "x-mcp-servers": "inventory"
     },
     "tokenExchange": { "audience": "litellm" },
     "ui": { "label": "Look up stock", "chip": "Inventory", "mode": "manual" }
   }
   ```

   `api` and `agent` add the user's token as `Authorization`. The virtual key stays in its own
   header, and is only sent along with a token. Read
   [what `api` needs first](../../docs/integrate/mcp-servers.md#tokens-the-chatroom-gets-from-keycloak):
   every `api` upgraded, its `OIDC_*` settings and `REFRESH_TOKEN_KEYS`.

The MCP server sees the user who asked, but the token names `litellm` as the client that got
it (`azp`), not the chatroom. We ran this with the open-source LiteLLM 1.115.1 and Keycloak 26.7.

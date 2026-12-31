# MCP server template

A starting point for a first-party MCP server. It follows the rules in
[docs/integrate/mcp-servers.md](../../docs/integrate/mcp-servers.md), and `tests/test_server.py` has a test
for each. Copy the folder, rename it, and replace the tools and their tests. The
registration steps are at the end of that page.

| Tool | Shows |
| --- | --- |
| `whoami` | Every call proves its user, with a token signed for this server only |
| `read_lines` | A read-only tool: bounded arguments, results a page at a time, the version it read |
| `write_text` | A write through the storage API as the user: names what it replaces (`If-Match`), and proposes in a knowledge node |

```bash
uv sync --package mcp-template       # from the repository root
cd services/mcp-template
uv run python -m mcp_template.server # http://127.0.0.1:9600/mcp
uv run pytest -q
```

To connect it, add it to the API server's `MCP_SERVERS`:

```json
{"mcpServers": {"template": {"url": "http://127.0.0.1:9600/mcp",
                             "forwardIdentity": true, "storageAccess": true}}}
```

Its settings are in [docs/operate/settings.md](../../docs/operate/settings.md#mcp-template).

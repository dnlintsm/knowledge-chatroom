"""Read-only demo for a gateway running on the same host."""

from mcp.server.mcpserver import MCPServer

server = MCPServer("catalog")


@server.tool()
def lookup_product(sku: str) -> str:
    """Look up a product name by its exact SKU, for example DEMO-001."""
    return {"DEMO-001": "Blue notebook"}.get(sku, "Unknown SKU")


if __name__ == "__main__":
    server.run(transport="streamable-http", host="127.0.0.1", port=9400)

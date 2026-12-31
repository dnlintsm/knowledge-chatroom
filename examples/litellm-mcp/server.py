"""Read-only product catalog for trying a server behind the LiteLLM gateway.

It knows no chatroom user: every chat reaches it with the same gateway key, so it serves
only data everyone may read. It listens on loopback, the only place the gateway on the same
host calls it from; a deployed server accepts calls only from the gateway. The rules it
follows are in docs/integrate/mcp-servers.md.
"""

from typing import Annotated

from mcp.server.mcpserver import MCPServer
from mcp.server.mcpserver.exceptions import ToolError
from mcp.types import ToolAnnotations
from pydantic import BaseModel, Field

PRODUCTS = {"DEMO-001": "Blue notebook"}

server = MCPServer("catalog", instructions="Look up products in the catalog by their SKU.")


class Product(BaseModel):
    sku: str
    name: str


@server.tool(annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
def lookup_product(
    sku: Annotated[
        str,
        Field(
            min_length=1,
            max_length=32,
            pattern=r"^[A-Za-z0-9-]+$",
            description="The product's exact SKU, for example DEMO-001.",
        ),
    ],
) -> Product:
    """Look up a product's name by its exact SKU. Fails when no product has that SKU."""
    name = PRODUCTS.get(sku.upper())
    if name is None:
        raise ToolError(f"No product has the SKU {sku}. Check it with the user.")
    return Product(sku=sku.upper(), name=name)


if __name__ == "__main__":
    server.run(transport="streamable-http", host="127.0.0.1", port=9700)

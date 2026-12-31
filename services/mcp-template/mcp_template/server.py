"""A starting point for a first-party MCP server: copy this folder, rename it, replace the tools.

Run it:

    python -m mcp_template.server         # http://127.0.0.1:9600/mcp

and point the chatroom at it, asking only for the tokens its tools use:

    MCP_SERVERS={"mcpServers":{"template":{"url":"http://127.0.0.1:9600/mcp","forwardIdentity":true,"storageAccess":true}}}

Claude sees the tools as mcp__template__<tool>. docs/integrate/mcp-servers.md has the rules this
file follows; each tool shows one of them:

- whoami: every call proves who it is for, with a token signed for this server only.
- read_lines: read-only, bounded, paged, with the version (ETag) it read.
- write_text: writes through the storage API as the user, names what it replaces, and
  proposes in a knowledge node.

The tool names, arguments, annotations and result models are this server's contract with
Claude and the chat: tests/test_server.py pins them.
"""

from __future__ import annotations

import os
from collections.abc import Callable
from typing import Annotated

import anyio
from mcp.server.mcpserver import Context, MCPServer
from mcp.server.mcpserver.exceptions import ToolError
from mcp.types import ToolAnnotations
from pydantic import BaseModel, Field

from knowledge_chatroom import callers, identity, storage

from . import pages

# Must match the server's name in MCP_SERVERS: forwarded users are signed for "mcp:<name>",
# so a token meant for another server is refused here.
SERVER_NAME = os.environ.get("MCP_TEMPLATE_NAME", "template")
# Whether callers must be signed in. AUTH_MODE=local: no login.
# With login, KNOWLEDGE_PUBLIC_KEY is the chatroom's public key (the API server's
# GET /identity/public-key); never give this server AUTH_SECRET. Neither set is
# an error at startup: a missing key must not turn login off.
try:
    LOGIN = identity.login_from_env(os.environ)
    # Whose tokens prove a caller (MCP_CALLER_TOKENS): the chatroom's, Keycloak's, or either's.
    ACCEPTS = callers.accepts_from_env(os.environ, LOGIN)
except identity.LoginConfigError as err:
    raise SystemExit(f"[mcp-template] {err}") from None
# The chatroom's API server, api-py, whose storage API checks access for every read and write.
STORAGE_URL = os.environ.get("KNOWLEDGE_STORAGE_URL", "http://127.0.0.1:8000")
# Longest text write_text takes in one call.
MAX_WRITE_CHARS = 100_000
# The one form of etag write_text takes: a file's sha256, as read_lines returns it. An empty
# If-Match is no condition and "*" matches any version, so either would overwrite blindly.
ETAG = r'^"?[0-9a-f]{64}"?$'

INSTRUCTIONS = """Read and write text files in the user's workspace.
Use read_lines to read a file a page at a time; it returns the file's etag. To change a file,
read it, then call write_text with the whole new text and that etag. Without an etag,
write_text only creates a new file. In a knowledge node the change is a proposal an editor
accepts. Ask the user before writing more than 3 files at once."""

mcp = MCPServer(SERVER_NAME, instructions=INSTRUCTIONS)

# Annotations are hints the chat uses to decide when to ask the user first. Mark what a tool
# really does: a tool that replaces content is destructive even though proposals and If-Match
# guard it.
READ_ONLY = ToolAnnotations(readOnlyHint=True, openWorldHint=False)
REPLACES = ToolAnnotations(
    readOnlyHint=False, destructiveHint=True, idempotentHint=True, openWorldHint=False
)

Path = Annotated[
    str, Field(min_length=1, max_length=1024, description="The file's path in its place.")
]
Node = Annotated[
    str | None, Field(description="Knowledge node id the file is in (the user's currentNode).")
]
Experiment = Annotated[
    str | None,
    Field(description="Experiment id the file is in (the user's currentExperiment)."),
]


class Caller(BaseModel):
    sub: str = Field(description="The user's login subject.")
    name: str | None = None
    email: str | None = None


class FilePage(BaseModel):
    path: str
    etag: str | None = Field(description="This version of the file: pass it to write_text.")
    offset: int = Field(description="Line number (from 0) of the first line here.")
    lines: list[str] = Field(description="Joined with newlines, every page's lines are the file.")
    next_offset: int | None = Field(description="Where the next page starts; null at the end.")
    total_lines: int


class Saved(BaseModel):
    path: str
    proposed: bool = Field(description="True when an editor must accept it (a knowledge node).")


def require_user(ctx: Context) -> callers.Caller:
    """The signed-in user calling this tool; refuses calls that can't prove one.

    May fetch the login provider's keys: async tools call it through `signed_in`.
    """
    try:
        return callers.require(ctx.headers, LOGIN, ACCEPTS, SERVER_NAME)
    except callers.CallerRefused as err:
        raise ToolError(str(err)) from None


async def signed_in(ctx: Context) -> callers.Caller:
    """require_user, off the event loop."""
    return await anyio.to_thread.run_sync(require_user, ctx)


def storage_token(ctx: Context) -> str | None:
    """The run's storage token; with login, a workspace tool can't work without one."""
    token = (ctx.headers or {}).get(storage.STORAGE_HEADER)
    if LOGIN.required and not token:
        raise ToolError(
            f'Workspace files need "storageAccess": true for "{SERVER_NAME}" in MCP_SERVERS.'
        )
    return token


async def _run[T](fn: Callable[[], T]) -> T:
    """Runs blocking I/O off the event loop, so one slow call doesn't stall the others;
    storage refusals become tool errors whose message tells Claude what to do."""
    try:
        return await anyio.to_thread.run_sync(fn)
    except storage.WorkspaceError as err:
        raise ToolError(str(err)) from err


@mcp.tool(annotations=READ_ONLY)
def whoami(ctx: Context) -> Caller:
    """Which chatroom user is calling this server. Use when the user asks who it thinks they are."""
    user = require_user(ctx)
    return Caller(sub=user.sub, name=user.name, email=user.email)


@mcp.tool(annotations=READ_ONLY)
async def read_lines(
    path: Path,
    ctx: Context,
    node: Node = None,
    experiment: Experiment = None,
    offset: Annotated[int, Field(ge=0, description="First line to return, from 0.")] = 0,
    limit: Annotated[
        int, Field(ge=1, le=pages.MAX_LINES, description="Most lines to return.")
    ] = 200,
) -> FilePage:
    """Read a text file in the user's workspace a page of lines at a time: at the workspace root,
    in a knowledge node (`node`) or in an experiment (`experiment`). Reads only what the user may
    read. Keep calling with next_offset until it is null to read the whole file."""
    await signed_in(ctx)
    token = storage_token(ctx)
    found = await _run(
        lambda: storage.read(STORAGE_URL, path, token, node=node, experiment=experiment)
    )
    try:
        lines, next_offset, total = pages.page(found.text, offset, limit)
    except pages.LineTooLong as err:
        raise ToolError(str(err)) from err
    return FilePage(
        path=path,
        etag=found.etag,
        offset=offset,
        lines=lines,
        next_offset=next_offset,
        total_lines=total,
    )


@mcp.tool(annotations=REPLACES)
async def write_text(
    path: Path,
    text: Annotated[str, Field(max_length=MAX_WRITE_CHARS, description="The whole new text.")],
    ctx: Context,
    etag: Annotated[
        str | None,
        Field(
            pattern=ETAG,
            description="The etag read_lines returned; leave it out only for a new file.",
        ),
    ] = None,
    node: Node = None,
    experiment: Experiment = None,
    note: Annotated[
        str | None, Field(max_length=500, description="In a knowledge node: why, for the editor.")
    ] = None,
) -> Saved:
    """Create a text file, or replace one you read with read_lines (pass its etag). If the file
    changed since, nothing is saved: read it again. In a knowledge node this proposes the change
    for an editor to accept; at the workspace root and in an experiment it saves it."""
    await signed_in(ctx)
    token = storage_token(ctx)
    proposed = await _run(
        lambda: storage.write(
            STORAGE_URL,
            path,
            text.encode("utf-8"),
            "text/plain" if not path.endswith(".md") else "text/markdown",
            token,
            node=node,
            experiment=experiment,
            note=note,
            if_match=etag,
            create_only=etag is None,
        )
    )
    return Saved(path=path, proposed=proposed)


def main() -> None:
    mcp.run(
        transport="streamable-http",
        host=os.environ.get("MCP_TEMPLATE_HOST", "127.0.0.1"),
        port=int(os.environ.get("MCP_TEMPLATE_PORT", "9600")),
    )


if __name__ == "__main__":
    main()

"""Reading and writing the chatroom's workspace files as the calling user.

With "storageAccess": true in MCP_SERVERS, each run sends this server an
X-Knowledge-Storage token. Passed on unchanged to the chatroom's storage API
(the API server's /files, KNOWLEDGE_STORAGE_URL), it reads and writes
files as Claude acting for the signed-in user: only what that user can
reach, with writes in a knowledge node as proposals. This server
never connects to the chatroom's database or object store itself.

Without login there is no token, and the storage API answers as the local user.

A write names what it replaces: pass the ETag of your read as `if_match`, or
`create_only` for a new file. When the file changed since, nothing is written
and Conflict is raised, so Claude reads it again instead of overwriting.
"""

from __future__ import annotations

import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass

from ._http import error_reason

STORAGE_HEADER = "x-knowledge-storage"


class _NoRedirects(urllib.request.HTTPRedirectHandler):
    """
    Never follows a redirect. The storage API answers a binary file with a link
    to the object store, and urllib would send the request's headers on to it:
    the user's storage token, to another server.
    """

    def redirect_request(self, *args, **kwargs):
        return None


_opener = urllib.request.build_opener(_NoRedirects)
_REDIRECTS = (301, 302, 303, 307, 308)


class WorkspaceError(Exception):
    """The storage API refused or failed; the message is meant for Claude."""


class Conflict(WorkspaceError):
    """A conditional write found another version of the file (412): nothing was written."""


@dataclass(frozen=True)
class TextFile:
    """A text file as read: its content and the ETag that names this version."""

    text: str
    etag: str | None


def read_text(
    base_url: str,
    path: str,
    token: str | None,
    node: str | None = None,
    experiment: str | None = None,
    timeout: float = 30,
) -> str:
    """A text file's content from the workspace root, a knowledge node or an experiment."""
    return read(base_url, path, token, node=node, experiment=experiment, timeout=timeout).text


def read(
    base_url: str,
    path: str,
    token: str | None,
    node: str | None = None,
    experiment: str | None = None,
    timeout: float = 30,
) -> TextFile:
    """A text file and its ETag, to pass to write() as `if_match` when saving over it."""
    query = {k: v for k, v in (("node", node), ("experiment", experiment)) if v}
    url = f"{base_url.rstrip('/')}/files/{urllib.parse.quote(path.lstrip('/'))}"
    if query:
        url += "?" + urllib.parse.urlencode(query)
    request = urllib.request.Request(url, headers={STORAGE_HEADER: token} if token else {})
    try:
        with _opener.open(request, timeout=timeout) as response:
            return TextFile(response.read().decode("utf-8"), response.headers.get("ETag"))
    except urllib.error.HTTPError as err:
        if err.code in _REDIRECTS:
            # A link to the object store: what the API sends for a binary file.
            raise WorkspaceError(f"{path} isn't a text file") from err
        raise WorkspaceError(f"Couldn't read {path} ({err.code}): {error_reason(err)}") from err
    except (urllib.error.URLError, TimeoutError) as err:
        raise WorkspaceError(
            f"The chatroom's storage API at {base_url} isn't reachable: {err}"
        ) from err
    except UnicodeDecodeError as err:
        raise WorkspaceError(f"{path} isn't a text file") from err


def write(
    base_url: str,
    path: str,
    data: bytes,
    mime: str,
    token: str | None,
    *,
    node: str | None = None,
    experiment: str | None = None,
    note: str | None = None,
    if_match: str | None = None,
    create_only: bool = False,
    timeout: float = 60,
) -> bool:
    """Write a file; True when it became a proposal (in a knowledge node), False when written.

    `if_match` (an ETag from read()) writes only over that version, and `create_only`
    only when no file is there; either way Conflict means nothing was written. A
    proposal ignores both: its reviewer sees what it would change before accepting.
    """
    if if_match is not None and create_only:
        raise ValueError("Pass if_match or create_only, not both")
    if if_match is not None and not if_match.strip():
        # Sent without the header, this would overwrite whatever is there.
        raise ValueError("if_match is empty: pass the ETag read() returned")
    propose = bool(node) and not experiment
    query: dict[str, str] = {k: v for k, v in (("node", node), ("experiment", experiment)) if v}
    if propose:
        query["propose"] = ""
        if note:
            query["note"] = note
    url = f"{base_url.rstrip('/')}/files/{urllib.parse.quote(path.lstrip('/'))}"
    if query:
        url += "?" + urllib.parse.urlencode(query)
    headers = {"Content-Type": mime}
    if token:
        headers[STORAGE_HEADER] = token
    if if_match is not None:
        headers["If-Match"] = if_match
    elif create_only:
        headers["If-None-Match"] = "*"
    request = urllib.request.Request(url, data=data, method="PUT", headers=headers)
    try:
        with _opener.open(request, timeout=timeout):
            return propose
    except urllib.error.HTTPError as err:
        if err.code == 412:
            if create_only:
                raise Conflict(
                    f"{path} already exists: read it and change it instead; nothing was saved"
                ) from err
            raise Conflict(
                f"{path} changed or was removed since it was read: read it again and redo "
                "the change; nothing was saved"
            ) from err
        if err.code == 413:
            raise WorkspaceError(
                f"{path} is larger than the workspace accepts (MAX_UPLOAD_BYTES)"
            ) from err
        raise WorkspaceError(f"Couldn't save {path} ({err.code}): {error_reason(err)}") from err
    except (urllib.error.URLError, TimeoutError) as err:
        raise WorkspaceError(
            f"The chatroom's storage API at {base_url} isn't reachable: {err}"
        ) from err

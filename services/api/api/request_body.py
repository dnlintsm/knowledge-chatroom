"""Bounded request bodies and JSON decoding shared across API routers."""

from __future__ import annotations

import asyncio
import json
import math
from typing import Any

from fastapi import Request

from .run_report import js_number

MAX_JSON_BYTES = 64 * 1024


async def read_body(request: Request, limit: int) -> bytes | None:
    """The body, or None when it is over `limit` bytes."""
    chunks: list[bytes] = []
    size = 0
    async for chunk in request.stream():
        size += len(chunk)
        if size > limit:
            return None
        chunks.append(chunk)
    return b"".join(chunks)


def _js_int(text: str) -> int | float | None:
    """
    A JSON integer as JSON.parse reads it, a double: past 2**53 it is rounded as
    JavaScript rounds it, so what is stored matches what the web app and a run's
    report show. Too large for a double: null, as JSON.stringify writes Infinity.
    """
    if len(text.lstrip("-")) <= 15:
        return int(text)
    value = float(text)
    if math.isinf(value):
        return None
    if abs(value) < 2**53:
        return int(text)
    # The digits JSON.stringify would send on, e.g. 12345678901234567000.
    return value if abs(value) >= 1e21 else int(js_number(value))


def _js_float(text: str) -> float | None:
    value = float(text)
    return None if math.isinf(value) else value


def _refuse(constant: str) -> None:
    raise ValueError(constant)  # NaN and Infinity aren't JSON


def parse_json(text: str) -> Any:
    """JSON.parse: numbers read as JavaScript reads them; ValueError when it isn't JSON."""
    return json.loads(text, parse_constant=_refuse, parse_int=_js_int, parse_float=_js_float)


# Above this, a body is parsed in a worker thread: parsing megabytes of JSON
# takes seconds, and on the event loop that would stall every other request.
PARSE_INLINE_BYTES = 256 * 1024


async def parse_body(data: bytes) -> Any:
    """`data` as JSON (parse_json's rules); raises ValueError when it isn't."""
    # As TextDecoder reads it: a leading byte order mark dropped.
    text = data.decode("utf-8", errors="replace").removeprefix("\ufeff")
    if len(data) <= PARSE_INLINE_BYTES:
        return parse_json(text)
    return await asyncio.to_thread(parse_json, text)


def declares_json(request: Request) -> bool:
    """
    Whether the body says it is JSON. A page on another site can post a form
    or plain text here with the user's cookie and no preflight, but not
    application/json: the browser asks first, and the app's proxy doesn't
    answer for other origins. So a JSON route reads nothing else.
    """
    media = request.headers.get("content-type", "").split(";")[0].strip().lower()
    return media == "application/json" or media.endswith("+json")


async def read_json(request: Request) -> dict[str, Any] | None:
    """
    The JSON object in the body (at most 64 KiB), or None: also when the body
    isn't sent as application/json (declares_json).
    """
    return json_object(request, await read_body(request, MAX_JSON_BYTES))


def json_object(request: Request, body: bytes | None) -> dict[str, Any] | None:
    """read_json, for a body already read."""
    if body is None or (body and not declares_json(request)):
        return None
    try:
        # As TextDecoder reads it: a leading byte order mark dropped.
        value = parse_json(body.decode("utf-8", errors="replace").removeprefix("\ufeff"))
    except ValueError:
        return None
    return value if isinstance(value, dict) else None

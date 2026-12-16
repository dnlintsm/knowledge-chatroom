"""The routers share a bounded reader but differ on which JSON bodies they accept."""

import pytest
from fastapi import Request

from api import memory_routes, request_body, skills_routes


@pytest.mark.anyio
@pytest.mark.parametrize(
    ("body", "storage", "memory", "skills"),
    [
        (b"", None, {}, {}),
        (b"[]", None, None, {}),
        (b'\xef\xbb\xbf{"id":1}', {"id": 1}, None, None),
        (b'{"id":1}', {"id": 1}, {"id": 1}, {"id": 1}),
        (b'{"id":NaN}', None, None, None),
    ],
)
async def test_route_json_rules(body, storage, memory, skills):
    async def receive():
        return {"type": "http.request", "body": body}

    for reader, expected in (
        (request_body.read_json, storage),
        (memory_routes.read_json, memory),
        (skills_routes.read_json, skills),
    ):
        headers = [(b"content-type", b"application/example+json; charset=utf-8")]
        assert await reader(Request({"type": "http", "headers": headers}, receive)) == expected

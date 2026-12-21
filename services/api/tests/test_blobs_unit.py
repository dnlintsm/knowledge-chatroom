"""Unit tests for blob download URL disposition handling (no database or S3 needed)."""

from __future__ import annotations

import asyncio

import httpx

from api.blobs import BlobStore, S3Settings, attachment_disposition


def test_download_url_defaults_inline_for_media_and_forces_attachment_when_requested():
    store = BlobStore(
        S3Settings(
            endpoint="http://s3.internal:9000",
            public_url="http://files.example.test",
            bucket="knowledge",
            access_key_id="test",
            secret_access_key="test",
        )
    )
    inline_url = asyncio.run(store.download_url("a" * 64, "image/png", "etch chart.png"))
    assert inline_url is not None
    assert (
        httpx.URL(inline_url).params["response-content-disposition"]
        == "inline; filename*=UTF-8''etch%20chart.png"
    )

    attached_url = asyncio.run(
        store.download_url("a" * 64, "image/png", "etch chart.png", attachment=True)
    )
    assert attached_url is not None
    assert (
        httpx.URL(attached_url).params["response-content-disposition"]
        == attachment_disposition("etch chart.png")
        == "attachment; filename*=UTF-8''etch%20chart.png"
    )

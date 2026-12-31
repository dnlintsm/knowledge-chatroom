"""Content-addressed bytes in the S3-compatible store.

A blob's key is the sha256 of its bytes (blobs/<first two hex>/<sha256>), so
blobs never change once written and identical content is stored once.
boto3 is blocking, so each call runs in a worker thread.
"""

from __future__ import annotations

import asyncio
import hashlib
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any
from urllib.parse import quote

from .paths import shown_inline

# How long a download link works. Access is checked when the link is made.
DOWNLOAD_LINK_SECONDS = 300
# encodeURIComponent leaves these as they are.
_URI_COMPONENT_SAFE = "-_.!~*'()"


def sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def attachment_disposition(filename: str) -> str:
    """A Content-Disposition header value that forces a browser download under `filename`."""
    return f"attachment; filename*=UTF-8''{quote(filename, safe=_URI_COMPONENT_SAFE)}"


@dataclass(frozen=True)
class S3Settings:
    """The S3_* settings."""

    endpoint: str | None = None
    region: str = "us-east-1"
    bucket: str = "knowledge"
    access_key_id: str | None = None
    secret_access_key: str | None = None
    force_path_style: bool = True
    # The store as browsers reach it, for signed download links; None: bytes go through the app.
    public_url: str | None = None

    @classmethod
    def from_env(cls, env: Mapping[str, str]) -> S3Settings:
        return cls(
            endpoint=env.get("S3_ENDPOINT") or None,
            region=env.get("S3_REGION") or "us-east-1",
            bucket=env.get("S3_BUCKET") or "knowledge",
            access_key_id=env.get("S3_ACCESS_KEY_ID") or None,
            secret_access_key=env.get("S3_SECRET_ACCESS_KEY") or None,
            force_path_style=env.get("S3_FORCE_PATH_STYLE", "true") != "false",
            public_url=env.get("S3_PUBLIC_URL") or None,
        )


def is_not_found(err: Exception) -> bool:
    """Whether a store error means the object (or bucket) isn't there, as opposed to a failure."""
    response: dict[str, Any] = getattr(err, "response", None) or {}
    code = str(response.get("Error", {}).get("Code", ""))
    status = response.get("ResponseMetadata", {}).get("HTTPStatusCode")
    return code in ("404", "NotFound", "NoSuchKey", "NoSuchBucket") or status == 404


def is_bucket_taken(err: Exception) -> bool:
    """Whether CreateBucket failed because the bucket is already there.

    Both servers create the bucket at startup, so on an empty store one of them
    can lose that race. The bucket then exists, which is all that
    startup needs.
    """
    response: dict[str, Any] = getattr(err, "response", None) or {}
    code = str(response.get("Error", {}).get("Code", ""))
    return code in ("BucketAlreadyOwnedByYou", "BucketAlreadyExists")


class BlobStore:
    def __init__(self, settings: S3Settings) -> None:
        import boto3
        from botocore.config import Config

        self.bucket = settings.bucket

        def client(endpoint: str | None):
            # Without keys, boto3 looks for credentials as the AWS SDK does (environment, profile, instance role).
            has_keys = bool(settings.access_key_id and settings.secret_access_key)
            return boto3.session.Session().client(
                "s3",
                endpoint_url=endpoint,
                region_name=settings.region,
                aws_access_key_id=settings.access_key_id if has_keys else None,
                aws_secret_access_key=settings.secret_access_key if has_keys else None,
                config=Config(
                    signature_version="s3v4",
                    s3={"addressing_style": "path" if settings.force_path_style else "auto"},
                    # As many uploads at once as the thread pool runs.
                    max_pool_connections=32,
                    # Checksums only where S3 requires them, as not every S3-compatible store
                    # takes the ones newer AWS SDKs add to every upload.
                    request_checksum_calculation="when_required",
                    response_checksum_validation="when_required",
                ),
            )

        self._client = client(settings.endpoint)
        # Signs links for the address browsers use (S3_PUBLIC_URL).
        self._public = client(settings.public_url) if settings.public_url else None

    @staticmethod
    def key(sha256: str) -> str:
        return f"blobs/{sha256[:2]}/{sha256}"

    async def ensure_bucket(self) -> None:
        """Creates the bucket at startup when missing."""

        def run() -> None:
            try:
                self._client.head_bucket(Bucket=self.bucket)
            except Exception as err:
                if not is_not_found(err):
                    raise
                try:
                    self._client.create_bucket(Bucket=self.bucket)
                except Exception as create_err:
                    if not is_bucket_taken(create_err):
                        raise
                    # Another server made it first. BucketAlreadyExists can also mean
                    # someone else's bucket, so check this one can use it.
                    self._client.head_bucket(Bucket=self.bucket)

        await asyncio.to_thread(run)

    async def put(self, sha256: str, data: bytes, mime: str) -> None:
        key = self.key(sha256)

        def run() -> None:
            try:
                self._client.head_object(Bucket=self.bucket, Key=key)
                return  # Same hash, same bytes: already stored.
            except Exception as err:
                if not is_not_found(err):
                    raise
            self._client.put_object(
                Bucket=self.bucket, Key=key, Body=data, ContentType=mime, ContentLength=len(data)
            )

        await asyncio.to_thread(run)

    async def get(self, sha256: str) -> bytes:
        def run() -> bytes:
            answer = self._client.get_object(Bucket=self.bucket, Key=self.key(sha256))
            return answer["Body"].read()

        return await asyncio.to_thread(run)

    # Objects under a key of their own, which unlike a blob can be deleted
    # (reports.py).

    async def put_object(self, key: str, data: bytes, mime: str) -> None:
        def run() -> None:
            self._client.put_object(
                Bucket=self.bucket, Key=key, Body=data, ContentType=mime, ContentLength=len(data)
            )

        await asyncio.to_thread(run)

    async def get_object(self, key: str) -> bytes:
        def run() -> bytes:
            return self._client.get_object(Bucket=self.bucket, Key=key)["Body"].read()

        return await asyncio.to_thread(run)

    async def delete_object(self, key: str) -> None:
        """
        Deletes the object, every version of it; fine when it isn't there.

        A bucket that keeps versions answers with a marker it put on top, and
        still has the bytes. Then each version goes by its id, the markers too.
        Only such a bucket is asked for its versions, as not every
        S3-compatible store, or every account's policy, allows that.
        """

        def run() -> None:
            try:
                answer = self._client.delete_object(Bucket=self.bucket, Key=key)
            except Exception as err:
                if is_not_found(err):
                    return
                raise
            if not (answer.get("DeleteMarker") or answer.get("VersionId")):
                return
            pages = self._client.get_paginator("list_object_versions")
            for page in pages.paginate(Bucket=self.bucket, Prefix=key):
                for version in (*page.get("Versions", ()), *page.get("DeleteMarkers", ())):
                    if version["Key"] == key:
                        self._client.delete_object(
                            Bucket=self.bucket, Key=key, VersionId=version["VersionId"]
                        )

        await asyncio.to_thread(run)

    async def download_url(
        self, sha256: str, mime: str, filename: str, *, attachment: bool = False
    ) -> str | None:
        """A short-lived link browsers can download the blob from, or None when the store isn't public."""
        public = self._public
        if public is None:
            return None
        disposition = (
            attachment_disposition(filename)
            if attachment or not shown_inline(mime)
            else f"inline; filename*=UTF-8''{quote(filename, safe=_URI_COMPONENT_SAFE)}"
        )
        params = {
            "Bucket": self.bucket,
            "Key": self.key(sha256),
            "ResponseContentType": mime,
            # Shown in place only for types that can't act as a page (paths.shown_inline),
            # unless the caller explicitly asked for a download.
            "ResponseContentDisposition": disposition,
        }
        # Signing is local (no request), so it needn't leave the event loop.
        return public.generate_presigned_url(
            "get_object", Params=params, ExpiresIn=DOWNLOAD_LINK_SECONDS
        )

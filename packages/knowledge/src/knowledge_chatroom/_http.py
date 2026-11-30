"""Shared HTTP error helpers for the storage and memory clients."""

from __future__ import annotations

import json
import urllib.error


def error_reason(err: urllib.error.HTTPError) -> str:
    """Extracts the API's JSON error message from an HTTPError, falling back to the HTTP reason."""
    try:
        return json.loads(err.read()).get("error") or err.reason
    except ValueError, AttributeError:
        return err.reason

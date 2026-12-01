"""Store distinct message values once while preserving each full AG-UI snapshot."""

from __future__ import annotations

import hashlib
import json
from typing import Any

SnapshotRefs = dict[str, list[str]]


def split_snapshots(events: list[Any]) -> tuple[list[Any], SnapshotRefs, dict[str, Any]]:
    """Extract messages from snapshots, keeping their exact order and membership."""
    stored = list(events)
    refs: SnapshotRefs = {}
    values = {}
    for index, event in enumerate(events):
        if not isinstance(event, dict) or event.get("type") != "MESSAGES_SNAPSHOT":
            continue
        messages = event.get("messages")
        if not isinstance(messages, list):
            continue
        digests = []
        for message in messages:
            # JSONB ignores object key order. Canonical keys let the same value
            # also share a row when an agent sends the keys in another order.
            encoded = json.dumps(message, sort_keys=True, separators=(",", ":")).encode("ascii")
            digest = hashlib.sha256(encoded).hexdigest()
            digests.append(digest)
            values[digest] = message
        refs[str(index)] = digests
        stored[index] = {key: value for key, value in event.items() if key != "messages"}
    return stored, refs, values


def expand_snapshots(
    events: list[Any], refs: SnapshotRefs | None, values: dict[str, Any]
) -> list[Any]:
    """Restore the AG-UI events from one run, including empty snapshots."""
    if not refs:
        return events
    restored = list(events)
    for key, digests in refs.items():
        index = int(key)
        restored[index] = {**events[index], "messages": [values[digest] for digest in digests]}
    return restored

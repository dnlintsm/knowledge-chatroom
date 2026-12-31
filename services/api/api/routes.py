"""The route groups this server serves, one router each.

Every other request is answered 404 (unserved.not_served). A route added here
is in the API's spec (packages/contracts/openapi/storage.yaml) and its
conformance suite (packages/contracts/conformance).
"""

from __future__ import annotations

from fastapi import APIRouter

from . import (
    announcements,
    login_sessions,
    memory_routes,
    notifications,
    pipelines,
    platform,
    reports,
    server_routes,
    skills_routes,
    storage_routes,
    tools,
    workspaces,
)

# Route groups:
# - /access, /nodes, /files, /experiments, /runs, /proposals, /search, /chats, /shared-chats,
#   /comments (storage_routes.py)
# - /skills and /hub (skills_routes.py), and /tools (tools.py; no storage needed)
# - /memory (memory_routes.py, with MEMORY=on)
# - /identity/public-key, /identity/mcp-tokens and /suggest (server_routes.py; no storage needed)
# - /identity/sessions and /identity/session (login_sessions.py)
# - /workspaces (workspaces.py), /platform (platform.py), /reports (reports.py),
#   /announcements (announcements.py), /notifications (notifications.py)
#   and /pipelines (pipelines.py)
ROUTERS: list[APIRouter] = [
    workspaces.router,
    platform.router,
    announcements.router,
    notifications.router,
    reports.router,
    pipelines.router,
    storage_routes.router,
    skills_routes.router,
    tools.router,
    memory_routes.router,
    server_routes.router,
    login_sessions.router,
]
# The storage API's sections served here once the database is ready.
STORAGE_PREFIXES = (
    "/access",
    "/nodes",
    "/files",
    "/experiments",
    "/runs",
    "/proposals",
    "/search",
    "/chats",
    "/shared-chats",
    "/skills",
    "/hub",
    "/plugins",
    "/workspaces",
    "/platform",
    "/announcements",
    "/notifications",
    "/reports",
    "/pipelines",
    "/comments",
)

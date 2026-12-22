# The MCP server template (mcp_template/server.py). A server copied from it keeps this
# file with its own names. It builds from the repository root, the uv workspace that
# also holds packages/knowledge:
#
#   docker build -f services/mcp-template/Dockerfile -t knowledge-chatroom-mcp-template .

ARG PYTHON_IMAGE=python:3.14-slim
ARG UV_IMAGE=ghcr.io/astral-sh/uv:0.11.32
FROM ${UV_IMAGE} AS uv

FROM ${PYTHON_IMAGE}
COPY --from=uv /uv /usr/local/bin/uv
ENV UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy UV_PYTHON_DOWNLOADS=never
WORKDIR /app
# Dependencies first (from uv.lock), so code changes reuse this layer.
COPY pyproject.toml uv.lock ./
COPY packages/knowledge ./packages/knowledge
COPY services/mcp-template/pyproject.toml ./services/mcp-template/
RUN uv sync --frozen --no-dev --package mcp-template
COPY services/mcp-template/mcp_template ./services/mcp-template/mcp_template

WORKDIR /app/services/mcp-template
ENV PATH="/app/.venv/bin:$PATH" MCP_TEMPLATE_HOST=0.0.0.0 MCP_TEMPLATE_PORT=9600
EXPOSE 9600
USER nobody
CMD ["python", "-m", "mcp_template.server"]

# The API server (api/app.py) for docker-compose.yml's `api` service:
# storage, access, skills, memory, search and chat history. It builds from the
# repository root, the uv workspace that also holds packages/knowledge:
#
#   docker build -f services/api/Dockerfile -t knowledge-chatroom-api .
#
# The image carries the SQL migrations, which the server applies as it starts
# and expects the database to have exactly, and the built-in skills.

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
COPY services/api/pyproject.toml ./services/api/
RUN uv sync --frozen --no-dev --package api
COPY services/api/migrations ./migrations
# The built-in skills /skills lists.
COPY services/api/plugins ./plugins
COPY services/api/api ./services/api/api

RUN useradd --create-home --uid 10001 api \
  && mkdir -p /var/lib/knowledge/models && chown -R api:api /var/lib/knowledge
WORKDIR /app/services/api
# The embedding model for search by meaning is downloaded there on first use.
ENV PATH="/app/.venv/bin:$PATH" API_PY_HOST=0.0.0.0 API_PY_PORT=8000 MIGRATIONS_DIR=/app/migrations BUILTIN_PLUGINS_DIR=/app/plugins \
  EMBEDDING_CACHE_DIR=/var/lib/knowledge/models
EXPOSE 8000
USER api
CMD ["python", "-m", "api.app"]

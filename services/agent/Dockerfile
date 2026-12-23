# The Python chat agent (agent/app.py) for docker-compose.yml's `python-agent`
# profile. It builds from the repository root, the uv workspace that also holds
# packages/knowledge:
#
#   docker build -f services/agent/Dockerfile -t knowledge-chatroom-agent .
#
# The Claude Agent SDK's wheel brings its own Claude Code binary, so the image
# needs no Node.js.

ARG PYTHON_IMAGE=python:3.14-slim
ARG UV_IMAGE=ghcr.io/astral-sh/uv:0.11.32
FROM ${UV_IMAGE} AS uv

FROM ${PYTHON_IMAGE}
# What Claude Code's sandbox runs skills' scripts with (SKILL_SCRIPTS=on, agent/scripts.py).
RUN apt-get update \
  && apt-get install -y --no-install-recommends bubblewrap socat \
  && rm -rf /var/lib/apt/lists/*
COPY --from=uv /uv /usr/local/bin/uv
ENV UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy UV_PYTHON_DOWNLOADS=never
WORKDIR /app
# Dependencies first (from uv.lock), so code changes reuse this layer.
COPY pyproject.toml uv.lock ./
COPY packages/knowledge ./packages/knowledge
COPY services/agent/pyproject.toml ./services/agent/
RUN uv sync --frozen --no-dev --package agent
COPY services/agent/agent ./services/agent/agent

# Claude Code keeps its settings and each chat's session transcript in the
# user's home; each chat user's working folder (with their skills) and each
# chat's link to its session go in AGENT_PY_WORKDIR. Both exist here, owned by
# the user, so a volume mounted on either starts out writable by it.
RUN useradd --create-home --uid 10001 agent \
  && mkdir -p /var/lib/agent-py /home/agent/.claude \
  && chown agent /var/lib/agent-py /home/agent/.claude
WORKDIR /app/services/agent
ENV PATH="/app/.venv/bin:$PATH" AGENT_PY_HOST=0.0.0.0 AGENT_PY_PORT=9300 AGENT_PY_WORKDIR=/var/lib/agent-py
EXPOSE 9300
USER agent
CMD ["python", "-m", "agent.app"]

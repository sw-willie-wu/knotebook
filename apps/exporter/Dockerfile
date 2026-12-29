# syntax=docker/dockerfile:1.7
ARG PYTHON_IMAGE=python:3.12-slim-trixie
ARG UV_IMAGE=ghcr.io/astral-sh/uv:0.12.3
ARG FLAVOR=standard

FROM ${UV_IMAGE} AS uv

FROM ${PYTHON_IMAGE} AS base
ARG FLAVOR
# Accept both "pdf" and "-pdf" (from EXPORTER_IMAGE_SUFFIX=-pdf in docker-compose.yml).
ENV PATH=/opt/venv/bin:$PATH \
    HOME=/tmp \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    MALLOC_ARENA_MAX=2
RUN f="${FLAVOR#-}"; \
    if [ "$f" = pdf ]; then \
      apt-get update && \
      apt-get install -y --no-install-recommends chromium fonts-noto-cjk fonts-noto-color-emoji && \
      rm -rf /var/lib/apt/lists/*; \
    elif [ "$f" != standard ]; then \
      echo "FLAVOR must be standard or pdf (got: $FLAVOR)" >&2; exit 1; \
    fi

FROM base AS deps
ENV UV_PROJECT_ENVIRONMENT=/opt/venv \
    UV_PYTHON_DOWNLOADS=never \
    UV_LINK_MODE=copy \
    UV_COMPILE_BYTECODE=1 \
    UV_NO_CACHE=1
WORKDIR /app
COPY pyproject.toml uv.lock .python-version ./
RUN --mount=from=uv,source=/uv,target=/bin/uv \
    uv sync --locked --no-dev --no-install-project
COPY src ./src
RUN --mount=from=uv,source=/uv,target=/bin/uv \
    uv sync --locked --no-dev --no-editable

FROM deps AS test
RUN --mount=from=uv,source=/uv,target=/bin/uv \
    uv sync --locked --no-editable
COPY contract ./contract
COPY scripts ./scripts
COPY tests ./tests
ENV PYTEST_ADDOPTS="-p no:cacheprovider"
USER 10001
CMD ["pytest", "-q"]

FROM base AS runtime
ARG FLAVOR
COPY --from=deps /opt/venv /opt/venv
RUN --network=none python -c "import docx, PIL"
ARG RELEASE=0.0.0-dev
ENV EXPORTER_FLAVOR=$FLAVOR \
    EXPORTER_RELEASE=$RELEASE
# A new named volume mounted here gets this owner and mode; without the folder it would belong to root.
RUN install -d -o 10001 -g 10001 -m 700 /work
USER 10001
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
    CMD ["python", "-m", "knotebook_exporter.healthcheck"]
CMD ["python", "-m", "knotebook_exporter"]

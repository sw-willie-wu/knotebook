# syntax=docker/dockerfile:1.7
# The venv's python links to the base image's interpreter, so every stage must use the same base.
ARG PYTHON_IMAGE=python:3.12-slim-trixie
ARG UV_IMAGE=ghcr.io/astral-sh/uv:0.12.3
ARG FLAVOR=standard

FROM ${UV_IMAGE} AS uv

# Shared by test and runtime so the OCR tests run under the same settings as production.
FROM ${PYTHON_IMAGE} AS base
ARG FLAVOR
# onnxruntime is loaded in both flavours (markitdown imports magika); without the switch it writes a telemetry queue under $HOME.
# Thread pools and glibc arenas size themselves to the host's CPU count, not the container's quota, and RLIMIT_AS counts
# their reservations: unset, the imports alone take over 1 GB of address space, more than EXTRACTOR_TASK_MEMORY_MB.
ENV PATH=/opt/venv/bin:$PATH \
    EXTRACTOR_FLAVOR=$FLAVOR \
    HOME=/tmp \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    ORT_DISABLE_TELEMETRY=1 \
    MALLOC_ARENA_MAX=2 \
    OMP_NUM_THREADS=1 \
    OPENBLAS_NUM_THREADS=1

FROM base AS deps
ARG FLAVOR
ENV UV_PROJECT_ENVIRONMENT=/opt/venv \
    UV_PYTHON_DOWNLOADS=never \
    UV_LINK_MODE=copy \
    UV_COMPILE_BYTECODE=1 \
    UV_NO_CACHE=1
WORKDIR /app
COPY pyproject.toml uv.lock .python-version ./
RUN --mount=from=uv,source=/uv,target=/bin/uv \
    case "$FLAVOR" in standard) extra="" ;; ocr) extra="--extra ocr" ;; *) echo "FLAVOR must be standard or ocr" >&2; exit 1 ;; esac; \
    uv sync --locked --no-dev --no-install-project $extra
COPY src ./src
RUN --mount=from=uv,source=/uv,target=/bin/uv \
    case "$FLAVOR" in ocr) extra="--extra ocr" ;; *) extra="" ;; esac; \
    uv sync --locked --no-dev --no-editable $extra

FROM deps AS test
ARG FLAVOR
RUN --mount=from=uv,source=/uv,target=/bin/uv \
    case "$FLAVOR" in ocr) extra="--extra ocr" ;; *) extra="" ;; esac; \
    uv sync --locked --no-editable $extra
COPY scripts ./scripts
COPY tests ./tests
ENV PYTEST_ADDOPTS="-p no:cacheprovider"
USER 10001
CMD ["pytest", "-q"]

FROM base AS runtime
ARG FLAVOR
COPY --from=deps /opt/venv /opt/venv
# RapidOCR downloads a model it cannot find; building the engine with no network proves the wheel's models are complete.
RUN --network=none python -c "import pypdfium2, markitdown, openpyxl, defusedxml" && \
    if [ "$FLAVOR" = ocr ]; then python -c "from rapidocr import RapidOCR; RapidOCR()"; fi
ARG RELEASE=0.0.0-dev
ENV EXTRACTOR_RELEASE=$RELEASE
# A new named volume mounted here gets this owner and mode; without the folder it would belong to root.
RUN install -d -o 10001 -g 10001 -m 700 /work
USER 10001
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
    CMD ["python", "-m", "knotebook_extractor.healthcheck"]
CMD ["python", "-m", "knotebook_extractor"]

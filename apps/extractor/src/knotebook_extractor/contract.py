import os

SCHEMA_VERSION = 1
SPEC_VERSIONS = (1,)
# Bump only when extracted output changes (tool upgrade, segmenting or normalisation rules):
# the server re-extracts every attachment when it changes, so it is not the release number.
EXTRACTOR_VERSION = 1
TOOL_NAME = "knotebook-extractor"

# Lengths below are UTF-16 code units, the unit the server truncates and stores in.
MAX_SEGMENTS = 5000
MAX_SEGMENT_UNITS = 100_000
MAX_LABEL_UNITS = 200
MAX_WARNINGS = 20

MAX_RENDER_PAGES = 10
# (min, max, default) long edge in pixels.
RENDER_LONG_EDGE = (512, 2048, 1600)

ZIP_MAX_UNCOMPRESSED = 256 * 1024 * 1024
ZIP_MAX_FILES = 10_000
ZIP_MAX_RATIO = 200

SOFT_DEADLINE_FRACTION = 0.9

FORMATS: tuple[str, ...] = (
    "application/pdf",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "text/plain",
    "text/csv",
    "text/markdown",
)


def tool_info() -> dict:
    return {
        "name": TOOL_NAME,
        "release": os.environ.get("EXTRACTOR_RELEASE") or "0.0.0-dev",
        "extractor_version": EXTRACTOR_VERSION,
        "flavor": os.environ.get("EXTRACTOR_FLAVOR") or "standard",
    }

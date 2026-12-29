"""HTTP v1 contract types, payload builders, and Export IR v1 validation."""

from __future__ import annotations

from dataclasses import dataclass
from importlib.metadata import PackageNotFoundError, version
from typing import Any

SCHEMA_VERSION = 1
SPEC_VERSIONS = [1]
SUPPORTED_FORMATS = ("pdf", "docx", "pptx")

MIME_BY_FORMAT: dict[str, str] = {
    "pdf": "application/pdf",
    "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
}

EXT_BY_FORMAT: dict[str, str] = {
    "pdf": "pdf",
    "docx": "docx",
    "pptx": "pptx",
}

DEFAULT_MAX_BODY_BYTES = 64 * 1024 * 1024
DEFAULT_MAX_ASSETS = 200
DEFAULT_TIMEOUT_SEC = 60
DEFAULT_MAX_CONCURRENCY = 2


@dataclass(frozen=True)
class ToolInfo:
    name: str
    release: str
    exporter_version: str
    flavor: str

    def to_dict(self) -> dict[str, str]:
        return {
            "name": self.name,
            "release": self.release,
            "exporter_version": self.exporter_version,
            "flavor": self.flavor,
        }


def _pkg_version(dist: str) -> str:
    try:
        return version(dist)
    except PackageNotFoundError:
        return "unknown"


def engine_versions(chromium_version: str | None = None) -> dict[str, str]:
    engines = {
        "docx": f"python-docx {_pkg_version('python-docx')}",
        "pptx": f"python-pptx {_pkg_version('python-pptx')}",
    }
    if chromium_version:
        engines["pdf"] = chromium_version
    return engines


def health_payload(
    *,
    tool: ToolInfo,
    engines: dict[str, str],
    formats: list[str],
    max_concurrency: int,
    max_body_bytes: int,
    max_assets: int,
    timeout_sec: int,
) -> dict[str, Any]:
    return {
        "schema_version": SCHEMA_VERSION,
        "spec_versions": list(SPEC_VERSIONS),
        "tool": tool.to_dict(),
        "engines": engines,
        "capabilities": {
            "formats": formats,
            "max_concurrency": max_concurrency,
        },
        "limits": {
            "max_body_bytes": max_body_bytes,
            "max_assets": max_assets,
            "timeout_sec": timeout_sec,
        },
    }


def error_payload(code: str, message: str, *, tool: ToolInfo | None = None) -> dict[str, Any]:
    body: dict[str, Any] = {
        "schema_version": SCHEMA_VERSION,
        "error": {"code": code, "message": message},
    }
    if tool is not None:
        body["tool"] = tool.to_dict()
    return body


class InvalidIrError(ValueError):
    """Raised when document.json does not conform to Export IR v1."""


def validate_export_ir(data: Any) -> dict[str, Any]:
    if not isinstance(data, dict):
        raise InvalidIrError("Export IR root must be a JSON object.")
    if data.get("schema_version") != SCHEMA_VERSION:
        raise InvalidIrError("Unsupported Export IR schema_version.")
    if not isinstance(data.get("title"), str):
        raise InvalidIrError("Export IR title must be a string.")
    blocks = data.get("blocks")
    if not isinstance(blocks, list):
        raise InvalidIrError("Export IR blocks must be a list.")
    assets = data.get("assets", [])
    if not isinstance(assets, list):
        raise InvalidIrError("Export IR assets must be a list.")
    return data

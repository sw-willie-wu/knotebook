"""Safe ZIP bundle unpacking for Export IR v1 + note assets."""

from __future__ import annotations

import json
import re
import zipfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .contract import InvalidIrError, validate_export_ir

_ASSET_NAME_RE = re.compile(r"^assets/([0-9a-fA-F-]{36})$")
_MAX_DOCUMENT_JSON_BYTES = 16 * 1024 * 1024


class BundleError(Exception):
    def __init__(self, status: int, code: str, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message


@dataclass(frozen=True)
class UnpackedBundle:
    ir: dict[str, Any]
    asset_paths: dict[str, Path]


def unpack_bundle(
    zip_path: Path,
    dest_dir: Path,
    *,
    max_assets: int,
    max_uncompressed_bytes: int,
) -> UnpackedBundle:
    assets_dir = dest_dir / "assets"
    assets_dir.mkdir(parents=True, exist_ok=True)
    asset_paths: dict[str, Path] = {}
    ir_data: dict[str, Any] | None = None
    total_written = 0

    try:
        zf = zipfile.ZipFile(zip_path, "r")
    except (zipfile.BadZipFile, OSError) as err:
        raise BundleError(422, "invalid_bundle", "Request body is not a valid ZIP archive.") from err

    with zf:
        for info in zf.infolist():
            name = info.filename
            if info.is_dir():
                continue
            if name.startswith("/") or "\\" in name or ".." in Path(name).parts:
                raise BundleError(422, "invalid_bundle", "Archive contains an unsafe path.")
            # Reject symlinks (Unix mode 0o120000 in external_attr high 16 bits).
            unix_mode = (info.external_attr >> 16) & 0o170000
            if unix_mode == 0o120000:
                raise BundleError(422, "invalid_bundle", "Archive must not contain symbolic links.")

            if name == "document.json":
                if info.file_size > _MAX_DOCUMENT_JSON_BYTES:
                    raise BundleError(413, "payload_too_large", "document.json exceeds size limit.")
                raw = _read_bounded(zf, info, _MAX_DOCUMENT_JSON_BYTES)
                total_written += len(raw)
                if total_written > max_uncompressed_bytes:
                    raise BundleError(413, "payload_too_large", "Uncompressed archive exceeds size limit.")
                try:
                    parsed = json.loads(raw.decode("utf-8"))
                except (UnicodeDecodeError, json.JSONDecodeError) as err:
                    raise BundleError(422, "invalid_ir", "document.json is not valid UTF-8 JSON.") from err
                try:
                    ir_data = validate_export_ir(parsed)
                except InvalidIrError as err:
                    raise BundleError(422, "invalid_ir", str(err)) from err
                continue

            m = _ASSET_NAME_RE.match(name)
            if not m:
                continue
            asset_id = m.group(1).lower()
            if len(asset_paths) >= max_assets:
                raise BundleError(413, "too_many_assets", "Archive contains too many assets.")

            target = assets_dir / asset_id
            written = _copy_bounded(zf, info, target, max_uncompressed_bytes - total_written)
            total_written += written
            asset_paths[asset_id] = target

    if ir_data is None:
        raise BundleError(422, "invalid_bundle", "Archive is missing document.json.")

    return UnpackedBundle(ir=ir_data, asset_paths=asset_paths)


def _read_bounded(zf: zipfile.ZipFile, info: zipfile.ZipInfo, limit: int) -> bytes:
    chunks: list[bytes] = []
    seen = 0
    with zf.open(info, "r") as src:
        while True:
            chunk = src.read(65536)
            if not chunk:
                break
            seen += len(chunk)
            if seen > limit:
                raise BundleError(413, "payload_too_large", "Uncompressed archive exceeds size limit.")
            chunks.append(chunk)
    return b"".join(chunks)


def _copy_bounded(zf: zipfile.ZipFile, info: zipfile.ZipInfo, dest: Path, remaining: int) -> int:
    seen = 0
    with zf.open(info, "r") as src, dest.open("wb") as out:
        while True:
            chunk = src.read(65536)
            if not chunk:
                break
            seen += len(chunk)
            if seen > remaining:
                raise BundleError(413, "payload_too_large", "Uncompressed archive exceeds size limit.")
            out.write(chunk)
    return seen

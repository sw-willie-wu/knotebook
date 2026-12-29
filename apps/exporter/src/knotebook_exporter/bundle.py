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

# Characters forbidden in XML 1.0 (control chars other than \t, \n, \r, plus surrogates and FFFE/FFFF).
_XML_ILLEGAL_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x84\x86-\x9f\ud800-\udfff\ufffe\uffff]")

_EXT_BY_MIME: dict[str, str] = {
    "image/svg+xml": ".svg",
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/gif": ".gif",
    "image/webp": ".webp",
    "image/bmp": ".bmp",
    "image/tiff": ".tiff",
    "image/avif": ".avif",
}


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


def sanitize_xml_strings(value: Any) -> Any:
    """Recursively strips characters forbidden by XML 1.0 from strings in an Export IR tree."""
    if isinstance(value, str):
        return _XML_ILLEGAL_RE.sub("", value)
    if isinstance(value, list):
        return [sanitize_xml_strings(item) for item in value]
    if isinstance(value, dict):
        return {k: sanitize_xml_strings(v) for k, v in value.items()}
    return value


def _ext_for_mime(mime: Any) -> str:
    if not isinstance(mime, str):
        return ""
    base = mime.split(";", 1)[0].strip().lower()
    return _EXT_BY_MIME.get(base, "")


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
                    ir_data = sanitize_xml_strings(validate_export_ir(parsed))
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

    # Give extracted image files an extension matching their MIME type so Chromium detects SVG/WebP/etc. over file://.
    mime_by_id = {
        str(a.get("id", "")).lower(): a.get("mime")
        for a in (ir_data.get("assets") or [])
        if isinstance(a, dict)
    }
    for asset_id, current_path in list(asset_paths.items()):
        ext = _ext_for_mime(mime_by_id.get(asset_id))
        if ext:
            renamed = current_path.with_name(f"{asset_id}{ext}")
            current_path.rename(renamed)
            asset_paths[asset_id] = renamed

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

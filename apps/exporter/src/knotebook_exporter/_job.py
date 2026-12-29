"""Isolated child entrypoint that unpacks a bundle ZIP and renders one export artifact."""

from __future__ import annotations

import json
import os
import resource
import sys
from pathlib import Path

from .bundle import BundleError, unpack_bundle
from .docx_export import render_docx
from .pdf_export import find_chromium, render_pdf
from .pptx_export import render_pptx


def _apply_limits(fmt: str, memory_mb: int) -> None:
    try:
        resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    except (OSError, ValueError):
        pass
    # Chromium reserves multi-GB virtual address space; enforce RLIMIT_AS for pure-Python formats.
    if fmt != "pdf" and memory_mb > 0:
        limit = memory_mb * 1024 * 1024
        try:
            resource.setrlimit(resource.RLIMIT_AS, (limit, limit))
        except (OSError, ValueError):
            pass


def _write_result(status_file: Path, payload: dict[str, object]) -> None:
    status_file.write_text(json.dumps(payload), encoding="utf-8")


def main() -> int:
    if len(sys.argv) != 8:
        return 2
    fmt = sys.argv[1]
    zip_path = Path(sys.argv[2])
    work_dir = Path(sys.argv[3])
    out_path = Path(sys.argv[4])
    status_file = Path(sys.argv[5])
    max_assets = int(sys.argv[6])
    max_uncompressed = int(sys.argv[7])
    memory_mb = int(os.environ.get("EXPORTER_TASK_MEMORY_MB", "1024"))
    timeout_sec = int(os.environ.get("EXPORTER_TIMEOUT_SEC", "60"))

    _apply_limits(fmt, memory_mb)

    try:
        unpacked = unpack_bundle(
            zip_path,
            work_dir,
            max_assets=max_assets,
            max_uncompressed_bytes=max_uncompressed,
        )
        if fmt == "docx":
            render_docx(unpacked.ir, unpacked.asset_paths, out_path)
        elif fmt == "pptx":
            render_pptx(unpacked.ir, unpacked.asset_paths, out_path)
        elif fmt == "pdf":
            chromium = find_chromium()
            if not chromium:
                _write_result(status_file, {"ok": False, "status": 415, "code": "unsupported_format", "message": "PDF export is not available in this flavor."})
                return 0
            render_pdf(unpacked.ir, unpacked.asset_paths, work_dir, out_path, chromium_bin=chromium, timeout_sec=timeout_sec)
        else:
            _write_result(status_file, {"ok": False, "status": 415, "code": "unsupported_format", "message": "Unsupported export format."})
            return 0
        _write_result(status_file, {"ok": True})
        return 0
    except BundleError as err:
        _write_result(status_file, {"ok": False, "status": err.status, "code": err.code, "message": err.message})
        return 0
    except MemoryError:
        _write_result(status_file, {"ok": False, "status": 500, "code": "export_failed", "message": "Export exceeded worker memory limit."})
        return 0
    except Exception:  # noqa: BLE001 — suppress details so note content never leaks to logs or responses
        _write_result(status_file, {"ok": False, "status": 500, "code": "export_failed", "message": "Export conversion failed."})
        return 0


if __name__ == "__main__":
    sys.exit(main())

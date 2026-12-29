"""Headless Chromium PDF renderer for the -pdf exporter image flavor."""

from __future__ import annotations

import os
import shutil
import subprocess
from pathlib import Path
from typing import Any

from .html_print import render_print_html


def find_chromium() -> str | None:
    explicit = os.environ.get("EXPORTER_CHROMIUM_BIN", "").strip()
    if explicit:
        return explicit if Path(explicit).is_file() else None
    for candidate in ("chromium", "chromium-browser", "google-chrome"):
        found = shutil.which(candidate)
        if found:
            return found
    return None


def detect_chromium_version(binary: str) -> str:
    try:
        proc = subprocess.run([binary, "--version"], capture_output=True, text=True, timeout=5, check=False)
        out = (proc.stdout or proc.stderr or "").strip()
        if out:
            return out.splitlines()[0][:80]
    except (OSError, subprocess.SubprocessError):
        pass
    return "chromium"


def render_pdf(
    ir: dict[str, Any],
    asset_paths: dict[str, Path],
    work_dir: Path,
    out_path: Path,
    *,
    chromium_bin: str,
    timeout_sec: int,
) -> None:
    html_path = work_dir / "print.html"
    html_path.write_text(render_print_html(ir, asset_paths), encoding="utf-8")
    user_data_dir = work_dir / "chrome-profile"
    user_data_dir.mkdir(exist_ok=True)
    cmd = [
        chromium_bin,
        "--headless",
        "--disable-gpu",
        "--no-sandbox",
        "--disable-dev-shm-usage",
        "--disable-extensions",
        "--disable-background-networking",
        "--disable-sync",
        "--no-first-run",
        "--no-pdf-header-footer",
        "--host-resolver-rules=MAP * ~NOTFOUND",
        f"--user-data-dir={user_data_dir}",
        f"--print-to-pdf={out_path}",
        html_path.as_uri(),
    ]
    proc = subprocess.run(cmd, capture_output=True, timeout=max(5, timeout_sec - 2), check=False)
    if proc.returncode != 0 or not out_path.is_file() or out_path.stat().st_size == 0:
        raise RuntimeError("Chromium failed to render PDF.")

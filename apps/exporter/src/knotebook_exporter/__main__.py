"""CLI entrypoint for knotebook-exporter (PID 1 signal handling, secret & workdir setup)."""

from __future__ import annotations

import fcntl
import os
import re
import shutil
import signal
import sys
import threading
from pathlib import Path

from .contract import (
    DEFAULT_MAX_ASSETS,
    DEFAULT_MAX_BODY_BYTES,
    DEFAULT_MAX_CONCURRENCY,
    DEFAULT_TIMEOUT_SEC,
)
from .server import ExporterConfig, ExporterServer

_SECRET_RE = re.compile(r"^[\x21-\x7e]{32,}$")


def _int_env(name: str, default: int, minimum: int = 1) -> int:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        value = int(raw)
    except ValueError as err:
        raise SystemExit(f"{name} must be an integer") from err
    if value < minimum:
        raise SystemExit(f"{name} must be >= {minimum}")
    return value


def _prepare_work_dir(path: Path) -> object:
    path.mkdir(parents=True, exist_ok=True)
    lock_file = (path / ".lock").open("a+")
    try:
        fcntl.flock(lock_file.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError as err:
        lock_file.close()
        raise SystemExit(f"Another knotebook-exporter instance holds {path}/.lock") from err
    for entry in path.iterdir():
        if entry.name.startswith("knotebook-exporter-") and entry.is_dir():
            shutil.rmtree(entry, ignore_errors=True)
    return lock_file


def main() -> int:
    secret = os.environ.get("EXPORTER_SECRET", "")
    if not _SECRET_RE.match(secret):
        print("EXPORTER_SECRET must be at least 32 visible ASCII characters with no whitespace.", file=sys.stderr)
        return 1

    host = os.environ.get("EXPORTER_HOST", "0.0.0.0")
    port = _int_env("EXPORTER_PORT", 8080, 1)
    work_dir = Path(os.environ.get("EXPORTER_WORK_DIR", "/work"))
    flavor = os.environ.get("EXPORTER_FLAVOR", "standard").strip().lower() or "standard"
    release = os.environ.get("EXPORTER_RELEASE", "0.0.0-dev").strip() or "0.0.0-dev"

    lock_handle = _prepare_work_dir(work_dir)
    config = ExporterConfig(
        secret=secret,
        work_dir=work_dir,
        release=release,
        flavor=flavor,
        max_body_bytes=_int_env("EXPORTER_MAX_BODY_BYTES", DEFAULT_MAX_BODY_BYTES, 1024),
        max_assets=_int_env("EXPORTER_MAX_ASSETS", DEFAULT_MAX_ASSETS, 1),
        timeout_sec=_int_env("EXPORTER_TIMEOUT_SEC", DEFAULT_TIMEOUT_SEC, 5),
        max_concurrency=_int_env("EXPORTER_MAX_CONCURRENCY", DEFAULT_MAX_CONCURRENCY, 1),
        task_memory_mb=_int_env("EXPORTER_TASK_MEMORY_MB", 1024, 128),
    )

    server = ExporterServer((host, port), config)

    def _shutdown(_signum: int, _frame: object) -> None:
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, _shutdown)
    signal.signal(signal.SIGINT, _shutdown)

    try:
        server.serve_forever()
    finally:
        server.server_close()
        lock_handle.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())

"""Subprocess runner with timeout, client-disconnect cancellation, and memory limits."""

from __future__ import annotations

import json
import os
import select
import signal
import socket
import subprocess
import sys
import time
from dataclasses import dataclass
from pathlib import Path


@dataclass(frozen=True)
class JobOutcome:
    ok: bool
    status: int = 200
    code: str = ""
    message: str = ""


def _client_disconnected(sock: socket.socket | None) -> bool:
    if sock is None:
        return False
    try:
        readable, _, errored = select.select([sock], [], [sock], 0)
        if errored:
            return True
        if readable:
            data = sock.recv(1, socket.MSG_PEEK)
            return data == b""
    except OSError:
        return True
    return False


def _kill_process_group(proc: subprocess.Popen[bytes]) -> None:
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except OSError:
        try:
            proc.kill()
        except OSError:
            pass
    try:
        proc.wait(timeout=3)
    except subprocess.TimeoutExpired:
        pass


def run_export_job(
    *,
    fmt: str,
    zip_path: Path,
    work_dir: Path,
    out_path: Path,
    max_assets: int,
    max_uncompressed_bytes: int,
    timeout_sec: int,
    task_memory_mb: int,
    client_sock: socket.socket | None = None,
) -> JobOutcome:
    status_file = work_dir / "status.json"
    env = {
        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        "HOME": str(work_dir),
        "TMPDIR": str(work_dir),
        "PYTHONDONTWRITEBYTECODE": "1",
        "PYTHONUNBUFFERED": "1",
        "EXPORTER_TASK_MEMORY_MB": str(task_memory_mb),
        "EXPORTER_TIMEOUT_SEC": str(timeout_sec),
    }
    chromium_override = os.environ.get("EXPORTER_CHROMIUM_BIN")
    if chromium_override:
        env["EXPORTER_CHROMIUM_BIN"] = chromium_override

    cmd = [
        sys.executable,
        "-I",
        "-m",
        "knotebook_exporter._job",
        fmt,
        str(zip_path),
        str(work_dir),
        str(out_path),
        str(status_file),
        str(max_assets),
        str(max_uncompressed_bytes),
    ]
    proc = subprocess.Popen(
        cmd,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        env=env,
        start_new_session=True,
    )
    deadline = time.monotonic() + timeout_sec
    try:
        while True:
            rc = proc.poll()
            if rc is not None:
                break
            if _client_disconnected(client_sock):
                _kill_process_group(proc)
                return JobOutcome(ok=False, status=499, code="client_closed", message="Client closed connection.")
            if time.monotonic() >= deadline:
                _kill_process_group(proc)
                return JobOutcome(ok=False, status=500, code="timeout", message="Export timed out.")
            time.sleep(0.05)
    finally:
        if proc.poll() is None:
            _kill_process_group(proc)

    if status_file.is_file():
        try:
            data = json.loads(status_file.read_text(encoding="utf-8"))
            if data.get("ok") is True and out_path.is_file():
                return JobOutcome(ok=True)
            return JobOutcome(
                ok=False,
                status=int(data.get("status", 500)),
                code=str(data.get("code", "export_failed")),
                message=str(data.get("message", "Export conversion failed.")),
            )
        except (OSError, ValueError):
            pass

    return JobOutcome(ok=False, status=500, code="export_failed", message="Export worker terminated unexpectedly.")

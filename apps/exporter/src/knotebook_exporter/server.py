"""HTTP v1 server for knotebook-exporter (stdlib ThreadingHTTPServer, Bearer auth, bounded concurrency)."""

from __future__ import annotations

import hmac
import json
import os
import shutil
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, BinaryIO
from urllib.parse import parse_qs, urlsplit

from . import EXPORTER_VERSION
from .contract import (
    DEFAULT_MAX_ASSETS,
    DEFAULT_MAX_BODY_BYTES,
    DEFAULT_MAX_CONCURRENCY,
    DEFAULT_TIMEOUT_SEC,
    MIME_BY_FORMAT,
    ToolInfo,
    engine_versions,
    error_payload,
    health_payload,
)
from .pdf_export import detect_chromium_version, find_chromium
from .worker import JobOutcome, run_export_job

_MAX_DRAIN_BYTES = 16 * 1024 * 1024
_CHUNK_SIZE = 65536
# Under the 10 s after which Docker kills a container that has not stopped.
_SHUTDOWN_GRACE_S = 5.0


class ExporterConfig:
    def __init__(
        self,
        *,
        secret: str,
        work_dir: Path,
        release: str = "0.0.0-dev",
        flavor: str = "standard",
        max_body_bytes: int = DEFAULT_MAX_BODY_BYTES,
        max_assets: int = DEFAULT_MAX_ASSETS,
        timeout_sec: int = DEFAULT_TIMEOUT_SEC,
        max_concurrency: int = DEFAULT_MAX_CONCURRENCY,
        task_memory_mb: int = 1024,
    ) -> None:
        self.secret = secret
        self.work_dir = work_dir
        self.release = release
        self.flavor = flavor.lstrip("-") or "standard"
        self.max_body_bytes = max_body_bytes
        self.max_assets = max_assets
        self.timeout_sec = timeout_sec
        self.max_concurrency = max(1, max_concurrency)
        self.task_memory_mb = task_memory_mb

        chromium = find_chromium() if self.flavor == "pdf" else None
        chromium_ver = detect_chromium_version(chromium) if chromium else None
        self.formats: list[str] = ["pdf", "docx"] if chromium else ["docx"]
        self.tool = ToolInfo(
            name="knotebook-exporter",
            release=release,
            exporter_version=EXPORTER_VERSION,
            flavor="pdf" if chromium else "standard",
        )
        self.engines = engine_versions(chromium_ver)


class _Answers:
    """Requests with a job whose answer is not sent yet. The slot is released before the answer goes out, so it cannot tell."""

    def __init__(self) -> None:
        self._pending = 0
        self._changed = threading.Condition()

    def __enter__(self) -> None:
        with self._changed:
            self._pending += 1

    def __exit__(self, *_exc: object) -> None:
        with self._changed:
            self._pending -= 1
            self._changed.notify_all()

    def wait_sent(self, timeout_s: float) -> None:
        with self._changed:
            self._changed.wait_for(lambda: self._pending == 0, timeout_s)


class ExporterServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True

    def __init__(self, server_address: tuple[str, int], config: ExporterConfig) -> None:
        self.config = config
        self.slots = threading.BoundedSemaphore(config.max_concurrency)
        self.answers = _Answers()
        super().__init__(server_address, ExporterHandler)

    def server_close(self) -> None:
        super().server_close()
        # The process exits after this, and would cut off a file still being sent: handler threads are daemons.
        self.answers.wait_sent(_SHUTDOWN_GRACE_S)


class ExporterHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server: ExporterServer

    def log_message(self, format: str, *args: Any) -> None:
        # Suppress default request logging to avoid leaking paths or details.
        return

    def _authorized(self) -> bool:
        auth = self.headers.get("Authorization", "")
        if not auth.startswith("Bearer "):
            return False
        token = auth[7:]
        return hmac.compare_digest(token.encode("utf-8"), self.server.config.secret.encode("utf-8"))

    def _drain_body(self) -> None:
        raw_len = self.headers.get("Content-Length")
        if not raw_len:
            return
        try:
            remaining = min(int(raw_len), _MAX_DRAIN_BYTES)
        except ValueError:
            return
        while remaining > 0:
            chunk = self.rfile.read(min(_CHUNK_SIZE, remaining))
            if not chunk:
                break
            remaining -= len(chunk)

    def _send_json(self, status: int, body: dict[str, Any], *, extra_headers: dict[str, str] | None = None) -> None:
        encoded = json.dumps(body).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(encoded)))
        self.send_header("Connection", "close")
        self.send_header("Cache-Control", "no-store")
        if extra_headers:
            for k, v in extra_headers.items():
                self.send_header(k, v)
        self.end_headers()
        self.wfile.write(encoded)
        self.close_connection = True

    def _send_error_json(
        self,
        status: int,
        code: str,
        message: str,
        *,
        include_tool: bool = False,
        extra_headers: dict[str, str] | None = None,
    ) -> None:
        tool = self.server.config.tool if include_tool else None
        self._send_json(status, error_payload(code, message, tool=tool), extra_headers=extra_headers)

    def do_GET(self) -> None:
        parsed = urlsplit(self.path)
        if parsed.path != "/v1/health":
            self._send_error_json(400, "bad_request", "Unknown endpoint.")
            return
        if not self._authorized():
            self._send_error_json(401, "unauthorized", "Missing or invalid bearer token.")
            return
        cfg = self.server.config
        self._send_json(
            200,
            health_payload(
                tool=cfg.tool,
                engines=cfg.engines,
                formats=list(cfg.formats),
                max_concurrency=cfg.max_concurrency,
                max_body_bytes=cfg.max_body_bytes,
                max_assets=cfg.max_assets,
                timeout_sec=cfg.timeout_sec,
            ),
        )

    def do_POST(self) -> None:
        parsed = urlsplit(self.path)
        if parsed.path != "/v1/export":
            self._drain_body()
            self._send_error_json(400, "bad_request", "Unknown endpoint.")
            return
        if not self._authorized():
            self._drain_body()
            self._send_error_json(401, "unauthorized", "Missing or invalid bearer token.")
            return

        qs = parse_qs(parsed.query)
        fmt_list = qs.get("format") or []
        fmt = fmt_list[0].strip().lower() if len(fmt_list) == 1 else ""
        if not fmt:
            self._drain_body()
            self._send_error_json(400, "invalid_request", "Missing export format query parameter.")
            return

        cfg = self.server.config
        if fmt not in cfg.formats:
            self._drain_body()
            self._send_error_json(415, "unsupported_format", "Requested export format is not supported.", include_tool=True)
            return

        raw_len = self.headers.get("Content-Length")
        if raw_len is None:
            self._send_error_json(400, "invalid_request", "Content-Length header is required.")
            return
        try:
            content_length = int(raw_len)
        except ValueError:
            self._send_error_json(400, "invalid_request", "Invalid Content-Length header.")
            return
        if content_length <= 0:
            self._send_error_json(400, "invalid_request", "Empty request body.")
            return
        if content_length > cfg.max_body_bytes:
            self._drain_body()
            self._send_error_json(413, "payload_too_large", "Export bundle exceeds max_body_bytes.", include_tool=True)
            return

        if not self.server.slots.acquire(blocking=False):
            self._drain_body()
            self._send_error_json(
                503,
                "busy",
                "Exporter is at maximum concurrency. Retry shortly.",
                extra_headers={"Retry-After": "5"},
            )
            return

        with self.server.answers:
            try:
                outcome, output = self._run_job(fmt, content_length)
            finally:
                self.server.slots.release()
            # Answered without the slot: a client that has its file may send the next export at once, and would be told busy.
            if output is not None:
                with output:
                    self._send_file(fmt, output)
            elif outcome.status == 499:
                self.close_connection = True
            else:
                include_tool = outcome.status in (413, 415, 422)
                self._send_error_json(outcome.status, outcome.code, outcome.message, include_tool=include_tool)

    def _run_job(self, fmt: str, content_length: int) -> tuple[JobOutcome, BinaryIO | None]:
        cfg = self.server.config
        job_dir = Path(tempfile.mkdtemp(prefix="knotebook-exporter-", dir=cfg.work_dir))
        try:
            zip_path = job_dir / "bundle.zip"
            out_path = job_dir / f"output.{fmt}"

            remaining = content_length
            with zip_path.open("wb") as out_f:
                while remaining > 0:
                    chunk = self.rfile.read(min(_CHUNK_SIZE, remaining))
                    if not chunk:
                        return JobOutcome(ok=False, status=400, code="invalid_request", message="Unexpected end of request body."), None
                    out_f.write(chunk)
                    remaining -= len(chunk)

            outcome = run_export_job(
                fmt=fmt,
                zip_path=zip_path,
                work_dir=job_dir,
                out_path=out_path,
                max_assets=cfg.max_assets,
                max_uncompressed_bytes=cfg.max_body_bytes * 2,
                timeout_sec=cfg.timeout_sec,
                task_memory_mb=cfg.task_memory_mb,
                client_sock=self.connection,
            )
            # Opened before the folder is deleted: the open file stays readable, and its space is freed when it is closed.
            return outcome, out_path.open("rb") if outcome.ok else None
        finally:
            shutil.rmtree(job_dir, ignore_errors=True)

    def _send_file(self, fmt: str, output: BinaryIO) -> None:
        self.send_response(200)
        self.send_header("Content-Type", MIME_BY_FORMAT[fmt])
        self.send_header("Content-Length", str(os.fstat(output.fileno()).st_size))
        self.send_header("Connection", "close")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        while chunk := output.read(_CHUNK_SIZE):
            self.wfile.write(chunk)
        self.close_connection = True

import errno
import fcntl
import hmac
import json
import logging
import os
import re
import select
import shutil
import signal
import socket
import sys
import tempfile
import threading
import time
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from importlib.metadata import version
from urllib.parse import parse_qsl, urlsplit

from .contract import (
    FORMATS,
    MAX_RENDER_PAGES,
    RENDER_LONG_EDGE,
    SCHEMA_VERSION,
    SPEC_VERSIONS,
    tool_info,
)
from .worker import WorkerPool, WorkerStartError

log = logging.getLogger("knotebook_extractor")

HOST = "0.0.0.0"
PORT = 8080
MIB = 1024 * 1024
# PDFium cannot read a PDF whose cross-reference stream holds offsets past 4 GiB.
DEFAULT_MAX_BODY = 4096 * MIB
MIN_MAX_BODY = MIB
MAX_RESERVE = 1024 * MIB
# The most of a body that is read when the answer doesn't need it.
MAX_DRAIN = 16 * MIB
JOB_DIR_PREFIX = "knotebook-extractor-"
DEFAULT_TASK_MEMORY_MB = 1536
CHUNK = 64 * 1024
SOCKET_TIMEOUT_S = 60.0
LINGER_S = 5.0
RETRY_AFTER_S = 5
SHUTDOWN_GRACE_S = 5.0
RENDER_TIMEOUT_S = 120.0
# Larger values only make the select() timeout overflow; nothing real runs this long.
MAX_TIMEOUT_MS = 86_400_000
# Values with more digits are all "very large"; int() refuses strings past 4300 digits.
_HUGE = 10**18

_POSITIVE_INT = re.compile(r"[1-9][0-9]*")
_CONTENT_LENGTH = re.compile(r"[0-9]{1,18}")
_PAGES = re.compile(r"[0-9]{1,9}(?:-[0-9]{1,9})?(?:,[0-9]{1,9}(?:-[0-9]{1,9})?)*")
_SECRET = re.compile(r"[\x21-\x7e]{32,}")

ROUTES = {("GET", "/v1/health"): "health", ("POST", "/v1/extract"): "extract", ("POST", "/v1/render"): "render"}

MESSAGES = {
    "invalid_request": "the request does not follow the extractor protocol",
    "unauthorized": "missing or wrong bearer token",
    "too_large": "request body exceeds {max_body} bytes",
    "unsupported_type": "no parser for this media type",
    "unreadable": "the file could not be parsed",
    "encrypted": "the file is password protected",
    "limits_exceeded": "the file is over a size or structure limit",
    "timeout": "the time limit ran out before any content was extracted",
    "worker_killed": "the worker process was stopped by its memory or time limit",
    "busy": "another request is being processed",
    "no_room": "there is no disk space for the file right now",
    "never_fits": "there is not enough disk space for a file of this size",
    "internal": "unexpected error in the extractor",
}
_WITH_TOOL = frozenset({413, 415, 422})


class _BadRequest(Exception):
    pass


class _ClientGone(Exception):
    pass


class _Refused(Exception):
    def __init__(self, status: int, code: str, message: str):
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message


def _positive_int(value: str) -> int:
    if not _POSITIVE_INT.fullmatch(value):
        raise _BadRequest
    return _HUGE if len(value) > 18 else int(value)


def _single_query(query: str) -> dict[str, str]:
    try:
        pairs = parse_qsl(query, keep_blank_values=True, max_num_fields=64)
    except ValueError:
        raise _BadRequest from None
    values: dict[str, str] = {}
    for key, value in pairs:
        if key in values:
            raise _BadRequest
        values[key] = value
    return values


def parse_extract_query(query: str) -> dict:
    q = _single_query(query)
    ocr = q.get("ocr", "off")
    if ocr not in ("auto", "off"):
        raise _BadRequest
    try:
        params = {
            "ocr": ocr,
            "max_pages": _positive_int(q["max_pages"]),
            "max_chars": _positive_int(q["max_chars"]),
            "timeout_ms": min(_positive_int(q["timeout_ms"]), MAX_TIMEOUT_MS),
        }
    except KeyError:
        raise _BadRequest from None
    if "from_page" in q:
        params["from_page"] = _positive_int(q["from_page"])
    return params


def parse_render_query(query: str) -> dict:
    q = _single_query(query)
    spec = q.get("pages", "")
    if not _PAGES.fullmatch(spec):
        raise _BadRequest
    pages: list[int] = []
    for part in spec.split(","):
        first, _, last = part.partition("-")
        low, high = int(first), int(last or first)
        if low > high or high - low >= MAX_RENDER_PAGES:
            raise _BadRequest
        pages.extend(n for n in range(low, high + 1) if n not in pages)
        if len(pages) > MAX_RENDER_PAGES:
            raise _BadRequest
    low_edge, high_edge, default_edge = RENDER_LONG_EDGE
    long_edge = _positive_int(q["long_edge"]) if "long_edge" in q else default_edge
    if not low_edge <= long_edge <= high_edge:
        raise _BadRequest
    return {"pages": pages, "long_edge": long_edge}


def mime_essence(value: str) -> str:
    return value.split(";", 1)[0].strip().lower()


def _json(obj: dict) -> bytes:
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


class WorkFolderError(Exception):
    pass


def disk_space(path: str) -> tuple[int, int]:
    """(total, free) in bytes. A file system without a size, such as an unlimited tmpfs, reports 0 blocks."""
    usage = shutil.disk_usage(path)
    return (usage.total, usage.free) if usage.total else (sys.maxsize, sys.maxsize)


def _log_not_deleted(_call, path: str, error: Exception) -> None:
    log.warning("cannot delete %s (%s)", path, type(error).__name__)


class WorkFolder:
    """The folder that holds the file being read. Raises WorkFolderError when it cannot be used."""

    def __init__(self, path: str, max_body: int = DEFAULT_MAX_BODY):
        self.path = path
        not_writable = WorkFolderError(f"EXTRACTOR_WORK_DIR ({path}) is not writable by user {os.geteuid()}")
        # Not a trial write: that fails on a disk filled by the copy a killed extractor left, which is deleted below.
        if not os.path.isdir(path) or not os.access(path, os.R_OK | os.W_OK | os.X_OK):
            raise not_writable
        try:
            self._lock = os.open(os.path.join(path, ".lock"), os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
        except PermissionError:
            raise not_writable from None
        except OSError as e:
            raise WorkFolderError(f"cannot write to {path} ({e.strerror})") from None
        try:
            try:
                fcntl.flock(self._lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise WorkFolderError(f"another extractor is using {path}") from None
            except OSError as e:
                raise WorkFolderError(f"cannot lock {path}/.lock ({e.strerror})") from None
            self._delete_old_jobs()
            total, _ = disk_space(path)
            self.reserve = min(MAX_RESERVE, total // 32)
            self.max_body = min(max_body, total - self.reserve)
            if self.max_body < MIN_MAX_BODY:
                raise WorkFolderError(
                    f"the largest file would be {self.max_body} bytes: {path} or EXTRACTOR_MAX_BODY_BYTES is too small"
                )
            try:
                self.job_dir = tempfile.mkdtemp(prefix=JOB_DIR_PREFIX, dir=path)
            except OSError as e:
                raise WorkFolderError(f"cannot write to {path} ({e.strerror})") from None
        except WorkFolderError:
            os.close(self._lock)
            raise

    def _delete_old_jobs(self) -> None:
        with os.scandir(self.path) as entries:
            old = [e.path for e in entries if e.name.startswith(JOB_DIR_PREFIX) and e.is_dir(follow_symlinks=False)]
        for path in old:
            shutil.rmtree(path, onexc=_log_not_deleted)
            if not os.path.exists(path):
                log.info("deleted %s, left by an extractor that was killed", path)

    def close(self) -> None:
        shutil.rmtree(self.job_dir, ignore_errors=True)
        os.close(self._lock)


class _Answers:
    """Answers not sent yet. The busy lock is released before a job's answer goes out, so stop() needs this as well."""

    def __init__(self):
        self._pending = 0
        self._changed = threading.Condition()

    def __enter__(self):
        with self._changed:
            self._pending += 1

    def __exit__(self, *_exc):
        with self._changed:
            self._pending -= 1
            self._changed.notify_all()

    def wait_sent(self, timeout_s: float) -> None:
        with self._changed:
            self._changed.wait_for(lambda: self._pending == 0, timeout_s)


class ExtractorServer(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, address, *, secret: str, folder: WorkFolder, pool: WorkerPool, ocr_label: str | None):
        super().__init__(address, _Handler)
        self.authorization = f"Bearer {secret}".encode("ascii")
        self.folder = folder
        self.max_body = folder.max_body
        self.pool = pool
        self.busy = threading.Lock()
        self.answers = _Answers()
        tool = tool_info()
        self.health_body = _json(
            {
                "schema_version": SCHEMA_VERSION,
                "spec_versions": list(SPEC_VERSIONS),
                "tool": tool,
                "engines": {
                    "pdf": f"pypdfium2 {version('pypdfium2')}",
                    "office": f"markitdown {version('markitdown')}",
                    "xlsx": f"openpyxl {version('openpyxl')}",
                    "ocr": ocr_label,
                },
                "capabilities": {"formats": list(FORMATS), "ocr": tool["flavor"] == "ocr", "render": True, "resume": True},
                "limits": {"max_body_bytes": folder.max_body, "max_render_pages": MAX_RENDER_PAGES},
            }
        )

    def stop(self, grace_s: float = SHUTDOWN_GRACE_S) -> None:
        """Call from a thread other than the one in serve_forever(), and only after it has started."""
        self.shutdown()
        # The running job's request is answered 503, which the knotebook server does not count against the file.
        self.pool.close()
        # Not released: a request accepted just before the shutdown must not store a file in the folder being deleted.
        deadline = time.monotonic() + grace_s
        self.busy.acquire(timeout=grace_s)
        # The process exits after this, and would take an answer still being written with it.
        self.answers.wait_sent(max(0.0, deadline - time.monotonic()))
        self.server_close()
        self.folder.close()


def make_server(host: str, port: int, *, secret: str, folder: WorkFolder, pool: WorkerPool) -> ExtractorServer:
    info = pool.wait_ready()
    return ExtractorServer((host, port), secret=secret, folder=folder, pool=pool, ocr_label=info.get("ocr"))


class _Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    timeout = SOCKET_TIMEOUT_S
    server: ExtractorServer

    def log_message(self, format, *args):
        pass

    def do_GET(self):
        self._dispatch()

    def do_POST(self):
        self._dispatch()

    do_PUT = do_DELETE = do_PATCH = do_OPTIONS = do_POST

    # Called by the base class for requests it cannot parse; its default answer is an HTML page.
    def send_error(self, code, message=None, explain=None):
        self.close_connection = True
        self._started = getattr(self, "_started", time.monotonic())
        try:
            self._write(code, _json(self._error_body(code, "invalid_request")))
        except OSError:
            pass
        self._log(code, "invalid_request")

    def _dispatch(self):
        self._started = time.monotonic()
        self._route = "other"
        self._body_left: int | None | str = None
        self._status: int | str = "-"
        self._code = "-"
        self.close_connection = True
        try:
            self._handle()
        except (_ClientGone, ConnectionError, TimeoutError):
            self._code = "client_gone"
        # The base class would print the traceback; a 500 with no detail is all that may leave this process.
        except Exception:  # noqa: BLE001
            self._code = "internal"
            if self._status == "-":
                try:
                    self._error(500, "internal")
                except OSError:
                    pass
        finally:
            self._log(self._status, self._code)

    def _log(self, status, code) -> None:
        elapsed_ms = round((time.monotonic() - self._started) * 1000)
        log.info("%s %s %s %dms %s", self.command or "-", getattr(self, "_route", "other"), status, elapsed_ms, code)

    def _handle(self):
        self._body_left = self._framing()
        authorization = (self.headers.get("Authorization") or "").encode("latin-1", "replace")
        if not hmac.compare_digest(authorization, self.server.authorization):
            return self._error(401, "unauthorized")
        url = urlsplit(self.path)
        self._route = ROUTES.get((self.command, url.path), "other")
        if self._route == "other":
            return self._error(400, "invalid_request")
        if self._route == "health":
            return self._reply(200, self.server.health_body)
        try:
            params = parse_extract_query(url.query) if self._route == "extract" else parse_render_query(url.query)
            mime = None
            if self._route == "extract":
                mime = mime_essence(self.headers.get("X-Knotebook-Mime") or "")
                if not mime:
                    raise _BadRequest
        except _BadRequest:
            return self._error(400, "invalid_request")
        if not isinstance(self._body_left, int):
            return self._error(400, "invalid_request")
        if self._body_left > self.server.max_body:
            return self._error(413, "too_large")
        if mime is not None and mime not in FORMATS:
            return self._error(415, "unsupported_type")
        if not self.server.busy.acquire(blocking=False):
            return self._error(503, "busy")
        # Entered while the lock is held, so that stop(), which takes the lock first, cannot miss this answer.
        with self.server.answers:
            refused = None
            try:
                result = self._run(params, mime)
            except _Refused as e:
                refused = e
            finally:
                self.server.busy.release()
            # Answered without the lock: a client that has its answer may send the next file at once, and would be told
            # busy. Reading the rest of a large refused body would also keep the next, smaller file waiting.
            if refused is not None:
                return self._error(refused.status, refused.code, refused.message)
            if "ok" in result:
                return self._reply(200, result["ok"])
            status, code = result["error"]["status"], result["error"]["code"]
            if status == 499:
                raise _ClientGone
            self._error(status, code)

    def _framing(self) -> int | None | str:
        if self.headers.get_all("Transfer-Encoding"):
            return "unknown"
        values = self.headers.get_all("Content-Length")
        if not values:
            return None
        distinct = {v.strip() for v in ",".join(values).split(",")}
        if len(distinct) != 1:
            return "unknown"
        (value,) = distinct
        return int(value) if _CONTENT_LENGTH.fullmatch(value) else "unknown"

    def _run(self, params: dict, mime: str | None) -> dict:
        # With the lock held, so that the space another request's file takes for a while is not counted against this one.
        self._check_space(self._body_left)
        try:
            fd, path = tempfile.mkstemp(dir=self.server.folder.job_dir)
        except OSError as e:
            raise self._cannot_store(e) from None
        try:
            self._store(fd, self._body_left)
            if mime is None:
                job = {"kind": "render", "path": path, **params}
                hard_timeout_s = RENDER_TIMEOUT_S
            else:
                job = {"kind": "extract", "path": path, "mime": mime, **params}
                hard_timeout_s = params["timeout_ms"] / 1000
            return self.server.pool.run(job, hard_timeout_s, watch=self.connection)
        finally:
            try:
                os.unlink(path)
            except FileNotFoundError:
                pass

    def _check_space(self, length: int) -> None:
        folder = self.server.folder
        _, free = disk_space(folder.path)
        if free < folder.reserve:
            log.warning("no room for files: %d bytes free in %s, %d are kept free", free, folder.path, folder.reserve)
            raise _Refused(503, "busy", MESSAGES["no_room"])
        if length > free - folder.reserve:
            log.warning(
                "no room for a file of %d bytes: %d bytes free in %s, %d are kept free", length, free, folder.path, folder.reserve
            )
            raise _Refused(413, "too_large", MESSAGES["never_fits"])

    def _store(self, fd: int, length: int) -> None:
        try:
            # Around the close too: a write can still fail there.
            with os.fdopen(fd, "wb") as f:
                left = length
                while left:
                    chunk = self._read_body(min(CHUNK, left))
                    left -= len(chunk)
                    self._body_left = left
                    f.write(chunk)
        except OSError as e:
            raise self._cannot_store(e) from None

    def _cannot_store(self, e: OSError) -> _Refused:
        log.warning("cannot store the file in %s (%s)", self.server.folder.path, e.strerror)
        # Neither limit shows in the free space, so with a 503 this file would be tried first again and again.
        if e.errno in (errno.EDQUOT, errno.EFBIG):
            return _Refused(413, "too_large", MESSAGES["never_fits"])
        return _Refused(503, "busy", MESSAGES["no_room"])

    def _read_body(self, size: int) -> bytes:
        try:
            chunk = self.rfile.read(size)
        except OSError:
            raise _ClientGone from None
        if not chunk:
            raise _ClientGone
        return chunk

    def _error_body(self, status: int, code: str, message: str | None = None) -> dict:
        body: dict = {"schema_version": SCHEMA_VERSION}
        if status in _WITH_TOOL:
            body["tool"] = tool_info()
        message = message or MESSAGES.get(code, "the file could not be extracted").format(max_body=self.server.max_body)
        body["error"] = {"code": code, "message": message}
        return body

    def _error(self, status: int, code: str, message: str | None = None) -> None:
        headers = {"Retry-After": str(RETRY_AFTER_S)} if status == 503 else {}
        self._code = code
        self._reply(status, _json(self._error_body(status, code, message)), headers)

    def _reply(self, status: int, body: bytes, headers: dict | None = None) -> None:
        left = self._body_left
        # An early answer must not be followed by a close with request bytes still unread: the kernel then sends a
        # reset, and the client can lose the answer it was about to read.
        drained = isinstance(left, int) and left <= min(self.server.max_body, MAX_DRAIN)
        if drained and left:
            self._drain(left)
        self._status = status
        self._write(status, body, headers)
        if left is not None and not drained:
            self._linger()

    def _drain(self, length: int) -> None:
        while length:
            chunk = self.rfile.read(min(CHUNK, length))
            if not chunk:
                break
            length -= len(chunk)
        self._body_left = 0

    def _write(self, status: int, body: bytes, headers: dict | None = None) -> None:
        self.send_response_only(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Connection", "close")
        for name, value in (headers or {}).items():
            self.send_header(name, value)
        self.end_headers()
        self.wfile.write(body)
        self.wfile.flush()

    def _linger(self) -> None:
        sock = self.connection
        try:
            sock.shutdown(socket.SHUT_WR)
        except OSError:
            return
        deadline = time.monotonic() + LINGER_S
        unread = MAX_DRAIN
        while (left := deadline - time.monotonic()) > 0:
            if not unread:
                # Closing now would reset the connection, so the client gets the rest of the time to read the answer.
                hangup = select.poll()
                hangup.register(sock, select.POLLRDHUP)
                hangup.poll(left * 1000)
                return
            sock.settimeout(left)
            try:
                chunk = sock.recv(min(CHUNK, unread))
            except OSError:
                return
            if not chunk:
                return
            unread -= len(chunk)


@dataclass(frozen=True)
class Settings:
    secret: str
    max_body: int
    memory_mb: int
    work_dir: str


class ConfigError(Exception):
    pass


def load_settings(env) -> Settings:
    secret = env.get("EXTRACTOR_SECRET") or ""
    if not secret:
        raise ConfigError("EXTRACTOR_SECRET is not set")
    if len(secret) < 32:
        raise ConfigError("EXTRACTOR_SECRET must be at least 32 characters")
    if not _SECRET.fullmatch(secret):
        raise ConfigError("EXTRACTOR_SECRET may only contain visible ASCII characters (no spaces)")
    flavor = env.get("EXTRACTOR_FLAVOR") or "standard"
    # The knotebook server rejects every response whose flavour is not one of these two.
    if flavor not in ("standard", "ocr"):
        raise ConfigError("EXTRACTOR_FLAVOR must be standard or ocr")
    return Settings(
        secret=secret,
        max_body=_setting(env, "EXTRACTOR_MAX_BODY_BYTES", DEFAULT_MAX_BODY),
        memory_mb=_setting(env, "EXTRACTOR_TASK_MEMORY_MB", DEFAULT_TASK_MEMORY_MB),
        work_dir=env.get("EXTRACTOR_WORK_DIR") or _default_work_dir(),
    )


def _default_work_dir() -> str:
    try:
        return tempfile.gettempdir()
    # gettempdir() tries a write, so a full /tmp ends here too; WorkFolder can still free it.
    except FileNotFoundError:
        return "/tmp"


def _setting(env, name: str, default: int) -> int:
    value = env.get(name)
    if value is None or value == "":
        return default
    if not re.fullmatch(r"[1-9][0-9]{0,11}", value):
        raise ConfigError(f"{name} must be a positive integer")
    return int(value)


def main(*, host: str = HOST, port: int = PORT) -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s", stream=sys.stderr)
    try:
        settings = load_settings(os.environ)
        folder = WorkFolder(settings.work_dir, settings.max_body)
    except (ConfigError, WorkFolderError) as e:
        print(f"knotebook-extractor: {e}", file=sys.stderr)
        sys.exit(1)
    stopping = threading.Event()
    # As PID 1 in a container the process gets no default action for SIGTERM, so it needs a handler to stop at all.
    signal.signal(signal.SIGTERM, lambda *_: stopping.set())
    signal.signal(signal.SIGINT, lambda *_: stopping.set())
    started = time.monotonic()
    pool = WorkerPool(memory_mb=settings.memory_mb)
    try:
        server = make_server(host, port, secret=settings.secret, folder=folder, pool=pool)
    except WorkerStartError:
        pool.close()
        folder.close()
        print("knotebook-extractor: the worker process did not start", file=sys.stderr)
        sys.exit(1)
    except OSError as e:
        pool.close()
        folder.close()
        print(f"knotebook-extractor: cannot listen on {host}:{port} ({e.strerror})", file=sys.stderr)
        sys.exit(1)
    threading.Thread(target=server.serve_forever, name="http", daemon=True).start()
    log.info("largest file %d bytes, work folder %s", folder.max_body, folder.path)
    log.info("listening on %s:%d (ready in %.1fs)", host, server.server_address[1], time.monotonic() - started)
    while not stopping.wait(1.0):
        pass
    server.stop()
    log.info("stopped")

import importlib
import json
import logging
import os
import resource
import selectors
import socket
import struct
import subprocess
import sys
import threading
import time
import traceback
import warnings
from dataclasses import asdict, dataclass, field

from .segments import (
    ExtractError,
    ExtractResult,
    Progress,
    Segment,
    Truncation,
    to_response,
)

DEFAULT_TARGET = "knotebook_extractor.worker:run_job"
START_TIMEOUT_S = 120.0
MAX_RESULT_BYTES = 256 * 1024 * 1024
MAX_PAGE_BYTES = 1024 * 1024

WORKER_KILLED = {"error": {"status": 422, "code": "worker_killed"}}
INTERNAL = {"error": {"status": 500, "code": "internal"}}
CLOSED = {"error": {"status": 503, "code": "busy"}}
# Never sent on the wire: the client went away, so there is nobody to answer.
CLIENT_GONE = {"error": {"status": 499, "code": "client_gone"}}

_FRAME = struct.Struct("!IQ")

# The image sets these too. On a machine with many cores, without the two thread counts the OCR stack crashes on
# import under the address-space limit, and without the arena cap OCR pages and large office files run out of it.
CHILD_ENV_DEFAULTS = {"MALLOC_ARENA_MAX": "2", "OMP_NUM_THREADS": "1", "OPENBLAS_NUM_THREADS": "1", "ORT_DISABLE_TELEMETRY": "1"}


class WorkerStartError(Exception):
    pass


class JobError(Exception):
    def __init__(self, status: int, code: str):
        super().__init__(code)
        self.status = status
        self.code = code


def _send(sock: socket.socket, header: dict, payload: bytes = b"") -> None:
    head = json.dumps(header).encode()
    sock.sendall(_FRAME.pack(len(head), len(payload)) + head)
    if payload:
        sock.sendall(payload)


def _recv_exact(sock: socket.socket, n: int, deadline: float | None = None) -> bytes:
    buf = bytearray()
    while len(buf) < n:
        if deadline is not None:
            # Set again for every chunk: a socket timeout starts over with each recv().
            left = deadline - time.monotonic()
            if left <= 0:
                raise TimeoutError
            sock.settimeout(left)
        chunk = sock.recv(min(n - len(buf), 1024 * 1024))
        if not chunk:
            raise EOFError
        buf += chunk
    return bytes(buf)


def _recv(sock: socket.socket, max_payload: int, deadline: float | None = None) -> tuple[dict, bytes]:
    head_len, payload_len = _FRAME.unpack(_recv_exact(sock, _FRAME.size, deadline))
    if head_len > 64 * 1024 or payload_len > max_payload:
        raise EOFError
    header = json.loads(_recv_exact(sock, head_len, deadline))
    return header, _recv_exact(sock, payload_len, deadline) if payload_len else b""


@dataclass
class _PagesRead:
    received_bytes: int = 0
    page_count: int = 0
    pages: dict[int, Segment] = field(default_factory=dict)
    without_text: list[int] = field(default_factory=list)
    next_page: int | None = None
    truncations: list[Truncation] = field(default_factory=list)
    warnings: list[tuple[str, str]] = field(default_factory=list)

    def add(self, progress: dict) -> None:
        page = Segment(**progress["page"])
        # A page is reported a second time by the OCR pass, which only gets pages without a text layer.
        if page.source == "none" and page.number not in self.pages:
            self.without_text.append(page.number)
        self.pages[page.number] = page
        self.page_count = progress["page_count"]
        self.next_page = progress["next_page"]
        self.truncations = [Truncation(**t) for t in progress["truncations"]]
        self.warnings += [(code, message) for code, message in progress["warnings"]]

    def answer(self, *, timed_out: bool) -> dict:
        if not any(p.text.strip() for p in self.pages.values()):
            return WORKER_KILLED
        truncations, warnings = self.truncations, self.warnings
        # With no page left to read, this is the answer the worker was about to send.
        if self.next_page is not None and timed_out:
            truncations = [*truncations, Truncation("time", "page", self.next_page)]
        elif self.next_page is not None:
            truncations = []
            # First, because only the first MAX_WARNINGS are sent.
            warnings = [("worker_stopped", f"the worker process stopped before page {self.next_page} was read"), *warnings]
        result = ExtractResult(
            page_count=self.page_count,
            segments=list(self.pages.values()),
            pages_without_text=self.without_text,
            truncations=truncations,
            warnings=warnings,
        )
        return {"ok": _encode(to_response(result))}


@dataclass
class _Child:
    proc: subprocess.Popen
    sock: socket.socket
    describe: bool = False
    ready: bool = False

    @property
    def pid(self) -> int:
        return self.proc.pid


class WorkerPool:
    def __init__(self, target: str = DEFAULT_TARGET, memory_mb: int = 1536, *, start_timeout_s: float = START_TIMEOUT_S):
        self._target = target
        self._memory_mb = memory_mb
        self._start_timeout_s = start_timeout_s
        self._lock = threading.Lock()
        self._run_lock = threading.Lock()
        self._standby: _Child | None = None
        self._running: _Child | None = None
        self._closed = False
        self._described = False
        self.info: dict = {}

    def wait_ready(self) -> dict:
        with self._lock:
            if self._closed:
                raise WorkerStartError("the pool is closed")
            child = self._ensure_standby()
        self._await_ready(child)
        return self.info

    def run(self, job: dict, hard_timeout_s: float, watch: socket.socket | None = None) -> dict:
        with self._run_lock:
            with self._lock:
                if self._closed:
                    return CLOSED
                try:
                    child = self._ensure_standby()
                except OSError:
                    return INTERNAL
            try:
                self._await_ready(child)
            except WorkerStartError:
                return CLOSED if self._closed else INTERNAL
            with self._lock:
                if self._closed:
                    return CLOSED
                self._standby = None
                self._running = child
                # Started now, while this job runs, so the next request finds a child that has done its imports.
                try:
                    self._ensure_standby()
                except OSError:
                    pass
            try:
                return self._exchange(child, job, hard_timeout_s, watch)
            finally:
                self._kill(child)
                with self._lock:
                    self._running = None

    def close(self) -> None:
        with self._lock:
            self._closed = True
            children = [c for c in (self._standby, self._running) if c is not None]
        # Sockets stay open: closing one another thread is waiting on would not wake it, but the child's death does.
        for child in children:
            _stop(child.proc)

    def _exchange(self, child: _Child, job: dict, hard_timeout_s: float, watch: socket.socket | None) -> dict:
        deadline = time.monotonic() + hard_timeout_s
        read = _PagesRead()
        try:
            _send(child.sock, {"job": job})
        except OSError:
            return self._stopped(read)
        with selectors.DefaultSelector() as sel:
            sel.register(child.sock, selectors.EVENT_READ)
            if watch is not None:
                sel.register(watch, selectors.EVENT_READ)
            while True:
                left = deadline - time.monotonic()
                ready = [key.fileobj for key, _ in sel.select(left)] if left > 0 else []
                if not ready:
                    return self._stopped(read, timed_out=True)
                if child.sock in ready:
                    result = self._receive(child, deadline, read)
                    if result is not None:
                        return result
                # Looked at after every page too: a child that reports pages without a pause is always ready.
                if watch in ready:
                    if _peer_closed(watch):
                        return CLIENT_GONE
                    # The client sent bytes past its body; stop watching rather than spin on them.
                    sel.unregister(watch)
                    watch = None

    def _receive(self, child: _Child, deadline: float, read: _PagesRead) -> dict | None:
        """Returns None after a page, when the child goes on."""
        # A child that stalls half-way through its answer is still bound by the hard deadline.
        try:
            header, payload = _recv(child.sock, MAX_RESULT_BYTES, deadline)
        except TimeoutError:
            return self._stopped(read, timed_out=True)
        except (EOFError, OSError, ValueError):
            return self._stopped(read)
        if header.get("kind") == "progress":
            read.received_bytes += len(payload)
            if len(payload) > MAX_PAGE_BYTES or read.received_bytes > MAX_RESULT_BYTES:
                return self._stopped(read)
            try:
                read.add(json.loads(payload))
            except (KeyError, RecursionError, TypeError, ValueError):
                return self._stopped(read)
            return None
        if "error" in header:
            err = header["error"]
            if err["code"] == "worker_killed":
                return self._stopped(read)
            return {"error": {"status": int(err["status"]), "code": str(err["code"])}}
        if header.get("kind") == "bytes":
            return {"ok": payload}
        return {"ok": json.loads(payload)}

    def _stopped(self, read: _PagesRead, *, timed_out: bool = False) -> dict:
        return CLOSED if self._closed else read.answer(timed_out=timed_out)

    def _ensure_standby(self) -> _Child:
        if self._standby is not None and self._standby.proc.poll() is None:
            return self._standby
        if self._standby is not None:
            self._kill(self._standby)
        self._standby = self._spawn(describe=not self._described)
        return self._standby

    def _spawn(self, describe: bool) -> _Child:
        parent, child_end = socket.socketpair()
        try:
            proc = subprocess.Popen(
                [sys.executable, "-I", "-c", "from knotebook_extractor.worker import child_main; child_main()", str(child_end.fileno())],
                pass_fds=(child_end.fileno(),),
                env=CHILD_ENV_DEFAULTS | dict(os.environ),
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
            )
        except OSError:
            parent.close()
            raise
        finally:
            # Only the child may hold its end, or its death would not show up as end-of-file here.
            child_end.close()
        try:
            _send(parent, {"target": self._target, "memory_mb": self._memory_mb, "sys_path": sys.path, "describe": describe})
        except OSError:
            pass
        return _Child(proc, parent, describe=describe)

    def _await_ready(self, child: _Child) -> None:
        if child.ready:
            return
        child.sock.settimeout(self._start_timeout_s)
        try:
            header, _ = _recv(child.sock, 0)
        except (EOFError, OSError, ValueError):
            header = {}
        if not header.get("ready"):
            self._kill(child)
            raise WorkerStartError("the worker process did not start")
        child.sock.settimeout(None)
        child.ready = True
        if child.describe:
            self.info = header.get("info") or {}
            self._described = True

    @staticmethod
    def _kill(child: _Child) -> None:
        _stop(child.proc)
        child.sock.close()


def _stop(proc: subprocess.Popen) -> None:
    # SIGKILL, not SIGTERM: a parser stuck in native code or a job that blocks signals cannot refuse it.
    try:
        proc.kill()
    except OSError:
        pass
    try:
        proc.wait(timeout=10)
    except subprocess.TimeoutExpired:
        pass


def _peer_closed(sock: socket.socket | None) -> bool:
    if sock is None:
        return False
    try:
        return sock.recv(1, socket.MSG_PEEK | socket.MSG_DONTWAIT) == b""
    except (BlockingIOError, TimeoutError):
        return False
    except OSError:
        return True


_CHILD_SOCKET: socket.socket | None = None


def report_progress(progress: Progress) -> None:
    if _CHILD_SOCKET is not None:
        _send(_CHILD_SOCKET, {"kind": "progress"}, json.dumps(asdict(progress)).encode())


def child_main() -> None:
    global _CHILD_SOCKET
    sock = socket.socket(fileno=int(sys.argv[1]))
    try:
        init, _ = _recv(sock, 0)
    except (EOFError, OSError, ValueError):
        os._exit(1)
    limit = int(init["memory_mb"]) * 1024 * 1024
    resource.setrlimit(resource.RLIMIT_AS, (limit, limit))
    # A core dump would write the document being parsed to disk.
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    # Library warnings can quote archive member names; the log must not.
    warnings.simplefilter("ignore")
    sys.path[:] = init["sys_path"]
    try:
        module_name, func_name = init["target"].split(":")
        module = importlib.import_module(module_name)
        func = getattr(module, func_name)
        prepare = getattr(module, "prepare", None)
        if prepare is not None:
            prepare()
        describe = getattr(module, "describe", None)
        info = describe() if init.get("describe") and describe is not None else {}
        _send(sock, {"ready": True, "info": info})
    # No document has been read yet, so the traceback can only name the installed code.
    except BaseException:  # noqa: BLE001
        traceback.print_exc()
        os._exit(1)
    try:
        header, _ = _recv(sock, 0)
    except (EOFError, OSError, ValueError):
        os._exit(0)
    _CHILD_SOCKET = sock
    reply, payload = _outcome(func, header["job"])
    try:
        _send(sock, reply, payload)
    finally:
        os._exit(0)


def _outcome(func, job: dict) -> tuple[dict, bytes]:
    try:
        value = func(job)
        if isinstance(value, bytes):
            return {"kind": "bytes"}, value
        return {"kind": "json"}, json.dumps(value).encode()
    except JobError as e:
        return {"error": {"status": e.status, "code": e.code}}, b""
    except ExtractError as e:
        if e.status in (415, 422):
            return {"error": {"status": e.status, "code": e.code}}, b""
        return INTERNAL, b""
    except MemoryError:
        return WORKER_KILLED, b""
    # Exception text can quote member names, paths and document content; only the code leaves the child.
    except BaseException:  # noqa: BLE001
        return INTERNAL, b""


_ENGINE = None


def prepare() -> None:
    # Imported here, in the child, so the server process never carries the parsers or the OCR engine.
    global _ENGINE
    from . import office, pdf, render, text, xlsx  # noqa: F401
    from .ocr import load_engine

    _ENGINE = load_engine()
    # rapidocr 3.x logs to stderr through its own handler, a warning for every blank scanned page; its import sets the
    # level to INFO, so this must come after load_engine().
    logging.getLogger("RapidOCR").setLevel(logging.ERROR)


def describe() -> dict:
    from .ocr import engine_label

    return {"ocr": engine_label()}


PDF = "application/pdf"
DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
PPTX = "application/vnd.openxmlformats-officedocument.presentationml.presentation"
XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"


def run_job(job: dict) -> bytes:
    from .segments import Deadline, ExtractOptions

    if job["kind"] == "render":
        return _render(job)
    # The time limit counts from here, when this child starts on the file, not from when the request arrived.
    deadline = Deadline(job["timeout_ms"])
    opts = ExtractOptions(
        ocr=job["ocr"],
        max_pages=job["max_pages"],
        max_chars=job["max_chars"],
        deadline=deadline,
        report=report_progress,
        from_page=job.get("from_page", 1),
    )
    return _encode(to_response(_extract(job["path"], job["mime"], opts)))


def _extract(path: str, mime: str, opts):
    from . import office, pdf, text, xlsx

    if mime == PDF:
        return pdf.extract_pdf(path, opts, _ENGINE)
    if mime == DOCX:
        return office.extract_docx(path, opts)
    if mime == PPTX:
        return office.extract_pptx(path, opts)
    if mime == XLSX:
        return xlsx.extract_xlsx(path, opts)
    if mime.startswith("text/"):
        return text.extract_text(path, opts)
    raise JobError(415, "unsupported_type")


def _render(job: dict) -> bytes:
    from .contract import SCHEMA_VERSION
    from .render import RenderRequestError, render_pages

    try:
        pages = render_pages(job["path"], job["pages"], job["long_edge"])
    except RenderRequestError:
        raise JobError(400, "invalid_request") from None
    return _encode({"schema_version": SCHEMA_VERSION, "pages": pages})


def _encode(body: dict) -> bytes:
    return json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode("utf-8")

import json
import os
import socket
import tempfile
import threading
import time
from dataclasses import dataclass
from pathlib import Path

from knotebook_extractor import server
from knotebook_extractor.worker import DEFAULT_TARGET, WorkerPool

from .helpers_worker import WAIT_S, wait_for

SECRET = "alice-and-bob-share-0123456789abcdef"
AUTH = f"Bearer {SECRET}"
QUERY = "ocr=off&max_pages=1000&max_chars=1048576&timeout_ms=60000"
MIB = 1024 * 1024
HTTP_JOB = "tests.helpers_worker:http_job"
PDF = "application/pdf"
DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
PPTX = "application/vnd.openxmlformats-officedocument.presentationml.presentation"
XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"


@dataclass
class Resp:
    status: int
    headers: dict[str, str]
    body: bytes

    @property
    def json(self) -> dict:
        return json.loads(self.body)


def parse(raw: bytes) -> Resp:
    head, sep, rest = raw.partition(b"\r\n\r\n")
    assert sep, raw[:200]
    status_line, *lines = head.decode("latin-1").split("\r\n")
    headers = {}
    for line in lines:
        name, _, value = line.partition(":")
        headers[name.strip().lower()] = value.strip()
    # Read to end-of-file, so this also proves the server closed the connection right after the body.
    assert len(rest) == int(headers["content-length"])
    return Resp(int(status_line.split()[1]), headers, rest)


def request_head(method: str, target: str, headers: dict[str, str]) -> bytes:
    lines = [f"{method} {target} HTTP/1.1", "Host: 127.0.0.1", *(f"{k}: {v}" for k, v in headers.items())]
    return ("\r\n".join(lines) + "\r\n\r\n").encode("utf-8")


def read_all(s: socket.socket) -> bytes:
    chunks = []
    while chunk := s.recv(65536):
        chunks.append(chunk)
    return b"".join(chunks)


def exchange(port: int, head: bytes, body: bytes = b"") -> Resp:
    with socket.create_connection(("127.0.0.1", port), timeout=120) as s:
        s.sendall(head + body)
        return parse(read_all(s))


def extract_headers(body: bytes, mime: str = "text/plain", auth: str | None = AUTH) -> dict[str, str]:
    headers = {"Content-Type": "application/octet-stream", "Content-Length": str(len(body)), "X-Knotebook-Mime": mime}
    if auth is not None:
        headers["Authorization"] = auth
    return headers


def order(**plan) -> bytes:
    return json.dumps(plan).encode()


class Live:
    def __init__(self, srv: server.ExtractorServer):
        self.srv = srv
        self.port = srv.server_address[1]
        self.work_dir = Path(srv.folder.path)

    def extract(self, body: bytes, mime: str = "text/plain", query: str = QUERY, **kw) -> Resp:
        return exchange(self.port, request_head("POST", f"/v1/extract?{query}", extract_headers(body, mime, **kw)), body)

    def render(self, body: bytes, query: str) -> Resp:
        return exchange(self.port, request_head("POST", f"/v1/render?{query}", extract_headers(body, PDF)), body)

    def health(self, auth: str | None = AUTH) -> Resp:
        return exchange(self.port, request_head("GET", "/v1/health", {"Authorization": auth} if auth else {}))

    def no_leftovers(self) -> None:
        deadline = time.monotonic() + WAIT_S
        while self.srv.busy.locked() or os.listdir(self.srv.folder.job_dir):
            assert time.monotonic() < deadline, os.listdir(self.srv.folder.job_dir)
            time.sleep(0.01)


def start(target: str = DEFAULT_TARGET, *, max_body: int = 16 * MIB, memory_mb: int = 1536) -> Live:
    # A folder for each, because only one extractor at a time may use a folder.
    own = tempfile.TemporaryDirectory(prefix="extractor-tests-")
    folder = server.WorkFolder(own.name, max_body)
    srv = server.make_server("127.0.0.1", 0, secret=SECRET, folder=folder, pool=WorkerPool(target, memory_mb))
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    live = Live(srv)
    live.own = own
    return live


class Running:
    def __init__(self, live: Live, tmp: Path, **plan):
        self.marks = tmp / "marks"
        self.marks.mkdir(exist_ok=True)
        self.gate = tmp / "gate"
        body = order(marks=str(self.marks), gate=str(self.gate), **plan)
        self.sock = socket.create_connection(("127.0.0.1", live.port), timeout=120)
        self.sock.sendall(request_head("POST", f"/v1/extract?{QUERY}", extract_headers(body)) + body)
        wait_for(self.marks / "started")
        deadline = time.monotonic() + WAIT_S
        while not (pid := (self.marks / "started").read_text()):
            assert time.monotonic() < deadline
            time.sleep(0.01)
        self.pid = int(pid)

    def finish(self) -> Resp:
        self.gate.write_text("open")
        try:
            return parse(read_all(self.sock))
        finally:
            self.sock.close()


def gone(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return True
    return False

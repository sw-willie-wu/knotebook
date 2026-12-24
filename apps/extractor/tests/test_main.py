import os
import queue
import re
import signal
import socket
import subprocess
import sys
import threading
import time
from pathlib import Path

import pytest

from knotebook_extractor.healthcheck import check

from .helpers_http import (
    MIB,
    QUERY,
    SECRET,
    extract_headers,
    gone,
    request_head,
)
from .helpers_worker import WAIT_S

MAIN = "from knotebook_extractor.server import main; main(host='127.0.0.1', port=0)"


class Process:
    def __init__(self, args: list[str], env: dict[str, str]):
        self.proc = subprocess.Popen(args, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True)
        self.lines: queue.Queue[str] = queue.Queue()
        self.seen: list[str] = []
        self._pump_thread = threading.Thread(target=self._pump, daemon=True)
        self._pump_thread.start()

    def _pump(self) -> None:
        for line in self.proc.stderr:
            self.lines.put(line)

    def exit_and_output(self) -> tuple[int, list[str]]:
        code = self.proc.wait(WAIT_S)
        self._pump_thread.join(WAIT_S)
        rest = []
        while not self.lines.empty():
            rest.append(self.lines.get())
        return code, rest

    def wait_line(self, pattern: str) -> re.Match:
        deadline = time.monotonic() + WAIT_S
        while True:
            line = self.lines.get(timeout=max(0.01, deadline - time.monotonic()))
            self.seen.append(line)
            if m := re.search(pattern, line):
                return m

    def stop(self) -> None:
        if self.proc.poll() is None:
            self.proc.kill()
            self.proc.wait(30)


@pytest.fixture
def processes():
    made: list[Process] = []

    def launch(env_extra: dict[str, str], tmp: Path, args: list[str] | None = None) -> Process:
        (tmp / "tmp").mkdir(exist_ok=True)
        env = {k: v for k, v in os.environ.items() if not k.startswith("EXTRACTOR_") or k == "EXTRACTOR_FLAVOR"}
        env |= {"TMPDIR": str(tmp / "tmp")} | env_extra
        p = Process(args or [sys.executable, "-c", MAIN], env)
        made.append(p)
        return p

    yield launch
    for p in made:
        p.stop()


def children(pid: int) -> list[int]:
    found = []
    for entry in os.listdir("/proc"):
        if not entry.isdigit():
            continue
        try:
            stat = Path("/proc", entry, "stat").read_text()
        except OSError:
            continue
        if int(stat.rsplit(")", 1)[1].split()[1]) == pid:
            found.append(int(entry))
    return found


@pytest.mark.parametrize(
    ("env", "message"),
    [
        ({}, "EXTRACTOR_SECRET is not set"),
        ({"EXTRACTOR_SECRET": "too-short-but-secret"}, "at least 32 characters"),
        ({"EXTRACTOR_SECRET": "with a space 0123456789abcdef0123456789"}, "visible ASCII"),
        ({"EXTRACTOR_SECRET": SECRET, "EXTRACTOR_FLAVOR": "gpu"}, "EXTRACTOR_FLAVOR must be standard or ocr"),
        ({"EXTRACTOR_SECRET": SECRET, "EXTRACTOR_TASK_MEMORY_MB": "lots"}, "EXTRACTOR_TASK_MEMORY_MB must be a positive integer"),
    ],
)
def test_bad_settings_exit_1_with_one_line(processes, tmp_path, env, message):
    p = processes(env, tmp_path, [sys.executable, "-m", "knotebook_extractor"])
    code, lines = p.exit_and_output()
    assert code == 1
    assert len(lines) == 1 and message in lines[0]
    if "EXTRACTOR_SECRET" in env:
        assert env["EXTRACTOR_SECRET"] not in lines[0]


def test_starts_answers_health_and_stops_on_sigterm(processes, tmp_path):
    started = time.monotonic()
    p = processes({"EXTRACTOR_SECRET": SECRET}, tmp_path)
    port = int(p.wait_line(r"listening on 127\.0\.0\.1:(\d+)").group(1))
    startup_s = time.monotonic() - started
    assert check("127.0.0.1", port, SECRET) == 0
    assert check("127.0.0.1", port, "x" * 40) == 1
    standby = children(p.proc.pid)
    assert len(standby) == 1
    assert len(os.listdir(tmp_path / "tmp")) == 1
    p.proc.send_signal(signal.SIGTERM)
    assert p.proc.wait(WAIT_S) == 0
    assert os.listdir(tmp_path / "tmp") == []
    assert all(gone(pid) for pid in standby)
    print(f"start-up to listening: {startup_s:.2f}s")


def test_sigterm_during_an_upload_exits_0_and_removes_the_file(processes, tmp_path):
    p = processes({"EXTRACTOR_SECRET": SECRET}, tmp_path)
    port = int(p.wait_line(r"listening on 127\.0\.0\.1:(\d+)").group(1))
    with socket.create_connection(("127.0.0.1", port), timeout=60) as s:
        s.sendall(request_head("POST", f"/v1/extract?{QUERY}", extract_headers(b"") | {"Content-Length": str(MIB)}) + b"x" * 1000)
        (private,) = (tmp_path / "tmp").iterdir()
        deadline = time.monotonic() + WAIT_S
        while not list(private.iterdir()):
            assert time.monotonic() < deadline
            time.sleep(0.01)
        p.proc.send_signal(signal.SIGTERM)
        assert p.proc.wait(WAIT_S) == 0
    assert os.listdir(tmp_path / "tmp") == []


def test_healthcheck_against_a_closed_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    assert check("127.0.0.1", port, SECRET, timeout_s=2) == 1

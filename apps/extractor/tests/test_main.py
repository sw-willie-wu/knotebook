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
        ({"EXTRACTOR_SECRET": SECRET, "EXTRACTOR_WORK_DIR": "/no/such/folder"}, "EXTRACTOR_WORK_DIR (/no/such/folder) is not writable by user"),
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
    assert p.wait_line(r"largest file \d+ bytes, work folder (.+)$").group(1) == str(tmp_path / "tmp")
    port = int(p.wait_line(r"listening on 127\.0\.0\.1:(\d+)").group(1))
    startup_s = time.monotonic() - started
    assert check("127.0.0.1", port, SECRET) == 0
    assert check("127.0.0.1", port, "x" * 40) == 1
    standby = children(p.proc.pid)
    assert len(standby) == 1
    assert len(os.listdir(tmp_path / "tmp")) == 2
    p.proc.send_signal(signal.SIGTERM)
    assert p.proc.wait(WAIT_S) == 0
    assert os.listdir(tmp_path / "tmp") == [".lock"]
    assert all(gone(pid) for pid in standby)
    print(f"start-up to listening: {startup_s:.2f}s")


def start_upload(port: int, work: Path) -> tuple[socket.socket, Path]:
    s = socket.create_connection(("127.0.0.1", port), timeout=60)
    s.sendall(request_head("POST", f"/v1/extract?{QUERY}", extract_headers(b"") | {"Content-Length": str(MIB)}) + b"x" * 1000)
    deadline = time.monotonic() + WAIT_S
    while not (copies := list(work.glob("knotebook-extractor-*/*"))):
        assert time.monotonic() < deadline
        time.sleep(0.01)
    return s, copies[0]


def test_sigterm_during_an_upload_exits_0_and_removes_the_file(processes, tmp_path):
    p = processes({"EXTRACTOR_SECRET": SECRET}, tmp_path)
    port = int(p.wait_line(r"listening on 127\.0\.0\.1:(\d+)").group(1))
    s, _ = start_upload(port, tmp_path / "tmp")
    with s:
        p.proc.send_signal(signal.SIGTERM)
        assert p.proc.wait(WAIT_S) == 0
    assert os.listdir(tmp_path / "tmp") == [".lock"]


def test_a_copy_left_by_a_kill_is_deleted_by_the_next_start(processes, tmp_path):
    work = tmp_path / "work"
    work.mkdir()
    env = {"EXTRACTOR_SECRET": SECRET, "EXTRACTOR_WORK_DIR": str(work)}
    p = processes(env, tmp_path)
    port = int(p.wait_line(r"listening on 127\.0\.0\.1:(\d+)").group(1))
    s, copy = start_upload(port, work)
    with s:
        p.proc.kill()
        p.proc.wait(WAIT_S)
    assert copy.exists()
    p = processes(env, tmp_path)
    p.wait_line(r"listening on")
    assert not copy.parent.exists()
    assert list(work.glob("knotebook-extractor-*/*")) == []
    p.proc.send_signal(signal.SIGTERM)
    assert p.proc.wait(WAIT_S) == 0
    assert os.listdir(work) == [".lock"]


def test_a_second_extractor_on_the_same_folder_exits_1_and_leaves_the_copy(processes, tmp_path):
    work = tmp_path / "work"
    work.mkdir()
    env = {"EXTRACTOR_SECRET": SECRET, "EXTRACTOR_WORK_DIR": str(work)}
    p = processes(env, tmp_path)
    port = int(p.wait_line(r"listening on 127\.0\.0\.1:(\d+)").group(1))
    s, copy = start_upload(port, work)
    with s:
        code, lines = processes(env, tmp_path).exit_and_output()
        assert (code, lines) == (1, [f"knotebook-extractor: another extractor is using {work}\n"])
        assert copy.exists()
        assert check("127.0.0.1", port, SECRET) == 0


def test_a_start_that_fails_leaves_nothing_in_the_folder(processes, tmp_path):
    with socket.socket() as taken:
        taken.bind(("127.0.0.1", 0))
        taken.listen()
        main = f"from knotebook_extractor.server import main; main(host='127.0.0.1', port={taken.getsockname()[1]})"
        code, lines = processes({"EXTRACTOR_SECRET": SECRET}, tmp_path, [sys.executable, "-c", main]).exit_and_output()
    assert code == 1 and "cannot listen" in lines[-1]
    assert os.listdir(tmp_path / "tmp") == [".lock"]


def test_healthcheck_against_a_closed_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    assert check("127.0.0.1", port, SECRET, timeout_s=2) == 1

import os
import socket
import threading
import time
from pathlib import Path

import pytest

from knotebook_extractor import worker
from knotebook_extractor.segments import ExtractResult
from knotebook_extractor.worker import WorkerPool, WorkerStartError

from .fixtures_pdf import pdf_files
from .helpers_slow_start import START_S
from .helpers_worker import WAIT_S, wait_for

JOB = "tests.helpers_worker:job"
KILLED = {"error": {"status": 422, "code": "worker_killed"}}


@pytest.fixture
def pools():
    made: list[WorkerPool] = []

    def make(target: str = JOB, **kwargs) -> WorkerPool:
        pool = WorkerPool(target, **kwargs)
        made.append(pool)
        return pool

    yield make
    for pool in made:
        pool.close()


def started_pid(marks: Path) -> int:
    wait_for(marks / "started")
    deadline = time.monotonic() + WAIT_S
    while not (text := (marks / "started").read_text()):
        assert time.monotonic() < deadline
        time.sleep(0.01)
    return int(text)


def gone(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return True
    return False


def test_ok_job_returns_its_value(pools):
    result = pools().run({"echo": "部署"}, 30)
    assert result["ok"]["echo"] == "部署"


def test_each_job_in_a_fresh_process(pools):
    pool = pools()
    first = pool.run({}, 30)["ok"]["pid"]
    second = pool.run({}, 30)["ok"]["pid"]
    assert len({first, second, os.getpid()}) == 3
    assert gone(first) and gone(second)


def test_a_standby_that_died_while_idle_is_replaced(pools):
    pool = pools()
    pool.wait_ready()
    standby = pool._standby.proc
    standby.kill()
    standby.wait(WAIT_S)
    result = pool.run({}, 30)
    assert "ok" in result
    assert result["ok"]["pid"] != standby.pid


def test_child_inherits_environment(pools, monkeypatch):
    chosen = {"OMP_NUM_THREADS": "3", "MALLOC_ARENA_MAX": "4", "KNOTEBOOK_TEST_VALUE": "kept"}
    for name, value in chosen.items():
        monkeypatch.setenv(name, value)
    assert pools().run({"do": "env", "names": list(chosen)}, 30) == {"ok": chosen}


def test_child_gets_the_image_defaults_when_they_are_unset(pools, monkeypatch):
    for name in worker.CHILD_ENV_DEFAULTS:
        monkeypatch.delenv(name, raising=False)
    names = list(worker.CHILD_ENV_DEFAULTS)
    assert pools().run({"do": "env", "names": names}, 30) == {"ok": worker.CHILD_ENV_DEFAULTS}
    assert worker.CHILD_ENV_DEFAULTS == {
        "MALLOC_ARENA_MAX": "2",
        "OMP_NUM_THREADS": "1",
        "OPENBLAS_NUM_THREADS": "1",
        "ORT_DISABLE_TELEMETRY": "1",
    }


def test_hard_timeout_kills_and_replaces(pools, tmp_path):
    pool = pools()
    started = time.monotonic()
    assert pool.run({"do": "sleep", "seconds": 600, "marks": str(tmp_path)}, 1.0) == KILLED
    assert time.monotonic() - started < 15
    pid = started_pid(tmp_path)
    assert gone(pid)
    assert pool.run({}, 30)["ok"]["pid"] != pid


def test_child_that_blocks_signals_is_killed_at_the_deadline(pools, tmp_path):
    pool = pools()
    started = time.monotonic()
    assert pool.run({"do": "spin", "marks": str(tmp_path)}, 1.0) == KILLED
    assert time.monotonic() - started < 5
    assert gone(started_pid(tmp_path))
    assert "ok" in pool.run({}, 30)


def test_memory_limit(pools):
    pool = pools(memory_mb=256)
    assert pool.run({"do": "hog", "mb": 1024}, 30) == KILLED
    assert pool.run({"do": "hog", "mb": 16}, 30) == {"ok": {"held": 16}}


def test_child_that_exits_is_worker_killed(pools):
    pool = pools()
    assert pool.run({"do": "exit"}, 30) == KILLED
    assert "ok" in pool.run({}, 30)


def test_unexpected_exception_is_internal_and_the_pool_stays_usable(pools):
    pool = pools()
    assert pool.run({"do": "assert"}, 30) == {"error": {"status": 500, "code": "internal"}}
    assert "ok" in pool.run({}, 30)


@pytest.mark.parametrize(
    ("status", "code", "expected"),
    [
        (422, "unreadable", {"status": 422, "code": "unreadable"}),
        (422, "limits_exceeded", {"status": 422, "code": "limits_exceeded"}),
        (415, "unsupported_type", {"status": 415, "code": "unsupported_type"}),
        (400, "invalid_request", {"status": 500, "code": "internal"}),
    ],
)
def test_extract_error_keeps_status_and_code(pools, status, code, expected):
    assert pools().run({"do": "extract_error", "status": status, "code": code}, 30) == {"error": expected}


def test_job_error_is_passed_through(pools):
    result = pools().run({"do": "job_error", "status": 400, "code": "invalid_request"}, 30)
    assert result == {"error": {"status": 400, "code": "invalid_request"}}


def test_large_result_bytes(pools):
    size = 32 * 1024 * 1024
    assert pools().run({"do": "bytes", "size": size}, 60)["ok"] == b"x" * size


def test_next_child_is_started_while_a_job_runs(pools):
    pool = pools("tests.helpers_slow_start:job")
    pool.wait_ready()
    # Long enough for a child started with this job to finish its own start-up meanwhile.
    pool.run({"seconds": START_S + 1}, 60)
    started = time.monotonic()
    assert "ok" in pool.run({}, 60)
    assert time.monotonic() - started < START_S / 2


def test_a_child_that_cannot_start(pools):
    pool = pools("tests.helpers_does_not_exist:job")
    with pytest.raises(WorkerStartError):
        pool.wait_ready()
    assert pool.run({}, 30) == {"error": {"status": 500, "code": "internal"}}


def test_watched_socket_closing_abandons_the_job(pools, tmp_path):
    pool = pools()
    ours, theirs = socket.socketpair()
    result: list[dict] = []
    t = threading.Thread(target=lambda: result.append(pool.run({"do": "sleep", "seconds": 600, "marks": str(tmp_path)}, 600, watch=ours)))
    t.start()
    pid = started_pid(tmp_path)
    theirs.close()
    t.join(WAIT_S)
    ours.close()
    assert result == [{"error": {"status": 499, "code": "client_gone"}}]
    assert gone(pid)


def test_bytes_from_the_watched_socket_do_not_abandon_the_job(pools):
    pool = pools()
    ours, theirs = socket.socketpair()
    theirs.sendall(b"extra")
    try:
        assert "ok" in pool.run({"do": "sleep", "seconds": 0.5}, 30, watch=ours)
    finally:
        ours.close()
        theirs.close()


def test_close_kills_running_and_standby_children(pools, tmp_path):
    pool = pools()
    result: list[dict] = []
    t = threading.Thread(target=lambda: result.append(pool.run({"do": "sleep", "seconds": 600, "marks": str(tmp_path)}, 600)))
    t.start()
    running = started_pid(tmp_path)
    standby = pool._standby.pid
    pool.close()
    t.join(WAIT_S)
    assert result == [{"error": {"status": 503, "code": "busy"}}]
    assert gone(running) and gone(standby)
    assert pool.run({}, 30) == {"error": {"status": 503, "code": "busy"}}


def _empty_result() -> ExtractResult:
    return ExtractResult(page_count=None, segments=[], pages_without_text=[], truncations=[], warnings=[])


def test_engine_is_loaded_once_per_child_not_per_job(monkeypatch, tmp_path):
    from knotebook_extractor import ocr, pdf

    loads: list[int] = []
    seen: list[object] = []
    engine = object()
    monkeypatch.setattr(ocr, "load_engine", lambda: loads.append(1) or engine)
    monkeypatch.setattr(pdf, "extract_pdf", lambda path, opts, e: seen.append(e) or _empty_result())
    worker.prepare()
    body = tmp_path / "x.pdf"
    body.write_bytes(b"%PDF")
    job = {"kind": "extract", "path": str(body), "mime": worker.PDF, "ocr": "auto", "max_pages": 5, "max_chars": 100, "timeout_ms": 1000}
    worker.run_job(job)
    worker.run_job(job)
    assert loads == [1]
    assert seen == [engine, engine]


def test_deadline_starts_when_the_job_does(monkeypatch, tmp_path):
    from knotebook_extractor import segments, text

    created: list[float] = []

    class Recording(segments.Deadline):
        def __init__(self, *args, **kwargs):
            created.append(time.monotonic())
            super().__init__(*args, **kwargs)

    monkeypatch.setattr(segments, "Deadline", Recording)
    monkeypatch.setattr(text, "extract_text", lambda path, opts: _empty_result())
    worker.prepare()
    assert created == []
    body = tmp_path / "a.txt"
    body.write_text("x")
    before = time.monotonic()
    job = {"kind": "extract", "path": str(body), "mime": "text/plain", "ocr": "off", "max_pages": 1, "max_chars": 1, "timeout_ms": 1000}
    worker.run_job(job)
    assert len(created) == 1 and created[0] >= before


@pytest.mark.ocr
def test_ocr_of_a_blank_scan_logs_no_rapidocr_warnings(capfd, tmp_path_factory):
    path = pdf_files(tmp_path_factory).scanned_blank()
    job = {"kind": "extract", "path": path, "mime": worker.PDF, "ocr": "auto", "max_pages": 5, "max_chars": 1000, "timeout_ms": 60000}
    pool = WorkerPool()
    try:
        pool.wait_ready()
        capfd.readouterr()
        result = pool.run(job, 60)
        pool.wait_ready()
    finally:
        pool.close()
    assert "ok" in result
    # onnxruntime prints host-dependent warnings to the same stream, so only RapidOCR's own log lines are checked.
    assert "[RapidOCR]" not in capfd.readouterr().err

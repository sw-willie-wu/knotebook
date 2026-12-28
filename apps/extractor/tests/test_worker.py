import json
import os
import socket
import threading
import time
import types
from pathlib import Path

import pytest

from knotebook_extractor import worker
from knotebook_extractor.contract import MAX_SEGMENT_UNITS
from knotebook_extractor.segments import ExtractResult, Progress, Segment
from knotebook_extractor.worker import WorkerPool, WorkerStartError

from .fixtures_pdf import TEXT_PAGE_FORMAT, pdf_files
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


PDF_JOB = "tests.helpers_pdf_worker:pdf_job"


@pytest.fixture(scope="session")
def pdfs(tmp_path_factory):
    return pdf_files(tmp_path_factory)


def pdf_order(path, *, ocr="off", max_pages=1000, max_chars=1_000_000, **how) -> dict:
    job = {"kind": "extract", "path": path, "mime": worker.PDF, "ocr": ocr, "max_pages": max_pages, "max_chars": max_chars}
    return {"job": {**job, "timeout_ms": 600_000}, **how}


def body(result: dict) -> dict:
    return json.loads(result["ok"])


def pages_of(response: dict) -> list[tuple[int, str, str]]:
    return [(s["number"], s["source"], s["text"]) for s in response["segments"]]


def text_pages(*numbers: int) -> list[tuple[int, str, str]]:
    return [(n, "text_layer", TEXT_PAGE_FORMAT.format(n)) for n in numbers]


def test_a_page_that_outlasts_the_time_limit_keeps_the_pages_before_it(pools, pdfs):
    response = body(pools(PDF_JOB).run(pdf_order(pdfs.text_pages(20), max_pages=10, text=[4, "sleep"]), 3))
    assert response["status"] == "partial"
    assert response["truncated"] == {"reason": "time", "at": {"kind": "page", "number": 4}}
    assert response["page_count"] == 20
    assert pages_of(response) == text_pages(1, 2, 3)
    assert response["warnings"] == []


def test_a_page_that_outlasts_the_time_limit_during_ocr_keeps_both_kinds_of_pages(pools, pdfs):
    path = pdfs.mixed("TSTSTST")
    response = body(pools(PDF_JOB).run(pdf_order(path, ocr="auto", ocr_page=[2, "sleep"]), 3))
    assert response["status"] == "partial"
    assert response["truncated"] == {"reason": "time", "at": {"kind": "page", "number": 4}}
    assert pages_of(response) == [
        *text_pages(1),
        (2, "ocr", "recognised 1"),
        *text_pages(3),
        (4, "none", ""),
        *text_pages(5),
        (6, "none", ""),
        *text_pages(7),
    ]
    assert response["pages_without_text"] == [2, 4, 6]


def test_a_child_that_stalls_inside_a_page_keeps_the_pages_before_it(pools, pdfs):
    response = body(pools(PDF_JOB).run(pdf_order(pdfs.text_pages(20), stall_inside=3), 3))
    assert response["truncated"] == {"reason": "time", "at": {"kind": "page", "number": 3}}
    assert pages_of(response) == text_pages(1, 2)


@pytest.mark.parametrize(
    ("how", "read"),
    [({"text": [4, "exit"]}, 3), ({"text": [3, "memory"]}, 2), ({"reopen_fails_after": 3}, 3)],
    ids=["dies", "memory-error", "reopening-fails"],
)
def test_a_child_that_dies_keeps_the_pages_it_sent(pools, pdfs, how, read):
    # Over the page limit too: the pages missing before that limit are what the answer has to tell.
    response = body(pools(PDF_JOB).run(pdf_order(pdfs.text_pages(20), max_pages=10, **how), 60))
    assert response["status"] == "partial"
    assert response["truncated"] is None
    assert response["page_count"] == 20
    assert pages_of(response) == text_pages(*range(1, read + 1))
    assert [w["code"] for w in response["warnings"]] == ["worker_stopped"]


def test_a_child_that_dies_during_ocr_keeps_what_was_recognised(pools, pdfs):
    response = body(pools(PDF_JOB).run(pdf_order(pdfs.mixed("TSTSTST"), ocr="auto", ocr_page=[3, "exit"]), 60))
    assert (response["status"], response["truncated"]) == ("partial", None)
    assert [s["source"] for s in response["segments"]] == ["text_layer", "ocr", "text_layer", "ocr", "text_layer", "none", "text_layer"]
    assert [w["code"] for w in response["warnings"]] == ["worker_stopped"]


@pytest.mark.parametrize(
    ("how", "hard_timeout_s", "truncated", "warnings"),
    [("sleep", 3, {"reason": "time", "at": {"kind": "page", "number": 7}}, []), ("exit", 60, None, ["worker_stopped"])],
)
def test_a_stopped_child_that_started_later_in_the_file_keeps_its_pages(pools, pdfs, how, hard_timeout_s, truncated, warnings):
    order = pdf_order(pdfs.mixed("SSSSTSS"), ocr="auto", ocr_page=[3, how])
    order["job"]["from_page"] = 4
    response = body(pools(PDF_JOB).run(order, hard_timeout_s))
    assert (response["status"], response["page_count"], response["truncated"]) == ("partial", 7, truncated)
    assert pages_of(response) == [(4, "ocr", "recognised 1"), *text_pages(5), (6, "ocr", "recognised 2"), (7, "none", "")]
    assert response["pages_without_text"] == [4, 6, 7]
    assert [w["code"] for w in response["warnings"]] == warnings


def test_that_the_worker_stopped_is_told_before_the_warnings_that_fill_the_list():
    read = worker._PagesRead()
    page = {"kind": "page", "number": 1, "label": "", "format": "text", "source": "text_layer", "text": "a"}
    failed = [["ocr_page_failed", f"OCR failed on page {n}"] for n in range(2, 32)]
    read.add({"page": page, "page_count": 40, "next_page": 32, "truncations": [], "warnings": failed})
    codes = [w["code"] for w in body(read.answer(timed_out=False))["warnings"]]
    assert codes == ["worker_stopped"] + ["ocr_page_failed"] * 19


def test_a_page_that_ocr_failed_on_is_counted_once():
    page = {"kind": "page", "label": "", "format": "text"}
    text = {**page, "number": 1, "source": "text_layer", "text": "a"}
    scan = {**page, "number": 2, "source": "none", "text": ""}
    read = worker._PagesRead()
    for reported, next_page in ((text, 2), (scan, 3), ({**scan, "number": 3}, 2), (scan, 3)):
        read.add({"page": reported, "page_count": 3, "next_page": next_page, "truncations": [], "warnings": []})
    response = body(read.answer(timed_out=True))
    assert [s["number"] for s in response["segments"]] == [1, 2, 3]
    assert response["pages_without_text"] == [2, 3]


def progress_payload(number: int, text: str) -> bytes:
    page = {"kind": "page", "number": number, "label": "", "format": "text", "source": "text_layer", "text": text}
    return json.dumps({"page": page, "page_count": 9, "next_page": number + 1, "truncations": [], "warnings": []}).encode()


def answer_to_pages(pool: WorkerPool, send) -> dict:
    parent, child = socket.socketpair()

    def write():
        with child:
            try:
                worker._recv(child, 0)
                send(child)
            # The parent stops reading as soon as it refuses a page.
            except OSError:
                pass

    t = threading.Thread(target=write)
    with parent:
        t.start()
        response = body(pool._exchange(worker._Child(None, parent), {}, WAIT_S, None))
    t.join(WAIT_S)
    return response


@pytest.mark.parametrize("payload", [b"{", b"{}", b"[" * 100_000], ids=["not-json", "missing-field", "deep-nesting"])
def test_a_malformed_page_keeps_the_pages_before_it(pools, payload):
    def send(child):
        worker._send(child, {"kind": "progress"}, progress_payload(1, "a"))
        worker._send(child, {"kind": "progress"}, payload)

    response = answer_to_pages(pools(), send)
    assert pages_of(response) == [(1, "text_layer", "a")]
    assert [w["code"] for w in response["warnings"]] == ["worker_stopped"]


def test_a_page_message_over_its_limit_is_refused(pools):
    def send(child):
        worker._send(child, {"kind": "progress"}, progress_payload(1, "a"))
        worker._send(child, {"kind": "progress"}, progress_payload(2, "b") + b" " * worker.MAX_PAGE_BYTES)

    assert pages_of(answer_to_pages(pools(), send)) == [(1, "text_layer", "a")]


# Outside ASCII each UTF-16 unit is sent as a six-byte escape, the most a character of a page can take.
@pytest.mark.parametrize("text", ["中" * MAX_SEGMENT_UNITS, "😀" * (MAX_SEGMENT_UNITS // 2), '"\\' * (MAX_SEGMENT_UNITS // 2)])
def test_the_longest_page_fits_the_limit_of_a_page_message(pools, monkeypatch, text):
    def send(child):
        monkeypatch.setattr(worker, "_CHILD_SOCKET", child)
        warnings = [("segment_truncated", f"page 1 text was cut to {MAX_SEGMENT_UNITS} UTF-16 code units")]
        worker.report_progress(Progress(Segment("page", 1, "", "text", "text_layer", text), 9, 2, [], warnings))

    assert pages_of(answer_to_pages(pools(), send)) == [(1, "text_layer", text)]


def test_the_time_limit_holds_for_a_child_that_sends_a_page_byte_by_byte(pools, monkeypatch):
    clock = types.SimpleNamespace(now=0.0)

    class Trickling:
        def __init__(self, data: bytes):
            self.data = data
            self.timeouts = []

        def settimeout(self, seconds):
            self.timeouts.append(seconds)

        def recv(self, n):
            clock.now += 1
            first, self.data = self.data[:1], self.data[1:]
            return first

    payload = progress_payload(2, "b")
    head = json.dumps({"kind": "progress"}).encode()
    sock = Trickling(worker._FRAME.pack(len(head), len(payload)) + head + payload)
    read = worker._PagesRead()
    read.add(json.loads(progress_payload(1, "a")))
    monkeypatch.setattr(worker, "time", types.SimpleNamespace(monotonic=lambda: clock.now))
    # Far enough to be inside the payload, past the frame and the header.
    limit = worker._FRAME.size + len(head) + 5
    response = body(pools()._receive(worker._Child(None, sock), limit, read))
    assert response["truncated"] == {"reason": "time", "at": {"kind": "page", "number": 2}}
    assert pages_of(response) == [(1, "text_layer", "a")]
    assert sock.timeouts == list(range(limit, 0, -1))


@pytest.mark.parametrize("ocr", ["off", "auto"])
def test_a_child_stopped_without_any_text_is_worker_killed(pools, pdfs, ocr):
    pool = pools(PDF_JOB)
    assert pool.run(pdf_order(pdfs.mixed("SSS"), ocr=ocr, text=[3, "exit"]), 60) == KILLED
    assert pool.run(pdf_order(pdfs.mixed("SSS"), ocr=ocr, text=[3, "sleep"]), 3) == KILLED
    assert pool.run(pdf_order(pdfs.text_pages(20), text=[1, "exit"]), 60) == KILLED


@pytest.mark.parametrize("how", ["exit", "memory"])
def test_a_child_that_dies_after_the_last_page_changes_nothing(pools, pdfs, how):
    pool = pools(PDF_JOB)
    for path, kwargs in (
        (pdfs.mixed("TSTSTST"), {"ocr": "auto"}),
        (pdfs.mixed("TSTSTST"), {}),
        (pdfs.text_pages(20), {"max_pages": 10}),
        (pdfs.long_then_short(), {}),
        (pdfs.text_pages(20), {"max_chars": 100}),
    ):
        order = pdf_order(path, **kwargs)
        assert body(pool.run({**order, "encode": how}, 60)) == body(pool.run(order, 60))


def test_a_child_that_runs_out_of_time_after_the_last_page_changes_nothing(pools, pdfs):
    pool = pools(PDF_JOB)
    order = pdf_order(pdfs.mixed("TSTSTST"), ocr="auto")
    assert body(pool.run({**order, "encode": "sleep"}, 3)) == body(pool.run(order, 60))


def test_pages_never_reach_the_answer_for_the_next_file(pools, pdfs):
    pool = pools(PDF_JOB)
    assert pages_of(body(pool.run(pdf_order(pdfs.text_pages(20), text=[4, "exit"]), 60))) == text_pages(1, 2, 3)
    assert pool.run(pdf_order(pdfs.mixed("SSS"), text=[2, "exit"]), 60) == KILLED
    response = body(pool.run(pdf_order(pdfs.mixed("TSTSTST"), text=[2, "exit"]), 60))
    assert pages_of(response) == text_pages(1)
    assert (response["page_count"], len(response["warnings"])) == (7, 1)


def test_a_client_that_left_is_noticed_while_pages_keep_coming(pools):
    pool = pools()
    parent, child = socket.socketpair()
    ours, theirs = socket.socketpair()
    theirs.close()
    page = {"kind": "page", "number": 1, "label": "", "format": "text", "source": "text_layer", "text": "a"}
    progress = {"page": page, "page_count": 2, "next_page": 2, "truncations": [], "warnings": []}
    worker._send(child, {"kind": "progress"}, json.dumps(progress).encode())
    worker._send(child, {"kind": "json"}, b"{}")
    with parent, child, ours:
        assert pool._exchange(worker._Child(None, parent), {}, 30, ours) == {"error": {"status": 499, "code": "client_gone"}}


def test_pages_already_read_are_not_answered_to_a_client_that_left(pools, pdfs, tmp_path):
    pool = pools(PDF_JOB)
    ours, theirs = socket.socketpair()
    result: list[dict] = []
    order = pdf_order(pdfs.text_pages(20), text=[4, "sleep"], marks=str(tmp_path))
    t = threading.Thread(target=lambda: result.append(pool.run(order, 600, watch=ours)))
    t.start()
    pid = started_pid(tmp_path)
    theirs.close()
    t.join(WAIT_S)
    ours.close()
    assert result == [{"error": {"status": 499, "code": "client_gone"}}]
    assert gone(pid)


def test_pages_already_read_are_not_answered_at_shutdown(pools, pdfs, tmp_path):
    pool = pools(PDF_JOB)
    result: list[dict] = []
    order = pdf_order(pdfs.text_pages(20), text=[4, "sleep"], marks=str(tmp_path))
    t = threading.Thread(target=lambda: result.append(pool.run(order, 600)))
    t.start()
    started_pid(tmp_path)
    pool.close()
    t.join(WAIT_S)
    assert result == [{"error": {"status": 503, "code": "busy"}}]


def test_the_pages_a_child_may_send_are_limited(pools, pdfs, monkeypatch):
    monkeypatch.setattr(worker, "MAX_RESULT_BYTES", 10_000)
    response = body(pools(PDF_JOB).run(pdf_order(pdfs.text_pages(20), repeat=3), 60))
    assert pages_of(response) == text_pages(1, 2, 3)
    assert [w["code"] for w in response["warnings"]] == ["worker_stopped"]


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

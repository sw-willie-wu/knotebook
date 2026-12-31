import errno
import logging
import os
import re
import socket
import threading
import time
from pathlib import Path

import pytest
from reportlab.pdfgen import canvas

from knotebook_extractor import server
from knotebook_extractor.contract import FORMATS, tool_info

from . import fixtures_office as fx
from .fixtures_pdf import pdf_files
from .helpers_http import (
    AUTH,
    DOCX,
    HTTP_JOB,
    MIB,
    PDF,
    PPTX,
    QUERY,
    SECRET,
    XLSX,
    Live,
    Resp,
    Running,
    exchange,
    extract_headers,
    gone,
    order,
    parse,
    read_all,
    request_head,
    start,
)
from .helpers_worker import LEAKY, WAIT_S


@pytest.fixture(scope="module")
def real():
    live = start()
    yield live
    live.srv.stop()


@pytest.fixture
def gated():
    made: list[Live] = []

    def make(**kwargs) -> Live:
        live = start(HTTP_JOB, **kwargs)
        made.append(live)
        return live

    yield make
    for live in made:
        live.srv.stop()


@pytest.fixture(scope="module")
def pdfs(tmp_path_factory):
    return pdf_files(tmp_path_factory)


@pytest.fixture(scope="module")
def office_dir(tmp_path_factory):
    return tmp_path_factory.mktemp("office")


@pytest.mark.parametrize("auth", [None, "Bearer wrong-secret-0123456789abcdef0123", f"bearer {SECRET}", f"Basic {SECRET}", SECRET, f"Bearer {SECRET}x"])
def test_unauthorized(gated, tmp_path, auth):
    live = gated()
    body = order(marks=str(tmp_path))
    for resp in (live.health(auth), live.extract(body, auth=auth)):
        assert resp.status == 401
        assert resp.json == {"schema_version": 1, "error": {"code": "unauthorized", "message": resp.json["error"]["message"]}}
        assert resp.headers["connection"] == "close"
    assert not (tmp_path / "started").exists()
    live.no_leftovers()


def test_secret_and_request_details_stay_out_of_the_log(gated, caplog):
    caplog.set_level(logging.INFO, logger="knotebook_extractor")
    live = gated()
    live.health()
    live.extract(order(), query=QUERY + "&marker=query-value-x")
    live.extract(order(), auth="Bearer guess-0123456789abcdef0123456789")
    text = caplog.text
    for absent in (SECRET, "guess-0123456789", "query-value-x", "text/plain", "127.0.0.1"):
        assert absent not in text
    lines = [r.getMessage().split() for r in caplog.records if r.name == "knotebook_extractor"]
    assert [(line[1], line[2]) for line in lines] == [("health", "200"), ("extract", "200"), ("other", "401")]


def test_missing_content_length(gated):
    live = gated()
    head = request_head("POST", f"/v1/extract?{QUERY}", {"Authorization": AUTH, "X-Knotebook-Mime": "text/plain"})
    resp = exchange(live.port, head)
    assert (resp.status, resp.json["error"]["code"]) == (400, "invalid_request")
    assert "tool" not in resp.json


def test_chunked_body(gated):
    live = gated()
    headers = {"Authorization": AUTH, "X-Knotebook-Mime": "text/plain", "Transfer-Encoding": "chunked"}
    resp = exchange(live.port, request_head("POST", f"/v1/extract?{QUERY}", headers), b"5\r\nhello\r\n0\r\n\r\n")
    assert (resp.status, resp.json["error"]["code"]) == (400, "invalid_request")
    live.no_leftovers()


@pytest.mark.parametrize("value", ["abc", "-1", "1, 2", "1e3", "0x10", ""])
def test_invalid_content_length(gated, value):
    live = gated()
    headers = {"Authorization": AUTH, "X-Knotebook-Mime": "text/plain", "Content-Length": value}
    resp = exchange(live.port, request_head("POST", f"/v1/extract?{QUERY}", headers))
    assert (resp.status, resp.json["error"]["code"]) == (400, "invalid_request")


def test_too_large_is_answered_before_the_body_is_read(gated):
    live = gated(max_body=MIB)
    headers = extract_headers(b"") | {"Content-Length": str(MIB + 1)}
    started = time.monotonic()
    with socket.create_connection(("127.0.0.1", live.port), timeout=30) as s:
        s.sendall(request_head("POST", f"/v1/extract?{QUERY}", headers) + b"0123456789")
        resp = parse(read_all(s))
    assert time.monotonic() - started < 1
    assert resp.status == 413
    assert resp.json["error"]["code"] == "too_large"
    assert resp.json["tool"] == tool_info()
    live.no_leftovers()


def test_body_is_cut_at_content_length(gated):
    live = gated()
    body = order()
    head = request_head("POST", f"/v1/extract?{QUERY}", extract_headers(body))
    with socket.create_connection(("127.0.0.1", live.port), timeout=60) as s:
        s.sendall(head + body + b"x" * 4096)
        resp = parse(read_all(s))
    assert resp.status == 200
    assert resp.json["size"] == len(body)
    live.no_leftovers()


def test_full_body_gets_the_status_not_a_reset(gated, tmp_path):
    big = os.urandom(10 * MIB)
    live = gated()
    cases = {
        401: request_head("POST", f"/v1/extract?{QUERY}", extract_headers(big, auth="Bearer not-the-secret-0123456789abcdef")),
        400: request_head("POST", "/v1/extract?ocr=off&max_pages=0&max_chars=1&timeout_ms=1", extract_headers(big)),
    }
    for status, head in cases.items():
        resp = exchange(live.port, head, big)
        assert resp.status == status
        assert resp.json["error"]["code"]
    running = Running(live, tmp_path)
    resp = exchange(live.port, request_head("POST", f"/v1/extract?{QUERY}", extract_headers(big)), big)
    assert (resp.status, resp.headers["retry-after"]) == (503, str(server.RETRY_AFTER_S))
    assert running.finish().status == 200
    small = gated(max_body=MIB)
    two = os.urandom(2 * MIB)
    resp = exchange(small.port, request_head("POST", f"/v1/extract?{QUERY}", extract_headers(two)), two)
    assert (resp.status, resp.json["error"]["code"]) == (413, "too_large")
    live.no_leftovers()
    small.no_leftovers()


def test_every_response_closes_the_connection(gated, tmp_path):
    live = gated(max_body=MIB)
    responses = [live.extract(order()), live.health(None), live.health()]
    big = request_head("POST", f"/v1/extract?{QUERY}", extract_headers(b"") | {"Content-Length": str(2 * MIB)})
    responses.append(exchange(live.port, big, b"x"))
    running = Running(live, tmp_path)
    responses.append(live.extract(order()))
    responses.append(running.finish())
    assert [r.status for r in responses] == [200, 401, 200, 413, 503, 200]
    assert all(r.headers["connection"] == "close" for r in responses)


def test_upload_cut_short_leaves_no_file(gated):
    live = gated()
    head = request_head("POST", f"/v1/extract?{QUERY}", extract_headers(b"") | {"Content-Length": str(MIB)})
    s = socket.create_connection(("127.0.0.1", live.port), timeout=60)
    s.sendall(head + b"x" * 1000)
    deadline = time.monotonic() + WAIT_S
    while not os.listdir(live.srv.folder.job_dir):
        assert time.monotonic() < deadline
        time.sleep(0.01)
    s.close()
    live.no_leftovers()
    assert live.extract(order()).status == 200


@pytest.mark.parametrize(
    "query",
    [
        "ocr=off&max_pages=0&max_chars=1&timeout_ms=1",
        "ocr=off&max_pages=-1&max_chars=1&timeout_ms=1",
        "ocr=off&max_pages=1.5&max_chars=1&timeout_ms=1",
        "ocr=off&max_pages=&max_chars=1&timeout_ms=1",
        "ocr=off&max_pages=01&max_chars=1&timeout_ms=1",
        "ocr=off&max_chars=1&timeout_ms=1",
        "ocr=off&max_pages=1&timeout_ms=1",
        "ocr=off&max_pages=1&max_chars=1",
        "ocr=yes&max_pages=1&max_chars=1&timeout_ms=1",
        "ocr=off&max_pages=1&max_pages=2&max_chars=1&timeout_ms=1",
        "ocr=off&max_pages=1&max_chars=1&timeout_ms=1&from_page=0",
        "ocr=off&max_pages=1&max_chars=1&timeout_ms=1&from_page=",
        "ocr=off&max_pages=1&max_chars=1&timeout_ms=1&from_page=2&from_page=3",
    ],
)
def test_bad_query_is_400(gated, tmp_path, query):
    live = gated()
    resp = live.extract(order(marks=str(tmp_path)), query=query)
    assert (resp.status, resp.json["error"]["code"]) == (400, "invalid_request")
    assert "tool" not in resp.json
    assert not (tmp_path / "started").exists()


def test_ocr_defaults_to_off_and_unknown_parameters_are_ignored(gated):
    resp = gated().extract(order(), query="max_pages=3&max_chars=4&timeout_ms=5000&later=1")
    assert resp.json["job"] == {"kind": "extract", "mime": "text/plain", "ocr": "off", "max_pages": 3, "max_chars": 4, "timeout_ms": 5000}


def test_from_page_reaches_the_job(gated):
    resp = gated().extract(order(), query=f"{QUERY}&from_page=7")
    assert resp.json["job"]["from_page"] == 7


def test_from_page_returns_the_pages_from_there_on(real, pdfs):
    body = Path(pdfs.text_pages(3)).read_bytes()
    resp = real.extract(body, PDF, f"{QUERY}&from_page=2")
    assert (resp.status, resp.json["page_count"]) == (200, 3)
    assert [s["number"] for s in resp.json["segments"]] == [2, 3]
    assert real.extract(body, PDF, f"{QUERY}&from_page=1").json == real.extract(body, PDF).json


def test_from_page_is_ignored_for_files_other_than_pdfs(real, office_dir):
    body = fx.docx_sections(office_dir, 3, 5).read_bytes()
    assert real.extract(body, DOCX, f"{QUERY}&from_page=2").json == real.extract(body, DOCX).json


def test_huge_params_are_200(real, office_dir):
    path = fx.docx_sections(office_dir, 3, 5)
    query = f"ocr=off&max_pages={10**30}&max_chars={10**30}&timeout_ms={10**12}"
    resp = real.extract(path.read_bytes(), DOCX, query)
    assert resp.status == 200
    assert resp.json["status"] == "done"
    assert [s["label"] for s in resp.json["segments"]] == ["S1", "S2", "S3"]


@pytest.mark.parametrize("mime", ["image/png", "application/msword", "text/html", "application/octet-stream"])
def test_unsupported_mime_is_415(gated, tmp_path, mime):
    live = gated()
    resp = live.extract(order(marks=str(tmp_path)), mime)
    assert (resp.status, resp.json["error"]["code"]) == (415, "unsupported_type")
    assert resp.json["tool"] == tool_info()
    assert not (tmp_path / "started").exists()


def test_mime_parameters_and_case_are_ignored(gated):
    assert gated().extract(order(), "Text/Plain; charset=utf-8").json["job"]["mime"] == "text/plain"


def test_missing_mime_is_400(gated):
    live = gated()
    body = order()
    headers = extract_headers(body)
    del headers["X-Knotebook-Mime"]
    resp = exchange(live.port, request_head("POST", f"/v1/extract?{QUERY}", headers), body)
    assert (resp.status, resp.json["error"]["code"]) == (400, "invalid_request")


@pytest.mark.parametrize(("method", "path"), [("GET", "/v1/extract"), ("POST", "/v1/health"), ("POST", "/v2/extract"), ("PUT", "/v1/extract")])
def test_unknown_route_is_400_after_authentication(gated, method, path):
    live = gated()
    resp = exchange(live.port, request_head(method, path, {"Authorization": AUTH}))
    assert (resp.status, resp.json["error"]["code"]) == (400, "invalid_request")
    resp = exchange(live.port, request_head(method, path, {}))
    assert resp.status == 401


@pytest.mark.parametrize("kind", ["docx", "pptx", "xlsx", "text"])
def test_each_format_is_routed_to_its_parser(real, office_dir, kind):
    if kind == "docx":
        body, mime, seg = fx.docx_sections(office_dir, 2, 3).read_bytes(), DOCX, "section"
    elif kind == "pptx":
        body, mime, seg = fx.pptx_custom(office_dir, "two.pptx", ["one", "two"]).read_bytes(), PPTX, "slide"
    elif kind == "xlsx":
        body, mime, seg = fx.xlsx_rows(office_dir, "rows.xlsx", {"A": [["台北", 1]]}).read_bytes(), XLSX, "sheet"
    else:
        body, mime, seg = "第一行\n第二行\n".encode(), "text/plain; charset=utf-8", "section"
    resp = real.extract(body, mime)
    assert resp.status == 200, resp.body
    assert {s["kind"] for s in resp.json["segments"]} == {seg}


@pytest.fixture(scope="module")
def dense_2000(tmp_path_factory):
    # Sparse pages are read at about 0.04 ms each, so 2,000 of them finish inside any limit; these take about 1 ms.
    path = tmp_path_factory.mktemp("dense") / "dense-2000.pdf"
    c = canvas.Canvas(str(path), pagesize=(595, 842), pageCompression=1)
    line = "dense text layer line " * 4
    for page in range(2000):
        c.setFont("Helvetica", 6)
        for row in range(60):
            c.drawString(10, 830 - 13 * row, f"{page:04d} {line}")
        c.showPage()
    c.save()
    return path.read_bytes()


def test_short_timeout_text_only_pdf_is_partial_time(real, dense_2000):
    resp = real.extract(dense_2000, PDF, "ocr=off&max_pages=5000&max_chars=100000000&timeout_ms=500")
    assert resp.status == 200, resp.body
    assert resp.json["status"] == "partial"
    assert resp.json["truncated"]["reason"] == "time"
    assert 0 < len(resp.json["segments"]) < 2000


def test_json_not_ascii_escaped(real, pdfs):
    resp = real.extract(Path(pdfs.cjk_86()).read_bytes(), PDF)
    assert resp.status == 200
    assert "部署".encode() in resp.body
    assert b"\\u" not in resp.body


def test_unreadable_file_is_422_with_tool(real, pdfs):
    resp = real.extract(Path(pdfs.garbage()).read_bytes(), PDF)
    assert (resp.status, resp.json["error"]["code"]) == (422, "unreadable")
    assert resp.json["tool"] == tool_info()
    real.no_leftovers()


def test_deadline_counts_from_the_job_not_from_the_standby_child(real, pdfs):
    body = Path(pdfs.text_pages(20)).read_bytes()
    # The standby child has been idle for longer than the whole time limit.
    real.srv.pool.wait_ready()
    time.sleep(1.5)
    resp = real.extract(body, PDF, "ocr=off&max_pages=100&max_chars=100000&timeout_ms=1000")
    assert (resp.status, resp.json["status"], len(resp.json["segments"])) == (200, "done", 20)


def test_render(real, pdfs):
    body = Path(pdfs.text_pages(5)).read_bytes()
    resp = real.render(body, "pages=1,3-4")
    assert resp.status == 200
    assert [p["number"] for p in resp.json["pages"]] == [1, 3, 4]
    assert all(max(p["width"], p["height"]) == 1600 for p in resp.json["pages"])
    assert [p["number"] for p in real.render(body, "pages=2&long_edge=512").json["pages"]] == [2]
    for query in ("pages=1-11", "pages=9", "pages=0", "pages=", "long_edge=1600", "pages=3-1", "pages=1&long_edge=100", "pages=1,2,3,4,5,6,7,8,9,10,11"):
        resp = real.render(body, query)
        assert (resp.status, resp.json["error"]["code"]) == (400, "invalid_request"), query
    resp = real.render(Path(pdfs.garbage()).read_bytes(), "pages=1")
    assert (resp.status, resp.json["error"]["code"]) == (422, "unreadable")
    real.no_leftovers()


def test_render_ten_pages_with_overlap_is_allowed(real, pdfs):
    resp = real.render(Path(pdfs.text_pages(12)).read_bytes(), "pages=1-10,3,5-6&long_edge=512")
    assert [p["number"] for p in resp.json["pages"]] == list(range(1, 11))


def test_health_shape(real):
    resp = real.health()
    assert resp.status == 200
    body = resp.json
    flavor = os.environ.get("EXTRACTOR_FLAVOR") or "standard"
    assert body["schema_version"] == 1
    assert body["spec_versions"] == [1]
    assert body["tool"] == tool_info() and body["tool"]["flavor"] == flavor
    assert set(body["engines"]) == {"pdf", "office", "xlsx", "ocr"}
    assert body["engines"]["pdf"].startswith("pypdfium2 ")
    assert body["capabilities"] == {"formats": list(FORMATS), "ocr": flavor == "ocr", "render": True, "resume": True}
    if flavor == "ocr":
        assert body["engines"]["ocr"].startswith("rapidocr ")
    else:
        assert body["engines"]["ocr"] is None
    assert body["limits"] == {"max_body_bytes": 16 * MIB, "max_render_pages": 10}


def test_unexpected_error_is_500_without_its_text(gated, caplog):
    caplog.set_level(logging.INFO, logger="knotebook_extractor")
    live = gated()
    resp = live.extract(order(**{"raise": "assert"}))
    assert resp.status == 500
    assert resp.json == {"schema_version": 1, "error": {"code": "internal", "message": server.MESSAGES["internal"]}}
    assert live.extract(order()).status == 200
    for leak in ("secret-plan", "document.xml", "機密"):
        assert leak not in resp.body.decode() and leak not in caplog.text
    assert LEAKY not in caplog.text


def test_extract_error_message_is_not_passed_on(gated):
    resp = gated().extract(order(**{"raise": "extract_error"}))
    assert resp.status == 422
    assert resp.json["error"] == {"code": "unreadable", "message": server.MESSAGES["unreadable"]}


def test_memory_error_is_worker_killed(gated):
    resp = gated().extract(order(**{"raise": "memory"}))
    assert (resp.status, resp.json["error"]["code"]) == (422, "worker_killed")
    assert resp.json["tool"] == tool_info()


def test_hard_deadline_kills_a_job_that_ignores_signals(gated, tmp_path):
    live = gated()
    marks = tmp_path / "m"
    marks.mkdir()
    started = time.monotonic()
    resp = live.extract(order(spin=True, marks=str(marks)), query="ocr=off&max_pages=1&max_chars=1&timeout_ms=1000")
    assert time.monotonic() - started < 6
    assert (resp.status, resp.json["error"]["code"]) == (422, "worker_killed")
    assert resp.json["tool"] == tool_info()
    assert gone(int((marks / "started").read_text()))
    live.no_leftovers()
    assert live.extract(order()).status == 200


def test_slow_upload_does_not_count_against_the_time_limit(gated):
    live = gated()
    body = order(sleep=1.0)
    query = "ocr=off&max_pages=1&max_chars=1&timeout_ms=2000"
    with socket.create_connection(("127.0.0.1", live.port), timeout=60) as s:
        s.sendall(request_head("POST", f"/v1/extract?{query}", extract_headers(body)))
        # The upload itself takes longer than the whole time limit.
        for i in range(len(body)):
            s.sendall(body[i : i + 1])
            time.sleep(2.5 / len(body))
        resp = parse(read_all(s))
    assert resp.status == 200, resp.body


def test_busy_while_extracting_and_health_still_answers(gated, tmp_path):
    live = gated()
    running = Running(live, tmp_path)
    started = time.monotonic()
    busy = live.extract(order())
    assert time.monotonic() - started < 0.5
    assert (busy.status, busy.json["error"]["code"], busy.headers["retry-after"]) == (503, "busy", str(server.RETRY_AFTER_S))
    assert "tool" not in busy.json
    assert live.render(b"%PDF", "pages=1").status == 503
    started = time.monotonic()
    assert live.health().status == 200
    assert time.monotonic() - started < 1
    assert running.finish().status == 200
    live.no_leftovers()
    assert live.extract(order()).status == 200


@pytest.fixture
def slow_after_answer(monkeypatch):
    """Holds every handler back between sending its answer and returning, as a throttled CPU can."""
    write = server._Handler._write

    def write_then_pause(self, *args, **kw):
        write(self, *args, **kw)
        time.sleep(0.3)

    monkeypatch.setattr(server._Handler, "_write", write_then_pause)


@pytest.mark.parametrize("plan", [{}, {"raise": "extract_error"}], ids=["extracted", "failed"])
def test_a_client_with_its_answer_can_send_the_next_file_at_once(gated, slow_after_answer, plan):
    live = gated()
    body = order(**plan)
    with socket.create_connection(("127.0.0.1", live.port), timeout=60) as s:
        s.sendall(request_head("POST", f"/v1/extract?{QUERY}", extract_headers(body)) + body)
        with s.makefile("rb") as f:
            head = b"".join(iter(f.readline, b"\r\n"))
            f.read(int(re.search(rb"(?i)content-length: ([0-9]+)", head)[1]))
        assert live.extract(order()).status == 200


def test_client_leaving_during_a_job_frees_the_slot(gated, tmp_path):
    live = gated()
    running = Running(live, tmp_path)
    running.sock.close()
    live.no_leftovers()
    assert gone(running.pid)
    assert live.extract(order()).status == 200


def test_stop_answers_the_running_job_503_and_cleans_up(tmp_path):
    live = start(HTTP_JOB)
    running = Running(live, tmp_path)
    started = time.monotonic()
    live.srv.stop()
    assert time.monotonic() - started < server.SHUTDOWN_GRACE_S
    resp = parse(read_all(running.sock))
    running.sock.close()
    assert (resp.status, resp.json["error"]["code"]) == (503, "busy")
    assert gone(running.pid)
    assert os.listdir(live.work_dir) == [".lock"]


def test_stop_waits_until_the_answer_is_out(tmp_path, monkeypatch):
    live = start(HTTP_JOB)
    running = Running(live, tmp_path)
    write = server._Handler._write
    written = threading.Event()

    def pause_then_write(self, *args, **kw):
        time.sleep(0.5)
        write(self, *args, **kw)
        written.set()

    monkeypatch.setattr(server._Handler, "_write", pause_then_write)
    live.srv.stop()
    assert written.is_set()
    running.sock.close()


def test_a_request_accepted_just_before_the_shutdown_stores_nothing():
    live = start(HTTP_JOB)
    live.srv.stop()
    ours, theirs = socket.socketpair()
    body = order()
    with ours, theirs:
        ours.sendall(request_head("POST", f"/v1/extract?{QUERY}", extract_headers(body)) + body)
        server._Handler(theirs, ("", 0), live.srv)
        theirs.close()
        resp = parse(read_all(ours))
    # Not the answer for a disk without room: it must be refused before it tries to store anything.
    assert (resp.status, resp.json["error"]["message"]) == (503, server.MESSAGES["busy"])
    assert os.listdir(live.work_dir) == [".lock"]


class Disk:
    def __init__(self, total: int, free: int):
        self.total = total
        self.free = free


@pytest.fixture
def disk(monkeypatch):
    fake = Disk(256 * MIB, 256 * MIB)
    monkeypatch.setattr(server, "disk_space", lambda _path: (fake.total, fake.free))
    return fake


GIB = 1024 * MIB


@pytest.mark.parametrize(
    ("total", "max_body", "reserve", "largest"),
    [
        (256 * MIB, 4 * GIB, 8 * MIB, 248 * MIB),
        (4 * GIB, 4 * GIB, 128 * MIB, 4 * GIB - 128 * MIB),
        (1024 * GIB, 4 * GIB, GIB, 4 * GIB),
        (1024 * GIB, 16 * MIB, GIB, 16 * MIB),
    ],
)
def test_reserve_and_largest_file_come_from_the_size_of_the_disk(disk, tmp_path, total, max_body, reserve, largest):
    # Nearly full on purpose: what is free at the start must not set the limit for as long as the extractor runs.
    disk.total, disk.free = total, 1
    folder = server.WorkFolder(str(tmp_path), max_body)
    assert (folder.reserve, folder.max_body) == (reserve, largest)
    folder.close()


def test_health_reports_the_largest_file_the_folder_allows(gated, disk):
    assert gated(max_body=4 * GIB).health().json["limits"]["max_body_bytes"] == 248 * MIB


def test_a_file_system_that_reports_no_size_sets_no_limit(monkeypatch, tmp_path):
    empty = os.statvfs_result((4096, 4096, 0, 0, 0, 0, 0, 0, 0, 255))
    monkeypatch.setattr(os, "statvfs", lambda _path: empty)
    assert min(server.disk_space(str(tmp_path))) > 4 * GIB
    folder = server.WorkFolder(str(tmp_path))
    assert folder.max_body == 4 * GIB
    folder.close()


def test_a_largest_file_under_1_mib_is_refused_at_the_start(disk, tmp_path):
    folder = server.WorkFolder(str(tmp_path), MIB)
    folder.close()
    with pytest.raises(server.WorkFolderError, match=f"the largest file would be {MIB - 1} bytes"):
        server.WorkFolder(str(tmp_path), MIB - 1)
    disk.total = MIB
    with pytest.raises(server.WorkFolderError, match="is too small"):
        server.WorkFolder(str(tmp_path))
    assert os.listdir(tmp_path) == [".lock"]


def test_free_space_under_the_reserve_is_503_until_there_is_room(gated, disk, caplog):
    caplog.set_level(logging.INFO, logger="knotebook_extractor")
    live = gated()
    disk.free = 8 * MIB - 1
    resp = live.extract(order())
    assert (resp.status, resp.json["error"]["code"]) == (503, "busy")
    assert resp.json["error"]["message"] == server.MESSAGES["no_room"]
    assert resp.headers["retry-after"] == str(server.RETRY_AFTER_S)
    assert live.render(b"%PDF", "pages=1").status == 503
    lines = [r.getMessage() for r in caplog.records if r.levelno == logging.WARNING]
    assert lines == [f"no room for files: {8 * MIB - 1} bytes free in {live.work_dir}, {8 * MIB} are kept free"] * 2
    live.no_leftovers()
    disk.free = 9 * MIB
    assert live.extract(order()).status == 200


def test_a_file_that_does_not_fit_above_the_reserve_is_413_and_smaller_ones_go_on(gated, disk, caplog):
    caplog.set_level(logging.INFO, logger="knotebook_extractor")
    live = gated()
    disk.free = 9 * MIB
    resp = live.extract(b"x" * (MIB + 1))
    assert (resp.status, resp.json["error"]["code"]) == (413, "too_large")
    assert resp.json["error"]["message"] == server.MESSAGES["never_fits"]
    assert resp.json["tool"] == tool_info()
    lines = [r.getMessage() for r in caplog.records if r.levelno == logging.WARNING]
    assert lines == [f"no room for a file of {MIB + 1} bytes: {9 * MIB} bytes free in {live.work_dir}, {8 * MIB} are kept free"]
    live.no_leftovers()
    assert live.extract(b"x" * MIB).status == 200


# Sends and reads at the same time, as the knotebook server does, so an answer that comes early is seen.
def upload_and_read(port: int, size: int, read_after_s: float = 0) -> tuple[Resp, int]:
    sent = 0
    with socket.create_connection(("127.0.0.1", port), timeout=60) as s:

        def upload() -> None:
            nonlocal sent
            chunk = b"x" * (256 * 1024)
            try:
                s.sendall(request_head("POST", f"/v1/extract?{QUERY}", extract_headers(b"") | {"Content-Length": str(size)}))
                while sent < size:
                    sent += s.send(chunk[: size - sent])
            except OSError:
                pass

        sender = threading.Thread(target=upload)
        sender.start()
        time.sleep(read_after_s)
        resp = parse(read_all(s))
        s.shutdown(socket.SHUT_RDWR)
        sender.join(WAIT_S)
    return resp, sent


# Every write to this file fails as on a full disk, while its name in the folder is a real one.
def full_disk(monkeypatch) -> None:
    real = server.tempfile.mkstemp

    def mkstemp(**kwargs):
        fd, path = real(**kwargs)
        os.close(fd)
        return os.open("/dev/full", os.O_WRONLY), path

    monkeypatch.setattr(server.tempfile, "mkstemp", mkstemp)


@pytest.mark.parametrize("size", [100, MIB, 24 * MIB])
def test_a_disk_that_fills_while_writing_is_503(gated, monkeypatch, caplog, size):
    caplog.set_level(logging.INFO, logger="knotebook_extractor")
    live = gated(max_body=64 * MIB)
    with monkeypatch.context() as m:
        full_disk(m)
        resp, _ = upload_and_read(live.port, size)
    assert (resp.status, resp.json["error"]["code"]) == (503, "busy")
    assert resp.json["error"]["message"] == server.MESSAGES["no_room"]
    lines = [r.getMessage() for r in caplog.records if r.levelno == logging.WARNING]
    assert lines == [f"cannot store the file in {live.work_dir} (No space left on device)"]
    live.no_leftovers()
    assert live.extract(order()).status == 200


def test_a_disk_without_room_for_one_more_file_is_503(gated, monkeypatch):
    live = gated()

    def mkstemp(**_kwargs):
        raise OSError(errno.ENOSPC, os.strerror(errno.ENOSPC))

    with monkeypatch.context() as m:
        m.setattr(server.tempfile, "mkstemp", mkstemp)
        assert live.extract(order()).status == 503
    assert live.extract(order()).status == 200


@pytest.mark.parametrize("code", [errno.EDQUOT, errno.EFBIG])
def test_a_file_over_a_quota_or_the_largest_file_size_is_413(gated, monkeypatch, code):
    live = gated()

    def mkstemp(**_kwargs):
        raise OSError(code, os.strerror(code))

    with monkeypatch.context() as m:
        m.setattr(server.tempfile, "mkstemp", mkstemp)
        resp = live.extract(order())
    assert (resp.status, resp.json["error"]) == (413, {"code": "too_large", "message": server.MESSAGES["never_fits"]})
    assert resp.json["tool"] == tool_info()
    assert live.extract(order()).status == 200


def test_after_a_failed_write_the_file_is_gone_before_the_rest_of_the_body_arrives(gated, monkeypatch):
    live = gated()
    head = request_head("POST", f"/v1/extract?{QUERY}", extract_headers(b"") | {"Content-Length": str(2 * MIB)})
    with socket.create_connection(("127.0.0.1", live.port), timeout=60) as s, monkeypatch.context() as m:
        stored = threading.Event()
        real_store = server._Handler._store

        def store(self, fd, length):
            stored.set()
            real_store(self, fd, length)

        m.setattr(server._Handler, "_store", store)
        full_disk(m)
        s.sendall(head + b"x" * MIB)
        assert stored.wait(WAIT_S)
        live.no_leftovers()
        m.undo()
        assert live.extract(order()).status == 200
        s.sendall(b"x" * MIB)
        assert parse(read_all(s)).status == 503


def test_health_answers_while_a_large_body_is_written(gated):
    live = gated(max_body=64 * MIB)
    half = b"x" * (24 * MIB)
    with socket.create_connection(("127.0.0.1", live.port), timeout=60) as s:
        s.sendall(request_head("POST", f"/v1/extract?{QUERY}", extract_headers(half + half)) + half)
        started = time.monotonic()
        assert live.health().status == 200
        assert time.monotonic() - started < 1
        assert [f.stat().st_size > 0 for f in Path(live.srv.folder.job_dir).iterdir()] == [True]
        s.sendall(half)
        assert parse(read_all(s)).json["size"] == 48 * MIB
    live.no_leftovers()


def test_a_request_during_a_copy_that_fills_the_disk_is_busy_not_too_large(gated, disk, tmp_path):
    live = gated()
    running = Running(live, tmp_path)
    for free in (0, 9 * MIB):
        disk.free = free
        resp = live.extract(b"x" * (2 * MIB))
        assert (resp.status, resp.json["error"]) == (503, {"code": "busy", "message": server.MESSAGES["busy"]})
    disk.free = disk.total
    assert running.finish().status == 200


def test_a_busy_answer_to_a_large_body_reads_at_most_16_mib(gated, tmp_path):
    live = gated(max_body=4 * GIB)
    running = Running(live, tmp_path)
    started = time.monotonic()
    # Read late enough that a server that closed the connection after its 16 MiB would have reset it, answer included.
    resp, sent = upload_and_read(live.port, 128 * MIB, read_after_s=1)
    assert resp.status == 503
    assert time.monotonic() - started < 4
    # What was sent but not read sits in the two socket buffers, a few MiB each.
    assert 16 * MIB <= sent < 64 * MIB
    assert running.finish().status == 200


def test_old_job_folders_are_deleted_at_the_start_and_nothing_else(tmp_path, caplog):
    caplog.set_level(logging.INFO, logger="knotebook_extractor")
    old = [tmp_path / "knotebook-extractor-old1", tmp_path / "knotebook-extractor-old2"]
    for d in old:
        d.mkdir()
        (d / "tmpcopy").write_text("a copy")
    outside = tmp_path / "elsewhere"
    outside.mkdir()
    (outside / "keep.txt").write_text("keep")
    (tmp_path / "knotebook-extractor-notes.txt").write_text("keep")
    (tmp_path / "knotebook-extractor-link").symlink_to(outside)
    (tmp_path / "other.pdf").write_text("keep")
    folder = server.WorkFolder(str(tmp_path))
    kept = {".lock", "elsewhere", "knotebook-extractor-notes.txt", "knotebook-extractor-link", "other.pdf"}
    assert set(os.listdir(tmp_path)) == kept | {os.path.basename(folder.job_dir)}
    assert os.listdir(folder.job_dir) == [] and os.listdir(outside) == ["keep.txt"]
    assert sorted(r.getMessage() for r in caplog.records) == [f"deleted {d}, left by an extractor that was killed" for d in old]
    folder.close()
    assert set(os.listdir(tmp_path)) == kept


def test_old_copies_are_deleted_before_the_start_needs_any_space(tmp_path, monkeypatch):
    old = tmp_path / "knotebook-extractor-old"
    old.mkdir()
    (old / "tmpcopy").write_text("a copy")

    def full(**_kwargs):
        raise OSError(errno.ENOSPC, os.strerror(errno.ENOSPC))

    monkeypatch.setattr(server.tempfile, "mkdtemp", full)
    with pytest.raises(server.WorkFolderError, match="No space left on device"):
        server.WorkFolder(str(tmp_path))
    assert os.listdir(tmp_path) == [".lock"]


def test_a_folder_in_use_is_refused_and_left_alone(tmp_path):
    first = server.WorkFolder(str(tmp_path))
    copy = Path(first.job_dir, "tmpcopy")
    copy.write_text("being read")
    with pytest.raises(server.WorkFolderError) as e:
        server.WorkFolder(str(tmp_path))
    assert str(e.value) == f"another extractor is using {tmp_path}"
    assert copy.read_text() == "being read"
    first.close()
    server.WorkFolder(str(tmp_path)).close()


def test_a_missing_or_unwritable_folder_is_refused(tmp_path):
    file = tmp_path / "file"
    file.write_text("")
    closed = tmp_path / "closed"
    closed.mkdir(mode=0o500)
    for path in (tmp_path / "missing", file, closed):
        with pytest.raises(server.WorkFolderError) as e:
            server.WorkFolder(str(path))
        assert str(e.value) == f"EXTRACTOR_WORK_DIR ({path}) is not writable by user {os.geteuid()}"


GOOD_ENV = {"EXTRACTOR_SECRET": SECRET}


@pytest.mark.parametrize(
    "env",
    [
        {},
        {"EXTRACTOR_SECRET": "x" * 31},
        {"EXTRACTOR_SECRET": "x" * 32 + " y"},
        {"EXTRACTOR_SECRET": "x" * 32 + "部"},
        {"EXTRACTOR_SECRET": "x" * 32 + "\t"},
        GOOD_ENV | {"EXTRACTOR_FLAVOR": "gpu"},
        GOOD_ENV | {"EXTRACTOR_FLAVOR": "OCR"},
        GOOD_ENV | {"EXTRACTOR_TASK_MEMORY_MB": "0"},
        GOOD_ENV | {"EXTRACTOR_TASK_MEMORY_MB": "1.5"},
        GOOD_ENV | {"EXTRACTOR_MAX_BODY_BYTES": "-1"},
    ],
)
def test_bad_settings_are_refused(env):
    with pytest.raises(server.ConfigError) as e:
        server.load_settings(env)
    assert "x" * 31 not in str(e.value)


def test_settings_defaults_and_visible_ascii_secret():
    secret = "".join(chr(c) for c in range(0x21, 0x7F))
    settings = server.load_settings({"EXTRACTOR_SECRET": secret, "EXTRACTOR_FLAVOR": "ocr"})
    assert settings == server.Settings(secret=secret, max_body=4 * GIB, memory_mb=1536, work_dir=server.tempfile.gettempdir())
    env = {
        "EXTRACTOR_SECRET": "x" * 32,
        "EXTRACTOR_TASK_MEMORY_MB": "2048",
        "EXTRACTOR_MAX_BODY_BYTES": "1048576",
        "EXTRACTOR_WORK_DIR": "/work",
    }
    assert server.load_settings(env) == server.Settings(secret="x" * 32, max_body=MIB, memory_mb=2048, work_dir="/work")
    # docker-compose.yml passes on what .env leaves out as an empty value.
    assert server.load_settings(dict.fromkeys(env, "") | {"EXTRACTOR_SECRET": secret, "EXTRACTOR_FLAVOR": "ocr"}) == settings


def test_a_full_tmp_is_still_the_default_folder(monkeypatch):
    def gettempdir():
        raise FileNotFoundError(errno.ENOENT, "No usable temporary directory found")

    monkeypatch.setattr(server.tempfile, "gettempdir", gettempdir)
    assert server.load_settings(GOOD_ENV).work_dir == "/tmp"

import logging
import os
import socket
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
    while not os.listdir(live.srv.tmp_dir):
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
    assert body["capabilities"] == {"formats": list(FORMATS), "ocr": flavor == "ocr", "render": True}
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


def test_client_leaving_during_a_job_frees_the_slot(gated, tmp_path):
    live = gated()
    running = Running(live, tmp_path)
    running.sock.close()
    live.no_leftovers()
    assert gone(running.pid)
    assert live.extract(order()).status == 200


def test_stop_answers_the_running_job_503_and_cleans_up(gated, tmp_path):
    live = gated()
    running = Running(live, tmp_path)
    started = time.monotonic()
    live.srv.stop()
    assert time.monotonic() - started < server.SHUTDOWN_GRACE_S
    resp = parse(read_all(running.sock))
    running.sock.close()
    assert (resp.status, resp.json["error"]["code"]) == (503, "busy")
    assert gone(running.pid)
    assert not os.path.exists(live.srv.tmp_dir)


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
    assert settings == server.Settings(secret=secret, max_body=16 * MIB, memory_mb=1536)
    assert server.load_settings({"EXTRACTOR_SECRET": "x" * 32, "EXTRACTOR_TASK_MEMORY_MB": "2048", "EXTRACTOR_MAX_BODY_BYTES": "1024"}) == server.Settings(
        secret="x" * 32, max_body=1024, memory_mb=2048
    )

"""HTTP v1 server tests for knotebook-exporter (auth, health, DOCX export, limits, errors)."""

from __future__ import annotations

import http.client
import io
import json
import os
import threading
import time
import urllib.error
import urllib.request
import zipfile
from pathlib import Path

import pytest
from docx import Document

from knotebook_exporter import server
from knotebook_exporter.server import ExporterConfig, ExporterHandler, ExporterServer
from knotebook_exporter.worker import JobOutcome

SECRET = "a" * 32


def _make_bundle(ir: dict[str, object], assets: dict[str, bytes] | None = None) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("document.json", json.dumps(ir).encode("utf-8"))
        for aid, data in (assets or {}).items():
            zf.writestr(f"assets/{aid}", data)
    return buf.getvalue()


@pytest.fixture()
def running_server(tmp_path: Path):
    cfg = ExporterConfig(
        secret=SECRET,
        work_dir=tmp_path,
        max_body_bytes=1024 * 1024,
        max_assets=10,
        timeout_sec=30,
        max_concurrency=2,
    )
    srv = ExporterServer(("127.0.0.1", 0), cfg)
    port = srv.server_address[1]
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    try:
        yield f"http://127.0.0.1:{port}", srv
    finally:
        srv.shutdown()
        srv.server_close()


def _request(url: str, *, method: str = "GET", token: str | None = SECRET, data: bytes | None = None):
    headers: dict[str, str] = {}
    if token is not None:
        headers["Authorization"] = f"Bearer {token}"
    if data is not None:
        headers["Content-Type"] = "application/zip"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=15) as res:
            return res.status, dict(res.headers), res.read()
    except urllib.error.HTTPError as err:
        return err.code, dict(err.headers), err.read()


def test_health_requires_auth_and_returns_v1_contract(running_server) -> None:
    base, _ = running_server
    status, _, raw = _request(f"{base}/v1/health", token=None)
    assert status == 401
    assert json.loads(raw)["error"]["code"] == "unauthorized"

    status, _, raw = _request(f"{base}/v1/health")
    assert status == 200
    body = json.loads(raw)
    assert body["schema_version"] == 1
    assert body["spec_versions"] == [1]
    assert body["tool"]["name"] == "knotebook-exporter"
    assert body["capabilities"]["formats"] == ["docx"]
    assert body["capabilities"]["max_concurrency"] == 2


def test_export_docx_and_error_cases(running_server) -> None:
    base, _ = running_server
    ir = {
        "schema_version": 1,
        "title": "Server Roundtrip",
        "exportedAt": "2026-12-29T00:00:00.000Z",
        "frameScripts": "off",
        "assets": [],
        "blocks": [{"id": "p1", "type": "paragraph", "content": [{"type": "text", "text": "Hello exporter"}]}],
    }
    bundle = _make_bundle(ir)

    # DOCX
    status, headers, payload = _request(f"{base}/v1/export?format=docx", method="POST", data=bundle)
    assert status == 200
    assert "wordprocessingml" in headers.get("Content-Type", "")
    doc = Document(io.BytesIO(payload))
    assert any("Hello exporter" in p.text for p in doc.paragraphs)

    # Unsupported format (standard flavor has no PDF)
    status, _, raw = _request(f"{base}/v1/export?format=pdf", method="POST", data=bundle)
    assert status == 415
    err_body = json.loads(raw)
    assert err_body["error"]["code"] == "unsupported_format"
    assert "tool" in err_body

    # Unknown/disabled format
    status, _, raw = _request(f"{base}/v1/export?format=pptx", method="POST", data=bundle)
    assert status == 415
    assert json.loads(raw)["error"]["code"] == "unsupported_format"

    # Invalid ZIP
    status, _, raw = _request(f"{base}/v1/export?format=docx", method="POST", data=b"not-a-zip")
    assert status == 422
    assert json.loads(raw)["error"]["code"] == "invalid_bundle"


IR = {
    "schema_version": 1,
    "title": "Next export",
    "exportedAt": "2026-12-29T00:00:00.000Z",
    "frameScripts": "off",
    "assets": [],
    "blocks": [{"id": "p1", "type": "paragraph", "content": [{"type": "text", "text": "Hello"}]}],
}


def _post(srv: ExporterServer, body: bytes) -> http.client.HTTPConnection:
    conn = http.client.HTTPConnection("127.0.0.1", srv.server_address[1], timeout=30)
    conn.request("POST", "/v1/export?format=docx", body=body, headers={"Authorization": f"Bearer {SECRET}"})
    return conn


@pytest.fixture()
def one_slot(tmp_path: Path):
    srv = ExporterServer(("127.0.0.1", 0), ExporterConfig(secret=SECRET, work_dir=tmp_path, timeout_sec=30, max_concurrency=1))
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    yield srv
    srv.shutdown()
    srv.server_close()


@pytest.mark.parametrize(("body", "expected"), [(_make_bundle(IR), 200), (b"not-a-zip", 422)], ids=["exported", "failed"])
def test_a_client_with_its_answer_can_send_the_next_export_at_once(one_slot, monkeypatch, body: bytes, expected: int) -> None:
    # Holds the handler back between sending the end of its answer and returning, as a throttled CPU can.
    for name in ("_send_json", "_send_file"):
        send = getattr(ExporterHandler, name)

        def send_then_pause(self, *args, _send=send, **kwargs):
            _send(self, *args, **kwargs)
            time.sleep(0.5)

        monkeypatch.setattr(ExporterHandler, name, send_then_pause)
    first = _post(one_slot, body)
    res = first.getresponse()
    res.read()
    assert res.status == expected
    second = _post(one_slot, _make_bundle(IR))
    assert second.getresponse().status == 200
    first.close()
    second.close()


def test_a_file_being_sent_needs_neither_the_slot_nor_its_folder(one_slot, monkeypatch, tmp_path: Path) -> None:
    content = os.urandom(32 * 1024 * 1024)

    def large_job(*, out_path: Path, **_kwargs) -> JobOutcome:
        out_path.write_bytes(content)
        return JobOutcome(ok=True)

    monkeypatch.setattr(server, "run_export_job", large_job)
    # More than the socket buffers hold, so the handler is still sending while this client has read only the headers.
    first = _post(one_slot, b"x")
    slow = first.getresponse()
    assert slow.status == 200
    assert list(tmp_path.glob("knotebook-exporter-*")) == []
    second = _post(one_slot, b"x")
    assert second.getresponse().read() == content
    assert slow.read() == content
    first.close()
    second.close()


def test_closing_the_server_waits_until_the_file_is_sent(one_slot, monkeypatch) -> None:
    send = ExporterHandler._send_file
    sending = threading.Event()
    sent = threading.Event()

    def pause_then_send(self, *args):
        sending.set()
        time.sleep(0.5)
        send(self, *args)
        sent.set()

    monkeypatch.setattr(ExporterHandler, "_send_file", pause_then_send)
    conn = _post(one_slot, _make_bundle(IR))
    assert sending.wait(30)
    one_slot.shutdown()
    one_slot.server_close()
    assert sent.is_set()
    assert conn.getresponse().status == 200
    conn.close()

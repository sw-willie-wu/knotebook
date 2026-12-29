"""HTTP v1 server tests for knotebook-exporter (auth, health, DOCX/PPTX export, limits, errors)."""

from __future__ import annotations

import io
import json
import threading
import urllib.error
import urllib.request
import zipfile
from pathlib import Path

import pytest
from docx import Document
from pptx import Presentation

from knotebook_exporter.server import ExporterConfig, ExporterServer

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
    assert body["capabilities"]["formats"] == ["docx", "pptx"]
    assert body["capabilities"]["max_concurrency"] == 2


def test_export_docx_and_pptx_and_error_cases(running_server) -> None:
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

    # PPTX
    status, headers, payload = _request(f"{base}/v1/export?format=pptx", method="POST", data=bundle)
    assert status == 200
    assert "presentationml" in headers.get("Content-Type", "")
    prs = Presentation(io.BytesIO(payload))
    assert len(prs.slides) == 1

    # Unsupported format (standard flavor has no PDF)
    status, _, raw = _request(f"{base}/v1/export?format=pdf", method="POST", data=bundle)
    assert status == 415
    err_body = json.loads(raw)
    assert err_body["error"]["code"] == "unsupported_format"
    assert "tool" in err_body

    # Invalid ZIP
    status, _, raw = _request(f"{base}/v1/export?format=docx", method="POST", data=b"not-a-zip")
    assert status == 422
    assert json.loads(raw)["error"]["code"] == "invalid_bundle"

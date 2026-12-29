"""Tests for print HTML generation (SSRF-free, script-free), SVG extension, list start, and Chromium probe."""

from __future__ import annotations

import io
import json
import subprocess
import zipfile
from pathlib import Path

from knotebook_exporter.bundle import unpack_bundle
from knotebook_exporter.html_print import render_print_html
from knotebook_exporter.pdf_export import detect_chromium_version

U1 = "11111111-1111-4111-8111-111111111111"
U2 = "22222222-2222-4222-8222-222222222222"


def test_render_print_html_strips_scripts_external_images_and_honors_start_and_breaks(tmp_path: Path) -> None:
    local_img = tmp_path / f"{U1}.png"
    local_img.write_bytes(b"\x89PNG\r\n\x1a\n")

    ir = {
        "schema_version": 1,
        "title": "PDF 測試 <Report>",
        "exportedAt": "2026-12-29T00:00:00.000Z",
        "frameScripts": "everyone",
        "assets": [{"id": U1, "mime": "image/png", "fileName": "ok.png", "size": 8}],
        "blocks": [
            {"id": "p1", "type": "paragraph", "content": [{"type": "text", "text": "Line A\nLine B"}]},
            {"id": "n1", "type": "numberedListItem", "start": 4, "content": [{"type": "text", "text": "Fourth"}]},
            {"id": "img1", "type": "image", "url": f"/api/uploads/{U1}", "assetId": U1},
            {"id": "img2", "type": "image", "url": "https://evil.example/ssrf.png"},
            {"id": "frm", "type": "frame", "html": "<script>fetch('https://evil.example')</script>", "height": 200},
        ],
    }

    html = render_print_html(ir, {U1: local_img})
    assert "PDF 測試 &lt;Report&gt;" in html
    assert "Line A<br>Line B" in html
    assert '<ol start="4">' in html
    assert local_img.as_uri() in html
    assert "evil.example" not in html
    assert "<script" not in html.lower()
    assert "Content-Security-Policy" in html


def test_unpack_bundle_adds_svg_extension_from_mime_and_strips_xml_control_chars(tmp_path: Path) -> None:
    svg_bytes = b'<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"></svg>'
    ir = {
        "schema_version": 1,
        "title": "SVG\x0bDoc",
        "exportedAt": "2026-12-29T00:00:00.000Z",
        "frameScripts": "off",
        "assets": [{"id": U2, "mime": "image/svg+xml", "fileName": "chart.svg", "size": len(svg_bytes)}],
        "blocks": [{"id": "i1", "type": "image", "url": f"/api/uploads/{U2}", "assetId": U2}],
    }
    zip_path = tmp_path / "bundle.zip"
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr(f"assets/{U2}", svg_bytes)
        zf.writestr("document.json", json.dumps(ir).encode("utf-8"))
    zip_path.write_bytes(buf.getvalue())

    unpacked = unpack_bundle(zip_path, tmp_path / "out", max_assets=10, max_uncompressed_bytes=1024 * 1024)
    assert unpacked.ir["title"] == "SVGDoc"
    assert unpacked.asset_paths[U2].suffix == ".svg"
    assert unpacked.asset_paths[U2].read_bytes() == svg_bytes
    html = render_print_html(unpacked.ir, unpacked.asset_paths)
    assert f"{U2}.svg" in html


def test_detect_chromium_version_handles_timeout(monkeypatch) -> None:
    def boom(*args, **kwargs):
        raise subprocess.TimeoutExpired(cmd=["chromium", "--version"], timeout=5)

    monkeypatch.setattr(subprocess, "run", boom)
    assert detect_chromium_version("chromium") == "chromium"

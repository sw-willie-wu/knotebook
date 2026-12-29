"""Tests for print HTML generation (SSRF-free, script-free) used by PDF export."""

from __future__ import annotations

from pathlib import Path

from knotebook_exporter.html_print import render_print_html

U1 = "11111111-1111-4111-8111-111111111111"


def test_render_print_html_strips_scripts_and_external_images(tmp_path: Path) -> None:
    local_img = tmp_path / f"{U1}.png"
    local_img.write_bytes(b"\x89PNG\r\n\x1a\n")

    ir = {
        "schema_version": 1,
        "title": "PDF 測試 <Report>",
        "exportedAt": "2026-12-29T00:00:00.000Z",
        "frameScripts": "everyone",
        "assets": [{"id": U1, "mime": "image/png", "fileName": "ok.png", "size": 8}],
        "blocks": [
            {"id": "img1", "type": "image", "url": f"/api/uploads/{U1}", "assetId": U1},
            {"id": "img2", "type": "image", "url": "https://evil.example/ssrf.png"},
            {"id": "frm", "type": "frame", "html": "<script>fetch('https://evil.example')</script>", "height": 200},
        ],
    }

    html = render_print_html(ir, {U1: local_img})
    assert "PDF 測試 &lt;Report&gt;" in html
    assert local_img.as_uri() in html
    assert "evil.example" not in html
    assert "<script" not in html.lower()
    assert "Content-Security-Policy" in html

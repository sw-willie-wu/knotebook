"""Tests for DOCX export rendering from Export IR v1."""

from __future__ import annotations

from pathlib import Path

from docx import Document
from PIL import Image

from knotebook_exporter.docx_export import render_docx

U1 = "11111111-1111-4111-8111-111111111111"


def test_render_docx_rich_document(tmp_path: Path) -> None:
    img_path = tmp_path / f"{U1}.webp"
    Image.new("RGB", (64, 32), color=(40, 120, 200)).save(img_path, format="WEBP")

    ir = {
        "schema_version": 1,
        "title": "架構設計書",
        "exportedAt": "2026-12-29T00:00:00.000Z",
        "frameScripts": "members",
        "assets": [{"id": U1, "mime": "image/webp", "fileName": "arch.webp", "size": img_path.stat().st_size}],
        "blocks": [
            {"id": "h1", "type": "heading", "level": 2, "content": [{"type": "text", "text": "Overview"}]},
            {
                "id": "p1",
                "type": "paragraph",
                "content": [
                    {"type": "text", "text": "Bold", "styles": {"bold": True, "textColor": "blue"}},
                    {"type": "text", "text": " and "},
                    {"type": "link", "href": "https://example.com", "content": [{"type": "text", "text": "Docs"}]},
                ],
            },
            {"id": "b1", "type": "bulletListItem", "content": [{"type": "text", "text": "Bullet one"}]},
            {"id": "c1", "type": "checkListItem", "checked": True, "content": [{"type": "text", "text": "Done task"}]},
            {"id": "q1", "type": "quote", "content": [{"type": "text", "text": "Quoted"}]},
            {"id": "cd", "type": "codeBlock", "language": "python", "code": "print('ok')"},
            {
                "id": "t1",
                "type": "table",
                "headerRows": 1,
                "rows": [
                    [{"content": [{"type": "text", "text": "Key"}]}, {"content": [{"type": "text", "text": "Value"}]}],
                    [{"content": [{"type": "text", "text": "A"}]}, {"content": [{"type": "text", "text": "1"}]}],
                ],
            },
            {
                "id": "cols",
                "type": "columnList",
                "columns": [
                    {"width": 1, "blocks": [{"id": "l1", "type": "paragraph", "content": [{"type": "text", "text": "Left"}]}]},
                    {"width": 1, "blocks": [{"id": "r1", "type": "paragraph", "content": [{"type": "text", "text": "Right"}]}]},
                ],
            },
            {"id": "img", "type": "image", "url": f"/api/uploads/{U1}", "assetId": U1, "caption": "Diagram"},
            {"id": "frm", "type": "frame", "html": "<script>alert(1)</script>", "height": 200},
        ],
    }

    out = tmp_path / "out.docx"
    render_docx(ir, {U1: img_path}, out)
    assert out.is_file() and out.stat().st_size > 0

    doc = Document(str(out))
    texts = [p.text for p in doc.paragraphs]
    assert "架構設計書" in texts
    assert "Overview" in texts
    assert any("☑ Done task" in t for t in texts)
    assert any("print('ok')" in t for t in texts)
    assert any("Diagram" in t for t in texts)
    # 2 tables: the data table + the borderless columnList table
    assert len(doc.tables) == 2
    assert doc.tables[0].cell(0, 0).text == "Key"
    assert len(doc.inline_shapes) == 1

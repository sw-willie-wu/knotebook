"""Tests for PPTX export slide splitting and rendering from Export IR v1."""

from __future__ import annotations

from pathlib import Path

from PIL import Image
from pptx import Presentation

from knotebook_exporter.pptx_export import render_pptx, split_blocks_to_slides

U1 = "11111111-1111-4111-8111-111111111111"


def test_split_blocks_matches_presentation_rules() -> None:
    blocks = [
        {"id": "p0", "type": "paragraph", "content": [{"type": "text", "text": "Subtitle"}]},
        {"id": "h1", "type": "heading", "level": 2, "content": [{"type": "text", "text": "Chapter 1"}]},
        {"id": "p1", "type": "paragraph", "content": [{"type": "text", "text": "Body 1"}]},
        {"id": "h2", "type": "heading", "level": 3, "content": [{"type": "text", "text": "Sub 1.1"}]},
        {"id": "d1", "type": "divider"},
        {"id": "d2", "type": "divider"},
        {"id": "p2", "type": "paragraph", "content": [{"type": "text", "text": "After divider"}]},
    ]
    slides = split_blocks_to_slides(blocks)
    # Cover + Chapter 1 + Sub 1.1 + non-empty divider slide (empty first divider skipped)
    assert len(slides) == 4
    assert slides[0].kind == "cover"
    assert slides[1].kind == "heading"
    assert slides[2].kind == "heading"
    assert slides[3].kind == "divider"


def test_render_pptx_with_table_and_image(tmp_path: Path) -> None:
    img_path = tmp_path / f"{U1}.png"
    Image.new("RGB", (120, 80), color=(20, 160, 90)).save(img_path, format="PNG")

    ir = {
        "schema_version": 1,
        "title": "季度簡報",
        "exportedAt": "2026-12-29T00:00:00.000Z",
        "frameScripts": "off",
        "assets": [{"id": U1, "mime": "image/png", "fileName": "chart.png", "size": img_path.stat().st_size}],
        "blocks": [
            {"id": "h1", "type": "heading", "level": 1, "content": [{"type": "text", "text": "重點回顧"}]},
            {"id": "b1", "type": "bulletListItem", "content": [{"type": "text", "text": "完成度 100%"}]},
            {"id": "img", "type": "image", "url": f"/api/uploads/{U1}", "assetId": U1},
            {"id": "h2", "type": "heading", "level": 2, "content": [{"type": "text", "text": "數據表"}]},
            {
                "id": "t1",
                "type": "table",
                "headerRows": 1,
                "rows": [
                    [{"content": [{"type": "text", "text": "項目"}]}, {"content": [{"type": "text", "text": "數值"}]}],
                    [{"content": [{"type": "text", "text": "Q4"}]}, {"content": [{"type": "text", "text": "42"}]}],
                ],
            },
        ],
    }

    out = tmp_path / "deck.pptx"
    render_pptx(ir, {U1: img_path}, out)
    assert out.is_file() and out.stat().st_size > 0

    prs = Presentation(str(out))
    assert len(prs.slides) == 3
    all_text = "\n".join(shape.text for slide in prs.slides for shape in slide.shapes if shape.has_text_frame)
    assert "季度簡報" in all_text
    assert "重點回顧" in all_text
    assert "完成度 100%" in all_text
    assert any(shape.has_table for shape in prs.slides[2].shapes)

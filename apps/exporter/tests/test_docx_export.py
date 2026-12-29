"""Tests for Export IR v1 -> Word (.docx) conversion."""

from __future__ import annotations

import io
import time
from pathlib import Path

from docx import Document
from docx.oxml.ns import qn
from PIL import Image

from knotebook_exporter.docx_export import render_docx
from knotebook_exporter.images import prepare_image_for_office

U1 = "11111111-1111-4111-8111-111111111111"
U2 = "22222222-2222-4222-8222-222222222222"


def _strip_jpeg_app_segments(jpeg_bytes: bytes) -> bytes:
    """Removes APP0 (JFIF) and APP1 (Exif) markers from a JPEG, simulating a bare JPEG that crashes raw python-docx."""
    assert jpeg_bytes[:2] == b"\xff\xd8"
    out = bytearray(b"\xff\xd8")
    i = 2
    while i < len(jpeg_bytes):
        if jpeg_bytes[i] != 0xFF:
            out.extend(jpeg_bytes[i:])
            break
        marker = jpeg_bytes[i + 1]
        if marker in (0xDA, 0xD9):  # SOS or EOI
            out.extend(jpeg_bytes[i:])
            break
        seg_len = int.from_bytes(jpeg_bytes[i + 2 : i + 4], "big")
        if marker not in (0xE0, 0xE1):  # strip APP0 (JFIF) and APP1 (Exif)
            out.extend(jpeg_bytes[i : i + 2 + seg_len])
        i += 2 + seg_len
    return bytes(out)


def test_render_docx_handles_rich_blocks_and_webp_image(tmp_path: Path) -> None:
    img_path = tmp_path / f"{U1}.webp"
    Image.new("RGB", (120, 80), color=(40, 120, 200)).save(img_path, format="WEBP")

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
    assert len(doc.tables) == 2
    assert doc.tables[0].cell(0, 0).text == "Key"
    assert len(doc.inline_shapes) == 1


def test_render_docx_handles_bare_jpeg_control_chars_and_svg_fallback(tmp_path: Path) -> None:
    raw_buf = io.BytesIO()
    Image.new("RGB", (64, 48), color=(200, 50, 50)).save(raw_buf, format="JPEG")
    bare_jpg = tmp_path / f"{U1}.jpg"
    bare_jpg.write_bytes(_strip_jpeg_app_segments(raw_buf.getvalue()))

    svg_path = tmp_path / f"{U2}.svg"
    svg_path.write_text('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>', encoding="utf-8")

    ir = {
        "schema_version": 1,
        "title": "Ctrl\x0bTitle\x00",
        "exportedAt": "2026-12-29T00:00:00.000Z",
        "frameScripts": "off",
        "assets": [
            {"id": U1, "mime": "image/jpeg", "fileName": "bare.jpg", "size": bare_jpg.stat().st_size},
            {"id": U2, "mime": "image/svg+xml", "fileName": "vector.svg", "size": svg_path.stat().st_size},
        ],
        "blocks": [
            {"id": "p1", "type": "paragraph", "content": [{"type": "text", "text": "Hello\x0b\x0cWorld"}]},
            {"id": "i1", "type": "image", "url": f"/api/uploads/{U1}", "assetId": U1},
            {"id": "i2", "type": "image", "url": f"/api/uploads/{U2}", "assetId": U2, "name": "vector.svg"},
        ],
    }

    out = tmp_path / "clean.docx"
    render_docx(ir, {U1: bare_jpg, U2: svg_path}, out)
    doc = Document(str(out))
    texts = [p.text for p in doc.paragraphs]
    assert "CtrlTitle" in texts
    assert "HelloWorld" in texts
    assert any("vector.svg" in t for t in texts)
    assert len(doc.inline_shapes) == 1


def test_prepare_image_transposes_exif_portrait_orientation(tmp_path: Path) -> None:
    # Stored landscape 120x60 with EXIF Orientation=6 (rotate 90 CW) -> should become portrait 60x120.
    exif = Image.Exif()
    exif[0x0112] = 6
    photo = tmp_path / "portrait.jpg"
    Image.new("RGB", (120, 60), color=(10, 80, 140)).save(photo, format="JPEG", exif=exif.tobytes())

    prepared = prepare_image_for_office(photo)
    assert prepared is not None
    assert (prepared.width_px, prepared.height_px) == (60, 120)
    with Image.open(io.BytesIO(prepared.data)) as decoded:
        assert decoded.size == (60, 120)


def test_numbered_lists_get_distinct_abstract_nums_indent_and_honor_start(tmp_path: Path) -> None:
    ir = {
        "schema_version": 1,
        "title": "Lists",
        "exportedAt": "2026-12-29T00:00:00.000Z",
        "frameScripts": "off",
        "assets": [],
        "blocks": [
            {
                "id": "n1",
                "type": "numberedListItem",
                "content": [{"type": "text", "text": "First"}],
                "children": [
                    {"id": "n1a", "type": "numberedListItem", "content": [{"type": "text", "text": "Nested 1"}]},
                    {"id": "n1b", "type": "numberedListItem", "content": [{"type": "text", "text": "Nested 2"}]},
                ],
            },
            {"id": "n2", "type": "numberedListItem", "content": [{"type": "text", "text": "Second"}]},
            {"id": "p", "type": "paragraph", "content": [{"type": "text", "text": "Break"}]},
            {"id": "n3", "type": "numberedListItem", "start": 5, "content": [{"type": "text", "text": "Starts at five"}]},
            {"id": "n4", "type": "numberedListItem", "content": [{"type": "text", "text": "Six"}]},
        ],
    }

    out = tmp_path / "lists.docx"
    render_docx(ir, {}, out)
    doc = Document(str(out))

    num_part = doc.part.numbering_part.element
    abstract_by_num: dict[str, str] = {}
    for n in num_part.findall(qn("w:num")):
        nid = str(n.get(qn("w:numId")))
        abs_el = n.find(qn("w:abstractNumId"))
        if abs_el is not None:
            abstract_by_num[nid] = str(abs_el.get(qn("w:val")))

    num_by_text: dict[str, str] = {}
    para_by_text: dict[str, object] = {}
    for p in doc.paragraphs:
        para_by_text[p.text] = p
        num_el = p._p.find(".//" + qn("w:numId"))
        if num_el is not None:
            num_by_text[p.text] = str(num_el.get(qn("w:val")))

    # Same list shares numId + abstractNumId; nested and later lists get distinct abstractNumIds.
    assert num_by_text["First"] == num_by_text["Second"]
    assert num_by_text["Nested 1"] == num_by_text["Nested 2"]
    assert num_by_text["Starts at five"] == num_by_text["Six"]

    abs_outer = abstract_by_num[num_by_text["First"]]
    abs_nested = abstract_by_num[num_by_text["Nested 1"]]
    abs_later = abstract_by_num[num_by_text["Starts at five"]]
    assert len({abs_outer, abs_nested, abs_later}) == 3

    # Cloned abstractNums must not carry w:nsid, w:tmpl, or w:pStyle.
    for abs_id in (abs_outer, abs_nested, abs_later):
        el = next(a for a in num_part.findall(qn("w:abstractNum")) if a.get(qn("w:abstractNumId")) == abs_id)
        for tag in ("w:nsid", "w:tmpl", "w:pStyle"):
            assert el.find(".//" + qn(tag)) is None

    # Nested item must be indented beyond the style's 0.25 in base indent (0.25 + 0.28 = 0.53 in).
    nested_p = para_by_text["Nested 1"]
    assert nested_p.paragraph_format.left_indent is not None
    assert round(nested_p.paragraph_format.left_indent.inches, 2) == 0.53

    # Check startOverride=5 on the second top-level list's w:num definition.
    second_num = next(n for n in num_part.findall(qn("w:num")) if n.get(qn("w:numId")) == num_by_text["Starts at five"])
    start_override = second_num.find(".//" + qn("w:startOverride"))
    assert start_override is not None and start_override.get(qn("w:val")) == "5"


def test_prepare_image_scales_16bit_greyscale_png_without_clipping_to_white(tmp_path: Path) -> None:
    png16 = tmp_path / "gray16.png"
    img = Image.new("I;16", (16, 16), color=0x4000)
    img.save(png16, format="PNG")

    prepared = prepare_image_for_office(png16)
    assert prepared is not None
    with Image.open(io.BytesIO(prepared.data)) as decoded:
        pixel = decoded.convert("RGB").getpixel((0, 0))
        assert pixel == (64, 64, 64)


def test_consecutive_tables_are_separated_by_a_paragraph(tmp_path: Path) -> None:
    ir = {
        "schema_version": 1,
        "title": "Two Tables",
        "exportedAt": "2026-12-29T00:00:00.000Z",
        "frameScripts": "off",
        "assets": [],
        "blocks": [
            {"id": "t1", "type": "table", "rows": [[{"content": [{"type": "text", "text": "T1"}]}]]},
            {"id": "t2", "type": "table", "rows": [[{"content": [{"type": "text", "text": "T2"}]}]]},
        ],
    }
    out = tmp_path / "two-tables.docx"
    render_docx(ir, {}, out)
    doc = Document(str(out))
    body_tags = [child.tag.split("}")[-1] for child in doc.element.body if child.tag.split("}")[-1] in ("p", "tbl")]
    tbl_indices = [i for i, tag in enumerate(body_tags) if tag == "tbl"]
    assert len(tbl_indices) == 2
    assert tbl_indices[1] - tbl_indices[0] >= 2


def test_tables_support_merged_cells_and_render_300_rows_quickly(tmp_path: Path) -> None:
    merged_ir = {
        "schema_version": 1,
        "title": "Merged",
        "exportedAt": "2026-12-29T00:00:00.000Z",
        "frameScripts": "off",
        "assets": [],
        "blocks": [
            {
                "id": "t1",
                "type": "table",
                "headerRows": 1,
                "rows": [
                    [
                        {"content": [{"type": "text", "text": "A"}], "rowspan": 2},
                        {"content": [{"type": "text", "text": "B"}], "colspan": 2},
                    ],
                    [
                        {"content": [{"type": "text", "text": "C"}]},
                        {"content": [{"type": "text", "text": "D"}]},
                    ],
                ],
            }
        ],
    }
    merged_out = tmp_path / "merged.docx"
    render_docx(merged_ir, {}, merged_out)
    doc = Document(str(merged_out))
    tbl = doc.tables[0]
    assert [tbl.cell(0, c).text for c in range(3)] == ["A", "B", "B"]
    assert [tbl.cell(1, c).text for c in range(3)] == ["A", "C", "D"]

    large_rows = [[{"content": [{"type": "text", "text": f"{r},{c}"}]} for c in range(8)] for r in range(300)]
    large_ir = {
        "schema_version": 1,
        "title": "Large Table",
        "exportedAt": "2026-12-29T00:00:00.000Z",
        "frameScripts": "off",
        "assets": [],
        "blocks": [{"id": "t2", "type": "table", "headerRows": 1, "rows": large_rows}],
    }
    t0 = time.perf_counter()
    large_out = tmp_path / "large.docx"
    render_docx(large_ir, {}, large_out)
    elapsed = time.perf_counter() - t0
    assert elapsed < 5.0, f"300x8 table took {elapsed:.2f}s (expected linear time < 5s)"
    assert large_out.is_file() and large_out.stat().st_size > 0

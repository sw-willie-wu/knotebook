"""Export IR v1 -> Word (.docx) renderer using python-docx."""

from __future__ import annotations

import io
import re
from pathlib import Path
from typing import Any

from docx import Document
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml import OxmlElement, parse_xml
from docx.oxml.ns import nsdecls, qn
from docx.shared import Inches, Pt, RGBColor

from .images import prepare_image_for_office

_HEX_RE = re.compile(r"^#([0-9a-fA-F]{6})$")

_NAMED_TEXT_COLORS: dict[str, tuple[int, int, int]] = {
    "gray": (0x78, 0x77, 0x74),
    "brown": (0x9F, 0x6B, 0x53),
    "red": (0xD4, 0x4C, 0x47),
    "orange": (0xD9, 0x73, 0x0D),
    "yellow": (0xCB, 0x91, 0x2F),
    "green": (0x44, 0x83, 0x61),
    "blue": (0x33, 0x7E, 0xA9),
    "purple": (0x90, 0x65, 0xB0),
    "pink": (0xC1, 0x4C, 0x8A),
}

_NAMED_BG_HEX: dict[str, str] = {
    "gray": "F1F1EF",
    "brown": "F4EEEE",
    "red": "FDEBEC",
    "orange": "FBECDD",
    "yellow": "FBF3DB",
    "green": "EDF3EC",
    "blue": "E7F3F8",
    "purple": "F6F3F9",
    "pink": "FAF1F5",
}

_ALIGN_MAP = {
    "left": WD_ALIGN_PARAGRAPH.LEFT,
    "center": WD_ALIGN_PARAGRAPH.CENTER,
    "right": WD_ALIGN_PARAGRAPH.RIGHT,
    "justify": WD_ALIGN_PARAGRAPH.JUSTIFY,
}

_MAX_IMAGE_WIDTH_IN = 6.0


def _rgb_of(color: str | None) -> RGBColor | None:
    if not color:
        return None
    rgb = _NAMED_TEXT_COLORS.get(color)
    if rgb:
        return RGBColor(*rgb)
    m = _HEX_RE.match(color)
    if m:
        raw = m.group(1)
        return RGBColor(int(raw[0:2], 16), int(raw[2:4], 16), int(raw[4:6], 16))
    return None


def _bg_hex_of(color: str | None) -> str | None:
    if not color:
        return None
    if color in _NAMED_BG_HEX:
        return _NAMED_BG_HEX[color]
    m = _HEX_RE.match(color)
    return m.group(1).upper() if m else None


def _shade_cell(cell: Any, fill_hex: str) -> None:
    tc_pr = cell._tc.get_or_add_tcPr()
    tc_pr.append(parse_xml(f'<w:shd {nsdecls("w")} w:fill="{fill_hex}"/>'))


def _shade_paragraph(paragraph: Any, fill_hex: str) -> None:
    p_pr = paragraph._p.get_or_add_pPr()
    p_pr.append(parse_xml(f'<w:shd {nsdecls("w")} w:val="clear" w:color="auto" w:fill="{fill_hex}"/>'))


def _set_table_borderless(table: Any) -> None:
    tbl_pr = table._tbl.tblPr
    borders = parse_xml(
        f'<w:tblBorders {nsdecls("w")}>'
        '<w:top w:val="none"/><w:left w:val="none"/><w:bottom w:val="none"/>'
        '<w:right w:val="none"/><w:insideH w:val="none"/><w:insideV w:val="none"/>'
        "</w:tblBorders>"
    )
    tbl_pr.append(borders)


def _add_hyperlink(paragraph: Any, url: str, text: str) -> None:
    part = paragraph.part
    r_id = part.relate_to(
        url,
        "http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink",
        is_external=True,
    )
    hyperlink = OxmlElement("w:hyperlink")
    hyperlink.set(qn("r:id"), r_id)
    new_run = OxmlElement("w:r")
    r_pr = OxmlElement("w:rPr")
    color = OxmlElement("w:color")
    color.set(qn("w:val"), "2563EB")
    r_pr.append(color)
    u = OxmlElement("w:u")
    u.set(qn("w:val"), "single")
    r_pr.append(u)
    new_run.append(r_pr)
    t = OxmlElement("w:t")
    t.set(qn("xml:space"), "preserve")
    t.text = text
    new_run.append(t)
    hyperlink.append(new_run)
    paragraph._p.append(hyperlink)


def _flatten_inline_text(inlines: list[dict[str, Any]]) -> str:
    out: list[str] = []
    for node in inlines:
        t = node.get("type")
        if t in ("text", "wikilink"):
            out.append(str(node.get("text", "")))
        elif t == "link":
            out.append(_flatten_inline_text(node.get("content", [])))
        elif t == "hardBreak":
            out.append("\n")
    return "".join(out)


def _add_inlines(
    paragraph: Any,
    inlines: list[dict[str, Any]],
    asset_paths: dict[str, Path],
    default_color: RGBColor | None = None,
) -> None:
    for node in inlines:
        ntype = node.get("type")
        if ntype == "hardBreak":
            paragraph.add_run().add_break()
            continue
        if ntype == "wikilink":
            run = paragraph.add_run(str(node.get("text", "")))
            run.underline = True
            if default_color:
                run.font.color.rgb = default_color
            continue
        if ntype == "link":
            href = str(node.get("href", ""))
            label = _flatten_inline_text(node.get("content", [])) or href
            if href.startswith(("http://", "https://", "mailto:")):
                _add_hyperlink(paragraph, href, label)
            else:
                run = paragraph.add_run(label)
                run.underline = True
            continue
        if ntype == "inlineImage":
            asset_id = str(node.get("assetId", "")).lower()
            img_path = asset_paths.get(asset_id) if asset_id else None
            prepared = prepare_image_for_office(img_path) if img_path else None
            if prepared:
                width_px = node.get("width")
                width_in = min(2.0, max(0.5, float(width_px) / 96.0)) if isinstance(width_px, (int, float)) and width_px > 0 else 1.2
                paragraph.add_run().add_picture(io.BytesIO(prepared.data), width=Inches(width_in))
            else:
                alt = str(node.get("alt", "image"))
                paragraph.add_run(f"[{alt}]")
            continue
        if ntype == "text":
            text = str(node.get("text", ""))
            if not text:
                continue
            run = paragraph.add_run(text)
            styles = node.get("styles") or {}
            if styles.get("bold"):
                run.bold = True
            if styles.get("italic"):
                run.italic = True
            if styles.get("underline"):
                run.underline = True
            if styles.get("strike"):
                run.font.strike = True
            if styles.get("code"):
                run.font.name = "Consolas"
                run.font.size = Pt(9.5)
            rgb = _rgb_of(styles.get("textColor")) or default_color
            if rgb:
                run.font.color.rgb = rgb


def _apply_block_format(paragraph: Any, block: dict[str, Any], indent_level: int = 0) -> None:
    align = _ALIGN_MAP.get(str(block.get("textAlignment", "")))
    if align is not None:
        paragraph.alignment = align
    if indent_level > 0:
        paragraph.paragraph_format.left_indent = Inches(0.28 * indent_level)
    bg_hex = _bg_hex_of(block.get("backgroundColor"))
    if bg_hex:
        _shade_paragraph(paragraph, bg_hex)


def _render_blocks(
    container: Any,
    blocks: list[dict[str, Any]],
    asset_paths: dict[str, Path],
    asset_meta: dict[str, dict[str, Any]],
    indent_level: int = 0,
    max_width_in: float = _MAX_IMAGE_WIDTH_IN,
) -> None:
    for block in blocks:
        btype = block.get("type", "paragraph")
        default_color = _rgb_of(block.get("textColor"))
        children = block.get("children") or []

        if btype == "heading":
            level = int(block.get("level", 1))
            level = max(1, min(6, level))
            p = container.add_paragraph(style=f"Heading {level}")
            _apply_block_format(p, block, indent_level)
            _add_inlines(p, block.get("content", []), asset_paths, default_color)
        elif btype == "bulletListItem":
            p = container.add_paragraph(style="List Bullet")
            _apply_block_format(p, block, indent_level)
            _add_inlines(p, block.get("content", []), asset_paths, default_color)
        elif btype == "numberedListItem":
            p = container.add_paragraph(style="List Number")
            _apply_block_format(p, block, indent_level)
            _add_inlines(p, block.get("content", []), asset_paths, default_color)
        elif btype == "checkListItem":
            p = container.add_paragraph()
            _apply_block_format(p, block, indent_level)
            prefix = "☑ " if block.get("checked") else "☐ "
            p.add_run(prefix)
            _add_inlines(p, block.get("content", []), asset_paths, default_color)
        elif btype == "toggleListItem":
            p = container.add_paragraph()
            _apply_block_format(p, block, indent_level)
            p.add_run("▸ ")
            _add_inlines(p, block.get("content", []), asset_paths, default_color)
        elif btype == "quote":
            p = container.add_paragraph()
            _apply_block_format(p, block, indent_level + 1)
            p_pr = p._p.get_or_add_pPr()
            p_pr.append(parse_xml(f'<w:pBdr {nsdecls("w")}><w:left w:val="single" w:sz="12" w:space="8" w:color="CCCCCC"/></w:pBdr>'))
            _add_inlines(p, block.get("content", []), asset_paths, default_color or RGBColor(0x57, 0x53, 0x4E))
        elif btype == "divider":
            p = container.add_paragraph()
            p_pr = p._p.get_or_add_pPr()
            p_pr.append(parse_xml(f'<w:pBdr {nsdecls("w")}><w:bottom w:val="single" w:sz="6" w:space="1" w:color="D6D3D1"/></w:pBdr>'))
        elif btype in ("codeBlock", "math", "mermaid"):
            text = str(block.get("tex" if btype == "math" else "code", ""))
            label = str(block.get("language", "")) if btype == "codeBlock" else btype
            p = container.add_paragraph()
            _apply_block_format(p, block, indent_level)
            _shade_paragraph(p, "F5F5F4")
            if label and label != "text":
                hdr = p.add_run(f"[{label}]\n")
                hdr.font.name = "Consolas"
                hdr.font.size = Pt(8.5)
                hdr.font.color.rgb = RGBColor(0x78, 0x71, 0x6C)
            code_run = p.add_run(text)
            code_run.font.name = "Consolas"
            code_run.font.size = Pt(9.5)
        elif btype == "frame":
            p = container.add_paragraph()
            _shade_paragraph(p, "F5F5F4")
            run = p.add_run("[Embedded HTML block]")
            run.italic = True
            run.font.color.rgb = RGBColor(0x78, 0x71, 0x6C)
        elif btype == "table":
            rows = block.get("rows") or []
            if rows:
                num_cols = max((len(r) for r in rows), default=0)
                if num_cols > 0:
                    tbl = container.add_table(rows=len(rows), cols=num_cols)
                    tbl.style = "Table Grid"
                    header_rows = int(block.get("headerRows") or 0)
                    for r_idx, row in enumerate(rows):
                        for c_idx, cell_data in enumerate(row):
                            if c_idx >= num_cols:
                                break
                            cell = tbl.cell(r_idx, c_idx)
                            colspan = int(cell_data.get("colspan") or 1)
                            rowspan = int(cell_data.get("rowspan") or 1)
                            if colspan > 1 or rowspan > 1:
                                end_r = min(len(rows) - 1, r_idx + rowspan - 1)
                                end_c = min(num_cols - 1, c_idx + colspan - 1)
                                cell.merge(tbl.cell(end_r, end_c))
                            p = cell.paragraphs[0]
                            align = _ALIGN_MAP.get(str(cell_data.get("textAlignment", "")))
                            if align is not None:
                                p.alignment = align
                            _add_inlines(p, cell_data.get("content", []), asset_paths, _rgb_of(cell_data.get("textColor")))
                            bg_hex = _bg_hex_of(cell_data.get("backgroundColor"))
                            if bg_hex:
                                _shade_cell(cell, bg_hex)
                            elif r_idx < header_rows:
                                _shade_cell(cell, "F5F5F4")
                                for run in p.runs:
                                    run.bold = True
        elif btype == "columnList":
            columns = block.get("columns") or []
            if columns:
                tbl = container.add_table(rows=1, cols=len(columns))
                _set_table_borderless(tbl)
                total_weight = sum(float(c.get("width", 1) or 1) for c in columns) or 1.0
                for idx, col in enumerate(columns):
                    cell = tbl.cell(0, idx)
                    weight = float(col.get("width", 1) or 1)
                    col_width = max(1.0, max_width_in * (weight / total_weight) - 0.15)
                    # Remove default empty paragraph only after rendering children if possible.
                    col_blocks = col.get("blocks") or []
                    if col_blocks:
                        _render_blocks(cell, col_blocks, asset_paths, asset_meta, 0, col_width)
        elif btype == "image":
            asset_id = str(block.get("assetId", "")).lower()
            img_path = asset_paths.get(asset_id) if asset_id else None
            prepared = prepare_image_for_office(img_path) if img_path else None
            if prepared:
                p = container.add_paragraph()
                _apply_block_format(p, block, indent_level)
                preview_px = block.get("previewWidth")
                if isinstance(preview_px, (int, float)) and preview_px > 0:
                    target_in = min(max_width_in, max(0.75, float(preview_px) / 96.0))
                else:
                    target_in = min(max_width_in, float(prepared.width_px) / 96.0)
                p.add_run().add_picture(io.BytesIO(prepared.data), width=Inches(target_in))
            else:
                p = container.add_paragraph()
                label = str(block.get("caption") or block.get("name") or block.get("url") or "Image")
                p.add_run(f"[Image: {label}]").italic = True
            caption = block.get("caption")
            if caption:
                cap_p = container.add_paragraph()
                cap_run = cap_p.add_run(str(caption))
                cap_run.italic = True
                cap_run.font.size = Pt(9)
                cap_run.font.color.rgb = RGBColor(0x57, 0x53, 0x4E)
        elif btype in ("audio", "video", "file"):
            asset_id = str(block.get("assetId", "")).lower()
            meta = asset_meta.get(asset_id, {})
            name = str(block.get("name") or meta.get("fileName") or btype)
            p = container.add_paragraph()
            _apply_block_format(p, block, indent_level)
            run = p.add_run(f"[Attachment: {name}]")
            run.font.color.rgb = RGBColor(0x57, 0x53, 0x4E)
        else:
            p = container.add_paragraph()
            _apply_block_format(p, block, indent_level)
            _add_inlines(p, block.get("content", []), asset_paths, default_color)

        if children:
            _render_blocks(container, children, asset_paths, asset_meta, indent_level + 1, max_width_in)


def render_docx(ir: dict[str, Any], asset_paths: dict[str, Path], out_path: Path) -> None:
    doc = Document()
    normal = doc.styles["Normal"]
    normal.font.name = "Calibri"
    normal.font.size = Pt(11)

    title = str(ir.get("title", "")).strip() or "Untitled"
    doc.add_heading(title, level=0)

    asset_meta = {str(a.get("id", "")).lower(): a for a in (ir.get("assets") or []) if isinstance(a, dict)}
    _render_blocks(doc, ir.get("blocks") or [], asset_paths, asset_meta)
    doc.save(str(out_path))

"""Export IR v1 -> PowerPoint (.pptx) renderer following Knotebook's presentation slide-splitting rules."""

from __future__ import annotations

import io
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from pptx import Presentation
from pptx.dml.color import RGBColor
from pptx.util import Inches, Pt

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

SLIDE_W = Inches(13.333)
SLIDE_H = Inches(7.5)
MARGIN_X = Inches(0.75)
CONTENT_W = SLIDE_W - MARGIN_X * 2


@dataclass
class SlideSpec:
    kind: str  # "cover" | "heading" | "divider"
    blocks: list[dict[str, Any]] = field(default_factory=list)


def _heading_level(block: dict[str, Any]) -> int | None:
    if block.get("type") != "heading":
        return None
    lvl = block.get("level")
    return int(lvl) if isinstance(lvl, (int, float)) else None


def _is_blank_block(block: dict[str, Any]) -> bool:
    if block.get("type") != "paragraph" or block.get("children"):
        return False
    content = block.get("content")
    if not isinstance(content, list):
        return True
    return all(
        isinstance(item, dict) and item.get("type") == "text" and str(item.get("text", "")).strip() == ""
        for item in content
    )


def split_blocks_to_slides(blocks: list[dict[str, Any]]) -> list[SlideSpec]:
    """Mirrors apps/web/src/present/slides.ts: cover slide + L1/divider/L2 slide splits, skipping empty dividers."""
    levels = [lvl for b in blocks if (lvl := _heading_level(b)) is not None]
    l1 = min(levels) if levels else None
    deeper = [lvl for lvl in levels if l1 is not None and lvl > l1]
    l2 = min(deeper) if deeper else None

    cover = SlideSpec(kind="cover", blocks=[])
    slides: list[SlideSpec] = [cover]
    current = cover

    for block in blocks:
        lvl = _heading_level(block)
        if lvl is not None and lvl == l1:
            current = SlideSpec(kind="heading", blocks=[block])
            slides.append(current)
        elif block.get("type") == "divider":
            current = SlideSpec(kind="divider", blocks=[])
            slides.append(current)
        elif lvl is not None and lvl == l2:
            current = SlideSpec(kind="heading", blocks=[block])
            slides.append(current)
        else:
            current.blocks.append(block)

    return [s for s in slides if not (s.kind == "divider" and all(_is_blank_block(b) for b in s.blocks))]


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


def _plain_inlines(inlines: list[dict[str, Any]]) -> str:
    parts: list[str] = []
    for node in inlines:
        t = node.get("type")
        if t in ("text", "wikilink"):
            parts.append(str(node.get("text", "")))
        elif t == "link":
            parts.append(_plain_inlines(node.get("content", [])))
        elif t == "hardBreak":
            parts.append("\n")
        elif t == "inlineImage":
            parts.append(f"[{node.get('alt', 'image')}]")
    return "".join(parts)


def _add_inline_runs(paragraph: Any, inlines: list[dict[str, Any]], font_size_pt: float) -> None:
    if not inlines:
        return
    for node in inlines:
        t = node.get("type")
        if t == "hardBreak":
            run = paragraph.add_run()
            run.text = "\n"
            continue
        if t == "text":
            run = paragraph.add_run()
            run.text = str(node.get("text", ""))
            run.font.size = Pt(font_size_pt)
            styles = node.get("styles") or {}
            if styles.get("bold"):
                run.font.bold = True
            if styles.get("italic"):
                run.font.italic = True
            if styles.get("underline"):
                run.font.underline = True
            if styles.get("code"):
                run.font.name = "Consolas"
            rgb = _rgb_of(styles.get("textColor"))
            if rgb:
                run.font.color.rgb = rgb
        elif t == "wikilink":
            run = paragraph.add_run()
            run.text = str(node.get("text", ""))
            run.font.size = Pt(font_size_pt)
            run.font.underline = True
        elif t == "link":
            run = paragraph.add_run()
            run.text = _plain_inlines(node.get("content", [])) or str(node.get("href", ""))
            run.font.size = Pt(font_size_pt)
            run.font.color.rgb = RGBColor(0x25, 0x63, 0xEB)
            href = str(node.get("href", ""))
            if href.startswith(("http://", "https://", "mailto:")):
                run.hyperlink.address = href


def _append_text_blocks(
    tf: Any,
    blocks: list[dict[str, Any]],
    level: int = 0,
    first_para_used: list[bool] | None = None,
) -> None:
    if first_para_used is None:
        first_para_used = [False]

    def next_para() -> Any:
        if not first_para_used[0]:
            first_para_used[0] = True
            return tf.paragraphs[0]
        return tf.add_paragraph()

    for block in blocks:
        btype = block.get("type", "paragraph")
        if btype in ("image", "table", "codeBlock", "math", "mermaid", "columnList"):
            continue
        p = next_para()
        p.level = min(level, 4)
        p.space_after = Pt(6)
        if btype == "heading":
            _add_inline_runs(p, block.get("content", []), 22)
            for r in p.runs:
                r.font.bold = True
        elif btype in ("bulletListItem", "numberedListItem"):
            r = p.add_run()
            r.text = "• "
            r.font.size = Pt(18)
            _add_inline_runs(p, block.get("content", []), 18)
        elif btype == "checkListItem":
            r = p.add_run()
            r.text = "☑ " if block.get("checked") else "☐ "
            r.font.size = Pt(18)
            _add_inline_runs(p, block.get("content", []), 18)
        elif btype == "quote":
            r = p.add_run()
            r.text = "│ "
            r.font.size = Pt(18)
            r.font.color.rgb = RGBColor(0x78, 0x71, 0x6C)
            _add_inline_runs(p, block.get("content", []), 18)
        elif btype == "frame":
            r = p.add_run()
            r.text = "[Embedded HTML block]"
            r.font.size = Pt(16)
            r.font.italic = True
        elif btype in ("audio", "video", "file"):
            r = p.add_run()
            r.text = f"[Attachment: {block.get('name') or btype}]"
            r.font.size = Pt(16)
        else:
            _add_inline_runs(p, block.get("content", []), 18)

        children = block.get("children") or []
        if children:
            _append_text_blocks(tf, children, level + 1, first_para_used)


def _add_fitted_picture(slide: Any, data: bytes, width_px: int, height_px: int, left: int, top: int, max_w: int, max_h: int) -> None:
    aspect = width_px / max(height_px, 1)
    if max_w / max(max_h, 1) > aspect:
        h = max_h
        w = int(h * aspect)
    else:
        w = max_w
        h = int(w / max(aspect, 0.01))
    slide.shapes.add_picture(io.BytesIO(data), left + (max_w - w) // 2, top + (max_h - h) // 2, width=w, height=h)


def _render_slide_body(
    slide: Any,
    blocks: list[dict[str, Any]],
    asset_paths: dict[str, Path],
    left: int,
    top: int,
    width: int,
    height: int,
) -> None:
    # Handle a single columnList by splitting horizontally.
    if len(blocks) == 1 and blocks[0].get("type") == "columnList":
        cols = blocks[0].get("columns") or []
        if cols:
            total_w = sum(float(c.get("width", 1) or 1) for c in cols) or 1.0
            gap = Inches(0.25)
            usable = width - gap * max(0, len(cols) - 1)
            cursor = left
            for col in cols:
                w = int(usable * (float(col.get("width", 1) or 1) / total_w))
                _render_slide_body(slide, col.get("blocks") or [], asset_paths, cursor, top, w, height)
                cursor += w + gap
            return

    images: list[dict[str, Any]] = []
    tables: list[dict[str, Any]] = []
    codes: list[dict[str, Any]] = []
    text_blocks: list[dict[str, Any]] = []

    for b in blocks:
        bt = b.get("type")
        if bt == "image":
            images.append(b)
        elif bt == "table":
            tables.append(b)
        elif bt in ("codeBlock", "math", "mermaid"):
            codes.append(b)
        elif not _is_blank_block(b):
            text_blocks.append(b)

    has_visual = bool(images or tables or codes)
    if text_blocks and has_visual:
        text_w = int(width * 0.48)
        vis_left = left + text_w + Inches(0.25)
        vis_w = width - text_w - Inches(0.25)
    else:
        text_w = width
        vis_left = left
        vis_w = width

    if text_blocks:
        box = slide.shapes.add_textbox(left, top, text_w, height)
        tf = box.text_frame
        tf.word_wrap = True
        _append_text_blocks(tf, text_blocks)

    if images:
        img_block = images[0]
        asset_id = str(img_block.get("assetId", "")).lower()
        img_path = asset_paths.get(asset_id) if asset_id else None
        prepared = prepare_image_for_office(img_path) if img_path else None
        if prepared:
            _add_fitted_picture(slide, prepared.data, prepared.width_px, prepared.height_px, vis_left, top, vis_w, height)
    elif tables:
        tbl_block = tables[0]
        rows = tbl_block.get("rows") or []
        num_cols = max((len(r) for r in rows), default=0)
        if rows and num_cols > 0:
            shape = slide.shapes.add_table(len(rows), num_cols, vis_left, top, vis_w, min(height, Inches(0.6 * len(rows))))
            tbl = shape.table
            header_rows = int(tbl_block.get("headerRows") or 0)
            for r_idx, row in enumerate(rows):
                for c_idx, cell_data in enumerate(row):
                    if c_idx >= num_cols:
                        break
                    cell = tbl.cell(r_idx, c_idx)
                    p = cell.text_frame.paragraphs[0]
                    _add_inline_runs(p, cell_data.get("content", []), 13)
                    if r_idx < header_rows:
                        for run in p.runs:
                            run.font.bold = True
    elif codes:
        code_block = codes[0]
        code_text = str(code_block.get("tex" if code_block.get("type") == "math" else "code", ""))
        box = slide.shapes.add_textbox(vis_left, top, vis_w, height)
        box.fill.solid()
        box.fill.fore_color.rgb = RGBColor(0xF5, 0xF5, 0xF4)
        tf = box.text_frame
        tf.word_wrap = True
        p = tf.paragraphs[0]
        r = p.add_run()
        r.text = code_text
        r.font.name = "Consolas"
        r.font.size = Pt(13)


def render_pptx(ir: dict[str, Any], asset_paths: dict[str, Path], out_path: Path) -> None:
    prs = Presentation()
    prs.slide_width = SLIDE_W
    prs.slide_height = SLIDE_H
    blank_layout = prs.slide_layouts[6]

    title = str(ir.get("title", "")).strip() or "Untitled"
    slides = split_blocks_to_slides(ir.get("blocks") or [])

    for spec in slides:
        slide = prs.slides.add_slide(blank_layout)
        if spec.kind == "cover":
            non_blank = [b for b in spec.blocks if not _is_blank_block(b)]
            if not non_blank:
                title_box = slide.shapes.add_textbox(MARGIN_X, Inches(2.8), CONTENT_W, Inches(1.8))
                tf = title_box.text_frame
                tf.word_wrap = True
                p = tf.paragraphs[0]
                r = p.add_run()
                r.text = title
                r.font.size = Pt(44)
                r.font.bold = True
            else:
                title_box = slide.shapes.add_textbox(MARGIN_X, Inches(0.65), CONTENT_W, Inches(1.1))
                tf = title_box.text_frame
                tf.word_wrap = True
                p = tf.paragraphs[0]
                r = p.add_run()
                r.text = title
                r.font.size = Pt(36)
                r.font.bold = True
                _render_slide_body(slide, non_blank, asset_paths, MARGIN_X, Inches(1.85), CONTENT_W, Inches(5.0))
        elif spec.kind == "heading" and spec.blocks:
            heading_block = spec.blocks[0]
            body_blocks = [b for b in spec.blocks[1:] if not _is_blank_block(b)]
            heading_text = _plain_inlines(heading_block.get("content", [])) or title
            if not body_blocks:
                title_box = slide.shapes.add_textbox(MARGIN_X, Inches(2.9), CONTENT_W, Inches(1.6))
                tf = title_box.text_frame
                tf.word_wrap = True
                p = tf.paragraphs[0]
                r = p.add_run()
                r.text = heading_text
                r.font.size = Pt(38)
                r.font.bold = True
            else:
                title_box = slide.shapes.add_textbox(MARGIN_X, Inches(0.55), CONTENT_W, Inches(0.95))
                tf = title_box.text_frame
                tf.word_wrap = True
                p = tf.paragraphs[0]
                r = p.add_run()
                r.text = heading_text
                r.font.size = Pt(30)
                r.font.bold = True
                _render_slide_body(slide, body_blocks, asset_paths, MARGIN_X, Inches(1.65), CONTENT_W, Inches(5.25))
        else:
            body_blocks = [b for b in spec.blocks if not _is_blank_block(b)]
            _render_slide_body(slide, body_blocks, asset_paths, MARGIN_X, Inches(0.75), CONTENT_W, Inches(6.0))

    prs.save(str(out_path))

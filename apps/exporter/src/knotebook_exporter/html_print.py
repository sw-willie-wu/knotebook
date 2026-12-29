"""Pure-Python Export IR v1 -> offline print HTML for headless PDF rendering (zero scripts, zero external URLs)."""

from __future__ import annotations

import html
import re
from pathlib import Path
from typing import Any

_NAMED_COLORS = {"gray", "brown", "red", "orange", "yellow", "green", "blue", "purple", "pink"}
_HEX_RE = re.compile(r"^#[0-9a-fA-F]{6}$")

_PRINT_CSS = """
@page { size: A4; margin: 18mm 16mm; }
* { box-sizing: border-box; }
body {
  margin: 0;
  color: #1c1917;
  background: #ffffff;
  font-family: "Noto Sans CJK TC", "Noto Sans TC", "PingFang TC", "Microsoft JhengHei", sans-serif;
  font-size: 11pt;
  line-height: 1.65;
}
h1.kn-title { font-size: 20pt; margin: 0 0 14pt; padding-bottom: 6pt; border-bottom: 1px solid #d6d3d1; }
h1, h2, h3, h4, h5, h6 { line-height: 1.3; margin: 14pt 0 6pt; page-break-after: avoid; }
p { margin: 5pt 0; }
blockquote { margin: 8pt 0; padding: 3pt 10pt; border-left: 3px solid #d6d3d1; color: #57534e; }
hr { border: 0; border-top: 1px solid #d6d3d1; margin: 12pt 0; }
ul, ol { margin: 5pt 0; padding-left: 18pt; }
ul.kn-checklist { list-style: none; padding-left: 2pt; }
code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 9.5pt; background: #f5f5f4; padding: 1pt 3pt; border-radius: 3px; }
pre.kn-code { margin: 8pt 0; padding: 8pt 10pt; background: #f5f5f4; border: 1px solid #e7e5e4; border-radius: 5px; white-space: pre-wrap; word-break: break-word; font-size: 9pt; page-break-inside: avoid; }
pre.kn-code code { background: transparent; padding: 0; }
table { border-collapse: collapse; width: 100%; margin: 8pt 0; page-break-inside: auto; }
tr { page-break-inside: avoid; }
th, td { border: 1px solid #d6d3d1; padding: 5pt 7pt; vertical-align: top; text-align: left; }
th { background: #f5f5f4; font-weight: 600; }
.kn-columns { display: flex; gap: 14pt; align-items: flex-start; margin: 8pt 0; }
.kn-column { min-width: 0; }
.kn-children { margin-left: 16pt; }
.kn-figure { margin: 8pt 0; page-break-inside: avoid; }
.kn-figure img { max-width: 100%; height: auto; display: block; }
.kn-figure figcaption { font-size: 9pt; color: #57534e; margin-top: 3pt; }
.kn-attachment { margin: 6pt 0; padding: 6pt 8pt; border: 1px solid #d6d3d1; border-radius: 4px; background: #fafaf9; font-size: 9.5pt; color: #57534e; }
.kn-tc-gray { color: #787774; } .kn-tc-brown { color: #9f6b53; } .kn-tc-red { color: #d44c47; } .kn-tc-orange { color: #d9730d; }
.kn-tc-yellow { color: #cb912f; } .kn-tc-green { color: #448361; } .kn-tc-blue { color: #337ea9; } .kn-tc-purple { color: #9065b0; } .kn-tc-pink { color: #c14c8a; }
.kn-bg-gray { background-color: #f1f1ef; } .kn-bg-brown { background-color: #f4eeee; } .kn-bg-red { background-color: #fdebec; } .kn-bg-orange { background-color: #fbecdd; }
.kn-bg-yellow { background-color: #fbf3db; } .kn-bg-green { background-color: #edf3ec; } .kn-bg-blue { background-color: #e7f3f8; } .kn-bg-purple { background-color: #f6f3f9; } .kn-bg-pink { background-color: #faf1f5; }
""".strip()


def _esc(text: str) -> str:
    return html.escape(text, quote=True)


def _color_attrs(tc: Any, bc: Any) -> tuple[list[str], list[str]]:
    classes: list[str] = []
    styles: list[str] = []
    if isinstance(tc, str):
        if tc in _NAMED_COLORS:
            classes.append(f"kn-tc-{tc}")
        elif _HEX_RE.match(tc):
            styles.append(f"color:{tc}")
    if isinstance(bc, str):
        if bc in _NAMED_COLORS:
            classes.append(f"kn-bg-{bc}")
        elif _HEX_RE.match(bc):
            styles.append(f"background-color:{bc}")
    return classes, styles


def _render_inlines(inlines: list[dict[str, Any]], asset_paths: dict[str, Path]) -> str:
    out: list[str] = []
    for node in inlines:
        t = node.get("type")
        if t == "hardBreak":
            out.append("<br>")
        elif t == "wikilink":
            out.append(f"<span>{_esc(str(node.get('text', '')))}</span>")
        elif t == "link":
            href = str(node.get("href", ""))
            inner = _render_inlines(node.get("content", []), asset_paths)
            if href.startswith(("http://", "https://", "mailto:")):
                out.append(f'<a href="{_esc(href)}">{inner}</a>')
            else:
                out.append(inner)
        elif t == "inlineImage":
            asset_id = str(node.get("assetId", "")).lower()
            path = asset_paths.get(asset_id) if asset_id else None
            if path:
                w = node.get("width")
                w_attr = f' width="{int(w)}"' if isinstance(w, (int, float)) and w > 0 else ""
                out.append(f'<img src="{_esc(path.as_uri())}" alt="{_esc(str(node.get("alt", "")))}"{w_attr}>')
            else:
                out.append(f"[{_esc(str(node.get('alt', 'image')))}]")
        elif t == "text":
            chunk = _esc(str(node.get("text", ""))).replace("\r\n", "\n").replace("\n", "<br>")
            s = node.get("styles") or {}
            if s.get("code"):
                chunk = f"<code>{chunk}</code>"
            if s.get("bold"):
                chunk = f"<strong>{chunk}</strong>"
            if s.get("italic"):
                chunk = f"<em>{chunk}</em>"
            if s.get("underline"):
                chunk = f"<u>{chunk}</u>"
            if s.get("strike"):
                chunk = f"<s>{chunk}</s>"
            classes, styles = _color_attrs(s.get("textColor"), s.get("backgroundColor"))
            if classes or styles:
                c_attr = f' class="{" ".join(classes)}"' if classes else ""
                s_attr = f' style="{";".join(styles)}"' if styles else ""
                chunk = f"<span{c_attr}{s_attr}>{chunk}</span>"
            out.append(chunk)
    return "".join(out)


def _render_blocks(blocks: list[dict[str, Any]], asset_paths: dict[str, Path], asset_meta: dict[str, dict[str, Any]]) -> str:
    out: list[str] = []
    i = 0
    while i < len(blocks):
        b = blocks[i]
        bt = b.get("type", "paragraph")
        if bt in ("bulletListItem", "numberedListItem", "checkListItem"):
            tag = "ol" if bt == "numberedListItem" else "ul"
            cls = ' class="kn-checklist"' if bt == "checkListItem" else ""
            raw_start = b.get("start") if bt == "numberedListItem" else None
            start_attr = f' start="{int(raw_start)}"' if isinstance(raw_start, int) and raw_start > 1 else ""
            items: list[str] = []
            while i < len(blocks) and blocks[i].get("type") == bt:
                item = blocks[i]
                nested = _render_blocks(item.get("children") or [], asset_paths, asset_meta)
                body = _render_inlines(item.get("content", []), asset_paths)
                if bt == "checkListItem":
                    mark = "☑ " if item.get("checked") else "☐ "
                    items.append(f"<li>{mark}{body}{nested}</li>")
                else:
                    items.append(f"<li>{body}{nested}</li>")
                i += 1
            out.append(f"<{tag}{cls}{start_attr}>{''.join(items)}</{tag}>")
            continue

        nested_kids = b.get("children") or []
        nested_html = f'<div class="kn-children">{_render_blocks(nested_kids, asset_paths, asset_meta)}</div>' if nested_kids else ""
        classes, styles = _color_attrs(b.get("textColor"), b.get("backgroundColor"))
        align = b.get("textAlignment")
        if align in ("center", "right", "justify"):
            styles.append(f"text-align:{align}")
        c_attr = f' class="{" ".join(classes)}"' if classes else ""
        s_attr = f' style="{";".join(styles)}"' if styles else ""

        if bt == "heading":
            lvl = max(1, min(6, int(b.get("level", 1))))
            out.append(f"<h{lvl}{c_attr}{s_attr}>{_render_inlines(b.get('content', []), asset_paths)}</h{lvl}>{nested_html}")
        elif bt == "quote":
            out.append(f"<blockquote{c_attr}{s_attr}>{_render_inlines(b.get('content', []), asset_paths)}{nested_html}</blockquote>")
        elif bt == "divider":
            out.append(f"<hr>{nested_html}")
        elif bt in ("codeBlock", "math", "mermaid"):
            raw = str(b.get("tex" if bt == "math" else "code", ""))
            out.append(f'<pre class="kn-code"><code>{_esc(raw)}</code></pre>{nested_html}')
        elif bt == "frame":
            # Never execute or embed raw /frame HTML in headless PDF rendering.
            out.append(f'<div class="kn-attachment">[Embedded HTML block]</div>{nested_html}')
        elif bt == "table":
            header_rows = int(b.get("headerRows") or 0)
            header_cols = int(b.get("headerCols") or 0)
            rows_html: list[str] = []
            for r_idx, row in enumerate(b.get("rows") or []):
                cells: list[str] = []
                for c_idx, cell in enumerate(row):
                    ctag = "th" if (r_idx < header_rows or c_idx < header_cols) else "td"
                    cc, cs = _color_attrs(cell.get("textColor"), cell.get("backgroundColor"))
                    attrs: list[str] = []
                    if int(cell.get("colspan") or 1) > 1:
                        attrs.append(f'colspan="{int(cell["colspan"])}"')
                    if int(cell.get("rowspan") or 1) > 1:
                        attrs.append(f'rowspan="{int(cell["rowspan"])}"')
                    if cc:
                        attrs.append(f'class="{" ".join(cc)}"')
                    if cs:
                        attrs.append(f'style="{";".join(cs)}"')
                    attr_str = (" " + " ".join(attrs)) if attrs else ""
                    cells.append(f"<{ctag}{attr_str}>{_render_inlines(cell.get('content', []), asset_paths)}</{ctag}>")
                rows_html.append(f"<tr>{''.join(cells)}</tr>")
            out.append(f"<table>{''.join(rows_html)}</table>{nested_html}")
        elif bt == "columnList":
            cols = b.get("columns") or []
            cols_html = [
                f'<div class="kn-column" style="flex:{float(c.get("width", 1) or 1)} 1 0">'
                f"{_render_blocks(c.get('blocks') or [], asset_paths, asset_meta)}</div>"
                for c in cols
            ]
            out.append(f'<div class="kn-columns">{"".join(cols_html)}</div>{nested_html}')
        elif bt == "image":
            # Only render local note-owned assets from the bundle; never fetch external URLs during PDF rendering.
            asset_id = str(b.get("assetId", "")).lower()
            path = asset_paths.get(asset_id) if asset_id else None
            caption = f"<figcaption>{_esc(str(b['caption']))}</figcaption>" if b.get("caption") else ""
            if path:
                w = b.get("previewWidth")
                w_style = f' style="max-width:{int(w)}px"' if isinstance(w, (int, float)) and w > 0 else ""
                out.append(f'<figure class="kn-figure"><img src="{_esc(path.as_uri())}" alt="{_esc(str(b.get("name", "")))}"{w_style}>{caption}</figure>{nested_html}')
            else:
                label = str(b.get("caption") or b.get("name") or "Image")
                out.append(f'<div class="kn-attachment">[Image: {_esc(label)}]</div>{nested_html}')
        elif bt in ("audio", "video", "file"):
            asset_id = str(b.get("assetId", "")).lower()
            meta = asset_meta.get(asset_id, {})
            name = str(b.get("name") or meta.get("fileName") or bt)
            out.append(f'<div class="kn-attachment">[Attachment: {_esc(name)}]</div>{nested_html}')
        else:
            body = _render_inlines(b.get("content", []), asset_paths) or "&nbsp;"
            out.append(f"<p{c_attr}{s_attr}>{body}</p>{nested_html}")
        i += 1
    return "\n".join(out)


def render_print_html(ir: dict[str, Any], asset_paths: dict[str, Path]) -> str:
    """Produces self-contained script-free print HTML referencing only local file:// assets."""
    title = str(ir.get("title", "")).strip() or "Untitled"
    asset_meta = {str(a.get("id", "")).lower(): a for a in (ir.get("assets") or []) if isinstance(a, dict)}
    body = _render_blocks(ir.get("blocks") or [], asset_paths, asset_meta)
    return (
        "<!doctype html>\n"
        '<html lang="zh-Hant">\n'
        "<head>\n"
        '<meta charset="utf-8">\n'
        "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'; img-src file: data:; font-src 'self' data:;\">\n"
        f"<title>{_esc(title)}</title>\n"
        f"<style>{_PRINT_CSS}</style>\n"
        "</head>\n"
        "<body>\n"
        f'<h1 class="kn-title">{_esc(title)}</h1>\n'
        f"{body}\n"
        "</body>\n"
        "</html>\n"
    )

import datetime
import random
import string
import struct
import zipfile
import zlib
from pathlib import Path

import docx
import openpyxl
import pptx
from docx.enum.text import WD_BREAK
from openpyxl.styles import Font
from pptx.util import Inches

from knotebook_extractor.segments import Deadline, ExtractOptions

MIB = 1024 * 1024


class FakeClock:
    def __init__(self, now: float = 0.0, step: float = 0.0):
        self.now = now
        self.step = step

    def __call__(self) -> float:
        value = self.now
        self.now += self.step
        return value


def options(*, max_pages: int = 1000, max_chars: int = 10**9, timeout_ms: int = 600_000, clock=None) -> ExtractOptions:
    return ExtractOptions(ocr="off", max_pages=max_pages, max_chars=max_chars, deadline=Deadline(timeout_ms, clock or FakeClock()))

TABLE_ROWS = (2, 3, 4, 5, 6, 7, 8, 9, 10)
SLIDE_COUNT = 36
SLIDES_WITH_NOTES = frozenset(range(1, 24))
UNBULLETED_SLIDE = 5


def random_letters(n: int, seed: int = 664) -> str:
    # Repeating one character would compress past the ratio limit and be refused before parsing.
    return "".join(random.Random(seed).choices(string.ascii_letters, k=n))


def table_marker(table: int, row: int) -> str:
    return f"t{table}r{row}x"


def docx_with_tables(directory: Path) -> Path:
    d = docx.Document()
    d.add_paragraph("前言 段落")
    for t, rows in enumerate(TABLE_ROWS):
        d.add_heading(f"表格 {t}", level=1 if t % 3 == 0 else 2)
        d.add_paragraph(f"intro {t}")
        if t == 4:
            d.add_heading("deeper heading", level=3)
        table = d.add_table(rows=rows, cols=2)
        for r in range(rows):
            table.cell(r, 0).text = table_marker(t, r)
            table.cell(r, 1).text = f"value {r}"
    path = directory / "tables.docx"
    d.save(path)
    return path


def docx_cjk_spacing(directory: Path) -> Path:
    d = docx.Document()
    d.add_heading("中 文 標題", level=1)
    d.add_paragraph("中 文")
    p = d.add_paragraph("第一行")
    p.runs[0].add_break(WD_BREAK.LINE)
    p.add_run("第二行")
    path = directory / "cjk.docx"
    d.save(path)
    return path


def docx_without_headings(directory: Path, paragraphs: int = 300, length: int = 500) -> Path:
    d = docx.Document()
    for i in range(paragraphs):
        d.add_paragraph(f"p{i:04d} " + "字" * length)
    path = directory / "long.docx"
    d.save(path)
    return path


def docx_with_headings(directory: Path, count: int) -> Path:
    d = docx.Document()
    for i in range(count):
        d.add_heading(f"H{i + 1}", level=1)
    path = directory / f"headings-{count}.docx"
    d.save(path)
    return path


def docx_sections(directory: Path, sections: int, words: int) -> Path:
    d = docx.Document()
    for i in range(sections):
        d.add_heading(f"S{i + 1}", level=1)
        d.add_paragraph(" ".join(f"w{i + 1}" for _ in range(words)))
    path = directory / f"sections-{sections}x{words}.docx"
    d.save(path)
    return path


def docx_with_big_member(directory: Path, size: int) -> Path:
    src = docx_sections(directory, 2, 3)
    path = directory / f"big-member-{size}.docx"
    with zipfile.ZipFile(src) as zin, zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as zout:
        for info in zin.infolist():
            zout.writestr(info, zin.read(info))
        with zout.open(zipfile.ZipInfo("word/media/padding.bin"), "w", force_zip64=True) as f:
            block = bytes(range(256)) * (MIB // 256)
            for _ in range(size // MIB):
                f.write(block)
    return path


def pptx_slides(directory: Path) -> Path:
    prs = pptx.Presentation()
    for n in range(1, SLIDE_COUNT + 1):
        slide = prs.slides.add_slide(prs.slide_layouts[5])
        slide.shapes.title.text = f"投影片 {n}"
        box = slide.shapes.add_textbox(Inches(1), Inches(2), Inches(6), Inches(2))
        if n == UNBULLETED_SLIDE:
            box.text_frame.text = "第一行"
            box.text_frame.add_paragraph().text = "第二行"
        else:
            box.text_frame.text = f"body {n}"
        if n in SLIDES_WITH_NOTES:
            slide.notes_slide.notes_text_frame.text = f"note-{n}-備忘"
    path = directory / "slides.pptx"
    prs.save(path)
    return path


def pptx_custom(directory: Path, name: str, slides: list[str]) -> Path:
    prs = pptx.Presentation()
    for text in slides:
        slide = prs.slides.add_slide(prs.slide_layouts[6])
        box = slide.shapes.add_textbox(Inches(1), Inches(1), Inches(6), Inches(2))
        box.text_frame.text = text
    path = directory / name
    prs.save(path)
    return path


def pptx_with_line_break(directory: Path) -> Path:
    prs = pptx.Presentation()
    slide = prs.slides.add_slide(prs.slide_layouts[6])
    box = slide.shapes.add_textbox(Inches(1), Inches(1), Inches(6), Inches(2))
    para = box.text_frame.paragraphs[0]
    para.add_run().text = "First line"
    para.add_line_break()
    para.add_run().text = "Second line"
    box.text_frame.add_paragraph().text = "<!-- Slide number: 1 -->"
    box.text_frame.add_paragraph().text = "still slide one"
    second = prs.slides.add_slide(prs.slide_layouts[6])
    second.shapes.add_textbox(Inches(1), Inches(1), Inches(6), Inches(2)).text_frame.text = "slide two"
    path = directory / "line-break.pptx"
    prs.save(path)
    return path


def xlsx_cells(directory: Path) -> Path:
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "資料"
    ws["A1"] = "台北"
    ws["B1"] = "部\n署"
    ws["A2"] = "台中"
    ws["A3"] = 112
    ws["B3"] = 3.25
    ws["D3"] = "after blank"
    ws["A4"] = "甲"
    ws["B4"] = "乙"
    ws["A6"] = "merged"
    ws.merge_cells("A6:C6")
    ws["A7"] = datetime.datetime(2024, 1, 2)
    ws["B7"] = datetime.datetime(2024, 1, 2, 3, 4, 5)
    ws["C7"] = True
    # A styled cell without a value comes back as a trailing empty cell.
    ws["E1"].font = Font(bold=True)
    second = wb.create_sheet("第二頁")
    second["A1"] = "second sheet"
    written = directory / "cells-as-written.xlsx"
    wb.save(written)
    # openpyxl writes 112.0 as "112"; other writers store integral numbers as "112.0".
    with zipfile.ZipFile(written) as zf:
        sheet = zf.read("xl/worksheets/sheet1.xml").decode()
    assert sheet.count("<v>112</v>") == 1
    return rewrite_member(written, directory / "cells.xlsx", {"xl/worksheets/sheet1.xml": sheet.replace("<v>112</v>", "<v>112.0</v>")})


def xlsx_rows(directory: Path, name: str, sheets: dict[str, list[list]]) -> Path:
    wb = openpyxl.Workbook()
    wb.remove(wb.active)
    for title, rows in sheets.items():
        ws = wb.create_sheet(title)
        for row in rows:
            ws.append(row)
    path = directory / name
    wb.save(path)
    return path


# Bombs and malicious parts. Each zip trips one rule only and stays small on disk.


def zip_bomb_docx(directory: Path) -> Path:
    path = directory / "bomb.docx"
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("[Content_Types].xml", CONTENT_TYPES)
        with zf.open("word/document.xml", "w", force_zip64=True) as f:
            block = bytes(MIB)
            for _ in range(1024):
                f.write(block)
    return path


def ratio_zip(directory: Path) -> Path:
    path = directory / "ratio.zip"
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("zeros.bin", bytes(MIB))
    return path


def file_count_zip(directory: Path, count: int) -> Path:
    path = directory / f"count-{count}.zip"
    with zipfile.ZipFile(path, "w", zipfile.ZIP_STORED) as zf:
        for i in range(count):
            zf.writestr(f"f{i}.txt", b"")
    return path


def total_size_zip(directory: Path, declared: int) -> Path:
    path = directory / "total.zip"
    with zipfile.ZipFile(path, "w", zipfile.ZIP_STORED) as zf:
        zf.writestr("big.bin", bytes(2 * MIB))
    raw = bytearray(path.read_bytes())
    local = raw.find(b"PK\x03\x04")
    central = raw.find(b"PK\x01\x02")
    assert local == 0 and central > 0
    struct.pack_into("<I", raw, local + 22, declared)
    struct.pack_into("<I", raw, central + 24, declared)
    path.write_bytes(raw)
    return path


def large_sheet_zip(directory: Path, size: int) -> Path:
    # Deflate only finds repeats within 32 KiB, so a repeated 1 MiB block of rows with random values
    # compresses about as well as a real sheet (some 20 times), well under the ratio limit.
    rng = random.Random(664)
    rows = []
    while sum(map(len, rows)) < MIB:
        rows.append(f'<row><c t="inlineStr"><is><t>{rng.randrange(100):02d}</t></is></c></row>'.encode())
    block = b"".join(rows)
    path = directory / "large-sheet.xlsx"
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED, compresslevel=1) as zf:
        zf.writestr("[Content_Types].xml", CONTENT_TYPES)
        with zf.open("xl/worksheets/sheet1.xml", "w", force_zip64=True) as f:
            f.write(b'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n')
            f.write(b'<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>')
            for _ in range(size // len(block)):
                f.write(block)
            f.write(b"</sheetData></worksheet>")
    return path


CONTENT_TYPES = (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    '<Default Extension="xml" ContentType="application/xml"/></Types>'
)

BILLION_LAUGHS = (
    '<?xml version="1.0"?>\n'
    "<!DOCTYPE lolz [\n"
    '<!ENTITY lol "lol">\n'
    + "".join(f'<!ENTITY lol{i} "{("&lol" + (str(i - 1) if i > 1 else "") + ";") * 10}">\n' for i in range(1, 10))
    + "]>\n"
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
    "<w:body><w:p><w:r><w:t>&lol9;</w:t></w:r></w:p></w:body></w:document>"
)

EXTERNAL_ENTITY = (
    '<?xml version="1.0"?>\n'
    '<!DOCTYPE w:document [<!ENTITY ext SYSTEM "file:///etc/hostname">]>\n'
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
    "<w:body><w:p><w:r><w:t>&ext;</w:t></w:r></w:p></w:body></w:document>"
)


def rewrite_member(src: Path, dst: Path, replace: dict[str, bytes | str], add: dict[str, bytes | str] | None = None) -> Path:
    with zipfile.ZipFile(src) as zin, zipfile.ZipFile(dst, "w", zipfile.ZIP_DEFLATED) as zout:
        for info in zin.infolist():
            data = replace.get(info.filename, zin.read(info))
            zout.writestr(info.filename, data)
        for name, data in (add or {}).items():
            zout.writestr(name, data)
    return dst


def billion_laughs_docx(directory: Path) -> Path:
    src = docx_sections(directory, 1, 1)
    return rewrite_member(src, directory / "laughs.docx", {"word/document.xml": BILLION_LAUGHS})


def external_entity_docx(directory: Path) -> Path:
    src = docx_sections(directory, 1, 1)
    return rewrite_member(src, directory / "external.docx", {"word/document.xml": EXTERNAL_ENTITY})


def doctype_only_docx(directory: Path) -> Path:
    src = docx_sections(directory, 1, 1)
    with zipfile.ZipFile(src) as zf:
        types = zf.read("[Content_Types].xml").decode()
    head, sep, rest = types.partition("<Types")
    assert sep
    return rewrite_member(src, directory / "doctype.docx", {"[Content_Types].xml": head + "<!DOCTYPE Types>" + sep + rest})


def doctype_in_unlisted_part_docx(directory: Path) -> Path:
    src = docx_sections(directory, 1, 1)
    return rewrite_member(src, directory / "unlisted.docx", {}, add={"word/settings.bin": BILLION_LAUGHS})


def deeply_nested_docx(directory: Path, depth: int) -> Path:
    src = docx_sections(directory, 1, 1)
    # Distinct names keep the part under the compression ratio limit.
    nested = (
        '<?xml version="1.0"?>\n'
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'
        + "".join(f"<n{i}>" for i in range(depth))
        + "".join(f"</n{i}>" for i in reversed(range(depth)))
        + "</w:body></w:document>"
    )
    return rewrite_member(src, directory / f"nested-{depth}.docx", {"word/document.xml": nested})


def broken_before_root_docx(directory: Path) -> Path:
    src = docx_sections(directory, 1, 1)
    return rewrite_member(src, directory / "broken.docx", {"word/document.xml": "<<not xml"})


def _central_entries(raw: bytearray):
    eocd = raw.rfind(b"PK\x05\x06")
    pos = struct.unpack_from("<I", raw, eocd + 16)[0]
    while raw[pos : pos + 4] == b"PK\x01\x02":
        name_len, extra_len, comment_len = struct.unpack_from("<HHH", raw, pos + 28)
        name = bytes(raw[pos + 46 : pos + 46 + name_len]).decode()
        local = struct.unpack_from("<I", raw, pos + 42)[0]
        yield name, pos, local
        pos += 46 + name_len + extra_len + comment_len


def patch_member(
    path: Path,
    target: str,
    *,
    file_size: int | None = None,
    crc: int | None = None,
    flags: int = 0,
    local_name: str | None = None,
    corrupt_data: bool = False,
) -> Path:
    raw = bytearray(path.read_bytes())
    found = False
    for name, central, local in _central_entries(raw):
        if name != target:
            continue
        found = True
        if file_size is not None:
            struct.pack_into("<I", raw, central + 24, file_size)
            struct.pack_into("<I", raw, local + 22, file_size)
        if crc is not None:
            struct.pack_into("<I", raw, central + 16, crc)
            struct.pack_into("<I", raw, local + 14, crc)
        if flags:
            struct.pack_into("<H", raw, central + 8, struct.unpack_from("<H", raw, central + 8)[0] | flags)
            struct.pack_into("<H", raw, local + 6, struct.unpack_from("<H", raw, local + 6)[0] | flags)
        if local_name is not None:
            encoded = local_name.encode()
            assert len(encoded) == len(target.encode())
            raw[local + 30 : local + 30 + len(encoded)] = encoded
        if corrupt_data:
            name_len, extra_len = struct.unpack_from("<HH", raw, local + 26)
            start = local + 30 + name_len + extra_len
            raw[start : start + 8] = b"\xff" * 8
    assert found, target
    path.write_bytes(bytes(raw))
    return path


def lying_member(src: Path, dst: Path, target: str, head: bytes, declared: int, filler: int = 64 * MIB) -> Path:
    """`target` really inflates to `head` plus `filler` spaces, but its headers declare `declared` bytes and
    carry the CRC of that declared prefix, as a forged file would."""
    with zipfile.ZipFile(src) as zin, zipfile.ZipFile(dst, "w", zipfile.ZIP_DEFLATED) as zout:
        for info in zin.infolist():
            if info.filename != target:
                zout.writestr(info.filename, zin.read(info))
        with zout.open(target, "w", force_zip64=False) as f:
            f.write(head)
            spaces = b" " * MIB
            for _ in range(filler // MIB):
                f.write(spaces)
    prefix = (head + b" " * declared)[:declared]
    return patch_member(dst, target, file_size=declared, crc=zlib.crc32(prefix))


SVG_WITH_DOCTYPE = (
    b'<?xml version="1.0" encoding="UTF-8"?>\n'
    b'<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n'
    b'<svg version="1.1" xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>\n'
)


def with_content_type(types_xml: bytes, element: str) -> bytes:
    return types_xml.replace(b"</Types>", element.encode() + b"</Types>")


def add_members(src: Path, dst: Path, members: dict[str, bytes], types: tuple[str, ...] = ()) -> Path:
    with zipfile.ZipFile(src) as zf:
        content_types = zf.read("[Content_Types].xml")
    for element in types:
        content_types = with_content_type(content_types, element)
    return rewrite_member(src, dst, {"[Content_Types].xml": content_types}, add=members)


def move_main_document(src: Path, dst: Path, new_name: str, content: str, content_type: str | None) -> Path:
    """Moves word/document.xml to `new_name` and points the package relationship at it."""
    with zipfile.ZipFile(src) as zf:
        members = {i.filename: zf.read(i) for i in zf.infolist()}
    members.pop("word/document.xml")
    members["_rels/.rels"] = members["_rels/.rels"].replace(b"word/document.xml", new_name.encode())
    types = members["[Content_Types].xml"]
    main = b'<Override PartName="/word/document.xml"'
    start = types.index(main)
    end = types.index(b"/>", start) + 2
    override = b"" if content_type is None else f'<Override PartName="/{new_name}" ContentType="{content_type}"/>'.encode()
    members["[Content_Types].xml"] = types[:start] + override + types[end:]
    members[new_name] = content.encode() if isinstance(content, str) else content
    with zipfile.ZipFile(dst, "w", zipfile.ZIP_DEFLATED) as zout:
        for name, data in members.items():
            zout.writestr(name, data)
    return dst


def docx_escapes(directory: Path) -> Path:
    d = docx.Document()
    d.add_heading("snake_case and *stars* # x", level=1)
    d.add_paragraph("# not a heading")
    d.add_paragraph("## not one either")
    d.add_paragraph(r"body snake_case *stars* D:\temp back\_slash [link] <tag> 1. item")
    d.add_table(rows=1, cols=1).cell(0, 0).text = "cell_name|x"
    path = directory / "escapes.docx"
    d.save(path)
    return path


def pptx_escapes(directory: Path) -> Path:
    prs = pptx.Presentation()
    slide = prs.slides.add_slide(prs.slide_layouts[5])
    slide.shapes.title.text = "T snake_case"
    slide.shapes.add_textbox(Inches(1), Inches(1), Inches(3), Inches(1)).text_frame.text = r"raw snake_case *x* a\_b"
    slide.shapes.add_table(1, 1, Inches(1), Inches(3), Inches(4), Inches(1)).table.cell(0, 0).text = "cell_name *s*"
    path = directory / "escapes.pptx"
    prs.save(path)
    return path


def svg_with_subset(subset: str) -> bytes:
    return (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd" [\n'
        f"{subset}\n]>\n"
        '<svg version="1.1" xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>\n'
    ).encode()


# The header Illustrator writes when it keeps its editing data: one plain entity per namespace.
SVG_ILLUSTRATOR = (
    '<?xml version="1.0" encoding="utf-8"?>\n'
    "<!-- Generator: Adobe Illustrator 15.0.0, SVG Export Plug-In  -->\n"
    '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd" [\n'
    '\t<!ENTITY ns_flows "http://ns.adobe.com/Flows/1.0/">\n'
    '\t<!ENTITY ns_extend "http://ns.adobe.com/Extensibility/1.0/">\n'
    '\t<!ENTITY ns_ai "http://ns.adobe.com/AdobeIllustrator/10.0/">\n'
    '\t<!ENTITY ns_graphs "http://ns.adobe.com/Graphs/1.0/">\n'
    "]>\n"
    '<svg version="1.1" xmlns="http://www.w3.org/2000/svg" xmlns:x="&ns_extend;" xmlns:i="&ns_ai;" '
    'xmlns:graph="&ns_graphs;" width="10" height="10"><rect width="10" height="10"/></svg>\n'
)


def with_content_types_last(src: Path, dst: Path) -> Path:
    with zipfile.ZipFile(src) as zin, zipfile.ZipFile(dst, "w", zipfile.ZIP_DEFLATED) as zout:
        infos = sorted(zin.infolist(), key=lambda i: i.filename == "[Content_Types].xml")
        for info in infos:
            zout.writestr(info.filename, zin.read(info))
    return dst

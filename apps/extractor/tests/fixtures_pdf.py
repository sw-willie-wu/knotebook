from pathlib import Path

from PIL import Image, ImageDraw, ImageFont
from reportlab.lib.utils import ImageReader
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.cidfonts import UnicodeCIDFont
from reportlab.pdfgen import canvas

# A CID font that reportlab references without embedding: no font file is shipped with the tests.
CJK_FONT = "MSung-Light"
A4 = (595.0, 842.0)
A4_LANDSCAPE = (842.0, 595.0)
A3 = (842.0, 1191.0)
SMALL = (200.0, 200.0)

TWO_COLUMN_PAGE = 2
LEFT_MARK = "左欄甲"
RIGHT_MARK = "右欄乙"
TABLE_PAGE = 3
TABLE_CELLS = (("品名", "數量", "單價"), ("蘋果", "十二", "三十"), ("香蕉", "二十", "十五"))

SCANNED_WORDS = ("KNOTEBOOK", "EXTRACTOR")
TEXT_PAGE_FORMAT = "page {:04d} of the text layer fixture"


class PdfFiles:
    def __init__(self, factory):
        self._factory = factory
        self._built: dict[str, Path] = {}

    def _build(self, name: str, write) -> str:
        if name not in self._built:
            path = self._factory.mktemp("pdf") / f"{name}.pdf"
            write(path)
            self._built[name] = path
        return str(self._built[name])

    def cjk_86(self) -> str:
        return self._build("cjk_86", _write_cjk_86)

    def scanned_2(self) -> str:
        return self._build("scanned_2", lambda p: _write_scanned(p, SCANNED_WORDS))

    def scanned_blank(self) -> str:
        return self._build("scanned_blank", lambda p: _write_scanned(p, ("",)))

    def mixed(self, kinds: str, pagesize: tuple[float, float] = SMALL) -> str:
        """`T` is a page with a text layer, `S` a page with only an image."""
        return self._build(f"mixed_{kinds}_{pagesize[0]:g}x{pagesize[1]:g}", lambda p: _write_mixed(p, kinds, pagesize))

    def sized_scans(self, sizes: tuple[tuple[float, float], ...]) -> str:
        name = "sized_" + "_".join(f"{w:g}x{h:g}" for w, h in sizes)
        return self._build(name, lambda p: _write_sized_scans(p, sizes))

    def text_pages(self, n: int) -> str:
        return self._build(f"text_{n}", lambda p: _write_text_pages(p, n))

    def blank_pages(self, n: int) -> str:
        return self._build(f"blank_{n}", lambda p: _write_blank_pages(p, n))

    def long_page(self) -> str:
        return self._build("long_page", _write_long_page)

    def encrypted(self) -> str:
        return self._build("encrypted", _write_encrypted)

    def garbage(self) -> str:
        return self._build("garbage", lambda p: p.write_bytes(b"this is not a PDF document\n" * 200))

    def truncated(self) -> str:
        def write(path: Path) -> None:
            data = Path(self.text_pages(3)).read_bytes()
            path.write_bytes(data[: len(data) // 2])

        return self._build("truncated", write)

    def for_render(self) -> str:
        return self._build("for_render", _write_for_render)

    def long_then_short(self) -> str:
        return self._build("long_then_short", _write_long_then_short)

    def dangling_kid(self) -> str:
        """Three pages; the second /Kids entry points at an object that does not exist."""
        return self._build("dangling_kid", lambda p: p.write_bytes(_raw_pdf(_page_tree("[3 0 R 9 0 R 4 0 R]", 3))))

    def all_kids_dangling(self) -> str:
        """Two pages in /Count, but both /Kids entries point at objects that do not exist."""
        return self._build("all_kids_dangling", lambda p: p.write_bytes(_raw_pdf(_page_tree("[8 0 R 9 0 R]", 2))))

    def count_over(self) -> str:
        """Two real pages, but /Count says four."""
        return self._build("count_over", lambda p: p.write_bytes(_raw_pdf(_page_tree("[3 0 R 4 0 R]", 4))))

    def zero_width_text(self) -> str:
        """One page whose only text maps to U+200B, U+FEFF and U+FFFD."""
        return self._build("zero_width_text", lambda p: p.write_bytes(_raw_pdf(_zero_width_objects())))


_shared: PdfFiles | None = None


def pdf_files(factory) -> PdfFiles:
    global _shared
    if _shared is None:
        _shared = PdfFiles(factory)
    return _shared


def _cjk_canvas(path: Path) -> canvas.Canvas:
    pdfmetrics.registerFont(UnicodeCIDFont(CJK_FONT))
    return canvas.Canvas(str(path), pagesize=A4)


def _write_cjk_86(path: Path) -> None:
    c = _cjk_canvas(path)
    for n in range(1, 87):
        c.setFont(CJK_FONT, 12)
        if n == 1:
            c.drawString(72, 760, "本文件說明系統部")
            c.drawString(72, 744, "署的步驟與注意事項。")
        elif n == TWO_COLUMN_PAGE:
            for i, (left, right) in enumerate(((f"{LEFT_MARK}的內容", f"{RIGHT_MARK}的內容"), ("左側第二行", "右側第二行"))):
                c.drawString(72, 760 - 16 * i, left)
                c.drawString(320, 760 - 16 * i, right)
        elif n == TABLE_PAGE:
            xs = [72, 200, 328, 456]
            ys = [700, 676, 652, 628]
            c.grid(xs, ys)
            for r, row in enumerate(TABLE_CELLS):
                for col, cell in enumerate(row):
                    c.drawString(xs[col] + 8, ys[r] - 17, cell)
        else:
            c.drawString(72, 760, f"第{n}頁的內容，用來測試搜尋。")
        c.drawString(72, 60, f"頁尾{n}")
        c.showPage()
    c.save()


def _scan_image(word: str) -> Image.Image:
    # 100 dpi keeps the files small; OCR renders the page at its own resolution anyway.
    img = Image.new("L", (827, 1169), 255)
    if word:
        ImageDraw.Draw(img).text((80, 200), word, fill=0, font=ImageFont.load_default(size=72))
    return img


def _write_scanned(path: Path, words: tuple[str, ...]) -> None:
    pages = [_scan_image(w) for w in words]
    pages[0].save(path, "PDF", save_all=True, append_images=pages[1:], resolution=100)


def _small_image() -> ImageReader:
    img = Image.new("L", (40, 40), 255)
    ImageDraw.Draw(img).rectangle((10, 10, 30, 30), fill=0)
    return ImageReader(img)


def _write_mixed(path: Path, kinds: str, pagesize: tuple[float, float]) -> None:
    c = canvas.Canvas(str(path), pagesize=pagesize)
    image = _small_image()
    for n, kind in enumerate(kinds, start=1):
        if kind == "T":
            c.setFont("Helvetica", 10)
            c.drawString(10, pagesize[1] - 30, TEXT_PAGE_FORMAT.format(n))
        elif kind == "S":
            c.drawImage(image, 20, 20, width=80, height=80)
        else:
            raise ValueError(kind)
        c.showPage()
    c.save()


def _write_sized_scans(path: Path, sizes: tuple[tuple[float, float], ...]) -> None:
    c = canvas.Canvas(str(path))
    image = _small_image()
    for size in sizes:
        c.setPageSize(size)
        c.drawImage(image, 20, 20, width=80, height=80)
        c.showPage()
    c.save()


def _write_text_pages(path: Path, n: int) -> None:
    c = canvas.Canvas(str(path), pagesize=SMALL)
    for i in range(1, n + 1):
        c.setFont("Helvetica", 8)
        c.drawString(10, 100, TEXT_PAGE_FORMAT.format(i))
        c.showPage()
    c.save()


def _write_blank_pages(path: Path, n: int) -> None:
    c = canvas.Canvas(str(path), pagesize=(50, 50))
    for _ in range(n):
        c.showPage()
    c.save()


def _write_long_page(path: Path, then_short: bool = False) -> None:
    c = canvas.Canvas(str(path), pagesize=A4)
    c.setFont("Helvetica", 1)
    for i in range(120):
        c.drawString(20, 800 - 6 * i, "x" * 1000)
    c.showPage()
    if then_short:
        c.setFont("Helvetica", 10)
        c.drawString(20, 800, TEXT_PAGE_FORMAT.format(2))
        c.showPage()
    c.save()


def _write_encrypted(path: Path) -> None:
    c = canvas.Canvas(str(path), pagesize=SMALL, encrypt="secret")
    c.drawString(10, 100, "locked")
    c.showPage()
    c.save()


def _write_long_then_short(path: Path) -> None:
    _write_long_page(path, then_short=True)


RAW_PAGE_TEXT = "readable page"


def _raw_pdf(objects: dict[int, bytes]) -> bytes:
    # Written by hand: reportlab and pypdfium2 only produce well-formed page trees.
    out = bytearray(b"%PDF-1.7\n")
    offsets = {}
    for n in sorted(objects):
        offsets[n] = len(out)
        out += f"{n} 0 obj\n".encode() + objects[n] + b"\nendobj\n"
    size = max(objects) + 1
    xref = len(out)
    out += f"xref\n0 {size}\n0000000000 65535 f \n".encode()
    for n in range(1, size):
        out += f"{offsets[n]:010d} 00000 n \n".encode() if n in offsets else b"0000000000 65535 f \n"
    out += f"trailer\n<< /Size {size} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode()
    return bytes(out)


def _stream(data: bytes) -> bytes:
    return f"<< /Length {len(data)} >>\nstream\n".encode() + data + b"\nendstream"


def _raw_page(contents: int, font: int) -> bytes:
    return (
        f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Contents {contents} 0 R "
        f"/Resources << /Font << /F1 {font} 0 R >> >> >>"
    ).encode()


def _page_tree(kids: str, count: int) -> dict[int, bytes]:
    return {
        1: b"<< /Type /Catalog /Pages 2 0 R >>",
        2: f"<< /Type /Pages /Kids {kids} /Count {count} >>".encode(),
        3: _raw_page(5, 6),
        4: _raw_page(5, 6),
        5: _stream(f"BT /F1 12 Tf 20 200 Td ({RAW_PAGE_TEXT}) Tj ET".encode()),
        6: b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    }


def _zero_width_objects() -> dict[int, bytes]:
    to_unicode = (
        b"/CIDInit /ProcSet findresource begin 12 dict begin begincmap\n"
        b"/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n"
        b"/CMapName /Adobe-Identity-UCS def /CMapType 2 def\n"
        b"1 begincodespacerange <00> <FF> endcodespacerange\n"
        b"3 beginbfchar\n<41> <200B>\n<42> <FEFF>\n<43> <FFFD>\nendbfchar\n"
        b"endcmap CMapName currentdict /CMap defineresource pop end end"
    )
    return {
        1: b"<< /Type /Catalog /Pages 2 0 R >>",
        2: b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        3: _raw_page(4, 5),
        4: _stream(b"BT /F1 24 Tf 72 200 Td (ABC) Tj ET"),
        5: b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /ToUnicode 6 0 R >>",
        6: _stream(to_unicode),
    }


def _write_for_render(path: Path) -> None:
    c = canvas.Canvas(str(path))
    for size in (A4, A4_LANDSCAPE, SMALL):
        c.setPageSize(size)
        c.drawString(20, 20, "render")
        c.showPage()
    c.save()

import os
from dataclasses import dataclass

import pypdfium2 as pdfium
import pypdfium2.raw as pdfium_c

from .contract import MAX_SEGMENT_UNITS, MAX_SEGMENTS
from .normalize import normalize_text
from .ocr import OcrEngine, render_scale
from .segments import (
    Budget,
    Deadline,
    ExtractError,
    ExtractOptions,
    ExtractResult,
    Progress,
    Segment,
    Truncation,
    truncate_utf16,
    utf16_len,
)

# The worker is killed at the full time limit and the page it is on is lost, so a page is not started
# when less time is left than this many times the slowest page of the same pass.
SLOW_PAGE_MARGIN = 1.5

# PDFium keeps what it read of every page until the document is closed, even after the page is.
REOPEN_PAGES = 50
REOPEN_GROWTH = 128 * 1024 * 1024


def open_pdf(path: str) -> pdfium.PdfDocument:
    try:
        return pdfium.PdfDocument(path)
    except pdfium.PdfiumError as e:
        if e.err_code in (pdfium_c.FPDF_ERR_PASSWORD, pdfium_c.FPDF_ERR_SECURITY):
            raise ExtractError(422, "encrypted", "the PDF is password protected") from None
        raise ExtractError(422, "unreadable", "the file could not be opened as a PDF") from None


def _resident_bytes() -> int:
    with open("/proc/self/statm") as f:
        return int(f.read().split()[1]) * os.sysconf("SC_PAGE_SIZE")


class _ReopeningPdf:
    def __init__(self, path: str):
        self._path = path
        self._open()

    def _open(self) -> None:
        self._doc = open_pdf(self._path)
        self._pages = 0
        self._resident = _resident_bytes()

    def __len__(self) -> int:
        return len(self._doc)

    def for_next_page(self) -> pdfium.PdfDocument:
        if self._pages >= REOPEN_PAGES or _resident_bytes() - self._resident >= REOPEN_GROWTH:
            self._doc.close()
            try:
                self._open()
            # The file was readable a moment ago, so this says nothing about the file: answer as if the worker had
            # died, which keeps the pages already reported.
            except Exception:  # noqa: BLE001
                raise ExtractError(422, "worker_killed", "the PDF could not be opened again") from None
        self._pages += 1
        return self._doc

    def close(self) -> None:
        self._doc.close()


@dataclass
class _Page:
    number: int
    source: str
    text: str

    def segment(self) -> Segment:
        return Segment("page", self.number, "", "text", self.source, self.text)


class _Reporter:
    def __init__(self, opts: ExtractOptions, page_count: int, truncations: list[Truncation], warnings: list[tuple[str, str]]):
        self._report = opts.report
        self._page_count = page_count
        self._truncations = truncations
        self._warnings = warnings
        self._warnings_sent = 0

    def page_read(self, page: _Page, next_page: int | None) -> None:
        if self._report is None:
            return
        new = self._warnings[self._warnings_sent :]
        self._warnings_sent = len(self._warnings)
        self._report(Progress(page.segment(), self._page_count, next_page, list(self._truncations), new))


class _Pacer:
    def __init__(self, deadline: Deadline):
        self._deadline = deadline
        self._slowest = 0.0
        self._started_with = 0.0

    def may_start(self) -> bool:
        left = self._deadline.remaining_s()
        if self._deadline.soft_expired() or left < SLOW_PAGE_MARGIN * self._slowest:
            return False
        self._started_with = left
        return True

    def finished(self) -> None:
        # Timed through the deadline so that page times and the deadline always read the same clock.
        self._slowest = max(self._slowest, self._started_with - self._deadline.remaining_s())


def extract_pdf(path: str, opts: ExtractOptions, engine: OcrEngine | None) -> ExtractResult:
    doc = _ReopeningPdf(path)
    try:
        return _extract(doc, opts, engine)
    finally:
        doc.close()


def _extract(doc: _ReopeningPdf, opts: ExtractOptions, engine: OcrEngine | None) -> ExtractResult:
    page_count = len(doc)
    truncations: list[Truncation] = []
    warnings: list[tuple[str, str]] = []
    if page_count > opts.max_pages:
        truncations.append(Truncation("max_pages", "page", opts.max_pages + 1))
    if page_count > MAX_SEGMENTS and opts.max_pages > MAX_SEGMENTS:
        truncations.append(Truncation("max_segments", "page", MAX_SEGMENTS + 1))

    budget = Budget(opts.max_chars)
    pages: list[_Page] = []
    without_text: list[_Page] = []
    pacer = _Pacer(opts.deadline)
    reporter = _Reporter(opts, page_count, truncations, warnings)
    stopped = False
    # Whoever asks for later pages only has text from the ones before, so the PDF is usable even if none of these loads.
    loaded_any = opts.from_page > 1
    last = min(page_count, opts.max_pages, MAX_SEGMENTS)
    for index in range(opts.from_page - 1, last):
        number = index + 1
        if not pacer.may_start():
            if not pages:
                raise ExtractError(422, "timeout", "the time limit was reached before the first page")
            truncations.append(Truncation("time", "page", number))
            stopped = True
            break
        raw = _text_layer(doc.for_next_page(), index)
        loaded_any = loaded_any or raw is not None
        text = normalize_text(raw or "", mode="layout")
        pacer.finished()
        if _has_text(text):
            text, stopped = budget.take(_cap(text, number, warnings))
            page = _Page(number, "text_layer", text)
            if stopped:
                truncations.append(Truncation("max_chars", "page", number, partial=True))
        else:
            page = _Page(number, "none", "")
            without_text.append(page)
        pages.append(page)
        if stopped:
            next_page = None
        elif number < last:
            next_page = number + 1
        else:
            next_page = without_text[0].number if without_text and opts.ocr == "auto" and engine is not None else None
        reporter.page_read(page, next_page)
        if stopped:
            break
    # Pages that load without text are a scan; pages that do not load at all are not a usable PDF.
    if pages and not loaded_any:
        raise ExtractError(422, "unreadable", "no page of the PDF could be loaded")

    # OCR gets only what the text layer left, and only once every text-layer page is in.
    if not stopped and without_text and opts.ocr == "auto":
        if engine is None:
            warnings.append(("ocr_unavailable", "OCR was requested but this extractor has no OCR engine"))
        else:
            _ocr_pass(doc, without_text, engine, budget, opts.deadline, truncations, warnings, reporter)

    return ExtractResult(
        page_count=page_count,
        segments=[p.segment() for p in pages],
        pages_without_text=[p.number for p in without_text],
        truncations=truncations,
        warnings=warnings,
    )


def _ocr_pass(
    doc: _ReopeningPdf,
    pages: list[_Page],
    engine: OcrEngine,
    budget: Budget,
    deadline: Deadline,
    truncations: list[Truncation],
    warnings: list[tuple[str, str]],
    reporter: _Reporter,
) -> None:
    pacer = _Pacer(deadline)
    for i, page in enumerate(pages):
        next_page = pages[i + 1].number if i + 1 < len(pages) else None
        # Checked before the engine runs: a page started with nothing left would be stored as an empty OCR page.
        if budget.exhausted:
            truncations.append(Truncation("max_chars", "page", page.number))
            return
        if not pacer.may_start():
            truncations.append(Truncation("time", "page", page.number))
            return
        # Outside the try below: a failure to reopen the file must not be taken for a failed page.
        pdf = doc.for_next_page()
        try:
            raw = _recognize(pdf, page.number - 1, engine)
        # Any engine failure fails only this page, including running out of address space under RLIMIT_AS,
        # which onnxruntime raises as an exception rather than the process being killed.
        except Exception as e:  # noqa: BLE001
            warnings.append(("ocr_page_failed", f"OCR failed on page {page.number} ({type(e).__name__})"))
            reporter.page_read(page, next_page)
            continue
        finally:
            pacer.finished()
        text, cut = budget.take(_cap(normalize_text(raw, mode="layout"), page.number, warnings))
        page.source = "ocr"
        page.text = text
        if cut:
            truncations.append(Truncation("max_chars", "page", page.number, partial=True))
        reporter.page_read(page, None if cut else next_page)
        if cut:
            return


def _text_layer(doc: pdfium.PdfDocument, index: int) -> str | None:
    # None for a page pdfium cannot load (a broken page tree entry). It is treated like a page without a text
    # layer, so the readable pages are kept; the OCR pass then fails on it as a single page.
    try:
        page = doc[index]
    except pdfium.PdfiumError:
        return None
    try:
        textpage = page.get_textpage()
        try:
            return textpage.get_text_range()
        finally:
            textpage.close()
    except pdfium.PdfiumError:
        return ""
    finally:
        page.close()


# str.strip() keeps these, but a layer made only of them has nothing to search, so the page still goes to OCR.
_INVISIBLE = str.maketrans("", "", "\u200b\ufeff\ufffd")


def _has_text(text: str) -> bool:
    return bool(text.translate(_INVISIBLE).strip())


def _recognize(doc: pdfium.PdfDocument, index: int, engine: OcrEngine) -> str:
    page = doc[index]
    try:
        image = page.render(scale=render_scale(*page.get_size())).to_pil().convert("RGB")
    finally:
        page.close()
    return engine.recognize(image)


def _cap(text: str, number: int, warnings: list[tuple[str, str]]) -> str:
    if utf16_len(text) <= MAX_SEGMENT_UNITS:
        return text
    warnings.append(("segment_truncated", f"page {number} text was cut to {MAX_SEGMENT_UNITS} UTF-16 code units"))
    return truncate_utf16(text, MAX_SEGMENT_UNITS)

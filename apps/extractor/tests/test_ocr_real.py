import re

import pytest

from knotebook_extractor import pdf
from knotebook_extractor.ocr import engine_label, load_engine
from knotebook_extractor.pdf import extract_pdf
from knotebook_extractor.segments import Deadline, ExtractOptions, to_response

from .fixtures_pdf import SCANNED_WORDS, pdf_files

pytestmark = pytest.mark.ocr


@pytest.fixture(scope="session")
def pdfs(tmp_path_factory):
    return pdf_files(tmp_path_factory)


@pytest.fixture(scope="module")
def engine():
    with pytest.MonkeyPatch.context() as m:
        m.setenv("EXTRACTOR_FLAVOR", "ocr")
        yield load_engine()


def options(from_page=1):
    return ExtractOptions(ocr="auto", max_pages=1000, max_chars=1_000_000, deadline=Deadline(600_000), from_page=from_page)


def test_scanned_pages_are_recognised(pdfs, engine):
    result = extract_pdf(pdfs.scanned_2(), options(), engine)
    assert [s.source for s in result.segments] == ["ocr", "ocr"]
    for segment, word in zip(result.segments, SCANNED_WORDS, strict=True):
        assert word in segment.text.upper()
    assert result.pages_without_text == [1, 2]
    assert to_response(result)["status"] == "done"


def test_a_scan_goes_on_from_a_later_page(pdfs, engine):
    whole = extract_pdf(pdfs.scanned_2(), options(), engine)
    assert extract_pdf(pdfs.scanned_2(), options(from_page=2), engine).segments == whole.segments[1:]


def test_blank_scanned_page_is_ocr_with_empty_text(pdfs, engine):
    result = extract_pdf(pdfs.scanned_blank(), options(), engine)
    assert [(s.source, s.text) for s in result.segments] == [("ocr", "")]


def test_engine_label(monkeypatch):
    monkeypatch.setenv("EXTRACTOR_FLAVOR", "ocr")
    assert re.fullmatch(r"rapidocr \d+\.\d+\.\d+ / PP-OCRv\d+", engine_label())


def test_reopening_the_document_does_not_change_what_is_recognised(pdfs, engine, monkeypatch):
    whole = extract_pdf(pdfs.scanned_2(), options(), engine)
    monkeypatch.setattr(pdf, "REOPEN_PAGES", 1)
    assert extract_pdf(pdfs.scanned_2(), options(), engine) == whole

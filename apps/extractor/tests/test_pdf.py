import math
import sys
import types

import pypdfium2 as pdfium
import pytest

from knotebook_extractor import ocr, pdf
from knotebook_extractor.contract import MAX_SEGMENT_UNITS, MAX_SEGMENTS
from knotebook_extractor.ocr import (
    MAX_OCR_PIXELS,
    cpu_quota,
    engine_label,
    load_engine,
    render_scale,
)
from knotebook_extractor.pdf import extract_pdf
from knotebook_extractor.segments import (
    Deadline,
    ExtractError,
    ExtractOptions,
    pick_truncation,
    to_response,
    utf16_len,
)

from .fixtures_pdf import (
    A3,
    A4,
    LEFT_MARK,
    RAW_PAGE_TEXT,
    RIGHT_MARK,
    TABLE_CELLS,
    TABLE_PAGE,
    TEXT_PAGE_FORMAT,
    TWO_COLUMN_PAGE,
    pdf_files,
)


@pytest.fixture(scope="session")
def pdfs(tmp_path_factory):
    return pdf_files(tmp_path_factory)


class FakeClock:
    def __init__(self, t: float = 0.0):
        self.t = t

    def __call__(self) -> float:
        return self.t


class FakeEngine:
    def __init__(self, clock=None, seconds=lambda call: 0.0, text=lambda call: f"recognised {call}", fail=None):
        self.clock = clock
        self.seconds = seconds
        self.text = text
        self.fail = fail or {}
        self.calls = 0
        self.sizes = []

    def recognize(self, image):
        self.calls += 1
        self.sizes.append(image.size)
        if self.clock is not None:
            self.clock.t += self.seconds(self.calls)
        if self.calls in self.fail:
            raise self.fail[self.calls]
        return self.text(self.calls)


def options(*, ocr="auto", max_pages=10_000, max_chars=10_000_000, timeout_ms=600_000, clock=None, report=None, from_page=1):
    return ExtractOptions(
        ocr=ocr,
        max_pages=max_pages,
        max_chars=max_chars,
        deadline=Deadline(timeout_ms, clock or FakeClock()),
        report=report,
        from_page=from_page,
    )


def by_number(result):
    return {s.number: s for s in result.segments}


def truncated(result):
    return to_response(result)["truncated"]


def text_lengths(path):
    result = extract_pdf(path, options(ocr="off"), None)
    return {s.number: utf16_len(s.text) for s in result.segments if s.source == "text_layer"}


def advance_text_layer(monkeypatch, clock, seconds):
    real = pdf._text_layer
    calls = []

    def timed(doc, index):
        calls.append(index)
        clock.t += seconds(len(calls))
        return real(doc, index)

    monkeypatch.setattr(pdf, "_text_layer", timed)
    return calls


def test_86_page_cjk_text_layer(pdfs):
    result = extract_pdf(pdfs.cjk_86(), options(ocr="off"), None)
    assert result.page_count == 86
    assert [s.number for s in result.segments] == list(range(1, 87))
    assert {(s.kind, s.label, s.format, s.source) for s in result.segments} == {("page", "", "text", "text_layer")}
    first = by_number(result)[1].text
    assert "部署" in first
    assert "部\n署" not in first
    assert result.pages_without_text == []
    assert to_response(result)["status"] == "done"


def test_two_column_and_table_pages(pdfs):
    pages = by_number(extract_pdf(pdfs.cjk_86(), options(ocr="off"), None))
    assert LEFT_MARK in pages[TWO_COLUMN_PAGE].text
    assert RIGHT_MARK in pages[TWO_COLUMN_PAGE].text
    for row in TABLE_CELLS:
        for cell in row:
            assert cell in pages[TABLE_PAGE].text


def test_scanned_without_ocr(pdfs):
    engine = FakeEngine()
    result = extract_pdf(pdfs.scanned_2(), options(ocr="off"), engine)
    assert result.pages_without_text == [1, 2]
    assert [(s.source, s.text) for s in result.segments] == [("none", ""), ("none", "")]
    assert engine.calls == 0
    assert to_response(result)["status"] == "done"


def test_whitespace_only_text_layer_counts_as_no_text_layer(pdfs, monkeypatch):
    real = pdf._text_layer
    monkeypatch.setattr(pdf, "_text_layer", lambda doc, index: "\r\n\x0c " if index == 0 else real(doc, index))
    engine = FakeEngine()
    result = extract_pdf(pdfs.mixed("TT"), options(), engine)
    assert result.pages_without_text == [1]
    assert engine.calls == 1
    pages = by_number(result)
    assert (pages[1].source, pages[1].text) == ("ocr", "recognised 1")
    assert pages[2].source == "text_layer"


def test_text_layer_pass_finishes_before_ocr_starts(pdfs, monkeypatch):
    events = []
    real = pdf._text_layer

    def logged(doc, index):
        events.append(("text", index + 1))
        return real(doc, index)

    class LoggingEngine(FakeEngine):
        def recognize(self, image):
            events.append(("ocr", self.calls + 1))
            return super().recognize(image)

    monkeypatch.setattr(pdf, "_text_layer", logged)
    result = extract_pdf(pdfs.mixed("TSTSTST"), options(), LoggingEngine())
    assert events == [("text", n) for n in range(1, 8)] + [("ocr", 1), ("ocr", 2), ("ocr", 3)]
    assert [s.source for s in result.segments] == ["text_layer", "ocr"] * 3 + ["text_layer"]


def test_ocr_page_failed_is_none_with_warning(pdfs):
    engine = FakeEngine(fail={2: RuntimeError("engine broke")})
    result = extract_pdf(pdfs.mixed("SSS"), options(), engine)
    pages = by_number(result)
    assert [pages[n].source for n in (1, 2, 3)] == ["ocr", "none", "ocr"]
    assert pages[2].text == ""
    assert [code for code, _ in result.warnings] == ["ocr_page_failed"]
    assert engine.calls == 3
    response = to_response(result)
    assert response["status"] == "partial"
    assert response["truncated"] is None


def test_ocr_page_memory_error_is_page_failure(pdfs):
    engine = FakeEngine(fail={2: MemoryError()})
    result = extract_pdf(pdfs.mixed("SSS"), options(), engine)
    pages = by_number(result)
    assert [pages[n].source for n in (1, 2, 3)] == ["ocr", "none", "ocr"]
    assert pages[3].text == "recognised 3"
    assert [code for code, _ in result.warnings] == ["ocr_page_failed"]


def test_blank_scanned_page_is_ocr_with_empty_text(pdfs):
    result = extract_pdf(pdfs.scanned_blank(), options(), FakeEngine(text=lambda call: ""))
    assert [(s.source, s.text) for s in result.segments] == [("ocr", "")]
    assert result.pages_without_text == [1]
    assert to_response(result)["status"] == "done"


def test_ocr_text_is_normalised_per_page(pdfs):
    result = extract_pdf(pdfs.mixed("S"), options(), FakeEngine(text=lambda call: "部\n署 完成\x00"))
    assert result.segments[0].text == "部署完成"


def test_interleaved_ocr_hits_soft_deadline(pdfs):
    clock = FakeClock()
    opts = options(timeout_ms=100_000, clock=clock)
    clock.t = 80.0
    engine = FakeEngine(clock=clock, seconds=lambda call: 5.0)
    result = extract_pdf(pdfs.mixed("TSTSTST"), opts, engine)
    assert [s.number for s in result.segments] == list(range(1, 8))
    assert [s.source for s in result.segments] == ["text_layer", "ocr", "text_layer", "ocr", "text_layer", "none", "text_layer"]
    assert engine.calls == 2
    assert truncated(result) == {"reason": "time", "at": {"kind": "page", "number": 6}}
    assert result.pages_without_text == [2, 4, 6]


def test_text_layer_soft_deadline_stops_at_page_k(pdfs, monkeypatch):
    clock = FakeClock()
    opts = options(timeout_ms=10_000, clock=clock)
    advance_text_layer(monkeypatch, clock, lambda call: 1.0)
    engine = FakeEngine()
    result = extract_pdf(pdfs.mixed("TTSTTTTTTTTT"), opts, engine)
    assert [s.number for s in result.segments] == list(range(1, 10))
    assert by_number(result)[3].source == "none"
    assert engine.calls == 0
    assert truncated(result) == {"reason": "time", "at": {"kind": "page", "number": 10}}
    assert to_response(result)["status"] == "partial"


def test_slow_page_margin_stops_before_soft_deadline(pdfs):
    clock = FakeClock()
    opts = options(timeout_ms=100_000, clock=clock)
    engine = FakeEngine(clock=clock, seconds=lambda call: 30.0 if call == 1 else 5.0)
    result = extract_pdf(pdfs.mixed("S" * 20), opts, engine)
    assert engine.calls == 7
    assert clock.t == 60.0
    sources = [s.source for s in result.segments]
    assert sources == ["ocr"] * 7 + ["none"] * 13
    assert truncated(result) == {"reason": "time", "at": {"kind": "page", "number": 8}}
    assert to_response(result)["status"] == "partial"


def test_without_a_slow_page_ocr_stops_at_the_soft_deadline(pdfs):
    clock = FakeClock()
    opts = options(timeout_ms=100_000, clock=clock)
    engine = FakeEngine(clock=clock, seconds=lambda call: 5.0)
    result = extract_pdf(pdfs.mixed("S" * 20), opts, engine)
    assert engine.calls == 18
    assert truncated(result) == {"reason": "time", "at": {"kind": "page", "number": 19}}


def test_slow_page_margin_in_the_text_layer_pass(pdfs, monkeypatch):
    clock = FakeClock()
    opts = options(timeout_ms=100_000, clock=clock)
    advance_text_layer(monkeypatch, clock, lambda call: 30.0 if call == 1 else 5.0)
    result = extract_pdf(pdfs.text_pages(20), opts, None)
    assert [s.number for s in result.segments] == list(range(1, 8))
    assert truncated(result) == {"reason": "time", "at": {"kind": "page", "number": 8}}


def test_without_a_slow_page_the_text_layer_stops_at_the_soft_deadline(pdfs, monkeypatch):
    clock = FakeClock()
    opts = options(timeout_ms=100_000, clock=clock)
    advance_text_layer(monkeypatch, clock, lambda call: 5.0)
    result = extract_pdf(pdfs.text_pages(20), opts, None)
    assert len(result.segments) == 18
    assert truncated(result) == {"reason": "time", "at": {"kind": "page", "number": 19}}


def test_slowest_page_is_tracked_per_pass(pdfs, monkeypatch):
    clock = FakeClock()
    opts = options(timeout_ms=100_000, clock=clock)
    advance_text_layer(monkeypatch, clock, lambda call: 30.0 if call == 1 else 0.0)
    engine = FakeEngine(clock=clock, seconds=lambda call: 5.0)
    result = extract_pdf(pdfs.mixed("T" + "S" * 20), opts, engine)
    # Carrying the 30 s text page into the OCR pass would stop OCR once less than 45 s is left, after 6 pages.
    assert engine.calls == 12
    assert truncated(result) == {"reason": "time", "at": {"kind": "page", "number": 14}}


def test_ocr_never_started_is_partial_time_not_timeout(pdfs, monkeypatch):
    clock = FakeClock()
    opts = options(timeout_ms=10_000, clock=clock)
    advance_text_layer(monkeypatch, clock, lambda call: 9.0 if call == 2 else 0.0)
    engine = FakeEngine()
    result = extract_pdf(pdfs.mixed("SS"), opts, engine)
    assert engine.calls == 0
    assert [s.source for s in result.segments] == ["none", "none"]
    response = to_response(result)
    assert response["status"] == "partial"
    assert response["truncated"] == {"reason": "time", "at": {"kind": "page", "number": 1}}


def test_scan_only_text_layer_stop_is_partial_time_not_timeout(pdfs, monkeypatch):
    clock = FakeClock()
    opts = options(timeout_ms=10_000, clock=clock)
    advance_text_layer(monkeypatch, clock, lambda call: 3.0)
    result = extract_pdf(pdfs.mixed("SSS"), opts, FakeEngine())
    assert [s.source for s in result.segments] == ["none", "none"]
    assert truncated(result) == {"reason": "time", "at": {"kind": "page", "number": 3}}


def test_failed_ocr_page_counts_as_the_slowest_page(pdfs):
    clock = FakeClock()
    opts = options(timeout_ms=100_000, clock=clock)
    engine = FakeEngine(clock=clock, seconds=lambda call: 30.0 if call == 1 else 5.0, fail={1: RuntimeError()})
    result = extract_pdf(pdfs.mixed("S" * 20), opts, engine)
    # The failed page still shows how long a page can take before the worker is killed.
    assert engine.calls == 7
    assert truncated(result) == {"reason": "time", "at": {"kind": "page", "number": 8}}


def test_budget_is_checked_before_time_in_the_ocr_pass(pdfs, monkeypatch):
    path = pdfs.mixed("TSTSTST")
    lengths = text_lengths(path)
    clock = FakeClock()
    opts = options(timeout_ms=100_000, max_chars=sum(lengths.values()), clock=clock)
    advance_text_layer(monkeypatch, clock, lambda call: 90.0 if call == 7 else 0.0)
    result = extract_pdf(path, opts, FakeEngine())
    assert truncated(result) == {"reason": "max_chars", "at": {"kind": "page", "number": 2}}


def test_page_cap_is_applied_before_charging_the_budget(pdfs):
    result = extract_pdf(pdfs.long_then_short(), options(max_chars=110_000), None)
    first, second = result.segments
    assert utf16_len(first.text) == MAX_SEGMENT_UNITS
    assert second.text == TEXT_PAGE_FORMAT.format(2)
    assert result.truncations == []
    assert [code for code, _ in result.warnings] == ["segment_truncated"]


def test_page_pdfium_cannot_load_is_a_page_without_text_layer(pdfs):
    for path, page_count, broken in ((pdfs.dangling_kid(), 3, [2]), (pdfs.count_over(), 4, [3, 4])):
        for ocr_mode in ("off", "auto"):
            result = extract_pdf(path, options(ocr=ocr_mode), None)
            assert result.page_count == page_count
            pages = by_number(result)
            assert sorted(pages) == list(range(1, page_count + 1))
            for n in pages:
                expected = ("none", "") if n in broken else ("text_layer", RAW_PAGE_TEXT)
                assert (pages[n].source, pages[n].text) == expected
            assert result.pages_without_text == broken
            response = to_response(result)
            assert (response["status"], response["truncated"]) == ("done", None)


def test_no_page_pdfium_can_load_is_unreadable(pdfs):
    assert len(pdfium.PdfDocument(pdfs.all_kids_dangling())) == 2
    for ocr_mode, engine in (("off", None), ("auto", FakeEngine())):
        with pytest.raises(ExtractError) as e:
            extract_pdf(pdfs.all_kids_dangling(), options(ocr=ocr_mode), engine)
        assert (e.value.status, e.value.code) == (422, "unreadable")
    pages = by_number(extract_pdf(pdfs.dangling_kid(), options(ocr="off"), None))
    assert [pages[n].source for n in (1, 2, 3)] == ["text_layer", "none", "text_layer"]


def test_pages_that_load_without_text_are_not_unreadable(pdfs):
    result = extract_pdf(pdfs.scanned_2(), options(ocr="off"), None)
    assert [s.source for s in result.segments] == ["none", "none"]


def test_page_pdfium_cannot_load_fails_only_its_ocr(pdfs):
    engine = FakeEngine()
    result = extract_pdf(pdfs.count_over(), options(), engine)
    assert engine.calls == 0
    assert [s.source for s in result.segments] == ["text_layer", "text_layer", "none", "none"]
    assert [code for code, _ in result.warnings] == ["ocr_page_failed", "ocr_page_failed"]
    assert to_response(result)["status"] == "partial"


def test_invisible_only_text_layer_counts_as_no_text_layer(pdfs):
    engine = FakeEngine()
    result = extract_pdf(pdfs.zero_width_text(), options(), engine)
    assert result.pages_without_text == [1]
    assert engine.calls == 1
    assert result.segments[0].source == "ocr"


def test_timeout_before_first_page(pdfs):
    clock = FakeClock()
    opts = options(timeout_ms=1_000, clock=clock)
    clock.t = 5.0
    with pytest.raises(ExtractError) as e:
        extract_pdf(pdfs.text_pages(3), opts, None)
    assert (e.value.status, e.value.code) == (422, "timeout")


def test_max_chars_used_by_text_layer_first(pdfs):
    path = pdfs.mixed("TSTTTTTT")
    lengths = text_lengths(path)
    before_5 = lengths[1] + lengths[3] + lengths[4]

    engine = FakeEngine()
    result = extract_pdf(path, options(max_chars=before_5 + lengths[5] // 2), engine)
    pages = by_number(result)
    assert sorted(pages) == [1, 2, 3, 4, 5]
    assert (pages[5].source, utf16_len(pages[5].text)) == ("text_layer", lengths[5] // 2)
    assert pages[2].source == "none"
    assert engine.calls == 0
    assert truncated(result) == {"reason": "max_chars", "at": {"kind": "page", "number": 5}}

    result = extract_pdf(path, options(max_chars=before_5), engine)
    pages = by_number(result)
    assert sorted(pages) == [1, 2, 3, 4, 5]
    assert (pages[5].source, pages[5].text) == ("text_layer", "")
    assert engine.calls == 0
    assert truncated(result) == {"reason": "max_chars", "at": {"kind": "page", "number": 5}}

    result = extract_pdf(path, options(ocr="off", max_chars=sum(lengths.values())), engine)
    assert by_number(result)[2].source == "none"
    response = to_response(result)
    assert response["truncated"] is None
    assert response["status"] == "done"


def test_budget_exactly_used_up_before_ocr(pdfs):
    path = pdfs.mixed("TSTSTST")
    lengths = text_lengths(path)
    engine = FakeEngine()
    result = extract_pdf(path, options(max_chars=sum(lengths.values())), engine)
    pages = by_number(result)
    assert all(pages[n].text for n in (1, 3, 5, 7))
    assert [pages[n].source for n in (2, 4, 6)] == ["none"] * 3
    assert engine.calls == 0
    assert truncated(result) == {"reason": "max_chars", "at": {"kind": "page", "number": 2}}


def test_ocr_page_over_remaining_budget_is_cut_and_is_at(pdfs):
    path = pdfs.mixed("TSTSTST")
    lengths = text_lengths(path)
    engine = FakeEngine(text=lambda call: "ABCDEFGHIJ")
    result = extract_pdf(path, options(max_chars=sum(lengths.values()) + 3), engine)
    pages = by_number(result)
    assert (pages[2].source, pages[2].text) == ("ocr", "ABC")
    assert [pages[n].source for n in (4, 6)] == ["none", "none"]
    assert engine.calls == 1
    assert truncated(result) == {"reason": "max_chars", "at": {"kind": "page", "number": 2}}


def test_max_pages_truncation(pdfs):
    result = extract_pdf(pdfs.text_pages(20), options(max_pages=10), None)
    assert result.page_count == 20
    assert [s.number for s in result.segments] == list(range(1, 11))
    assert truncated(result) == {"reason": "max_pages", "at": {"kind": "page", "number": 11}}


def test_a_scan_read_in_three_goes_equals_one_read_at_once(pdfs):
    path = pdfs.mixed("SSTSSSSTSS")
    whole = extract_pdf(path, options(), FakeEngine())
    clock = FakeClock()
    engine = FakeEngine(clock=clock, seconds=lambda call: 25.0)
    pages = {}
    goes = []
    from_page = 1
    while from_page is not None:
        result = extract_pdf(path, options(timeout_ms=100_000, clock=clock, from_page=from_page), engine)
        assert result.page_count == 10
        assert [s.number for s in result.segments] == list(range(from_page, 11))
        assert result.pages_without_text == [n for n in whole.pages_without_text if n >= from_page]
        pages |= by_number(result)
        goes.append(from_page)
        cut = truncated(result)
        assert cut is None or cut["reason"] == "time"
        from_page = cut and cut["at"]["number"]
    assert goes == [1, 5, 9]
    assert pages == by_number(whole)
    assert to_response(result)["status"] == "done"


def test_only_the_pages_from_the_first_one_asked_for_are_read(pdfs, monkeypatch):
    path = pdfs.mixed("SSTSTS")
    layers = advance_text_layer(monkeypatch, FakeClock(), lambda call: 0.0)
    engine = FakeEngine()
    result, seen = reports(path, engine, from_page=3)
    assert layers == [2, 3, 4, 5]
    assert engine.calls == 2
    assert [(s.number, s.source) for s in result.segments] == [(3, "text_layer"), (4, "ocr"), (5, "text_layer"), (6, "ocr")]
    assert [(p.page.number, p.next_page) for p in seen] == [(3, 4), (4, 5), (5, 6), (6, 4), (4, 6), (6, None)]


@pytest.mark.parametrize("from_page", [1, 3])
def test_a_blank_page_that_was_recognised_is_told_from_one_that_was_not_reached(pdfs, from_page):
    clock = FakeClock()
    engine = FakeEngine(clock=clock, seconds=lambda call: 50.0, text=lambda call: "")
    result, seen = reports(pdfs.mixed("SSSSS"), engine, timeout_ms=100_000, clock=clock, from_page=from_page)
    assert engine.calls == 1
    pages = [(s.number, s.source, s.text) for s in result.segments]
    assert pages == [(from_page, "ocr", ""), *((n, "none", "") for n in range(from_page + 1, 6))]
    assert seen[-1].page == result.segments[0]
    assert truncated(result) == {"reason": "time", "at": {"kind": "page", "number": from_page + 1}}


def test_the_page_limit_counts_from_page_1(pdfs):
    result = extract_pdf(pdfs.text_pages(20), options(max_pages=10, from_page=8), None)
    assert result.page_count == 20
    assert [s.number for s in result.segments] == [8, 9, 10]
    assert truncated(result) == {"reason": "max_pages", "at": {"kind": "page", "number": 11}}


def test_the_segment_cap_counts_from_page_1(pdfs):
    result = extract_pdf(pdfs.blank_pages(MAX_SEGMENTS + 1), options(ocr="off", from_page=MAX_SEGMENTS - 1), None)
    assert [s.number for s in result.segments] == [MAX_SEGMENTS - 1, MAX_SEGMENTS]
    assert truncated(result) == {"reason": "max_segments", "at": {"kind": "page", "number": MAX_SEGMENTS + 1}}


def test_the_text_limit_counts_only_the_pages_returned(pdfs):
    path = pdfs.text_pages(20)
    lengths = text_lengths(path)
    result = extract_pdf(path, options(max_chars=lengths[18] + lengths[19] + 3, from_page=18), None)
    assert [utf16_len(s.text) for s in result.segments] == [lengths[18], lengths[19], 3]
    assert truncated(result) == {"reason": "max_chars", "at": {"kind": "page", "number": 20}}


def test_starting_after_the_last_page_to_read_returns_no_pages(pdfs):
    result = extract_pdf(pdfs.text_pages(3), options(from_page=10**18), FakeEngine())
    assert (result.page_count, result.segments, result.pages_without_text) == (3, [], [])
    assert to_response(result)["status"] == "done"
    result = extract_pdf(pdfs.text_pages(20), options(max_pages=5, from_page=8), None)
    assert result.segments == []
    assert truncated(result) == {"reason": "max_pages", "at": {"kind": "page", "number": 6}}


def test_pages_that_cannot_be_loaded_at_the_end_do_not_make_the_pdf_unreadable(pdfs):
    whole = extract_pdf(pdfs.count_over(), options(), FakeEngine())
    result = extract_pdf(pdfs.count_over(), options(from_page=3), FakeEngine())
    assert result.segments == whole.segments[2:]
    assert [s.source for s in result.segments] == ["none", "none"]
    assert result.warnings == whole.warnings


def test_multiple_truncation_reasons(pdfs):
    path = pdfs.text_pages(2000)
    page_len = utf16_len(extract_pdf(path, options(max_pages=1), None).segments[0].text)
    result = extract_pdf(path, options(max_pages=1000, max_chars=499 * page_len + page_len // 2), None)
    assert len(result.segments) == 500
    assert utf16_len(result.segments[-1].text) == page_len // 2
    assert truncated(result) == {"reason": "max_chars", "at": {"kind": "page", "number": 500}}
    assert pick_truncation(result.truncations).partial


def test_segment_count_stops_at_the_cap(pdfs):
    result = extract_pdf(pdfs.blank_pages(MAX_SEGMENTS + 1), options(ocr="off"), None)
    assert len(result.segments) == MAX_SEGMENTS
    response = to_response(result)
    assert response["truncated"] == {"reason": "max_segments", "at": {"kind": "page", "number": MAX_SEGMENTS + 1}}
    assert response["status"] == "partial"


def test_page_text_over_segment_cap_is_truncated(pdfs):
    result = extract_pdf(pdfs.long_page(), options(), None)
    assert utf16_len(result.segments[0].text) == MAX_SEGMENT_UNITS
    assert [code for code, _ in result.warnings] == ["segment_truncated"]
    response = to_response(result)
    assert response["status"] == "partial"
    assert response["truncated"] is None


def test_ocr_requested_without_engine(pdfs):
    result = extract_pdf(pdfs.scanned_2(), options(ocr="auto"), None)
    assert [code for code, _ in result.warnings] == ["ocr_unavailable"]
    assert [s.source for s in result.segments] == ["none", "none"]


def test_ocr_input_is_rendered_within_the_pixel_cap(pdfs):
    engine = FakeEngine()
    extract_pdf(pdfs.sized_scans((A4, A3)), options(), engine)
    a4, a3 = engine.sizes
    assert a4 == (math.ceil(A4[0] * 200 / 72), math.ceil(A4[1] * 200 / 72))
    assert 0.99 * MAX_OCR_PIXELS < a3[0] * a3[1] <= MAX_OCR_PIXELS


def test_encrypted_pdf(pdfs):
    with pytest.raises(ExtractError) as e:
        extract_pdf(pdfs.encrypted(), options(), None)
    assert (e.value.status, e.value.code) == (422, "encrypted")


def test_garbage_body_as_pdf(pdfs):
    with pytest.raises(ExtractError) as e:
        extract_pdf(pdfs.garbage(), options(), None)
    assert (e.value.status, e.value.code) == (422, "unreadable")


def test_truncated_pdf(pdfs):
    with pytest.raises(ExtractError) as e:
        extract_pdf(pdfs.truncated(), options(), None)
    assert (e.value.status, e.value.code) == (422, "unreadable")


@pytest.mark.parametrize(
    "size",
    [(842.0, 1191.0), (1191.0, 842.0), (2384.0, 3370.0), (612.0, 1008.0), (14400.0, 14400.0)],
    ids=["a3", "a3-landscape", "a0", "legal", "huge"],
)
def test_render_scale_caps_pixels(size):
    scale = render_scale(*size)
    assert scale <= 200 / 72
    assert math.ceil(size[0] * scale) * math.ceil(size[1] * scale) <= MAX_OCR_PIXELS


def test_render_scale_keeps_200_dpi_up_to_a4():
    assert render_scale(595.0, 842.0) == 200 / 72
    assert render_scale(252.0, 144.0) == 200 / 72


def test_render_scale_matches_the_rendered_bitmap():
    doc = pdfium.PdfDocument.new()
    for w, h in ((842.0, 1191.0), (2384.0, 3370.0)):
        doc.new_page(w, h)
    for page in doc:
        image = page.render(scale=render_scale(*page.get_size())).to_pil()
        assert image.width * image.height <= MAX_OCR_PIXELS


def write_cgroup(root, files):
    for name, content in files.items():
        path = root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content)
    return str(root)


@pytest.mark.parametrize(
    ("files", "expected"),
    [
        ({"cpu.max": "200000 100000\n"}, 2),
        ({"cpu.max": "150000 100000\n"}, 2),
        ({"cpu.max": "50000 100000\n"}, 1),
        ({"cpu.max": "max 100000\n"}, 1),
        ({"cpu/cpu.cfs_quota_us": "150000\n", "cpu/cpu.cfs_period_us": "100000\n"}, 2),
        ({"cpu/cpu.cfs_quota_us": "400000\n", "cpu/cpu.cfs_period_us": "100000\n"}, 4),
        ({"cpu/cpu.cfs_quota_us": "-1\n", "cpu/cpu.cfs_period_us": "100000\n"}, 1),
        ({"cpu.max": "garbage\n"}, 1),
        ({"cpu.max": "200000 100000\n", "cpu/cpu.cfs_quota_us": "400000\n", "cpu/cpu.cfs_period_us": "100000\n"}, 2),
        ({"cpu.max": "max 100000\n", "cpu/cpu.cfs_quota_us": "400000\n", "cpu/cpu.cfs_period_us": "100000\n"}, 1),
        ({}, 1),
    ],
    ids=[
        "v2-2",
        "v2-ceil",
        "v2-half",
        "v2-max",
        "v1-ceil",
        "v1-4",
        "v1-unlimited",
        "v2-unparsable",
        "v2-before-v1",
        "v2-max-before-v1",
        "none",
    ],
)
def test_cpu_quota_from_cgroup(tmp_path, monkeypatch, files, expected):
    monkeypatch.setattr("os.cpu_count", lambda: 64)
    monkeypatch.setattr("os.sched_getaffinity", lambda pid: set(range(64)), raising=False)
    assert cpu_quota(write_cgroup(tmp_path, files)) == expected


@pytest.mark.parametrize(("cpus", "threads"), [(1, 1), (3, 3), (8, 8), (24, 8)])
def test_load_engine_uses_the_cpu_quota_for_at_most_eight_threads(monkeypatch, cpus, threads):
    built = []

    class FakeRapidOcr:
        def __init__(self, params=None):
            self.params = params
            built.append(self)

        def __call__(self, image):
            return types.SimpleNamespace(txts=("first line", "second line"))

    monkeypatch.setenv("EXTRACTOR_FLAVOR", "ocr")
    monkeypatch.setitem(sys.modules, "rapidocr", types.SimpleNamespace(RapidOCR=FakeRapidOcr))
    monkeypatch.setattr(ocr, "cpu_quota", lambda root="/sys/fs/cgroup": cpus)
    engine = load_engine()
    params = built[0].params
    assert params["EngineConfig.onnxruntime.intra_op_num_threads"] == threads
    assert params["EngineConfig.onnxruntime.inter_op_num_threads"] == 1
    assert engine.recognize(object()) == "first line\nsecond line"


def test_no_engine_and_no_label_in_the_standard_flavour(monkeypatch):
    monkeypatch.setenv("EXTRACTOR_FLAVOR", "standard")
    assert load_engine() is None
    assert engine_label() is None
    monkeypatch.delenv("EXTRACTOR_FLAVOR")
    assert load_engine() is None


@pytest.fixture
def opened(monkeypatch):
    docs = []
    real = pdf.open_pdf

    def recording(path):
        # Two open documents would hold the memory of both.
        assert all(doc.raw is None for doc in docs)
        docs.append(real(path))
        return docs[-1]

    monkeypatch.setattr(pdf, "open_pdf", recording)
    return docs


def test_document_is_reopened_every_50_pages_with_the_same_result(pdfs, monkeypatch, opened):
    result = extract_pdf(pdfs.text_pages(120), options(), None)
    assert len(opened) == 3
    assert [s.text for s in result.segments] == [TEXT_PAGE_FORMAT.format(n) for n in range(1, 121)]
    assert extract_pdf(pdfs.text_pages(50), options(), None).page_count == 50
    assert len(opened) == 4
    monkeypatch.setattr(pdf, "REOPEN_PAGES", 10_000)
    assert extract_pdf(pdfs.text_pages(120), options(), None) == result
    assert len(opened) == 5


def test_document_is_reopened_during_ocr_with_the_same_result(pdfs, monkeypatch, opened):
    path = pdfs.mixed("TSSTSSTS")
    # Eight pages in the first pass and five in the second.
    monkeypatch.setattr(pdf, "REOPEN_PAGES", 3)
    result = extract_pdf(path, options(), FakeEngine(fail={2: RuntimeError()}))
    assert len(opened) == 5
    monkeypatch.setattr(pdf, "REOPEN_PAGES", 10_000)
    assert extract_pdf(path, options(), FakeEngine(fail={2: RuntimeError()})) == result


def test_document_is_reopened_when_the_process_has_grown(pdfs, monkeypatch, opened):
    resident = [0]
    real = pdf._text_layer

    def growing(doc, index):
        resident[0] += 50 * 1024 * 1024
        return real(doc, index)

    monkeypatch.setattr(pdf, "_text_layer", growing)
    monkeypatch.setattr(pdf, "_resident_bytes", lambda: resident[0])
    result = extract_pdf(pdfs.text_pages(9), options(), None)
    # 128 MiB are passed after every third page, counted from the last opening.
    assert len(opened) == 3
    assert [s.text for s in result.segments] == [TEXT_PAGE_FORMAT.format(n) for n in range(1, 10)]


def test_resident_bytes_follows_the_memory_in_use():
    before = pdf._resident_bytes()
    block = bytearray(b"x" * (64 * 1024 * 1024))
    assert 60 * 1024 * 1024 < pdf._resident_bytes() - before < 200 * 1024 * 1024
    del block


@pytest.mark.parametrize(("kinds", "calls"), [("TTTTT", 0), ("TSS", 0)], ids=["text", "ocr"])
def test_failing_to_reopen_the_document_is_not_unreadable(pdfs, monkeypatch, kinds, calls):
    path = pdfs.mixed(kinds)
    real = pdf.open_pdf
    opens = []

    def once(path):
        opens.append(path)
        if len(opens) > 1:
            raise ExtractError(422, "unreadable")
        return real(path)

    monkeypatch.setattr(pdf, "open_pdf", once)
    monkeypatch.setattr(pdf, "REOPEN_PAGES", 3)
    engine = FakeEngine()
    seen = []
    with pytest.raises(ExtractError) as e:
        extract_pdf(path, options(report=seen.append), engine)
    assert (e.value.status, e.value.code) == (422, "worker_killed")
    assert engine.calls == calls
    assert [p.page.number for p in seen] == [1, 2, 3]


def reports(path, engine=None, **kwargs):
    seen = []
    result = extract_pdf(path, options(report=seen.append, **kwargs), engine)
    return result, seen


def test_every_page_is_reported_with_the_page_that_is_next(pdfs):
    result, seen = reports(pdfs.mixed("TSTS"), FakeEngine(fail={1: RuntimeError()}))
    assert [(p.page.number, p.page.source, p.next_page) for p in seen] == [
        (1, "text_layer", 2),
        (2, "none", 3),
        (3, "text_layer", 4),
        (4, "none", 2),
        (2, "none", 4),
        (4, "ocr", None),
    ]
    assert {p.page_count for p in seen} == {4}
    assert {p.page.number: p.page for p in seen} == by_number(result)
    assert [w for p in seen for w in p.warnings] == result.warnings
    assert [len(p.warnings) for p in seen] == [0, 0, 0, 0, 1, 0]


def test_nothing_is_next_after_the_last_page_to_read(pdfs):
    path = pdfs.mixed("TSTTTTTT")
    _, seen = reports(path, ocr="off", max_pages=3)
    assert [p.next_page for p in seen] == [2, 3, None]
    assert [(t.reason, t.number) for t in seen[-1].truncations] == [("max_pages", 4)]

    lengths = text_lengths(path)
    _, seen = reports(path, FakeEngine(), max_chars=lengths[1] + lengths[3] // 2)
    assert [p.next_page for p in seen] == [2, 3, None]
    assert [(t.reason, t.number, t.partial) for t in seen[-1].truncations] == [("max_chars", 3, True)]

    _, seen = reports(path, None, ocr="auto")
    assert [p.next_page for p in seen] == [2, 3, 4, 5, 6, 7, 8, None]

    _, seen = reports(pdfs.mixed("SS"), FakeEngine(), max_chars=5)
    assert [p.next_page for p in seen] == [2, 1, None]
    assert (seen[-1].page.source, seen[-1].page.text) == ("ocr", "recog")

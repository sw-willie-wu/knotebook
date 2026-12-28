import json

import pytest

from knotebook_extractor import contract, segments
from knotebook_extractor.contract import (
    MAX_LABEL_UNITS,
    MAX_SEGMENT_UNITS,
    MAX_WARNINGS,
)
from knotebook_extractor.segments import (
    Budget,
    Deadline,
    ExtractError,
    ExtractOptions,
    ExtractResult,
    Segment,
    Truncation,
    pick_truncation,
    split_long,
    to_response,
    truncate_utf16,
    utf16_len,
)

SMILE = "😀"


class FakeClock:
    def __init__(self, now=0.0):
        self.now = now

    def __call__(self):
        return self.now


def page(number, text="", source="text_layer"):
    return Segment(kind="page", number=number, label="", format="text", source=source, text=text)


def result(segments=(), truncations=(), warnings=(), page_count=None, pages_without_text=()):
    return ExtractResult(
        page_count=page_count,
        segments=list(segments),
        pages_without_text=list(pages_without_text),
        truncations=list(truncations),
        warnings=list(warnings),
    )


def test_utf16_len():
    assert utf16_len("") == 0
    assert utf16_len("abc") == 3
    assert utf16_len("中文") == 2
    assert utf16_len(SMILE) == 2
    assert utf16_len("a😀𠀀") == 5
    assert utf16_len("\ud800") == 1


def test_truncate_never_splits_a_surrogate_pair():
    assert truncate_utf16("a😀", 2) == "a"
    assert truncate_utf16("a😀", 3) == "a😀"
    assert truncate_utf16("😀", 1) == ""
    assert utf16_len(SMILE) == 2

    label = "x" * (MAX_LABEL_UNITS - 1) + SMILE
    seg = Segment(kind="slide", number=1, label=label, format="markdown", source="text_layer", text="")
    out = to_response(result([seg]))["segments"][0]["label"]
    assert out == "x" * (MAX_LABEL_UNITS - 1)
    out.encode("utf-8")

    long_text = "y" * (MAX_SEGMENT_UNITS - 1) + SMILE + "tail"
    assert truncate_utf16(long_text, MAX_SEGMENT_UNITS) == "y" * (MAX_SEGMENT_UNITS - 1)
    pieces = split_long("y" * (MAX_SEGMENT_UNITS - 1) + SMILE * 3, MAX_SEGMENT_UNITS, boundary="line")
    assert pieces == ["y" * (MAX_SEGMENT_UNITS - 1), SMILE * 3]
    for p in pieces:
        p.encode("utf-8")

    budget = Budget(5)
    assert budget.take("abcd" + SMILE) == ("abcd", True)
    assert budget.exhausted


def test_truncate_keeps_short_strings_and_handles_zero():
    assert truncate_utf16("abc", 10) == "abc"
    assert truncate_utf16("abc", 3) == "abc"
    assert truncate_utf16("abc", 0) == ""
    assert truncate_utf16("中文字", 2) == "中文"


def test_budget_counts_utf16_units():
    assert Budget(3).take("ab😀") == ("ab", True)


def test_budget_runs_down_and_stays_empty():
    b = Budget(5)
    assert not b.exhausted
    assert b.take("abc") == ("abc", False)
    assert not b.exhausted
    assert b.take("de") == ("de", False)
    assert b.exhausted
    assert b.take("") == ("", False)
    assert b.take("f") == ("", True)
    assert b.exhausted


def test_budget_is_zero_after_a_cut_even_if_a_unit_was_left_over():
    b = Budget(4)
    assert b.take("a" + SMILE + SMILE) == ("a" + SMILE, True)
    assert b.exhausted
    assert b.take("b") == ("", True)


def test_budget_with_huge_limit():
    b = Budget(10**30)
    assert b.take("abc") == ("abc", False)
    assert not b.exhausted


def test_split_long_at_paragraph():
    a, b = "a" * 60_000, "b" * 60_000
    assert split_long(a + "\n\n" + b, 100_000, boundary="paragraph") == [a, b]
    assert split_long(a + "\n  \n\n" + b, 100_000, boundary="paragraph") == [a, b]
    assert split_long(a + "\n" + b, 100_000, boundary="line") == [a, b]

    hard = split_long("z" * 250_000, 100_000, boundary="paragraph")
    assert [len(p) for p in hard] == [100_000, 100_000, 50_000]
    assert "".join(hard) == "z" * 250_000


def test_split_long_packs_small_parts_together():
    parts = [f"p{i}" + "x" * 30_000 for i in range(5)]
    pieces = split_long("\n\n".join(parts), 100_000, boundary="paragraph")
    assert pieces == ["\n\n".join(parts[0:3]), "\n\n".join(parts[3:5])]
    assert all(utf16_len(p) <= 100_000 for p in pieces)


def test_split_long_paragraph_falls_back_to_line_breaks():
    a, b = "a" * 60_000, "b" * 60_000
    assert split_long(a + "\n" + b, 100_000, boundary="paragraph") == [a, b]


def test_split_long_line_mode_does_not_prefer_blank_lines():
    text = "a" * 10 + "\n\n" + "b" * 10 + "\n" + "c" * 10
    assert split_long(text, 22, boundary="line") == ["a" * 10 + "\n\n" + "b" * 10, "c" * 10]
    assert split_long(text, 22, boundary="paragraph") == ["a" * 10, "b" * 10 + "\n" + "c" * 10]


def test_split_long_short_text_is_one_piece():
    assert split_long("short\n\ntext", 100_000, boundary="paragraph") == ["short\n\ntext"]
    assert split_long("", 100_000, boundary="line") == [""]


def test_split_long_drops_empty_pieces():
    text = "\n\n" + "a" * 60_000 + "\n\n\n\n" + "b" * 60_000 + "\n\n"
    assert split_long(text, 100_000, boundary="paragraph") == ["a" * 60_000, "b" * 60_000 + "\n\n"]


def test_split_long_of_only_line_breaks_is_one_empty_piece():
    assert split_long("\n" * 250_000, 100_000, boundary="paragraph") == [""]
    assert split_long("\n" * 250_000, 100_000, boundary="line") == [""]


def test_split_long_drops_blank_pieces():
    text = "a" * 10 + "\n" + " \t " + "\n" + "b" * 10
    assert split_long(text, 10, boundary="line") == ["a" * 10, "b" * 10]
    assert split_long("a" * 10 + "\n" + "\u3000" * 3 + "\n" + "b" * 10, 10, boundary="line") == ["a" * 10, "b" * 10]
    assert split_long("x" * 10 + " " * 25, 10, boundary="line") == ["x" * 10]


def test_split_long_of_only_blanks_is_one_empty_piece():
    assert split_long(" " * 25, 10, boundary="line") == [""]
    assert split_long(" \n\t\n" * 10, 10, boundary="paragraph") == [""]


def test_split_long_rejoins_a_pair_that_arrived_as_two_code_points():
    pieces = split_long("ab\ud83d\ude00cd\ud83d\ude00ef", 3, boundary="line")
    assert pieces == ["ab", "😀c", "d😀", "ef"]
    assert "".join(pieces) == "ab😀cd😀ef"


def test_split_long_builds_each_piece_with_one_join(monkeypatch):
    # Growing a piece by repeated concatenation copies it once per line: quadratic in the line count.
    calls = []

    def counting_join(parts):
        calls.append(len(parts))
        return "".join(parts)

    monkeypatch.setattr(segments, "_join", counting_join)
    pieces = split_long("xxxxxxxxx\n" * 50_000, 100_000, boundary="line")
    assert len(pieces) == 5
    assert all(utf16_len(p) <= 100_000 for p in pieces)
    assert len(calls) == len(pieces)
    assert max(calls) > 1000


def test_split_long_rejects_limit_below_two():
    with pytest.raises(ValueError):
        split_long("abc", 1, boundary="line")


def test_truncation_is_the_partly_returned_part_then_the_first_in_the_document():
    t = pick_truncation(
        [Truncation("time", "page", 7), Truncation("max_chars", "page", 5, partial=True), Truncation("max_pages", "page", 11)]
    )
    assert (t.reason, t.kind, t.number, t.partial) == ("max_chars", "page", 5, True)

    t = pick_truncation([Truncation("max_chars", "page", 3), Truncation("max_chars", "page", 600, partial=True)])
    assert (t.reason, t.number) == ("max_chars", 600)

    t = pick_truncation([Truncation("time", "page", 3), Truncation("max_pages", "page", 9)])
    assert (t.reason, t.number) == ("time", 3)

    t = pick_truncation([Truncation("max_segments", "section", 5001), Truncation("max_chars", "section", 40, partial=True)])
    assert (t.reason, t.kind, t.number) == ("max_chars", "section", 40)

    with pytest.raises(AssertionError):
        pick_truncation([Truncation("max_chars", "page", 3, partial=True), Truncation("time", "page", 4, partial=True)])

    assert pick_truncation([]) is None


def test_truncation_reasons_at_the_same_part_have_a_fixed_order():
    order = ["max_pages", "max_segments", "max_chars", "time"]
    for i, high in enumerate(order):
        for low in order[i + 1 :]:
            for ts in (
                [Truncation(low, "page", 1), Truncation(high, "page", 1)],
                [Truncation(high, "page", 1), Truncation(low, "page", 1)],
            ):
                t = pick_truncation(ts)
                assert (t.reason, t.number) == (high, 1)


def test_truncation_unknown_reason_rejected():
    with pytest.raises(ValueError):
        pick_truncation([Truncation("max_bytes", "page", 1)])


def test_to_response_status():
    assert to_response(result([page(1, "a")]))["status"] == "done"
    assert to_response(result([page(1, "a")], warnings=[("ocr_unavailable", "no OCR")]))["status"] == "done"
    assert to_response(result([page(1, "a")], truncations=[Truncation("time", "page", 2)]))["status"] == "partial"
    assert to_response(result([page(1)], warnings=[("ocr_page_failed", "OCR failed on page 1")]))["status"] == "partial"
    assert to_response(result([page(1, "a")], warnings=[("segment_truncated", "page 1 cut")]))["status"] == "partial"
    assert to_response(result([page(1, "a")], warnings=[("worker_stopped", "stopped before page 2")]))["status"] == "partial"

    many = [("ocr_unavailable", f"w{i}") for i in range(25)]
    resp = to_response(result([page(1)], warnings=many))
    assert len(resp["warnings"]) == MAX_WARNINGS == 20
    assert resp["warnings"][0] == {"code": "ocr_unavailable", "message": "w0"}


def test_to_response_status_counts_warnings_beyond_the_cap():
    warnings = [("ocr_unavailable", f"w{i}") for i in range(MAX_WARNINGS)] + [("ocr_page_failed", "late")]
    resp = to_response(result([page(1)], warnings=warnings))
    assert resp["status"] == "partial"
    assert len(resp["warnings"]) == MAX_WARNINGS


def test_to_response_shape(monkeypatch):
    monkeypatch.setenv("EXTRACTOR_FLAVOR", "ocr")
    monkeypatch.setenv("EXTRACTOR_RELEASE", "1.2.3")
    res = result(
        [page(1, "季度報告"), page(2, "", source="none"), page(3, "", source="none")],
        truncations=[Truncation("max_pages", "page", 4), Truncation("max_chars", "page", 3)],
        warnings=[("ocr_page_failed", "OCR failed on page 3")],
        page_count=6,
        pages_without_text=[2, 3],
    )
    resp = to_response(res)
    assert resp == {
        "schema_version": 1,
        "tool": {"name": "knotebook-extractor", "release": "1.2.3", "extractor_version": 1, "flavor": "ocr"},
        "status": "partial",
        "page_count": 6,
        "segments": [
            {"kind": "page", "number": 1, "label": "", "format": "text", "source": "text_layer", "text": "季度報告"},
            {"kind": "page", "number": 2, "label": "", "format": "text", "source": "none", "text": ""},
            {"kind": "page", "number": 3, "label": "", "format": "text", "source": "none", "text": ""},
        ],
        "pages_without_text": [2, 3],
        "truncated": {"reason": "max_chars", "at": {"kind": "page", "number": 3}},
        "warnings": [{"code": "ocr_page_failed", "message": "OCR failed on page 3"}],
    }
    json.dumps(resp, ensure_ascii=False).encode("utf-8")


def test_to_response_has_no_lone_surrogates():
    seg = Segment(kind="section", number=1, label="t\ud800", format="text", source="text_layer", text="a\udc00b")
    resp = to_response(result([seg]))
    assert resp["segments"][0]["label"] == "t\ufffd"
    assert resp["segments"][0]["text"] == "a\ufffdb"
    json.dumps(resp, ensure_ascii=False).encode("utf-8")


def test_to_response_rejects_segments_over_the_contract_limits():
    with pytest.raises(AssertionError):
        to_response(result([page(1, "x" * (MAX_SEGMENT_UNITS + 1))]))
    with pytest.raises(AssertionError):
        to_response(result([page(i + 1) for i in range(contract.MAX_SEGMENTS + 1)]))
    to_response(result([page(1, "x" * MAX_SEGMENT_UNITS)]))


def test_to_response_rejects_a_duplicated_kind_and_number():
    with pytest.raises(AssertionError):
        to_response(result([page(1, "a"), page(2, "b"), page(1, "c")]))
    section = Segment(kind="section", number=1, label="", format="text", source="text_layer", text="")
    to_response(result([page(1), section]))


def test_deadline_soft_at_90_percent():
    clock = FakeClock(0.0)
    d = Deadline(1000, clock)
    clock.now = 0.899
    assert not d.soft_expired()
    clock.now = 0.9
    assert d.soft_expired()
    clock.now = 0.25
    assert d.remaining_s() == 0.75


def test_deadline_is_relative_to_creation():
    clock = FakeClock(500.0)
    d = Deadline(10_000, clock)
    clock.now = 508.9
    assert not d.soft_expired()
    clock.now = 509.0
    assert d.soft_expired()
    assert d.remaining_s() == pytest.approx(1.0)
    clock.now = 520.0
    assert d.remaining_s() == 0.0


def test_extract_options_and_error():
    opts = ExtractOptions(ocr="auto", max_pages=10, max_chars=100, deadline=Deadline(1000, FakeClock()))
    assert opts.max_pages == 10
    err = ExtractError(422, "encrypted")
    assert (err.status, err.code) == (422, "encrypted")
    assert isinstance(err, Exception)
    assert err.message


def test_contract_constants_and_tool_info(monkeypatch):
    assert contract.SCHEMA_VERSION == 1
    assert contract.SPEC_VERSIONS == (1,)
    assert contract.EXTRACTOR_VERSION == 1
    assert contract.TOOL_NAME == "knotebook-extractor"
    assert (contract.MAX_SEGMENTS, contract.MAX_SEGMENT_UNITS, contract.MAX_LABEL_UNITS, contract.MAX_WARNINGS) == (
        5000,
        100_000,
        200,
        20,
    )
    assert contract.MAX_RENDER_PAGES == 10
    assert contract.RENDER_LONG_EDGE == (512, 2048, 1600)
    assert contract.ZIP_MAX_UNCOMPRESSED == 256 * 1024 * 1024
    assert contract.ZIP_MAX_FILES == 10_000
    assert contract.ZIP_MAX_RATIO == 200
    assert contract.SOFT_DEADLINE_FRACTION == 0.9
    assert contract.FORMATS == (
        "application/pdf",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "text/plain",
        "text/csv",
        "text/markdown",
    )

    monkeypatch.delenv("EXTRACTOR_FLAVOR", raising=False)
    monkeypatch.delenv("EXTRACTOR_RELEASE", raising=False)
    assert contract.tool_info() == {
        "name": "knotebook-extractor",
        "release": "0.0.0-dev",
        "extractor_version": 1,
        "flavor": "standard",
    }
    monkeypatch.setenv("EXTRACTOR_FLAVOR", "ocr")
    monkeypatch.setenv("EXTRACTOR_RELEASE", "0.22.0")
    assert contract.tool_info()["flavor"] == "ocr"
    assert contract.tool_info()["release"] == "0.22.0"

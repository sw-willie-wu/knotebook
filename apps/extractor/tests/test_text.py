import time

import pytest

from knotebook_extractor import contract
from knotebook_extractor.contract import MAX_SEGMENT_UNITS
from knotebook_extractor.segments import ExtractError, to_response, utf16_len
from knotebook_extractor.text import extract_text

from .fixtures_office import FakeClock, options


def write(tmp_path, data: bytes, name="note.txt"):
    path = tmp_path / name
    path.write_bytes(data)
    return str(path)


def test_text_file_kept_verbatim(tmp_path):
    result = extract_text(write(tmp_path, "部\n署\r\n中 文\r甲\x07乙\t丙".encode()), options())
    (section,) = result.segments
    assert section.text == "部\n署\n中 文\n甲乙\t丙"
    assert (section.kind, section.number, section.label, section.format, section.source) == (
        "section",
        1,
        "",
        "text",
        "text_layer",
    )
    assert result.page_count is None
    assert to_response(result)["status"] == "done"


def test_long_text_file_is_split_at_line_breaks(tmp_path):
    lines = [f"L{i:04d}" + "x" * 995 for i in range(250)]
    result = extract_text(write(tmp_path, "\n".join(lines).encode()), options())
    assert len(result.segments) == 3
    assert [s.number for s in result.segments] == [1, 2, 3]
    assert all(utf16_len(s.text) <= MAX_SEGMENT_UNITS for s in result.segments)
    assert [line for s in result.segments for line in s.text.split("\n")] == lines


def test_text_invalid_utf8(tmp_path):
    with pytest.raises(ExtractError) as excinfo:
        extract_text(write(tmp_path, b"ok \xff\xfe broken"), options())
    assert (excinfo.value.status, excinfo.value.code) == (422, "unreadable")


def test_text_byte_order_mark_is_dropped(tmp_path):
    result = extract_text(write(tmp_path, b"\xef\xbb\xbfa,b\n1,2\n", "data.csv"), options())
    assert result.segments[0].text == "a,b\n1,2\n"


def test_blank_text_file_has_no_segments(tmp_path):
    result = extract_text(write(tmp_path, b" \n\n\t\n"), options())
    assert result.segments == []
    assert to_response(result)["status"] == "done"


def test_ten_mib_of_short_lines_is_split_in_seconds(tmp_path):
    path = write(tmp_path, b"x\n" * (5 * 1024 * 1024))
    started = time.monotonic()
    result = extract_text(path, options())
    assert time.monotonic() - started < 20
    assert all(utf16_len(s.text) <= MAX_SEGMENT_UNITS for s in result.segments)
    assert sum(s.text.count("x") for s in result.segments) == 5 * 1024 * 1024
    assert to_response(result)["status"] == "done"


def test_segment_allowance_stops_a_text_file(tmp_path, monkeypatch):
    monkeypatch.setattr(contract, "MAX_SEGMENTS", 3)
    lines = [f"{i}" * 60_000 for i in range(1, 6)]
    result = extract_text(write(tmp_path, "\n".join(lines).encode()), options())
    assert [s.text for s in result.segments] == lines[:3]
    response = to_response(result)
    assert response["status"] == "partial"
    assert response["truncated"] == {"reason": "max_segments", "at": {"kind": "section", "number": 4}}


def test_text_max_chars(tmp_path):
    result = extract_text(write(tmp_path, "甲乙丙丁".encode()), options(max_chars=2))
    assert result.segments[0].text == "甲乙"
    assert to_response(result)["truncated"] == {"reason": "max_chars", "at": {"kind": "section", "number": 1}}


def test_text_soft_deadline_between_sections(tmp_path):
    lines = [f"{i}" * 60_000 for i in range(1, 6)]
    result = extract_text(write(tmp_path, "\n".join(lines).encode()), options(timeout_ms=3500, clock=FakeClock(step=1.0)))
    assert 1 <= len(result.segments) < 5
    assert [s.text for s in result.segments] == lines[: len(result.segments)]
    assert to_response(result)["truncated"] == {
        "reason": "time",
        "at": {"kind": "section", "number": len(result.segments) + 1},
    }


def test_text_timeout_before_first_section(tmp_path):
    with pytest.raises(ExtractError) as excinfo:
        extract_text(write(tmp_path, b"abc"), options(timeout_ms=1000, clock=FakeClock(step=1000.0)))
    assert (excinfo.value.status, excinfo.value.code) == (422, "timeout")


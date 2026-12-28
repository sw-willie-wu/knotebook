import time

import pytest

from knotebook_extractor import contract
from knotebook_extractor.contract import MAX_SEGMENT_UNITS
from knotebook_extractor.segments import ExtractError, to_response, utf16_len
from knotebook_extractor.text import extract_text

from .fixtures_office import FakeClock, options

MAX_CHARS = 65_536
BYTES_READ = 4 * (MAX_CHARS + MAX_SEGMENT_UNITS)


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


def test_a_long_text_file_is_only_read_as_far_as_needed(tmp_path):
    # Bytes that are not UTF-8 would make the file unreadable if they were read.
    data = b"a" * BYTES_READ + b"\xff" * 10
    result = extract_text(write(tmp_path, data), options(max_chars=MAX_CHARS))
    assert [s.text for s in result.segments] == ["a" * MAX_CHARS]
    response = to_response(result)
    assert response["status"] == "partial"
    assert response["truncated"] == {"reason": "max_chars", "at": {"kind": "section", "number": 1}}


def test_the_part_read_may_end_inside_a_character(tmp_path):
    assert BYTES_READ % 3 != 0
    result = extract_text(write(tmp_path, "中".encode() * BYTES_READ), options(max_chars=MAX_CHARS))
    assert "".join(s.text for s in result.segments) == "中" * MAX_CHARS
    assert to_response(result)["truncated"] == {"reason": "max_chars", "at": {"kind": "section", "number": 1}}


def test_a_line_cut_by_the_part_read_is_split_as_in_the_whole_file(tmp_path):
    # The last line is longer than a section, so it starts one of its own; cut to under 80,000 characters it would
    # be joined to the line before it.
    lines = ["甲" * 90_000, "乙" * 20_000, "丙" * 400_000]
    result = extract_text(write(tmp_path, "\n".join(lines).encode()), options(max_chars=120_000))
    assert [s.text for s in result.segments] == [lines[0], lines[1], "丙" * 10_000]
    assert to_response(result)["truncated"] == {"reason": "max_chars", "at": {"kind": "section", "number": 3}}


def test_a_text_file_exactly_at_the_limits_is_done(tmp_path):
    result = extract_text(write(tmp_path, b"a" * MAX_CHARS), options(max_chars=MAX_CHARS))
    assert [s.text for s in result.segments] == ["a" * MAX_CHARS]
    assert to_response(result)["status"] == "done"

    # Control characters are dropped, so all that is left of this file fits.
    result = extract_text(write(tmp_path, b"\x07" * (BYTES_READ - 3) + b"abc"), options(max_chars=MAX_CHARS))
    assert [s.text for s in result.segments] == ["abc"]
    assert to_response(result)["status"] == "done"


@pytest.mark.parametrize(
    ("data", "texts"),
    [(b"abc" + b"\x07" * BYTES_READ + b"rest", ["abc"]), (b" " * (BYTES_READ + 1) + b"rest", [])],
    ids=["control-characters", "blank"],
)
def test_a_text_file_that_goes_on_after_the_part_read_is_never_done(tmp_path, data, texts):
    result = extract_text(write(tmp_path, data), options(max_chars=MAX_CHARS))
    assert [s.text for s in result.segments] == texts
    response = to_response(result)
    assert response["status"] == "partial"
    assert response["truncated"] == {"reason": "max_chars", "at": {"kind": "section", "number": 1}}


def test_an_earlier_stop_keeps_its_reason_when_the_text_file_goes_on(tmp_path):
    lines = "\n".join(f"{i}" * 60_000 for i in range(1, 10)).encode()
    data = lines + b"\n" + b"x" * BYTES_READ
    result = extract_text(write(tmp_path, data), options(max_chars=MAX_CHARS, timeout_ms=2000, clock=FakeClock(step=1.0)))
    assert [t.reason for t in result.truncations] == ["time"]


def test_text_byte_order_mark_in_a_long_file(tmp_path):
    result = extract_text(write(tmp_path, b"\xef\xbb\xbf" + b"a" * BYTES_READ), options(max_chars=MAX_CHARS))
    assert result.segments[0].text == "a" * MAX_CHARS


def test_half_a_byte_order_mark_is_unreadable(tmp_path):
    with pytest.raises(ExtractError) as excinfo:
        extract_text(write(tmp_path, b"\xef\xbb"), options())
    assert excinfo.value.code == "unreadable"


def test_a_huge_character_limit_reads_the_whole_file(tmp_path):
    result = extract_text(write(tmp_path, b"abc"), options(max_chars=10**18))
    assert result.segments[0].text == "abc"

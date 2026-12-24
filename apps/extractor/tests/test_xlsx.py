import datetime
import re
import zipfile

import pytest

from knotebook_extractor import xlsx
from knotebook_extractor.contract import MAX_SEGMENT_UNITS
from knotebook_extractor.segments import ExtractError, to_response, utf16_len
from knotebook_extractor.xlsx import extract_xlsx

from . import fixtures_office as fx
from .fixtures_office import FakeClock, options


@pytest.fixture(scope="session")
def xlsx_dir(tmp_path_factory):
    return tmp_path_factory.mktemp("xlsx")


@pytest.fixture(scope="session")
def cells_xlsx(xlsx_dir):
    return fx.xlsx_cells(xlsx_dir)


def test_xlsx_no_pandas_artifacts(cells_xlsx):
    result = extract_xlsx(str(cells_xlsx), options())
    assert result.page_count is None
    assert [(s.number, s.label) for s in result.segments] == [(1, "資料"), (2, "第二頁")]
    assert {s.kind for s in result.segments} == {"sheet"}
    assert {s.format for s in result.segments} == {"text"}
    text = result.segments[0].text
    for artifact in ("1.0", "NaN", "nan", "Unnamed:", "None"):
        assert artifact not in text
    assert text.split("\n") == [
        "台北\t部署",
        "台中",
        "112\t3.25\t\tafter blank",
        "甲\t乙",
        "merged",
        "2024-01-02\t2024-01-02T03:04:05\tTRUE",
    ]
    assert result.segments[1].text == "second sheet"
    assert to_response(result)["status"] == "done"


def test_xlsx_cells_normalised_one_by_one(cells_xlsx):
    text = extract_xlsx(str(cells_xlsx), options()).segments[0].text
    assert "台北\t部署\n台中" in text


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        (None, ""),
        (1.0, "1"),
        (-3.0, "-3"),
        (112, "112"),
        (3.25, "3.25"),
        (1e20, "1e+20"),
        (True, "TRUE"),
        (False, "FALSE"),
        (datetime.datetime(2024, 1, 2), "2024-01-02"),
        (datetime.datetime(2024, 1, 2, 0, 0, 1), "2024-01-02T00:00:01"),
        (datetime.date(2024, 5, 6), "2024-05-06"),
        (datetime.time(7, 8, 9), "07:08:09"),
        ("部\n署", "部署"),
        ("a\x07b", "ab"),
    ],
)
def test_cell_values(value, expected):
    assert xlsx._format_cell(value) == expected


def test_xlsx_sheet_over_segment_cap_is_cut_with_a_warning(xlsx_dir):
    rows = [["r" * 99] for _ in range(1500)]
    path = fx.xlsx_rows(xlsx_dir, "long-sheet.xlsx", {"long": rows, "short": [["after"]]})
    result = extract_xlsx(str(path), options())
    first, second = result.segments
    assert utf16_len(first.text) == MAX_SEGMENT_UNITS
    assert second.text == "after"
    assert [code for code, _ in result.warnings] == ["segment_truncated"]
    response = to_response(result)
    assert response["status"] == "partial"
    assert response["truncated"] is None


def test_xlsx_max_chars(xlsx_dir):
    path = fx.xlsx_rows(xlsx_dir, "three.xlsx", {"a": [["aaaa"]], "b": [["bbbb"]], "c": [["cccc"]]})
    result = extract_xlsx(str(path), options(max_chars=6))
    assert [s.text for s in result.segments] == ["aaaa", "bb"]
    assert to_response(result)["truncated"] == {"reason": "max_chars", "at": {"kind": "sheet", "number": 2}}


def test_xlsx_soft_deadline_between_sheets(xlsx_dir):
    path = fx.xlsx_rows(xlsx_dir, "five.xlsx", {f"s{i}": [[f"v{i}"]] for i in range(1, 6)})
    result = extract_xlsx(str(path), options(timeout_ms=3500, clock=FakeClock(step=1.0)))
    assert 1 <= len(result.segments) < 5
    assert [s.text for s in result.segments] == [f"v{i}" for i in range(1, len(result.segments) + 1)]
    response = to_response(result)
    assert response["truncated"] == {"reason": "time", "at": {"kind": "sheet", "number": len(result.segments) + 1}}


def test_xlsx_soft_deadline_inside_a_long_sheet_returns_the_rows_read(xlsx_dir):
    rows = [[f"row{i}"] for i in range(5000)]
    path = fx.xlsx_rows(xlsx_dir, "many-rows.xlsx", {"big": rows, "next": [["never"]]})
    result = extract_xlsx(str(path), options(timeout_ms=3500, clock=FakeClock(step=1.0)))
    (sheet,) = result.segments
    lines = sheet.text.split("\n")
    assert 0 < len(lines) < 5000
    assert lines == [f"row{i}" for i in range(len(lines))]
    response = to_response(result)
    assert response["status"] == "partial"
    assert response["truncated"] == {"reason": "time", "at": {"kind": "sheet", "number": 1}}


def test_xlsx_timeout_before_first_sheet(cells_xlsx):
    with pytest.raises(ExtractError) as excinfo:
        extract_xlsx(str(cells_xlsx), options(timeout_ms=1000, clock=FakeClock(step=1000.0)))
    assert (excinfo.value.status, excinfo.value.code) == (422, "timeout")


def test_xlsx_with_a_dtd_is_rejected(xlsx_dir, cells_xlsx):
    path = fx.rewrite_member(cells_xlsx, xlsx_dir / "laughs.xlsx", {"xl/worksheets/sheet1.xml": fx.BILLION_LAUGHS})
    with pytest.raises(ExtractError) as excinfo:
        extract_xlsx(str(path), options())
    assert (excinfo.value.status, excinfo.value.code) == (422, "limits_exceeded")


def test_not_a_zip(tmp_path):
    path = tmp_path / "garbage.xlsx"
    path.write_bytes(b"\x00\x01garbage" * 200)
    with pytest.raises(ExtractError) as excinfo:
        extract_xlsx(str(path), options())
    assert (excinfo.value.status, excinfo.value.code) == (422, "unreadable")


def test_zip_that_is_not_a_workbook_is_unreadable(xlsx_dir):
    with pytest.raises(ExtractError) as excinfo:
        extract_xlsx(str(fx.file_count_zip(xlsx_dir, 3)), options())
    assert (excinfo.value.status, excinfo.value.code) == (422, "unreadable")


def boundary_rows(extra: int) -> list[list[str]]:
    # 99 rows of 999 and one of 1000 join to exactly the segment cap (99 newlines in between).
    rows = [[fx.random_letters(999, seed=i)] for i in range(99)] + [[fx.random_letters(1000, seed=99)]]
    return rows + [[f"LOST-ROW-{i}"] for i in range(extra)]


def test_xlsx_sheet_of_exactly_the_cap_with_more_rows_is_cut(xlsx_dir):
    path = fx.xlsx_rows(xlsx_dir, "cap-plus.xlsx", {"cap": boundary_rows(10)})
    result = extract_xlsx(str(path), options())
    (sheet,) = result.segments
    assert sheet.text == "\n".join(row[0] for row in boundary_rows(0))
    assert [code for code, _ in result.warnings] == ["segment_truncated"]
    assert to_response(result)["status"] == "partial"


def test_xlsx_sheet_of_exactly_the_cap_and_nothing_more_is_done(xlsx_dir):
    path = fx.xlsx_rows(xlsx_dir, "cap-exact.xlsx", {"cap": boundary_rows(0)})
    result = extract_xlsx(str(path), options())
    (sheet,) = result.segments
    assert utf16_len(sheet.text) == MAX_SEGMENT_UNITS
    assert result.warnings == []
    assert to_response(result)["status"] == "done"


def test_xlsx_wrong_dimension_does_not_hide_rows(xlsx_dir):
    src = fx.xlsx_rows(xlsx_dir, "dimension-src.xlsx", {"s": [["r1"], ["r2"], ["r3", "c3"]]})
    with zipfile.ZipFile(src) as zf:
        sheet = zf.read("xl/worksheets/sheet1.xml").decode()
    wrong = re.sub(r'<dimension ref="[^"]*"/>', '<dimension ref="A1:A1"/>', sheet)
    assert wrong != sheet
    path = fx.rewrite_member(src, xlsx_dir / "dimension.xlsx", {"xl/worksheets/sheet1.xml": wrong})
    assert extract_xlsx(str(path), options()).segments[0].text == "r1\nr2\nr3\tc3"


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        (datetime.timedelta(hours=30), "30:00:00"),
        (datetime.timedelta(minutes=-90), "-1:30:00"),
        (datetime.timedelta(seconds=61, microseconds=500_000), "0:01:01.5"),
    ],
)
def test_durations_are_written_in_hours(value, expected):
    assert xlsx._format_cell(value) == expected


def test_memory_error_is_not_turned_into_unreadable(cells_xlsx, monkeypatch):
    def out_of_memory(*args, **kwargs):
        raise MemoryError

    monkeypatch.setattr(xlsx.openpyxl, "load_workbook", out_of_memory)
    with pytest.raises(MemoryError):
        extract_xlsx(str(cells_xlsx), options())

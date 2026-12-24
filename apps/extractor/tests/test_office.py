import time

import pytest
from markitdown.converters import DocxConverter, PptxConverter

from knotebook_extractor.contract import MAX_SEGMENT_UNITS, MAX_SEGMENTS
from knotebook_extractor.office import extract_docx, extract_pptx
from knotebook_extractor.segments import ExtractError, to_response, utf16_len

from . import fixtures_office as fx
from .fixtures_office import FakeClock, options


@pytest.fixture(scope="session")
def office_dir(tmp_path_factory):
    return tmp_path_factory.mktemp("office")


@pytest.fixture(scope="session")
def tables_docx(office_dir):
    return fx.docx_with_tables(office_dir)


@pytest.fixture(scope="session")
def slides_pptx(office_dir):
    return fx.pptx_slides(office_dir)


@pytest.fixture(scope="session")
def many_headings_docx(office_dir):
    return fx.docx_with_headings(office_dir, MAX_SEGMENTS + 1)


def test_docx_tables(tables_docx):
    result = extract_docx(str(tables_docx), options())
    assert result.page_count is None
    assert [s.number for s in result.segments] == list(range(1, len(fx.TABLE_ROWS) + 2))
    assert {s.kind for s in result.segments} == {"section"}
    assert {s.format for s in result.segments} == {"markdown"}
    assert {s.source for s in result.segments} == {"text_layer"}
    assert result.segments[0].label == ""
    assert result.segments[0].text == "前言段落"
    for t, rows in enumerate(fx.TABLE_ROWS):
        section = result.segments[t + 1]
        assert section.label == f"表格 {t}"
        assert section.text.lstrip("#").startswith(f" 表格 {t}")
        table_lines = [line for line in section.text.split("\n") if line.startswith("|") and f"t{t}r" in line]
        assert len(table_lines) == rows
        assert all(fx.table_marker(t, r) in section.text for r in range(rows))
    assert "### deeper heading" in result.segments[5].text
    response = to_response(result)
    assert response["status"] == "done"
    assert response["truncated"] is None


def test_docx_without_headings_is_split(office_dir):
    result = extract_docx(str(fx.docx_without_headings(office_dir)), options())
    assert len(result.segments) > 1
    assert all(utf16_len(s.text) <= MAX_SEGMENT_UNITS for s in result.segments)
    assert {s.label for s in result.segments} == {""}
    assert [s.number for s in result.segments] == list(range(1, len(result.segments) + 1))
    joined = "\n".join(s.text for s in result.segments)
    assert all(joined.count(f"p{i:04d} ") == 1 for i in range(300))
    assert to_response(result)["status"] == "done"


def test_docx_space_between_cjk_removed_newline_kept(office_dir):
    result = extract_docx(str(fx.docx_cjk_spacing(office_dir)), options())
    (section,) = result.segments
    assert section.label == "中文標題"
    assert "中文" in section.text
    assert "中 文" not in section.text
    assert "第一行第二行" not in section.text
    lines = [line.strip() for line in section.text.split("\n")]
    assert lines.index("第二行") == lines.index("第一行") + 1


def test_docx_more_than_max_segments_headings_stops(many_headings_docx):
    result = extract_docx(str(many_headings_docx), options())
    response = to_response(result)
    assert len(result.segments) == MAX_SEGMENTS
    assert result.segments[-1].label == f"H{MAX_SEGMENTS}"
    assert response["status"] == "partial"
    assert response["truncated"] == {"reason": "max_segments", "at": {"kind": "section", "number": MAX_SEGMENTS + 1}}


def test_docx_max_chars_cuts_the_section_it_runs_out_in(office_dir):
    path = str(fx.docx_sections(office_dir, 5, 3))
    full = extract_docx(path, options()).segments
    limit = utf16_len(full[0].text) + utf16_len(full[1].text) + 5
    result = extract_docx(path, options(max_chars=limit))
    assert [s.text for s in result.segments[:2]] == [full[0].text, full[1].text]
    assert result.segments[2].text == full[2].text[:5]
    assert len(result.segments) == 3
    response = to_response(result)
    assert response["status"] == "partial"
    assert response["truncated"] == {"reason": "max_chars", "at": {"kind": "section", "number": 3}}


def test_docx_soft_deadline_stops_between_sections(office_dir):
    path = str(fx.docx_sections(office_dir, 5, 3))
    result = extract_docx(path, options(timeout_ms=3500, clock=FakeClock(step=1.0)))
    full = extract_docx(path, options()).segments
    assert 1 <= len(result.segments) < 5
    assert result.segments == full[: len(result.segments)]
    response = to_response(result)
    assert response["status"] == "partial"
    assert response["truncated"] == {"reason": "time", "at": {"kind": "section", "number": len(result.segments) + 1}}


def test_docx_timeout_before_first_section(office_dir):
    path = str(fx.docx_sections(office_dir, 2, 3))
    with pytest.raises(ExtractError) as excinfo:
        extract_docx(path, options(timeout_ms=1000, clock=FakeClock(step=1000.0)))
    assert (excinfo.value.status, excinfo.value.code) == (422, "timeout")


def test_docx_member_over_markitdown_default_limits_is_read(office_dir):
    path = fx.docx_with_big_member(office_dir, 40 * fx.MIB)
    result = extract_docx(str(path), options())
    assert [s.label for s in result.segments] == ["S1", "S2"]


@pytest.mark.parametrize(
    "build",
    [fx.billion_laughs_docx, fx.external_entity_docx, fx.doctype_only_docx, fx.doctype_in_unlisted_part_docx],
)
def test_docx_with_a_dtd_is_rejected_before_parsing(office_dir, build):
    started = time.monotonic()
    with pytest.raises(ExtractError) as excinfo:
        extract_docx(str(build(office_dir)), options())
    assert (excinfo.value.status, excinfo.value.code) == (422, "limits_exceeded")
    assert time.monotonic() - started < 2


def test_deeply_nested_docx_is_unreadable_not_a_crash(office_dir):
    started = time.monotonic()
    with pytest.raises(ExtractError) as excinfo:
        extract_docx(str(fx.deeply_nested_docx(office_dir, 200_000)), options())
    assert (excinfo.value.status, excinfo.value.code) == (422, "unreadable")
    assert time.monotonic() - started < 30


@pytest.mark.parametrize("extract", [extract_docx, extract_pptx])
def test_not_a_zip(tmp_path, extract):
    path = tmp_path / "garbage"
    path.write_bytes(b"\x00\x01garbage" * 200)
    with pytest.raises(ExtractError) as excinfo:
        extract(str(path), options())
    assert (excinfo.value.status, excinfo.value.code) == (422, "unreadable")


def test_zip_that_is_not_a_document_is_unreadable(office_dir):
    path = fx.file_count_zip(office_dir, 3)
    for extract in (extract_docx, extract_pptx):
        with pytest.raises(ExtractError) as excinfo:
            extract(str(path), options())
        assert (excinfo.value.status, excinfo.value.code) == (422, "unreadable")


def test_pptx_slides_and_notes(slides_pptx):
    result = extract_pptx(str(slides_pptx), options())
    assert result.page_count == fx.SLIDE_COUNT
    assert [s.number for s in result.segments] == list(range(1, fx.SLIDE_COUNT + 1))
    assert {s.kind for s in result.segments} == {"slide"}
    assert {s.format for s in result.segments} == {"markdown"}
    for s in result.segments:
        assert s.label == f"投影片 {s.number}"
        assert "<!-- Slide number" not in s.text
        if s.number in fx.SLIDES_WITH_NOTES:
            assert s.text.endswith(f"note-{s.number}-備忘")
        else:
            assert "note-" not in s.text
    assert sum(1 for s in result.segments if "note-" in s.text) == 23
    assert to_response(result)["status"] == "done"


def test_pptx_unbulleted_lines_stay_separate(slides_pptx):
    result = extract_pptx(str(slides_pptx), options())
    text = result.segments[fx.UNBULLETED_SLIDE - 1].text
    assert "第一行\n第二行" in text
    assert "第一行第二行" not in text


def test_pptx_line_break_inside_a_paragraph_and_marker_typed_on_a_slide(office_dir):
    result = extract_pptx(str(fx.pptx_with_line_break(office_dir)), options())
    assert result.page_count == 2
    first, second = result.segments
    assert "First line\nSecond line" in first.text
    assert "still slide one" in first.text
    assert first.label == ""
    assert second.text == "slide two"


def test_pptx_max_pages(slides_pptx):
    result = extract_pptx(str(slides_pptx), options(max_pages=10))
    assert [s.number for s in result.segments] == list(range(1, 11))
    assert result.page_count == fx.SLIDE_COUNT
    response = to_response(result)
    assert response["status"] == "partial"
    assert response["truncated"] == {"reason": "max_pages", "at": {"kind": "slide", "number": 11}}


def test_pptx_slide_over_segment_cap_is_cut_with_a_warning(office_dir):
    long_text = fx.random_letters(MAX_SEGMENT_UNITS + 20_000)
    path = fx.pptx_custom(office_dir, "long-slide.pptx", [long_text, "after"])
    result = extract_pptx(str(path), options())
    first, second = result.segments
    assert first.text == long_text[:MAX_SEGMENT_UNITS]
    assert second.text == "after"
    assert [code for code, _ in result.warnings] == ["segment_truncated"]
    response = to_response(result)
    assert response["status"] == "partial"
    assert response["truncated"] is None


def test_pptx_max_chars(slides_pptx):
    full = extract_pptx(str(slides_pptx), options()).segments
    limit = sum(utf16_len(s.text) for s in full[:3]) + 2
    result = extract_pptx(str(slides_pptx), options(max_chars=limit))
    assert len(result.segments) == 4
    assert result.segments[3].text == full[3].text[:2]
    assert to_response(result)["truncated"] == {"reason": "max_chars", "at": {"kind": "slide", "number": 4}}


SVG_TYPE = '<Default Extension="svg" ContentType="image/svg+xml"/>'
HTML_TYPE = '<Default Extension="htm" ContentType="text/html"/>'


@pytest.mark.parametrize(
    ("name", "content", "types"),
    [
        ("word/media/image11.svg", fx.SVG_WITH_DOCTYPE, (SVG_TYPE,)),
        ("word/media/image12.svg", fx.SVG_WITH_DOCTYPE, ()),
        ("word/afchunk.htm", b"<!DOCTYPE html>\n<html><body><p>chunk text</p></body></html>", (HTML_TYPE,)),
        ("word/afchunk2.htm", b"<!doctype html><html><body><p>chunk</p></body></html>", ()),
        ("word/afchunk3.htm", "\ufeff<!doctype html><html><body><p>chunk</p></body></html>".encode("utf-16-le"), (HTML_TYPE,)),
    ],
)
def test_docx_with_svg_or_html_parts_is_read(office_dir, name, content, types):
    src = fx.docx_sections(office_dir, 2, 3)
    path = fx.add_members(src, office_dir / f"with-{name.rsplit('/', 1)[-1]}.docx", {name: content}, types)
    result = extract_docx(str(path), options())
    assert [s.label for s in result.segments] == ["S1", "S2"]


@pytest.mark.parametrize("types", [(SVG_TYPE,), ()])
def test_pptx_with_an_svg_that_has_a_doctype_is_read(office_dir, types):
    src = fx.pptx_custom(office_dir, "svg-base.pptx", ["slide text"])
    path = fx.add_members(src, office_dir / f"svg-{len(types)}.pptx", {"ppt/media/image9.svg": fx.SVG_WITH_DOCTYPE}, types)
    result = extract_pptx(str(path), options())
    assert [s.text for s in result.segments] == ["slide text"]


def test_docx_markdown_escapes_do_not_reach_the_stored_text(office_dir):
    path = fx.docx_escapes(office_dir)
    result = extract_docx(str(path), options())
    assert [s.label for s in result.segments] == ["snake_case and *stars* # x"]
    (section,) = result.segments
    lines = section.text.split("\n")
    assert lines[0] == "# snake_case and *stars* # x"
    assert "# not a heading" in lines
    assert "## not one either" in lines
    assert r"body snake_case *stars* D:\temp back\_slash [link] <tag> 1. item" in lines
    assert any("cell_name|x" in line for line in lines)


def test_pptx_markdown_escapes_do_not_reach_the_stored_text(office_dir):
    path = fx.pptx_escapes(office_dir)
    (slide,) = extract_pptx(str(path), options()).segments
    assert slide.label == "T snake_case"
    assert r"raw snake_case *x* a\_b" in slide.text
    assert "cell_name *s*" in slide.text


@pytest.mark.parametrize("extract", [extract_docx, extract_pptx])
def test_memory_error_is_not_turned_into_unreadable(office_dir, slides_pptx, tables_docx, monkeypatch, extract):
    def out_of_memory(*args, **kwargs):
        raise MemoryError

    monkeypatch.setattr(DocxConverter, "convert", out_of_memory)
    monkeypatch.setattr(PptxConverter, "convert", out_of_memory)
    with pytest.raises(MemoryError):
        extract(str(tables_docx if extract is extract_docx else slides_pptx), options())

import json
import os
import subprocess
import sys
import time
import zipfile

import pytest

from knotebook_extractor import contract, ooxml_guard
from knotebook_extractor.office import extract_docx, extract_pptx
from knotebook_extractor.ooxml_guard import open_verified
from knotebook_extractor.segments import ExtractError
from knotebook_extractor.xlsx import extract_xlsx

from . import fixtures_office as fx

MAIN_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"


@pytest.fixture(scope="session")
def guard_dir(tmp_path_factory):
    return tmp_path_factory.mktemp("guard")


@pytest.fixture(scope="session")
def bomb_docx(guard_dir):
    return fx.zip_bomb_docx(guard_dir)


@pytest.fixture(scope="session")
def large_sheet(guard_dir):
    return fx.large_sheet_zip(guard_dir, 200 * fx.MIB)


@pytest.fixture(scope="session")
def small_docx(guard_dir):
    return fx.docx_sections(guard_dir, 1, 1)


def code_of(excinfo):
    return excinfo.value.status, excinfo.value.code


def refused(path) -> tuple[int, str]:
    with pytest.raises(ExtractError) as excinfo:
        open_verified(str(path))
    return code_of(excinfo)


@pytest.fixture
def bytes_read(monkeypatch):
    counter = {"n": 0}
    original_read = zipfile.ZipExtFile.read
    original_read1 = zipfile.ZipExtFile.read1

    def read(self, n=-1):
        data = original_read(self, n)
        counter["n"] += len(data)
        return data

    def read1(self, n=-1):
        data = original_read1(self, n)
        counter["n"] += len(data)
        return data

    monkeypatch.setattr(zipfile.ZipExtFile, "read", read)
    monkeypatch.setattr(zipfile.ZipExtFile, "read1", read1)
    return counter


def test_zip_bomb_rejected_fast(bomb_docx, bytes_read):
    started = time.monotonic()
    with pytest.raises(ExtractError) as excinfo:
        extract_docx(str(bomb_docx), fx.options())
    assert code_of(excinfo) == (422, "limits_exceeded")
    assert time.monotonic() - started < 2
    assert bytes_read["n"] < fx.MIB


def test_ratio_file_count_and_total_limits(guard_dir, monkeypatch):
    ratio = fx.ratio_zip(guard_dir)
    count = fx.file_count_zip(guard_dir, contract.ZIP_MAX_FILES + 1)
    total = fx.total_size_zip(guard_dir, 300 * fx.MIB)
    under = fx.file_count_zip(guard_dir, contract.ZIP_MAX_FILES)

    for path in (ratio, count, total):
        assert refused(path) == (422, "limits_exceeded")
    open_verified(str(under))

    with monkeypatch.context() as m:
        m.setattr(contract, "ZIP_MAX_RATIO", 10**9)
        open_verified(str(ratio))
    with monkeypatch.context() as m:
        m.setattr(contract, "ZIP_MAX_FILES", contract.ZIP_MAX_FILES + 1)
        open_verified(str(count))
    with monkeypatch.context() as m:
        # Past the size rule the forged header is what refuses it: the entry really holds 2 MiB.
        m.setattr(contract, "ZIP_MAX_UNCOMPRESSED", 300 * fx.MIB)
        assert refused(total) == (422, "unreadable")


def test_a_file_over_the_unpacked_limit_is_refused_without_being_read(tmp_path, monkeypatch):
    path = tmp_path / "sparse.docx"
    path.touch()
    os.truncate(path, contract.ZIP_MAX_UNCOMPRESSED)
    assert refused(path) == (422, "unreadable")
    os.truncate(path, contract.ZIP_MAX_UNCOMPRESSED + 1)

    def no_open(*_args):
        raise AssertionError("the file was opened")

    monkeypatch.setattr(ooxml_guard, "open", no_open, raising=False)
    assert refused(path) == (422, "limits_exceeded")


def test_compression_other_than_stored_or_deflated_rejected(guard_dir):
    path = guard_dir / "bzip2.zip"
    with zipfile.ZipFile(path, "w", zipfile.ZIP_BZIP2) as zf:
        zf.writestr("a.xml", "<a/>")
    assert refused(path) == (422, "limits_exceeded")


@pytest.fixture(scope="session")
def lying_files(guard_dir):
    docx0 = fx.docx_sections(guard_dir, 1, 1)
    pptx0 = fx.pptx_custom(guard_dir, "lie-base.pptx", ["slide one", "slide two"])
    xlsx0 = fx.xlsx_rows(guard_dir, "lie-base.xlsx", {"Data": [["name", 42]]})
    with zipfile.ZipFile(pptx0) as zf:
        slide = zf.read("ppt/slides/slide1.xml")
    with zipfile.ZipFile(xlsx0) as zf:
        workbook = zf.read("xl/workbook.xml")
    with zipfile.ZipFile(docx0) as zf:
        document = zf.read("word/document.xml")
    png = b"\x89PNG\r\n\x1a\n"
    image = fx.add_members(pptx0, guard_dir / "lie-image-base.pptx", {"ppt/media/image1.png": png})
    return {
        "pptx-image": (extract_pptx, fx.lying_member(image, guard_dir / "lie-image.pptx", "ppt/media/image1.png", png, fx.MIB)),
        "pptx-slide": (
            extract_pptx,
            fx.lying_member(pptx0, guard_dir / "lie-slide.pptx", "ppt/slides/slide1.xml", slide, len(slide) + 4096),
        ),
        "xlsx-workbook": (extract_xlsx, fx.lying_member(xlsx0, guard_dir / "lie-wb.xlsx", "xl/workbook.xml", workbook, fx.MIB)),
        "docx-document": (
            extract_docx,
            fx.lying_member(docx0, guard_dir / "lie-doc.docx", "word/document.xml", document, len(document) + 4096),
        ),
    }


@pytest.mark.parametrize("case", ["pptx-image", "pptx-slide", "xlsx-workbook", "docx-document"])
def test_member_that_inflates_past_its_declared_size_is_refused(lying_files, case, bytes_read):
    extract, path = lying_files[case]
    with zipfile.ZipFile(path) as zf:
        declared = sum(i.file_size for i in zf.infolist())
    with pytest.raises(ExtractError) as excinfo:
        extract(str(path), fx.options())
    assert code_of(excinfo) == (422, "limits_exceeded")
    # The 64 MiB filler is read no further than one chunk past the declared size.
    assert bytes_read["n"] <= declared + ooxml_guard.CHUNK_SIZE


def test_member_shorter_than_declared_is_unreadable(guard_dir, small_docx):
    path = fx.rewrite_member(small_docx, guard_dir / "short.docx", {})
    with zipfile.ZipFile(path) as zf:
        size = zf.getinfo("word/document.xml").file_size
    fx.patch_member(path, "word/document.xml", file_size=size + 10)
    assert refused(path) == (422, "unreadable")


@pytest.mark.parametrize(
    ("name", "patch"),
    [
        ("bad-crc", {"crc": 0x12345678}),
        ("encrypted", {"flags": 0x1}),
        ("corrupt-deflate", {"corrupt_data": True}),
    ],
)
def test_damaged_member_is_unreadable(guard_dir, small_docx, name, patch):
    path = fx.rewrite_member(small_docx, guard_dir / f"{name}.docx", {})
    fx.patch_member(path, "word/document.xml", **patch)
    assert refused(path) == (422, "unreadable")
    with pytest.raises(ExtractError) as excinfo:
        extract_docx(str(path), fx.options())
    assert code_of(excinfo) == (422, "unreadable")


def test_billion_laughs_rejected(guard_dir):
    path = fx.billion_laughs_docx(guard_dir)
    started = time.monotonic()
    assert refused(path) == (422, "limits_exceeded")
    assert time.monotonic() - started < 2


def test_external_entity_rejected(guard_dir):
    assert refused(fx.external_entity_docx(guard_dir)) == (422, "limits_exceeded")


def test_doctype_part_rejected(guard_dir):
    assert refused(fx.doctype_only_docx(guard_dir)) == (422, "limits_exceeded")


def test_parse_error_before_root_is_unreadable(guard_dir):
    assert refused(fx.broken_before_root_docx(guard_dir)) == (422, "unreadable")


def test_binary_parts_are_not_parsed(guard_dir, small_docx):
    path = fx.add_members(
        small_docx,
        guard_dir / "media.docx",
        {
            "word/media/image1.png": b"\x89PNG\r\n\x1a\n" + bytes(64),
            "word/media/image2.jpeg": b"\xff\xd8\xff\xe0" + bytes(64),
            "word/media/clip.mp4": b"\x00\x00\x00<ftypisom" + bytes(64),
        },
    )
    open_verified(str(path))


@pytest.mark.parametrize(
    ("case", "name", "content_type", "content", "expected"),
    [
        # Declared as XML: checked strictly by its type, so even a malformed part is refused.
        ("declared-xml-dtd", "word/main.bin", MAIN_TYPE, fx.BILLION_LAUGHS, "limits_exceeded"),
        ("declared-xml-malformed", "word/main.bin", MAIN_TYPE, "<w:document><<", "unreadable"),
        # Declared as something else, or not at all: found by looking like XML.
        ("declared-binary-dtd", "word/main.bin", "application/vnd.openxmlformats-officedocument.oleObject", fx.BILLION_LAUGHS, "limits_exceeded"),
        ("undeclared-dtd", "word/main.bin", None, fx.BILLION_LAUGHS, "limits_exceeded"),
        # Passed off as an SVG image: a DOCTYPE is allowed there, entities are not.
        ("declared-svg-entities", "word/main.svg", "image/svg+xml", fx.BILLION_LAUGHS, "limits_exceeded"),
        ("undeclared-svg-entities", "word/main.svg", None, fx.EXTERNAL_ENTITY, "limits_exceeded"),
        ("declared-html-entities", "word/main.htm", "text/html", fx.BILLION_LAUGHS, "limits_exceeded"),
    ],
)
def test_xml_part_under_another_name_is_checked(guard_dir, small_docx, case, name, content_type, content, expected):
    path = fx.move_main_document(small_docx, guard_dir / f"{case}.docx", name, content, content_type)
    assert refused(path) == (422, expected)


def test_sniffed_part_that_is_not_xml_is_left_alone(guard_dir, small_docx):
    path = fx.add_members(small_docx, guard_dir / "lt-text.docx", {"word/notes.bin": b"<<< not xml, just text"})
    open_verified(str(path))


def test_member_named_like_a_directory_is_still_checked(guard_dir, small_docx):
    path = fx.add_members(small_docx, guard_dir / "dir-name.docx", {"word/document.xml_": fx.BILLION_LAUGHS.encode()})
    raw = path.read_bytes()
    assert raw.count(b"word/document.xml_") == 2
    path.write_bytes(raw.replace(b"word/document.xml_", b"word/document.xml/"))
    with zipfile.ZipFile(path) as zf:
        assert zf.getinfo("word/document.xml/").is_dir()
    assert refused(path) == (422, "limits_exceeded")


@pytest.mark.parametrize(
    ("encoding", "expected"),
    [
        ("utf-16-le", "limits_exceeded"),
        ("utf-16-be", "limits_exceeded"),
        ("utf-32-le", "unreadable"),
        ("utf-32-be", "unreadable"),
    ],
)
def test_xml_without_a_byte_order_mark_is_recognised(guard_dir, small_docx, encoding, expected):
    content = fx.BILLION_LAUGHS.replace('<?xml version="1.0"?>\n', "").encode(encoding)
    path = fx.add_members(small_docx, guard_dir / f"nobom-{encoding}.docx", {"word/x.bin": content})
    assert refused(path) == (422, expected)


def test_deeply_nested_part_passes_the_guard(guard_dir):
    started = time.monotonic()
    open_verified(str(fx.deeply_nested_docx(guard_dir, 200_000)))
    assert time.monotonic() - started < 5


def test_not_a_zip(tmp_path):
    path = tmp_path / "garbage.docx"
    path.write_bytes(b"this is not a zip archive" * 100)
    assert refused(path) == (422, "unreadable")


_UNDER_ADDRESS_LIMIT = """
import json, resource, sys, time
limit = 256 * 1024 * 1024
resource.setrlimit(resource.RLIMIT_AS, (limit, limit))
from knotebook_extractor.ooxml_guard import open_verified
started = time.monotonic()
open_verified(sys.argv[1])
elapsed = time.monotonic() - started
# ru_maxrss would report the forked parent's peak: Linux keeps it across exec. VmHWM is this process's own.
peak = next(line for line in open("/proc/self/status") if line.startswith("VmHWM:"))
print(json.dumps({"elapsed": elapsed, "peak_kib": int(peak.split()[1])}))
"""


def test_large_sheet_xml_passes_under_address_space_limit(large_sheet):
    with zipfile.ZipFile(large_sheet) as zf:
        assert zf.getinfo("xl/worksheets/sheet1.xml").file_size > 190 * fx.MIB
    done = subprocess.run(
        [sys.executable, "-c", _UNDER_ADDRESS_LIMIT, str(large_sheet)],
        capture_output=True,
        text=True,
        timeout=120,
        check=False,
    )
    assert done.returncode == 0, done.stderr[-2000:]
    measured = json.loads(done.stdout)
    # The whole member is inflated, one chunk at a time, so memory stays far below its 200 MiB.
    assert measured["peak_kib"] < 128 * 1024
    # Timed inside the child, so interpreter start-up on a busy machine does not count.
    assert measured["elapsed"] < 20


@pytest.mark.parametrize("fmt", ["docx", "pptx"])
def test_local_header_name_differing_only_in_case_is_repaired(guard_dir, fmt):
    if fmt == "docx":
        src, extract = fx.docx_sections(guard_dir, 1, 1), extract_docx
    else:
        src, extract = fx.pptx_custom(guard_dir, "case.pptx", ["slide text"]), extract_pptx
    path = fx.add_members(src, guard_dir / f"case-{src.name}", {"customXml/item9.xml": b"<root/>"})
    fx.patch_member(path, "customXml/item9.xml", local_name="customXML/item9.xml")
    with zipfile.ZipFile(path) as zf, pytest.raises(zipfile.BadZipFile):
        zf.read("customXml/item9.xml")
    result = extract(str(path), fx.options())
    assert result.segments


SVG_DEFAULT = '<Default Extension="svg" ContentType="image/svg+xml"/>'


@pytest.mark.parametrize("fmt", ["docx", "pptx", "xlsx"])
def test_svg_from_illustrator_with_plain_entities_is_read(guard_dir, fmt):
    if fmt == "docx":
        src, name, extract = fx.docx_sections(guard_dir, 1, 1), "word/media/image12.svg", extract_docx
    elif fmt == "pptx":
        src, name, extract = fx.pptx_custom(guard_dir, "ai.pptx", ["slide text"]), "ppt/media/image9.svg", extract_pptx
    else:
        src, name, extract = fx.xlsx_rows(guard_dir, "ai.xlsx", {"S": [["cell"]]}), "xl/media/image1.svg", extract_xlsx
    path = fx.add_members(src, guard_dir / f"ai-{fmt}.{fmt}", {name: fx.SVG_ILLUSTRATOR.encode()}, (SVG_DEFAULT,))
    result = extract(str(path), fx.options())
    assert result.segments
    assert result.warnings == []


@pytest.mark.parametrize(
    ("case", "subset"),
    [
        ("value-referencing-an-entity", '<!ENTITY b "x"><!ENTITY a "&b;&b;">'),
        ("character-reference-to-ampersand", '<!ENTITY a "&#38;b;">'),
        ("character-reference-to-percent", '<!ENTITY a "50&#37;">'),
        ("parameter-entity", '<!ENTITY % p "x">'),
        ("system-entity", '<!ENTITY e SYSTEM "file:///etc/hostname">'),
        ("public-entity", '<!ENTITY e PUBLIC "-//X//EN" "http://example.invalid/e">'),
        ("unparsed-entity", '<!NOTATION n SYSTEM "viewer"><!ENTITY e SYSTEM "x.bin" NDATA n>'),
    ],
)
@pytest.mark.parametrize(("name", "types"), [("word/media/image12.svg", (SVG_DEFAULT,)), ("word/media/image13.svg", ())])
def test_svg_entities_that_could_expand_or_reach_out_are_refused(guard_dir, small_docx, case, subset, name, types):
    path = fx.add_members(small_docx, guard_dir / f"svg-{case}-{len(types)}.docx", {name: fx.svg_with_subset(subset)}, types)
    assert refused(path) == (422, "limits_exceeded")


@pytest.mark.parametrize(("name", "how"), [("word/plain.xml", "by name"), ("word/plain.bin", "by sniffing")])
def test_plain_entity_outside_svg_and_html_is_refused(guard_dir, small_docx, name, how):
    content = b'<?xml version="1.0"?>\n<!DOCTYPE r [<!ENTITY a "plain">]>\n<r>&a;</r>'
    path = fx.add_members(small_docx, guard_dir / f"plain-{how.split()[1]}.docx", {name: content})
    assert refused(path) == (422, "limits_exceeded")


def test_content_types_are_read_before_the_parts_they_describe(guard_dir, small_docx):
    declared = fx.move_main_document(small_docx, guard_dir / "ct-first.docx", "word/main.bin", "<w:document><<", MAIN_TYPE)
    path = fx.with_content_types_last(declared, guard_dir / "ct-last.docx")
    with zipfile.ZipFile(path) as zf:
        assert zf.infolist()[-1].filename == "[Content_Types].xml"
    assert refused(path) == (422, "unreadable")


def test_xml_with_a_utf8_byte_order_mark_is_sniffed(guard_dir, small_docx):
    content = b"\xef\xbb\xbf" + fx.BILLION_LAUGHS.encode()
    path = fx.add_members(small_docx, guard_dir / "bom-utf8.docx", {"word/x.bin": content})
    assert refused(path) == (422, "limits_exceeded")


def test_doctype_alone_in_a_sniffed_part_is_refused(guard_dir, small_docx):
    content = b'<?xml version="1.0"?>\n<!DOCTYPE r SYSTEM "r.dtd">\n<r/>'
    path = fx.add_members(small_docx, guard_dir / "sniffed-doctype.docx", {"word/x.bin": content})
    assert refused(path) == (422, "limits_exceeded")


def test_utf16_html_in_a_sniffed_part_is_unreadable(guard_dir, small_docx):
    content = "\ufeff<!doctype html><html><body><p>chunk</p></body></html>".encode("utf-16-le")
    path = fx.add_members(small_docx, guard_dir / "sniffed-utf16-html.docx", {"word/x.bin": content})
    assert refused(path) == (422, "unreadable")

import re

from markitdown import ArchiveLimitExceeded, ArchiveLimits, StreamInfo
from markitdown.converters import DocxConverter, PptxConverter

from . import contract
from .contract import MAX_SEGMENT_UNITS
from .normalize import normalize_text
from .ooxml_guard import open_verified
from .segments import (
    ExtractError,
    ExtractOptions,
    ExtractResult,
    Truncation,
    split_long,
)
from .text import SegmentWriter

# Bounded digits: int() refuses strings past 4300 digits, and a slide can contain this line as typed text.
_SLIDE_MARKER = re.compile(r"^<!-- Slide number: (\d{1,9}) -->[ \t]*$", re.MULTILINE)
_SLIDE_TITLE = re.compile(r"^# (.*)$", re.MULTILINE)
_SECTION_HEADING = re.compile(r"^#{1,2}[ \t]+(.*?)[ \t]*$", re.MULTILINE)
# Every escape markdownify can write: a backslash before ASCII punctuation, the backslash itself included.
_MARKDOWN_ESCAPE = re.compile(r"\\([!-/:-@\[-`{-~])")

# docx: escape everything, so a paragraph that starts with "# " cannot pass for a heading, then undo the
# escapes once the headings are found, or a search for snake_case would miss "snake\_case".
_DOCX_ESCAPES = {"escape_misc": True, "escape_asterisks": True, "escape_underscores": True}
# pptx: markdownify only writes the tables; the rest is slide text as typed, which must not be unescaped.
_PPTX_ESCAPES = {"escape_misc": False, "escape_asterisks": False, "escape_underscores": False}


def _archive_limits() -> ArchiveLimits:
    # MarkItDown's own defaults (32 MiB a member, 128 MiB in all, ratio 100) would refuse documents the
    # guard accepts; the guard has already checked the real sizes, and its reads count a little read-ahead.
    return ArchiveLimits(
        max_member_bytes=contract.ZIP_MAX_UNCOMPRESSED,
        max_total_bytes=2 * contract.ZIP_MAX_UNCOMPRESSED,
        max_entries=contract.ZIP_MAX_FILES,
        max_compression_ratio=contract.ZIP_MAX_RATIO,
    )


def _markdown(converter, path: str, extension: str, **kwargs) -> str:
    stream = open_verified(path)
    try:
        return converter.convert(stream, StreamInfo(extension=extension), **kwargs).markdown
    except ArchiveLimitExceeded as e:
        raise ExtractError(422, "limits_exceeded", "the archive is over a size limit") from e
    except MemoryError:
        raise
    # mammoth, python-pptx, lxml and zipfile raise many unrelated types on a malformed file.
    except Exception as e:
        raise ExtractError(422, "unreadable", "the file could not be parsed") from e


def _docx_sections(markdown: str) -> list[tuple[str, str]]:
    headings = list(_SECTION_HEADING.finditer(markdown))
    sections = []
    preamble = markdown[: headings[0].start()] if headings else markdown
    if preamble.strip():
        sections.append(("", _unescape(preamble.strip())))
    for i, m in enumerate(headings):
        end = headings[i + 1].start() if i + 1 < len(headings) else len(markdown)
        sections.append((_unescape(m.group(1)), _unescape(markdown[m.start() : end].strip())))
    return sections


def _unescape(markdown: str) -> str:
    return _MARKDOWN_ESCAPE.sub(r"\1", markdown)


def extract_docx(path: str, opts: ExtractOptions) -> ExtractResult:
    markdown = _markdown(DocxConverter(), path, ".docx", archive_limits=_archive_limits(), **_DOCX_ESCAPES)
    writer = SegmentWriter("section", "markdown", opts)
    number = 1
    for label, body in _docx_sections(markdown):
        label = normalize_text(label, mode="markdown")
        for piece in split_long(normalize_text(body, mode="markdown"), MAX_SEGMENT_UNITS, boundary="paragraph"):
            if not writer.begin(number) or not writer.add(number, label, piece):
                return writer.result(None)
            number += 1
    return writer.result(None)


def _pptx_slides(markdown: str) -> list[str]:
    # Only the next number in sequence counts, so a marker typed on a slide cannot split it or repeat a number.
    markers = []
    for m in _SLIDE_MARKER.finditer(markdown):
        if int(m.group(1)) == len(markers) + 1:
            markers.append(m)
    return [
        markdown[m.end() : markers[i + 1].start() if i + 1 < len(markers) else len(markdown)]
        for i, m in enumerate(markers)
    ]


def extract_pptx(path: str, opts: ExtractOptions) -> ExtractResult:
    # python-pptx returns a line break inside a paragraph as a vertical tab, which normalisation would drop.
    markdown = _markdown(PptxConverter(), path, ".pptx", **_PPTX_ESCAPES).replace("\v", "\n")
    slides = _pptx_slides(markdown)
    writer = SegmentWriter("slide", "markdown", opts)
    for number, chunk in enumerate(slides, start=1):
        if number > opts.max_pages:
            writer.truncations.append(Truncation("max_pages", "slide", number))
            break
        title = _SLIDE_TITLE.search(chunk)
        label = normalize_text(title.group(1).strip(), mode="markdown") if title else ""
        if not writer.begin(number) or not writer.add(number, label, normalize_text(chunk.strip(), mode="markdown"), cap=True):
            break
    return writer.result(len(slides))

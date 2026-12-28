import re
import time
from collections.abc import Callable
from dataclasses import dataclass
from typing import Literal

from .contract import (
    MAX_LABEL_UNITS,
    MAX_SEGMENT_UNITS,
    MAX_SEGMENTS,
    MAX_WARNINGS,
    SCHEMA_VERSION,
    SOFT_DEADLINE_FRACTION,
    tool_info,
)
from .normalize import replace_lone_surrogates


@dataclass(frozen=True)
class Segment:
    kind: str
    number: int
    label: str
    format: str
    source: str
    text: str


@dataclass(frozen=True)
class Truncation:
    reason: str
    kind: str
    number: int
    partial: bool = False


@dataclass
class ExtractResult:
    page_count: int | None
    segments: list[Segment]
    pages_without_text: list[int]
    truncations: list[Truncation]
    warnings: list[tuple[str, str]]


class ExtractError(Exception):
    def __init__(self, status: int, code: str, message: str | None = None):
        super().__init__(message or code)
        self.status = status
        self.code = code
        self.message = message or code


# The server counts limits in UTF-16 code units (JavaScript string length), so the sidecar must too.
def utf16_len(s: str) -> int:
    return len(s.encode("utf-16-le", "surrogatepass")) // 2


def truncate_utf16(s: str, limit: int) -> str:
    if limit <= 0:
        return ""
    if utf16_len(s) <= limit:
        return s
    units = s.encode("utf-16-le", "surrogatepass")[: limit * 2]
    if 0xD800 <= int.from_bytes(units[-2:], "little") <= 0xDBFF:
        units = units[:-2]
    return units.decode("utf-16-le", "surrogatepass")


class Deadline:
    def __init__(self, timeout_ms: int, clock: Callable[[], float] = time.monotonic):
        self._clock = clock
        start = clock()
        self._soft_at = start + timeout_ms / 1000 * SOFT_DEADLINE_FRACTION
        self._hard_at = start + timeout_ms / 1000

    def soft_expired(self) -> bool:
        return self._clock() >= self._soft_at

    def remaining_s(self) -> float:
        return max(0.0, self._hard_at - self._clock())


class Budget:
    def __init__(self, max_chars: int):
        self._left = max_chars

    def take(self, text: str) -> tuple[str, bool]:
        n = utf16_len(text)
        if n <= self._left:
            self._left -= n
            return text, False
        cut = truncate_utf16(text, self._left)
        # Zero even when a surrogate pair left one unit unused: callers stop at the first cut.
        self._left = 0
        return cut, True

    @property
    def exhausted(self) -> bool:
        return self._left <= 0


@dataclass(frozen=True)
class Progress:
    page: Segment
    page_count: int
    # The page that is read next; None when the page above was the last one to read.
    next_page: int | None
    truncations: list[Truncation]
    # Only those added since the previous Progress.
    warnings: list[tuple[str, str]]


@dataclass(frozen=True)
class ExtractOptions:
    ocr: Literal["auto", "off"]
    max_pages: int
    max_chars: int
    deadline: Deadline
    report: Callable[[Progress], None] | None = None
    from_page: int = 1


_PARAGRAPH_BREAK = re.compile("(\n(?:[ \t\u00a0]*\n)+)")
_LINE_BREAK = re.compile("(\n)")


def split_long(text: str, limit: int, *, boundary: Literal["paragraph", "line"]) -> list[str]:
    if limit < 2:
        raise ValueError("limit must leave room for a surrogate pair")
    if boundary == "paragraph":
        levels = [_PARAGRAPH_BREAK, _LINE_BREAK]
    elif boundary == "line":
        levels = [_LINE_BREAK]
    else:
        raise ValueError(f"unknown boundary: {boundary!r}")
    # A pair that arrived as two code points would be joined into one by truncate_utf16,
    # so the hard cut would advance one code point short and repeat text.
    text = replace_lone_surrogates(text)
    if utf16_len(text) <= limit:
        return [text]
    # At least one piece, so a section that is all blank still keeps its label.
    return _split(text, limit, levels) or [""]


_join = "".join


def _keep(pieces: list[str], piece: str) -> None:
    # Blank pieces would each take a slot of the segment allowance for nothing searchable.
    if piece.strip():
        pieces.append(piece)


def _split(text: str, limit: int, levels: list[re.Pattern[str]]) -> list[str]:
    pieces: list[str] = []
    if not levels:
        pos = 0
        while pos < len(text):
            # `limit` code points always cover at least `limit` units, so the slice never shortens the cut.
            piece = truncate_utf16(text[pos : pos + limit], limit)
            _keep(pieces, piece)
            pos += len(piece)
        return pieces
    parts = levels[0].split(text)
    # Parts are collected and joined once per piece; growing a string per line is quadratic.
    cur: list[str] = []
    cur_len = 0
    # Separators at a cut are dropped; the pieces are stored as separate sections.
    for i in range(0, len(parts), 2):
        chunk = parts[i]
        sep = parts[i - 1] if i else ""
        chunk_len = utf16_len(chunk)
        if chunk_len > limit:
            if cur:
                _keep(pieces, _join(cur))
            cur, cur_len = [], 0
            pieces.extend(_split(chunk, limit, levels[1:]))
        elif cur_len == 0:
            cur, cur_len = [chunk], chunk_len
        elif cur_len + len(sep) + chunk_len <= limit:
            cur.append(sep)
            cur.append(chunk)
            cur_len += len(sep) + chunk_len
        else:
            _keep(pieces, _join(cur))
            cur, cur_len = [chunk], chunk_len
    if cur:
        _keep(pieces, _join(cur))
    return pieces


_REASON_PRIORITY = ("max_pages", "max_segments", "max_chars", "time")


def pick_truncation(ts: list[Truncation]) -> Truncation | None:
    if not ts:
        return None
    unknown = {t.reason for t in ts} - set(_REASON_PRIORITY)
    if unknown:
        raise ValueError(f"unknown truncation reason: {sorted(unknown)}")
    partial = [t for t in ts if t.partial]
    # Extraction stops at the first cut, so two partly returned segments mean an extractor bug.
    if len(partial) > 1:
        raise AssertionError(f"more than one partly returned segment: {partial}")
    # `at` must be the partly returned segment when there is one: the server leaves it out
    # when deciding whether a new result may replace the stored one.
    return partial[0] if partial else min(ts, key=lambda t: (t.number, _REASON_PRIORITY.index(t.reason)))


_PARTIAL_WARNINGS = frozenset({"ocr_page_failed", "segment_truncated", "worker_stopped"})


def to_response(result: ExtractResult) -> dict:
    if len(result.segments) > MAX_SEGMENTS:
        raise AssertionError(f"{len(result.segments)} segments, over {MAX_SEGMENTS}")
    segments = []
    seen: set[tuple[str, int]] = set()
    for s in result.segments:
        if utf16_len(s.text) > MAX_SEGMENT_UNITS:
            raise AssertionError(f"segment {s.kind} {s.number} over {MAX_SEGMENT_UNITS} units")
        if (s.kind, s.number) in seen:
            raise AssertionError(f"segment {s.kind} {s.number} returned twice")
        seen.add((s.kind, s.number))
        segments.append(
            {
                "kind": s.kind,
                "number": s.number,
                "label": truncate_utf16(replace_lone_surrogates(s.label), MAX_LABEL_UNITS),
                "format": s.format,
                "source": s.source,
                "text": replace_lone_surrogates(s.text),
            }
        )
    truncation = pick_truncation(result.truncations)
    partial = truncation is not None or any(code in _PARTIAL_WARNINGS for code, _ in result.warnings)
    return {
        "schema_version": SCHEMA_VERSION,
        "tool": tool_info(),
        "status": "partial" if partial else "done",
        "page_count": result.page_count,
        "segments": segments,
        "pages_without_text": list(result.pages_without_text),
        "truncated": None
        if truncation is None
        else {"reason": truncation.reason, "at": {"kind": truncation.kind, "number": truncation.number}},
        "warnings": [{"code": code, "message": message} for code, message in result.warnings[:MAX_WARNINGS]],
    }

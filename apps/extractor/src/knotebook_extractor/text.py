import codecs
import os

from . import contract
from .contract import MAX_SEGMENT_UNITS
from .normalize import normalize_text
from .segments import (
    Budget,
    ExtractError,
    ExtractOptions,
    ExtractResult,
    Segment,
    Truncation,
    split_long,
    truncate_utf16,
    utf16_len,
)


class SegmentWriter:
    """Call `begin(number)` before producing segment `number`; stop as soon as `begin` or `add` returns False."""

    def __init__(self, kind: str, fmt: str, opts: ExtractOptions):
        self.kind = kind
        self.format = fmt
        self._deadline = opts.deadline
        self._budget = Budget(opts.max_chars)
        self.segments: list[Segment] = []
        self.truncations: list[Truncation] = []
        self.warnings: list[tuple[str, str]] = []

    def begin(self, number: int) -> bool:
        if len(self.segments) >= contract.MAX_SEGMENTS:
            self.truncations.append(Truncation("max_segments", self.kind, number))
            return False
        if self._deadline.soft_expired():
            self.time_up(number)
            return False
        return True

    def time_up(self, number: int) -> None:
        if not self.segments:
            raise ExtractError(422, "timeout", "the time limit ran out before any content was extracted")
        self.truncations.append(Truncation("time", self.kind, number))

    def add(self, number: int, label: str, text: str, *, cap: bool = False, timed_out: bool = False) -> bool:
        if cap and utf16_len(text) > MAX_SEGMENT_UNITS:
            text = truncate_utf16(text, MAX_SEGMENT_UNITS)
            self.warnings.append(
                ("segment_truncated", f"{self.kind} {number} is longer than {MAX_SEGMENT_UNITS} UTF-16 code units and was cut")
            )
        text, cut = self._budget.take(text)
        self.segments.append(Segment(self.kind, number, label, self.format, "text_layer", text))
        # One partly returned segment at most: a cut by the allowance wins over a stop by time in the same segment.
        if cut:
            self.truncations.append(Truncation("max_chars", self.kind, number, partial=True))
            return False
        if timed_out:
            self.truncations.append(Truncation("time", self.kind, number, partial=True))
            return False
        return True

    @property
    def deadline_passed(self) -> bool:
        return self._deadline.soft_expired()

    def result(self, page_count: int | None) -> ExtractResult:
        return ExtractResult(
            page_count=page_count,
            segments=self.segments,
            pages_without_text=[],
            truncations=self.truncations,
            warnings=self.warnings,
        )


def _read_start(path: str, max_chars: int) -> tuple[str, bool]:
    # UTF-8 takes at most 3 bytes for a UTF-16 unit, so this covers max_chars plus a whole segment: a last line that
    # is cut short here is still long enough to be split where the whole file would have been.
    limit = 4 * (max_chars + MAX_SEGMENT_UNITS)
    with open(path, "rb") as f:
        # Compared first: read() allocates the size it is given, and max_chars can be far larger than any file.
        if os.fstat(f.fileno()).st_size <= limit:
            return f.read().decode("utf-8-sig"), False
        # Not final, so a character cut at the end of the part is left out rather than an error.
        return codecs.getincrementaldecoder("utf-8-sig")().decode(f.read(limit)), True


def extract_text(path: str, opts: ExtractOptions) -> ExtractResult:
    try:
        text, goes_on = _read_start(path, opts.max_chars)
    except UnicodeDecodeError as e:
        raise ExtractError(422, "unreadable", "the file is not valid UTF-8") from e
    text = normalize_text(text, mode="verbatim")
    writer = SegmentWriter("section", "text", opts)
    if text.strip():
        for number, piece in enumerate(split_long(text, MAX_SEGMENT_UNITS, boundary="line"), start=1):
            if not writer.begin(number) or not writer.add(number, "", piece):
                break
    # Blank parts and control characters are dropped without being counted, so the part read can end before max_chars.
    if goes_on and not writer.truncations:
        last = len(writer.segments)
        writer.truncations.append(Truncation("max_chars", "section", max(last, 1), partial=last > 0))
    return writer.result(None)

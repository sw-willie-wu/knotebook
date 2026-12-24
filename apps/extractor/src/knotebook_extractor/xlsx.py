import datetime

import openpyxl

from .contract import MAX_SEGMENT_UNITS
from .normalize import normalize_text
from .ooxml_guard import open_verified
from .segments import ExtractError, ExtractOptions, ExtractResult, utf16_len
from .text import SegmentWriter

# Reading one sheet is real work, unlike the other formats, so the deadline is also checked inside it.
ROWS_PER_DEADLINE_CHECK = 256

# Integral floats past this are printed as floats: digits beyond the float precision would be invented.
_EXACT_INTEGER_FLOAT = 2**53


def _format_cell(value) -> str:
    if value is None:
        return ""
    if isinstance(value, bool):
        s = "TRUE" if value else "FALSE"
    elif isinstance(value, float):
        s = str(int(value)) if value.is_integer() and abs(value) <= _EXACT_INTEGER_FLOAT else repr(value)
    elif isinstance(value, datetime.datetime):
        # A date-only cell comes back as a datetime at midnight.
        s = value.date().isoformat() if value.time() == datetime.time() and value.tzinfo is None else value.isoformat()
    elif isinstance(value, (datetime.date, datetime.time)):
        s = value.isoformat()
    elif isinstance(value, datetime.timedelta):
        s = _duration(value)
    else:
        s = str(value)
    return normalize_text(s, mode="layout")


def _duration(value: datetime.timedelta) -> str:
    # Excel shows a duration as total hours ("30:00:00"), not as days ("1 day, 6:00:00").
    sign = "-" if value < datetime.timedelta(0) else ""
    micros = abs(value) // datetime.timedelta(microseconds=1)
    seconds, micros = divmod(micros, 1_000_000)
    minutes, seconds = divmod(seconds, 60)
    hours, minutes = divmod(minutes, 60)
    fraction = f".{micros:06d}".rstrip("0") if micros else ""
    return f"{sign}{hours}:{minutes:02d}:{seconds:02d}{fraction}"


def _read_sheet(ws, writer: SegmentWriter) -> tuple[str, bool]:
    # Files written by some tools carry a wrong dimension, which would cut rows off in read-only mode.
    ws.reset_dimensions()
    lines: list[str] = []
    units = -1
    for i, row in enumerate(ws.iter_rows(values_only=True), start=1):
        cells = [_format_cell(v) for v in row]
        while cells and not cells[-1]:
            cells.pop()
        if cells:
            line = "\t".join(cells)
            lines.append(line)
            units += utf16_len(line) + 1
            # `units` is the joined length (one newline fewer than lines); past the cap the rest is cut anyway.
            if units > MAX_SEGMENT_UNITS:
                break
        if i % ROWS_PER_DEADLINE_CHECK == 0 and writer.deadline_passed:
            return "\n".join(lines), True
    return "\n".join(lines), False


def extract_xlsx(path: str, opts: ExtractOptions) -> ExtractResult:
    stream = open_verified(path)
    writer = SegmentWriter("sheet", "text", opts)
    try:
        wb = openpyxl.load_workbook(stream, read_only=True, data_only=True)
        try:
            for number, ws in enumerate(wb.worksheets, start=1):
                if not writer.begin(number):
                    break
                text, timed_out = _read_sheet(ws, writer)
                if timed_out and not text:
                    writer.time_up(number)
                    break
                label = normalize_text(ws.title, mode="verbatim")
                if not writer.add(number, label, text, cap=True, timed_out=timed_out):
                    break
        finally:
            wb.close()
    except (ExtractError, MemoryError):
        raise
    # openpyxl, zipfile and the XML parser raise many unrelated types on a malformed workbook.
    except Exception as e:
        raise ExtractError(422, "unreadable", "the file could not be parsed") from e
    return writer.result(None)

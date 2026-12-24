import re
import unicodedata
from typing import Literal

NormalizeMode = Literal["layout", "markdown", "verbatim"]

# Hangul is left out on purpose: spaces between Korean words separate words.
_CJK_RANGES = (
    (0x2E80, 0x2FDF),  # CJK and Kangxi radicals
    (0x3000, 0x303F),  # CJK symbols and punctuation, U+3000 included
    (0x3040, 0x309F),  # Hiragana
    (0x30A0, 0x30FF),  # Katakana
    (0x31F0, 0x31FF),  # Katakana phonetic extensions
    (0x3400, 0x4DBF),  # Extension A
    (0x4E00, 0x9FFF),
    (0xF900, 0xFAFF),  # compatibility ideographs
    (0xFE10, 0xFE1F),  # vertical forms
    (0xFE30, 0xFE4F),  # CJK compatibility forms
    (0xFF5E, 0xFF5E),  # fullwidth tilde, a math symbol by category but used as a CJK range mark
    (0xFF65, 0xFF9F),  # halfwidth katakana
    (0x1AFF0, 0x1B16F),  # kana supplements and extensions
    # Planes 2 and 3 hold only Han ideographs, so new extensions are covered without a table update.
    (0x20000, 0x3FFFF),
)
# Only the punctuation of the fullwidth forms block: fullwidth letters and digits are Latin.
# Ellipsis, dashes and quotation marks are left out because Latin text uses the same code points.
_FULLWIDTH_PUNCT = "".join(
    chr(c) for c in range(0xFF00, 0xFFF0) if unicodedata.category(chr(c)).startswith("P") and not 0xFF65 <= c <= 0xFF9F
)
_CJK = "[" + "".join(f"\\U{lo:08x}-\\U{hi:08x}" for lo, hi in _CJK_RANGES) + re.escape(_FULLWIDTH_PUNCT) + "]"
_CJK_RE = re.compile(_CJK)

# Tab is not horizontal space here: between cells and columns it carries structure.
_HSPACE = "[ \u00a0]"
_SPACE_BETWEEN_CJK = re.compile(f"(?<={_CJK}){_HSPACE}+(?={_CJK})")
# A newline with only horizontal space around it; a blank line in between makes it a paragraph break, which stays.
_SPACE_OR_LINE_BREAK_BETWEEN_CJK = re.compile(f"(?<={_CJK})(?:{_HSPACE}*\n{_HSPACE}*|{_HSPACE}+)(?={_CJK})")

_C0_EXCEPT_TAB_NEWLINE = re.compile("[\x00-\x08\x0b-\x1f]")
_SURROGATE = re.compile("[\ud800-\udfff]")


def is_cjk(ch: str) -> bool:
    return _CJK_RE.fullmatch(ch) is not None


def replace_lone_surrogates(s: str) -> str:
    # pdfium and OOXML can hand back lone surrogates, which make UTF-8 encoding of the response raise;
    # the UTF-16 round trip also joins a high and low surrogate that arrived as two code points.
    if _SURROGATE.search(s) is None:
        return s
    return s.encode("utf-16-le", "surrogatepass").decode("utf-16-le", "replace")


def normalize_text(s: str, *, mode: NormalizeMode) -> str:
    if mode not in ("layout", "markdown", "verbatim"):
        raise ValueError(f"unknown normalize mode: {mode!r}")
    s = s.replace("\r\n", "\n").replace("\r", "\n")
    s = _C0_EXCEPT_TAB_NEWLINE.sub("", s)
    s = replace_lone_surrogates(s)
    if mode == "layout":
        s = _SPACE_OR_LINE_BREAK_BETWEEN_CJK.sub("", s)
    elif mode == "markdown":
        s = _SPACE_BETWEEN_CJK.sub("", s)
    return s

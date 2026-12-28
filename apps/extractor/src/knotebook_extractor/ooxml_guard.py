import copy
import io
import os
import struct
import zipfile
import zlib

from defusedxml import DTDForbidden, EntitiesForbidden, ExternalReferenceForbidden
from defusedxml.ElementTree import DefusedXMLParser, ParseError

from . import contract
from .segments import ExtractError

CHUNK_SIZE = 64 * 1024

# .vml parts are XML too (legacy drawings and comments) and openpyxl parses them.
_XML_SUFFIXES = (".xml", ".rels", ".vml")
# SVG images and altChunk HTML usually start with a DOCTYPE, and Illustrator's SVG declares plain entities
# for its namespaces; both are let through there (see _PlainEntitiesParser).
_DOCTYPE_TYPES = frozenset({"image/svg+xml", "text/html", "application/xhtml+xml"})
_DOCTYPE_SUFFIXES = (".svg", ".htm", ".html", ".xhtml")
_CONTENT_TYPES = "[content_types].xml"

# Any of these can surface while reading a damaged member: a bad CRC or header, a corrupt deflate
# stream, a truncated file, an encrypted member.
_READ_ERRORS = (zipfile.BadZipFile, zlib.error, EOFError, RuntimeError, NotImplementedError, OSError, ValueError)


def _limits(message: str) -> ExtractError:
    return ExtractError(422, "limits_exceeded", message)


def _unreadable(message: str) -> ExtractError:
    return ExtractError(422, "unreadable", message)


def _open(stream) -> zipfile.ZipFile:
    try:
        return zipfile.ZipFile(stream)
    except _READ_ERRORS as e:
        raise _unreadable("the file is not a readable ZIP archive") from e


def _repair_name_case(data: bytes) -> bytes:
    # Some writers put a local header name that differs from the central directory only in case; zipfile
    # refuses it and MarkItDown patches it before reading. Patching here keeps the guard on the same bytes
    # every library reads.
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as zf:
            entries = [(i.header_offset, i.orig_filename, i.flag_bits) for i in zf.infolist()]
    except _READ_ERRORS:
        return data
    raw = None
    for offset, name, flags in entries:
        if offset + 30 > len(data) or data[offset : offset + 4] != b"PK\x03\x04":
            continue
        (length,) = struct.unpack_from("<H", data, offset + 26)
        local = data[offset + 30 : offset + 30 + length]
        central = name.encode("utf-8" if flags & 0x800 else "cp437")
        if local != central and len(local) == len(central) and local.lower() == central.lower():
            raw = raw if raw is not None else bytearray(data)
            raw[offset + 30 : offset + 30 + length] = central
    return data if raw is None else bytes(raw)


def _check_directory(infos: list[zipfile.ZipInfo]) -> None:
    if len(infos) > contract.ZIP_MAX_FILES:
        raise _limits(f"the archive has more than {contract.ZIP_MAX_FILES} entries")
    total = 0
    for info in infos:
        # zipfile decompresses bzip2 and lzma without an output bound before cutting to the declared
        # size, so a small member could expand far past it; OOXML writers only use these two.
        if info.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED):
            raise _limits("an archive entry uses a compression method other than stored or deflated")
        if info.file_size > contract.ZIP_MAX_RATIO * info.compress_size:
            raise _limits(f"an archive entry expands more than {contract.ZIP_MAX_RATIO} times")
        total += info.file_size
    if total > contract.ZIP_MAX_UNCOMPRESSED:
        raise _limits(f"the archive expands to more than {contract.ZIP_MAX_UNCOMPRESSED} bytes")


def _suffix(name: str) -> str:
    last = name.rsplit("/", 1)[-1]
    return last.rsplit(".", 1)[-1].lower() if "." in last else ""


class _ContentTypes:
    # Only entries naming a member of this archive are kept, so a huge [Content_Types].xml cannot grow memory.
    def __init__(self, names: list[str]):
        self._names = {n.lower() for n in names}
        self._suffixes = {_suffix(n) for n in names}
        self.defaults: dict[str, str] = {}
        self.overrides: dict[str, str] = {}

    def start(self, tag, attrs):
        local = tag.rsplit("}", 1)[-1]
        content_type = attrs.get("ContentType", "").split(";", 1)[0].strip().lower()
        if local == "Default":
            ext = attrs.get("Extension", "").lower()
            if ext in self._suffixes:
                self.defaults[ext] = content_type
        elif local == "Override":
            part = attrs.get("PartName", "").lstrip("/").lower()
            if part in self._names:
                self.overrides[part] = content_type

    def of(self, name: str) -> str | None:
        return self.overrides.get(name.lower(), self.defaults.get(_suffix(name)))


# strict: a parse error means a broken part. sniffed: the bytes only look like XML, so a parse error means
# something else (HTML, plain text) that no XML parser reads either. doctype: sniffed, and a DOCTYPE with
# plain internal entities is allowed.
_STRICT, _SNIFFED, _DOCTYPE = "strict", "sniffed", "doctype"


def _how_to_check(name: str, types: _ContentTypes) -> str:
    if name.lower().endswith(_XML_SUFFIXES):
        return _STRICT
    content_type = types.of(name)
    if content_type is not None:
        if content_type in _DOCTYPE_TYPES:
            return _DOCTYPE
        if content_type.endswith("+xml") or content_type in ("application/xml", "text/xml"):
            return _STRICT
    elif name.lower().endswith(_DOCTYPE_SUFFIXES):
        return _DOCTYPE
    # Libraries reach parts through relationships, whatever their name or declared type, so anything
    # else that looks like XML is checked too; for the same reason SVG and HTML parts are relaxed, not skipped.
    return _SNIFFED


def _starts_markup(ch: bytes) -> bool:
    return ch in (b"?", b"!") or ch.isalpha()


def _sniff(head: bytes) -> str | None:
    if head.startswith((b"\xff\xfe\x00\x00", b"\x00\x00\xfe\xff")):
        return "utf-32"
    if head.startswith((b"\xff\xfe", b"\xfe\xff")):
        return "utf-16"
    if head.startswith(b"\xef\xbb\xbf"):
        head = head[3:]
    # Without a BOM expat and libxml2 still detect UTF-16 and UTF-32 from the first `<`. The character after
    # it is checked so that an MP4 box size (00 00 00 3C, then "ftyp") is not taken for UTF-32.
    if head[:4] == b"\x00\x00\x00<" and head[4:7] == b"\x00\x00\x00" and _starts_markup(head[7:8]):
        return "utf-32"
    if head[:4] == b"<\x00\x00\x00" and head[5:8] == b"\x00\x00\x00" and _starts_markup(head[4:5]):
        return "utf-32"
    if head[:2] == b"\x00<" and head[2:3] == b"\x00" and _starts_markup(head[3:4]):
        return "utf-16"
    if head[:2] == b"<\x00" and head[3:4] == b"\x00" and _starts_markup(head[2:3]):
        return "utf-16"
    if head.lstrip(b" \t\r\n").startswith(b"<"):
        return "utf-8"
    return None


class _RootReached(Exception):
    pass


class _StopAtRoot:
    def start(self, tag, attrs):
        raise _RootReached


class _PlainEntitiesParser(DefusedXMLParser):
    def defused_entity_decl(self, name, is_parameter_entity, value, base, sysid, pubid, notation_name):
        # expat hands over the replacement text, character references already resolved, which is what any
        # parser downstream would expand. Without `&` or `%` in it an entity cannot reference another one,
        # so expanding it grows the text linearly at most.
        if is_parameter_entity or value is None or "&" in value or "%" in value:
            super().defused_entity_decl(name, is_parameter_entity, value, base, sysid, pubid, notation_name)


class _XmlScan:
    # Parses only up to the root start tag (a DTD can only come before it) unless a target wants the whole
    # document; building a tree of a large sheet would run into the worker's address-space limit.
    def __init__(self, *, strict: bool, allow_doctype: bool = False, target=None):
        parser = _PlainEntitiesParser if allow_doctype else DefusedXMLParser
        self._parser = parser(
            target=target or _StopAtRoot(), forbid_dtd=not allow_doctype, forbid_entities=True, forbid_external=True
        )
        self._strict = strict
        self._done = False

    def _run(self, step) -> None:
        if self._done:
            return
        try:
            step()
        except _RootReached:
            self._done = True
        except (DTDForbidden, EntitiesForbidden, ExternalReferenceForbidden) as e:
            raise _limits("an XML part declares a DTD or entities") from e
        except ParseError as e:
            if self._strict:
                raise _unreadable("an XML part is not well-formed") from e
            self._done = True

    def feed(self, chunk: bytes) -> None:
        self._run(lambda: self._parser.feed(chunk))

    def close(self) -> None:
        self._run(self._parser.close)


def _scanner(how: str, head: bytes) -> _XmlScan | None:
    if how == _STRICT:
        return _XmlScan(strict=True)
    encoding = _sniff(head)
    if encoding is None:
        return None
    # expat cannot read UTF-32 but libxml2 (python-pptx) can, so it cannot be let through unchecked.
    if encoding == "utf-32":
        raise _unreadable("an XML part is in an unsupported encoding")
    # Text and HTML often start with `<`, so a UTF-8 parse error only means "not XML". UTF-16 found by
    # sniffing is almost never anything but XML, so there a parse error marks a broken part; an HTML part
    # may well be UTF-16, though.
    return _XmlScan(strict=encoding != "utf-8" and how != _DOCTYPE, allow_doctype=how == _DOCTYPE)


# UTF-32 without a BOM is only recognised at the 8th byte; a little more covers a UTF-8 BOM before it.
_SNIFF_BYTES = 16


def _verify_member(zf: zipfile.ZipFile, info: zipfile.ZipInfo, how: str, target=None) -> None:
    # zipfile cuts output at the declared size and checks the CRC as soon as it gets there, so a forged
    # member would fail as a bad CRC. Two chunks of margin let the count see it inflate further first.
    probe = copy.copy(info)
    probe.file_size = info.file_size + 2 * CHUNK_SIZE
    read = 0
    scan = _XmlScan(strict=True, target=target) if target is not None else None
    deciding = scan is None
    head = b""
    try:
        with zf.open(probe) as member:
            while True:
                chunk = member.read1(CHUNK_SIZE)
                read += len(chunk)
                # The declared sizes passed the ratio and total limits, so holding each member to its
                # declared size applies those limits to what really inflates.
                if read > info.file_size:
                    raise _limits("an archive entry expands past its declared size")
                if deciding:
                    head += chunk
                    if chunk and len(head) < _SNIFF_BYTES:
                        continue
                    # The bytes held back while deciding are fed now. At end of file this turns the empty
                    # chunk into `head`, so the loop leaves only on the next, empty read.
                    scan, deciding, chunk = _scanner(how, head), False, head
                if scan is not None and chunk:
                    scan.feed(chunk)
                if not chunk:
                    break
            if scan is not None:
                scan.close()
    except _READ_ERRORS as e:
        raise _unreadable("an archive entry could not be read") from e
    if read != info.file_size:
        raise _unreadable("an archive entry is shorter than its declared size")


def open_verified(path: str) -> io.BytesIO:
    """Libraries must read the archive from this stream only: every member in it has inflated to exactly its
    declared size within the limits, and no part a library may parse as XML declares a DTD, except SVG and
    HTML parts, which may carry a DOCTYPE with plain internal entities only."""
    # Stored or deflated, an archive this large cannot stay within the total either, and it is read into memory whole.
    if os.path.getsize(path) > contract.ZIP_MAX_UNCOMPRESSED:
        raise _limits(f"the file is larger than {contract.ZIP_MAX_UNCOMPRESSED} bytes")
    with open(path, "rb") as f:
        data = _repair_name_case(f.read())
    stream = io.BytesIO(data)
    with _open(stream) as zf:
        infos = zf.infolist()
        _check_directory(infos)
        types = _ContentTypes([i.filename for i in infos])
        # Content types first: they decide which of the other members are XML.
        for info in sorted(infos, key=lambda i: i.filename.lower() != _CONTENT_TYPES):
            if info.filename.lower() == _CONTENT_TYPES:
                _verify_member(zf, info, _STRICT, target=types)
            else:
                _verify_member(zf, info, _how_to_check(info.filename, types))
    stream.seek(0)
    return stream

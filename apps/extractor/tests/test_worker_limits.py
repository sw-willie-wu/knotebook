import json
import random
import zipfile

import pytest

from knotebook_extractor.worker import CHILD_ENV_DEFAULTS, WorkerPool

from . import fixtures_office as fx
from .helpers_http import DOCX, PPTX

MIB = fx.MIB
# Which of these a file gets depends on the allocator settings: the same pptx is killed without the arena cap and
# parsed with it, and expat reports running out of memory as a parse error.
CONTAINED = {(422, "worker_killed"), (422, "limits_exceeded"), (422, "unreadable")}


def _block() -> bytes:
    # Letter runs of random length deflate about 30:1, under the archive ratio limit, unlike a repeated pattern.
    rng = random.Random(664)
    out = bytearray()
    while len(out) < MIB:
        out += bytes([rng.choice(b"abcdefghijklmnopqrstuvwxyz")]) * rng.randint(40, 120)
    return bytes(out[:MIB])


def _rewrite(src, dst, name: str, write) -> None:
    with zipfile.ZipFile(src) as zin, zipfile.ZipFile(dst, "w", zipfile.ZIP_DEFLATED) as zout:
        for info in zin.infolist():
            if info.filename != name:
                zout.writestr(info, zin.read(info))
        member = zipfile.ZipInfo(name)
        member.compress_type = zipfile.ZIP_DEFLATED
        with zout.open(member, "w", force_zip64=True) as f:
            write(f, zin.read(name) if name in zin.namelist() else b"")


@pytest.fixture(scope="module")
def hostile(tmp_path_factory):
    d = tmp_path_factory.mktemp("hostile")
    block = _block()

    def padding(f, _old):
        for _ in range(240):
            f.write(block)

    def comment(f, old):
        f.write(b'<?xml version="1.0" encoding="UTF-8"?>\n<!--')
        for _ in range(200):
            f.write(block)
        f.write(b"-->\n" + old.split(b"?>", 1)[1])

    pptx = d / "media-240.pptx"
    _rewrite(fx.pptx_custom(d, "base.pptx", ["one", "two"]), pptx, "ppt/media/padding.bin", padding)
    docx = d / "comment-200.docx"
    _rewrite(fx.docx_sections(d, 2, 3), docx, "word/document.xml", comment)
    small = fx.docx_sections(d, 1, 2)
    for path in (pptx, docx):
        assert path.stat().st_size < 16 * MIB
    return {"pptx": (pptx, PPTX), "docx": (docx, DOCX), "small": (small, DOCX)}


def job(path, mime) -> dict:
    return {"kind": "extract", "path": str(path), "mime": mime, "ocr": "off", "max_pages": 1000, "max_chars": 10**6, "timeout_ms": 120000}


@pytest.mark.parametrize("kind", ["pptx", "docx"])
def test_memory_hungry_office_files_are_contained(hostile, monkeypatch, kind):
    for name in CHILD_ENV_DEFAULTS:
        monkeypatch.delenv(name, raising=False)
    pool = WorkerPool(memory_mb=1536)
    try:
        result = pool.run(job(*hostile[kind]), hard_timeout_s=120)
        if "ok" in result:
            assert json.loads(result["ok"])["status"] in ("done", "partial")
        else:
            assert (result["error"]["status"], result["error"]["code"]) in CONTAINED
        after = pool.run(job(*hostile["small"]), hard_timeout_s=120)
        assert json.loads(after["ok"])["status"] == "done"
    finally:
        pool.close()

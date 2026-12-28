import http.client
import json
import os
import random
import socket
import sys
import tempfile
import time
from pathlib import Path

from tests import fixtures_office as fx
from tests.fixtures_pdf import PdfFiles
from tests.helpers_http import DOCX, MIB, PDF, PPTX
from tests.test_worker_limits import CONTAINED, _block, _rewrite

HOST = os.environ.get("EXTRACTOR_HOST", "extractor")
PORT = 8080
QUERY = "max_pages=1000&max_chars=1048576&timeout_ms=120000"


# Stands in for pytest's tmp_path_factory, which PdfFiles takes.
class _Dirs:
    def mktemp(self, name: str) -> Path:
        return Path(tempfile.mkdtemp(prefix=f"{name}-"))


def request(method: str, path: str, body: bytes = b"", mime: str | None = None, timeout_s: float = 180.0):
    headers = {"Authorization": f"Bearer {os.environ['EXTRACTOR_SECRET']}"}
    if method == "POST":
        headers["Content-Length"] = str(len(body))
    if mime:
        headers["X-Knotebook-Mime"] = mime
    conn = http.client.HTTPConnection(HOST, PORT, timeout=timeout_s)
    try:
        conn.request(method, path, body=body if method == "POST" else None, headers=headers)
        resp = conn.getresponse()
        return resp.status, dict(resp.getheaders()), json.loads(resp.read())
    finally:
        conn.close()


def extract(path: Path, mime: str, ocr: str = "off"):
    return request("POST", f"/v1/extract?ocr={ocr}&{QUERY}", path.read_bytes(), mime)


def check(ok: bool, message: str) -> None:
    if not ok:
        print(f"FAIL: {message}", file=sys.stderr)
        sys.exit(1)
    print(f"ok: {message}")


def table_docx(directory: Path, rows: int) -> Path:
    words = [w.encode() for w in ("alice", "bob", "north", "south", "budget", "plan", "region", "total")]
    rng = random.Random(rows)
    cell = (
        b'<w:tc><w:tcPr><w:tcW w:w="1200" w:type="dxa"/></w:tcPr><w:p><w:pPr><w:spacing w:after="0"/></w:pPr>'
        b'<w:r><w:rPr><w:sz w:val="18"/></w:rPr><w:t>%s</w:t></w:r></w:p></w:tc>'
    )

    def write(f, old):
        head, _, rest = old.partition(b"<w:body>")
        f.write(head + b"<w:body><w:tbl>")
        for r in range(rows):
            f.write(b"<w:tr>" + b"".join(cell % b" ".join([str(r).encode(), *rng.choices(words, k=4)]) for _ in range(8)) + b"</w:tr>")
        f.write(b"</w:tbl>" + rest)

    path = directory / f"table-{rows}.docx"
    _rewrite(fx.docx_sections(directory, 1, 2), path, "word/document.xml", write)
    return path


def hostile_files(directory: Path) -> dict[str, Path]:
    block = _block()

    def padding(f, _old):
        for _ in range(240):
            f.write(block)

    def comment(f, old):
        f.write(b'<?xml version="1.0" encoding="UTF-8"?>\n<!--')
        for _ in range(200):
            f.write(block)
        f.write(b"-->\n" + old.split(b"?>", 1)[1])

    pptx = directory / "media-240.pptx"
    _rewrite(fx.pptx_custom(directory, "base.pptx", ["one", "two"]), pptx, "ppt/media/padding.bin", padding)
    docx = directory / "comment-200.docx"
    _rewrite(fx.docx_sections(directory, 2, 3), docx, "word/document.xml", comment)
    return {"media-240.pptx": pptx, "comment-200.docx": docx, "table-25000.docx": table_docx(directory, 25_000)}


def small_text_works() -> None:
    status, _, body = request("POST", f"/v1/extract?{QUERY}", b"alice and bob\n", "text/plain")
    check(status == 200 and body["status"] == "done", f"a small text file extracts ({status})")
    check(body["segments"][0]["text"].strip() == "alice and bob", "the text comes back unchanged")


def cmd_outbound() -> None:
    # Control for the isolation checks: without outbound access here, their failures inside the extractor prove nothing.
    try:
        socket.create_connection(("1.1.1.1", 443), timeout=10).close()
        socket.getaddrinfo("example.com", 443)
    except OSError as e:
        check(False, f"the probe, on app's networks, reaches the internet ({e})")
    check(True, "the probe, on app's networks, reaches the internet")


def cmd_health(flavor: str) -> None:
    status, _, body = request("GET", "/v1/health")
    check(status == 200, f"the probe reaches {HOST}:{PORT}/v1/health ({status})")
    check(body["tool"]["flavor"] == flavor, f"the image is the {flavor} flavour ({body['tool']['flavor']})")
    check(body["capabilities"]["ocr"] is (flavor == "ocr"), f"capabilities.ocr is {flavor == 'ocr'}")


def cmd_limit(expected: str) -> None:
    status, _, body = request("GET", "/v1/health")
    reported = body["limits"]["max_body_bytes"]
    check(status == 200 and reported == int(expected), f"the largest file is {expected} bytes ({reported})")


def cmd_size(mib: str, status: str, code: str) -> None:
    got, _, body = request("POST", f"/v1/extract?{QUERY}", b"x" * (int(mib) * MIB), "text/plain")
    got_code = body.get("error", {}).get("code")
    check((got, got_code) == (int(status), code), f"a file of {mib} MiB is answered {status} {code} ({got} {got_code})")


def cmd_fills() -> None:
    half = b"x" * (15 * MIB)
    go = Path("/tmp/go")
    conn = http.client.HTTPConnection(HOST, PORT, timeout=180)
    conn.putrequest("POST", f"/v1/extract?{QUERY}")
    conn.putheader("Authorization", f"Bearer {os.environ['EXTRACTOR_SECRET']}")
    conn.putheader("X-Knotebook-Mime", "text/plain")
    conn.putheader("Content-Length", str(2 * len(half)))
    conn.endheaders()
    conn.send(half)
    deadline = time.monotonic() + 50
    while not go.exists() and time.monotonic() < deadline:
        time.sleep(0.1)
    conn.send(half)
    resp = conn.getresponse()
    code = json.loads(resp.read()).get("error", {}).get("code")
    check((resp.status, code) == (503, "busy"), f"a disk that fills while the file is written is answered 503 busy ({resp.status} {code})")


def cmd_office() -> None:
    directory = _Dirs().mktemp("hostile")
    for name, path in hostile_files(directory).items():
        mime = DOCX if name.endswith(".docx") else PPTX
        size = path.stat().st_size
        status, _, body = extract(path, mime)
        outcome = body.get("status") if status == 200 else body["error"]["code"]
        print(f"{name} ({size} bytes): {status} {outcome}")
        if status == 200:
            check(outcome in ("done", "partial"), f"{name} is extracted ({outcome})")
        else:
            check((status, outcome) in CONTAINED, f"{name} ends in a contract error ({status} {outcome})")
        small_text_works()


def cmd_blank_scan() -> None:
    path = Path(PdfFiles(_Dirs()).scanned_blank())
    status, _, body = extract(path, PDF, ocr="auto")
    check(status == 200, f"a blank scanned page extracts ({status})")
    sources = [(s["source"], s["text"]) for s in body["segments"]]
    check(sources == [("ocr", "")], f"the blank page is recognised as empty ({sources})")


def cmd_slow() -> None:
    path = table_docx(_Dirs().mktemp("slow"), 15_000)
    status, headers, body = extract(path, DOCX)
    code = body.get("error", {}).get("code")
    print(f"slow request: {status} {code} Retry-After={headers.get('Retry-After')}")
    check(status == 503 and code == "busy" and "Retry-After" in headers, "the running job is answered 503 busy on SIGTERM")


COMMANDS = {
    "outbound": cmd_outbound,
    "health": cmd_health,
    "text": small_text_works,
    "limit": cmd_limit,
    "size": cmd_size,
    "fills": cmd_fills,
    "office": cmd_office,
    "blank-scan": cmd_blank_scan,
    "slow": cmd_slow,
}

if __name__ == "__main__":
    COMMANDS[sys.argv[1]](*sys.argv[2:])

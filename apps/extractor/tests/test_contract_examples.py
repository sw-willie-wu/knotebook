import json
import os
from pathlib import Path

import pytest

from . import fixtures_office as fx
from .fixtures_pdf import pdf_files
from .helpers_http import (
    DOCX,
    HTTP_JOB,
    MIB,
    PDF,
    QUERY,
    Running,
    exchange,
    extract_headers,
    order,
    request_head,
    start,
)

EXAMPLES = Path(__file__).resolve().parents[1] / "contract" / "v1" / "examples"
# Fields whose values form a closed set: the real value has to be one the example shows, not only the same type.
# The flavour is left out because the examples mix both and the real one depends on the image.
ENUM_KEYS = frozenset({"schema_version", "name", "status", "kind", "format", "source", "reason"})


def shape_of(value, key: str | None = None):
    if isinstance(value, dict):
        return ("object", {k: shape_of(v, k) for k, v in value.items()})
    if isinstance(value, list):
        return ("array", [shape_of(v, key) for v in value])
    if value is None:
        return ("null",)
    kind = {bool: "bool", int: "int", float: "float", str: "string"}[type(value)]
    return (kind, value) if key in ENUM_KEYS else (kind,)


def covers(example, real, path: str = "$") -> None:
    if example[0] == "array" and real[0] == "array":
        if not example[1]:
            assert not real[1], f"{path}: the example is an empty list"
        for i, item in enumerate(real[1]):
            errors = []
            for candidate in example[1]:
                try:
                    covers(candidate, item, f"{path}[{i}]")
                    break
                except AssertionError as e:
                    errors.append(str(e))
            else:
                raise AssertionError(f"{path}[{i}] matches no example element: {errors}")
        return
    assert example[0] == real[0], f"{path}: {real[0]} where the example has {example[0]}"
    if example[0] == "object":
        assert set(example[1]) == set(real[1]), f"{path}: keys {sorted(real[1])} vs {sorted(example[1])}"
        for k in example[1]:
            covers(example[1][k], real[1][k], f"{path}.{k}")
    else:
        assert example == real or len(example) == 1, f"{path}: {real} where the example has {example}"


def example(name: str):
    return json.loads((EXAMPLES / f"{name}.json").read_text(encoding="utf-8"))


@pytest.fixture(scope="module")
def real():
    live = start()
    yield live
    live.srv.stop()


@pytest.fixture(scope="module")
def gated():
    live = start(HTTP_JOB, max_body=MIB)
    yield live
    live.srv.stop()


@pytest.fixture(scope="module")
def pdfs(tmp_path_factory):
    return pdf_files(tmp_path_factory)


def test_every_example_is_checked():
    names = {p.stem for p in EXAMPLES.glob("*.json")}
    assert names == set(CASES) | {"health.standard", "health.ocr", "error.500", "error.503"}


def _health(real, _pdfs, _tmp):
    return real.health()


def _done(real, pdfs, _tmp):
    return real.extract(Path(pdfs.text_pages(2)).read_bytes(), PDF)


def _partial(real, pdfs, _tmp):
    return real.extract(Path(pdfs.mixed("TSSTTT")).read_bytes(), PDF, "ocr=auto&max_pages=3&max_chars=1000000&timeout_ms=60000")


def _from_page(real, pdfs, _tmp):
    return real.extract(Path(pdfs.mixed("TSTTTT")).read_bytes(), PDF, f"{QUERY}&from_page=3")


def _huge(real, _pdfs, tmp):
    query = f"ocr=off&max_pages={10**30}&max_chars={10**30}&timeout_ms={10**12}"
    return real.extract(fx.docx_sections(tmp, 2, 4).read_bytes(), DOCX, query)


def _render(real, pdfs, _tmp):
    return real.render(Path(pdfs.text_pages(3)).read_bytes(), "pages=2")


def _e400(real, _pdfs, _tmp):
    return real.extract(b"x", query="ocr=off&max_pages=0&max_chars=1&timeout_ms=1")


def _e401(real, _pdfs, _tmp):
    return real.extract(b"x", auth="Bearer nope-0123456789abcdef0123456789abcdef")


def _e413(real, _pdfs, _tmp):
    head = request_head("POST", f"/v1/extract?{QUERY}", extract_headers(b"") | {"Content-Length": str(64 * MIB)})
    return exchange(real.port, head)


def _e415(real, _pdfs, _tmp):
    return real.extract(b"x", "image/png")


def _e422(real, pdfs, _tmp):
    return real.extract(Path(pdfs.garbage()).read_bytes(), PDF)


CASES = {
    "extract.done": (_done, 200),
    "extract.partial": (_partial, 200),
    "extract.from-page": (_from_page, 200),
    "extract.huge-params": (_huge, 200),
    "render": (_render, 200),
    "error.400": (_e400, 400),
    "error.401": (_e401, 401),
    "error.413": (_e413, 413),
    "error.415": (_e415, 415),
    "error.422": (_e422, 422),
}


@pytest.mark.parametrize("name", sorted(CASES))
def test_real_output_has_the_example_shape(real, pdfs, tmp_path, name):
    make, status = CASES[name]
    resp = make(real, pdfs, tmp_path)
    assert resp.status == status, resp.body
    covers(shape_of(example(name)), shape_of(resp.json))


def test_health_has_the_example_shape(real):
    flavor = os.environ.get("EXTRACTOR_FLAVOR") or "standard"
    resp = real.health()
    assert resp.status == 200
    covers(shape_of(example(f"health.{flavor}")), shape_of(resp.json))


def test_internal_and_busy_errors_have_the_example_shape(gated, tmp_path):
    resp = gated.extract(order(**{"raise": "assert"}))
    assert resp.status == 500
    covers(shape_of(example("error.500")), shape_of(resp.json))
    running = Running(gated, tmp_path)
    resp = gated.extract(order())
    assert resp.status == 503
    covers(shape_of(example("error.503")), shape_of(resp.json))
    assert running.finish().status == 200


def test_shape_check_catches_a_missing_key_and_a_wrong_enum():
    good = example("extract.done")
    covers(shape_of(good), shape_of(good))
    missing = {k: v for k, v in good.items() if k != "warnings"}
    with pytest.raises(AssertionError):
        covers(shape_of(good), shape_of(missing))
    wrong = json.loads(json.dumps(good))
    wrong["segments"][0]["source"] = "vlm"
    with pytest.raises(AssertionError):
        covers(shape_of(good), shape_of(wrong))
    with pytest.raises(AssertionError):
        covers(shape_of(good), shape_of({**good, "warnings": [{"code": "x", "message": "y"}]}))

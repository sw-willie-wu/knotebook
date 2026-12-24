import base64
import io

import pytest
from PIL import Image

from knotebook_extractor.render import RenderRequestError, render_pages
from knotebook_extractor.segments import ExtractError

from .fixtures_pdf import A3, A4, pdf_files


@pytest.fixture(scope="session")
def pdfs(tmp_path_factory):
    return pdf_files(tmp_path_factory)


def decoded(page):
    return Image.open(io.BytesIO(base64.b64decode(page["png_base64"])))


def test_render_long_edge(pdfs):
    portrait, landscape = render_pages(pdfs.for_render(), [1, 2], 1600)
    assert (portrait["number"], portrait["height"]) == (1, 1600)
    assert portrait["width"] < 1600
    assert (landscape["number"], landscape["width"]) == (2, 1600)
    assert landscape["height"] < 1600
    for page in (portrait, landscape):
        image = decoded(page)
        assert image.format == "PNG"
        assert image.size == (page["width"], page["height"])


@pytest.mark.parametrize("long_edge", [512, 1000, 1999, 2048])
def test_render_long_edge_is_exact_at_any_size(pdfs, long_edge):
    pages = render_pages(pdfs.for_render(), [1, 2, 3], long_edge)
    assert [max(p["width"], p["height"]) for p in pages] == [long_edge] * 3


def test_render_long_edge_is_exact_when_the_scale_rounds_up(pdfs):
    # 599 / 1191 * 1191 is a little over 599 in floating point, so a plain ceil() would give 600.
    [page] = render_pages(pdfs.sized_scans((A4, A3)), [2], 599)
    assert page["height"] == 599


def test_render_keeps_the_requested_order(pdfs):
    assert [p["number"] for p in render_pages(pdfs.for_render(), [3, 1], 512)] == [3, 1]


@pytest.mark.parametrize("pages", [[0], [4], [1, 4]])
def test_render_missing_page(pdfs, pages):
    with pytest.raises(RenderRequestError):
        render_pages(pdfs.for_render(), pages, 1600)


def test_render_limits(pdfs):
    with pytest.raises(RenderRequestError):
        render_pages(pdfs.text_pages(20), list(range(1, 12)), 1600)
    for long_edge in (511, 2049):
        with pytest.raises(RenderRequestError):
            render_pages(pdfs.for_render(), [1], long_edge)


def test_render_encrypted_pdf(pdfs):
    with pytest.raises(ExtractError) as e:
        render_pages(pdfs.encrypted(), [1], 1600)
    assert (e.value.status, e.value.code) == (422, "encrypted")


def test_render_request_error_is_a_value_error():
    assert issubclass(RenderRequestError, ValueError)


def test_render_page_pdfium_cannot_load(pdfs):
    [page] = render_pages(pdfs.dangling_kid(), [1], 512)
    assert page["number"] == 1
    with pytest.raises(ExtractError) as e:
        render_pages(pdfs.dangling_kid(), [1, 2], 512)
    assert (e.value.status, e.value.code) == (422, "unreadable")

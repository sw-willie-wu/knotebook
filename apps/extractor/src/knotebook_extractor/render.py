import base64
import io
import math

import pypdfium2 as pdfium

from .contract import MAX_RENDER_PAGES, RENDER_LONG_EDGE
from .pdf import open_pdf
from .segments import ExtractError


# Separate from ValueError raised inside pypdfium2 or PIL: only a mistake in the request may become a 400,
# which makes the server stop sending to this extractor.
class RenderRequestError(ValueError):
    pass


def render_pages(path: str, pages: list[int], long_edge: int) -> list[dict]:
    low, high, _ = RENDER_LONG_EDGE
    if not low <= long_edge <= high:
        raise RenderRequestError(f"long_edge must be between {low} and {high}")
    if len(pages) > MAX_RENDER_PAGES:
        raise RenderRequestError(f"at most {MAX_RENDER_PAGES} pages can be rendered at once")
    doc = open_pdf(path)
    try:
        missing = [n for n in pages if not 1 <= n <= len(doc)]
        if missing:
            raise RenderRequestError(f"page {missing[0]} does not exist")
        return [_render(doc, n, long_edge) for n in pages]
    finally:
        doc.close()


def _render(doc, number: int, long_edge: int) -> dict:
    try:
        page = doc[number - 1]
    except pdfium.PdfiumError:
        raise ExtractError(422, "unreadable", f"page {number} could not be loaded") from None
    try:
        longest = max(page.get_size())
        scale = long_edge / longest
        # pypdfium2 sizes the bitmap with ceil(), so a product a hair over the target would add a pixel.
        while math.ceil(longest * scale) > long_edge:
            scale = math.nextafter(scale, 0)
        image = page.render(scale=scale).to_pil()
    finally:
        page.close()
    png = io.BytesIO()
    image.save(png, format="PNG")
    return {
        "number": number,
        "width": image.width,
        "height": image.height,
        "png_base64": base64.b64encode(png.getvalue()).decode("ascii"),
    }

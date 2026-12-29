"""Safe image loading and normalization for DOCX/PPTX embedding."""

from __future__ import annotations

import io
from dataclasses import dataclass
from pathlib import Path

from PIL import Image, UnidentifiedImageError

# Guard against decompression bombs (~36 MP max).
Image.MAX_IMAGE_PIXELS = 36_000_000

_DIRECT_FORMATS = {"PNG", "JPEG", "GIF", "BMP", "TIFF"}


@dataclass(frozen=True)
class PreparedImage:
    data: bytes
    width_px: int
    height_px: int


def prepare_image_for_office(path: Path) -> PreparedImage | None:
    """Validates an image file and normalizes formats unsupported by Office (e.g. WebP) to PNG."""
    try:
        with Image.open(path) as img:
            width, height = img.size
            if width <= 0 or height <= 0:
                return None
            fmt = (img.format or "").upper()
            if fmt in _DIRECT_FORMATS:
                return PreparedImage(data=path.read_bytes(), width_px=width, height_px=height)
            buf = io.BytesIO()
            converted = img.convert("RGBA") if img.mode in ("P", "LA", "RGBA") else img.convert("RGB")
            converted.save(buf, format="PNG")
            return PreparedImage(data=buf.getvalue(), width_px=width, height_px=height)
    except (OSError, UnidentifiedImageError, Image.DecompressionBombError, ValueError):
        return None

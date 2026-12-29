"""Safe image loading, EXIF orientation normalization, and re-encoding for Word embedding."""

from __future__ import annotations

import io
from dataclasses import dataclass
from pathlib import Path

from PIL import Image, ImageOps, UnidentifiedImageError

# Exact pixel cap (~36 MP). Pillow only raises DecompressionBombError past 2 * MAX_IMAGE_PIXELS,
# so set Pillow's threshold to half the cap and also check width * height explicitly below.
MAX_IMAGE_PIXELS = 36_000_000
Image.MAX_IMAGE_PIXELS = MAX_IMAGE_PIXELS // 2


@dataclass(frozen=True)
class PreparedImage:
    data: bytes
    width_px: int
    height_px: int


def prepare_image_for_office(path: Path) -> PreparedImage | None:
    """Validates an image, applies EXIF orientation, and re-encodes via Pillow so python-docx always sees valid headers."""
    try:
        with Image.open(path) as raw_img:
            raw_w, raw_h = raw_img.size
            if raw_w <= 0 or raw_h <= 0 or raw_w * raw_h > MAX_IMAGE_PIXELS:
                return None
            src_fmt = (raw_img.format or "").upper()
            img = ImageOps.exif_transpose(raw_img)
            width, height = img.size
            if width <= 0 or height <= 0 or width * height > MAX_IMAGE_PIXELS:
                return None

            buf = io.BytesIO()
            # Re-encode every image so stripped JPEGs (missing JFIF/Exif headers) and WebP/etc. always load in Word.
            if src_fmt == "JPEG" and img.mode in ("RGB", "L"):
                rgb = img if img.mode == "RGB" else img.convert("RGB")
                rgb.save(buf, format="JPEG", quality=90, optimize=True)
            else:
                converted = img.convert("RGBA") if img.mode in ("P", "LA", "RGBA", "PA") else img.convert("RGB")
                converted.save(buf, format="PNG")
            return PreparedImage(data=buf.getvalue(), width_px=width, height_px=height)
    except (OSError, UnidentifiedImageError, Image.DecompressionBombError, ValueError):
        return None

import math
import os
from importlib.metadata import version
from pathlib import Path
from typing import TYPE_CHECKING, Protocol

if TYPE_CHECKING:
    from PIL import Image

# EXTRACTOR_TASK_MEMORY_MB was sized for OCR input of at most A4 at 200 dpi; larger renders run out of address space.
MAX_OCR_DPI = 200
MAX_OCR_PIXELS = 1654 * 2339
# Each thread takes address space: 16 of them run out of EXTRACTOR_TASK_MEMORY_MB, and 12 are already slower than 8.
MAX_OCR_THREADS = 8


class OcrEngine(Protocol):
    def recognize(self, image: "Image.Image") -> str: ...


def cpu_quota(root: str = "/sys/fs/cgroup") -> int:
    # Not os.cpu_count() or sched_getaffinity: inside a container both report the host's CPUs,
    # and an onnxruntime pool that large on a one-CPU quota makes each page several times slower.
    base = Path(root)
    try:
        quota, period = (base / "cpu.max").read_text().split()[:2]
    except (OSError, ValueError):
        pass
    else:
        try:
            return _ceil_quota(int(quota), int(period)) if quota != "max" else 1
        except ValueError:
            return 1
    try:
        quota_us = int((base / "cpu" / "cpu.cfs_quota_us").read_text())
        period_us = int((base / "cpu" / "cpu.cfs_period_us").read_text())
    except (OSError, ValueError):
        return 1
    return _ceil_quota(quota_us, period_us)


def _ceil_quota(quota: int, period: int) -> int:
    if quota <= 0 or period <= 0:
        return 1
    return max(1, math.ceil(quota / period))


def render_scale(width_pt: float, height_pt: float) -> float:
    scale = min(MAX_OCR_DPI / 72, math.sqrt(MAX_OCR_PIXELS / (width_pt * height_pt)))
    # pypdfium2 sizes the bitmap with ceil(), which can add a row and a column beyond the cap;
    # the largest s with (w*s + 1) * (h*s + 1) <= cap keeps the rounded size inside it.
    if math.ceil(width_pt * scale) * math.ceil(height_pt * scale) > MAX_OCR_PIXELS:
        w, h = width_pt, height_pt
        scale = (math.sqrt((w + h) ** 2 + 4 * w * h * (MAX_OCR_PIXELS - 1)) - (w + h)) / (2 * w * h)
    return scale


class _RapidOcrEngine:
    def __init__(self, engine):
        self._engine = engine

    def recognize(self, image: "Image.Image") -> str:
        # A PIL image, not a path: RapidOCR fetches string inputs that look like URLs.
        result = self._engine(image)
        return "\n".join(result.txts or ())


def load_engine() -> OcrEngine | None:
    if os.environ.get("EXTRACTOR_FLAVOR") != "ocr":
        return None
    from rapidocr import RapidOCR

    engine = RapidOCR(
        params={
            "Global.log_level": "warning",
            "EngineConfig.onnxruntime.intra_op_num_threads": min(cpu_quota(), MAX_OCR_THREADS),
            "EngineConfig.onnxruntime.inter_op_num_threads": 1,
        }
    )
    return _RapidOcrEngine(engine)


def engine_label() -> str | None:
    if os.environ.get("EXTRACTOR_FLAVOR") != "ocr":
        return None
    # The loader and defaults RapidOCR() itself uses, so the label names the models load_engine() gets.
    from rapidocr.main import DEFAULT_CFG_PATH
    from rapidocr.utils.parse_parameters import ParseParams

    model = ParseParams.load(DEFAULT_CFG_PATH).Rec.ocr_version
    return f"rapidocr {version('rapidocr')} / {model.value}"

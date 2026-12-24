import os

import pytest

# Some tests import markitdown (and so onnxruntime) without importing knotebook_extractor first.
os.environ.setdefault("ORT_DISABLE_TELEMETRY", "1")


def pytest_collection_modifyitems(config, items):
    # Keyed on the declared flavour, not on whether rapidocr imports: in the OCR image a broken install must fail.
    if os.environ.get("EXTRACTOR_FLAVOR") == "ocr":
        return
    skip = pytest.mark.skip(reason="needs EXTRACTOR_FLAVOR=ocr")
    for item in items:
        if item.get_closest_marker("ocr") is not None:
            item.add_marker(skip)

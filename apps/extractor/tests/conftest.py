import os

# Some tests import markitdown (and so onnxruntime) without importing knotebook_extractor first.
os.environ.setdefault("ORT_DISABLE_TELEMETRY", "1")

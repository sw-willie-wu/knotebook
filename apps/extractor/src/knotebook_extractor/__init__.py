import os

# markitdown imports onnxruntime (through magika), whose default telemetry stores a device id under $HOME and uploads events.
os.environ.setdefault("ORT_DISABLE_TELEMETRY", "1")

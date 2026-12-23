import os
import time

# Stands in for the parsers and the OCR engine, which take seconds to import and load in a new process.
START_S = 1.5


def prepare() -> None:
    time.sleep(START_S)


def job(order: dict) -> dict:
    time.sleep(order.get("seconds", 0))
    return {"pid": os.getpid()}

import json
import os
import time
from dataclasses import asdict

from knotebook_extractor import worker
from knotebook_extractor.segments import ExtractError

# The pool looks for prepare() in the module of its target: with it, a job starts with every import done.
from knotebook_extractor.worker import prepare  # noqa: F401

from .helpers_worker import _mark

STALL_S = 600


class FakeEngine:
    def __init__(self):
        self.calls = 0

    def recognize(self, image):
        self.calls += 1
        return f"recognised {self.calls}"


def _stop(how: str, marks: str | None) -> None:
    _mark(marks, "started")
    if how == "sleep":
        time.sleep(STALL_S)
    if how == "exit":
        os._exit(3)
    if how == "memory":
        raise MemoryError
    raise ValueError(how)


def _stop_at_call(module, name: str, call: int, how: str, marks: str | None) -> None:
    real = getattr(module, name)
    calls = 0

    def stopping(*args):
        nonlocal calls
        calls += 1
        if calls == call:
            _stop(how, marks)
        return real(*args)

    setattr(module, name, stopping)


def _fail_to_reopen(pdf, after_pages: int) -> None:
    real = pdf.open_pdf
    opens = 0

    def once(path):
        nonlocal opens
        opens += 1
        if opens > 1:
            raise ExtractError(422, "unreadable")
        return real(path)

    pdf.REOPEN_PAGES = after_pages
    pdf.open_pdf = once


def _stall_inside_page(number: int) -> None:
    real = worker.report_progress

    def stalling(progress):
        if progress.page.number == number:
            payload = json.dumps(asdict(progress)).encode()
            head = json.dumps({"kind": "progress"}).encode()
            worker._CHILD_SOCKET.sendall(worker._FRAME.pack(len(head), len(payload)) + head + payload[:10])
            time.sleep(STALL_S)
        real(progress)

    worker.report_progress = stalling


def _repeat_page(number: int) -> None:
    real = worker.report_progress

    def repeating(progress):
        real(progress)
        while progress.page.number == number:
            real(progress)

    worker.report_progress = repeating


def pdf_job(order: dict) -> bytes:
    from knotebook_extractor import pdf

    worker._ENGINE = FakeEngine()
    marks = order.get("marks")
    if "text" in order:
        _stop_at_call(pdf, "_text_layer", *order["text"], marks)
    if "ocr_page" in order:
        _stop_at_call(pdf, "_recognize", *order["ocr_page"], marks)
    if "encode" in order:
        _stop_at_call(worker, "to_response", 1, order["encode"], marks)
    if "reopen_fails_after" in order:
        _fail_to_reopen(pdf, order["reopen_fails_after"])
    if "stall_inside" in order:
        _stall_inside_page(order["stall_inside"])
    if "repeat" in order:
        _repeat_page(order["repeat"])
    return worker.run_job(order["job"])

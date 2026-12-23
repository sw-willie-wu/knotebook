import json
import os
import signal
import time
from pathlib import Path

from knotebook_extractor.segments import ExtractError
from knotebook_extractor.worker import JobError

WAIT_S = 60.0
LEAKY = "word/document.xml in /tmp/secret-plan.docx: 機密內容"


def _mark(where: str | None, name: str) -> None:
    if where:
        Path(where, name).write_text(str(os.getpid()))


def wait_for(path: Path) -> None:
    deadline = time.monotonic() + WAIT_S
    while not path.exists():
        if time.monotonic() > deadline:
            raise TimeoutError(f"{path.name} never appeared")
        time.sleep(0.01)


def _spin_ignoring_signals() -> None:
    signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGTERM, signal.SIGINT, signal.SIGALRM, signal.SIGHUP})
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    while True:
        pass


def job(order: dict):
    _mark(order.get("marks"), "started")
    do = order.get("do", "ok")
    if do == "ok":
        return {"pid": os.getpid(), "echo": order.get("echo")}
    if do == "env":
        return {name: os.environ.get(name) for name in order["names"]}
    if do == "sleep":
        time.sleep(order["seconds"])
        return {"pid": os.getpid()}
    if do == "spin":
        _spin_ignoring_signals()
    if do == "hog":
        blocks = [bytearray(1024 * 1024) for _ in range(order["mb"])]
        return {"held": len(blocks)}
    if do == "exit":
        os._exit(3)
    if do == "assert":
        raise AssertionError(LEAKY)
    if do == "extract_error":
        raise ExtractError(order["status"], order["code"], LEAKY)
    if do == "job_error":
        raise JobError(order["status"], order["code"])
    if do == "bytes":
        return b"x" * order["size"]
    raise ValueError(do)


def http_job(order: dict) -> bytes:
    body = Path(order["path"]).read_bytes()
    plan = json.loads(body) if body.startswith(b"{") else {}
    _mark(plan.get("marks"), "started")
    if plan.get("gate"):
        wait_for(Path(plan["gate"]))
    if plan.get("sleep"):
        time.sleep(plan["sleep"])
    if plan.get("spin"):
        _spin_ignoring_signals()
    if plan.get("raise") == "assert":
        raise AssertionError(LEAKY)
    if plan.get("raise") == "extract_error":
        raise ExtractError(422, "unreadable", LEAKY)
    if plan.get("raise") == "memory":
        raise MemoryError
    reply = {"size": len(body), "job": {k: v for k, v in order.items() if k != "path"}}
    return json.dumps(reply).encode()

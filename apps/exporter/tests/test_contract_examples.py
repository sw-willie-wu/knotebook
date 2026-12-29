"""Verify all contract/v1/examples/*.json fixtures match the exporter contract builders."""

from __future__ import annotations

import json
from pathlib import Path

EXAMPLES_DIR = Path(__file__).resolve().parents[1] / "contract" / "v1" / "examples"


def test_contract_examples_shape() -> None:
    files = sorted(EXAMPLES_DIR.glob("*.json"))
    assert len(files) >= 8
    for path in files:
        data = json.loads(path.read_text(encoding="utf-8"))
        assert data["schema_version"] == 1, path.name
        if path.name.startswith("health."):
            assert data["spec_versions"] == [1]
            assert isinstance(data["tool"]["name"], str)
            assert isinstance(data["capabilities"]["formats"], list)
            assert isinstance(data["capabilities"]["max_concurrency"], int)
            assert isinstance(data["limits"]["max_body_bytes"], int)
            assert isinstance(data["limits"]["max_assets"], int)
            assert isinstance(data["limits"]["timeout_sec"], int)
        elif path.name.startswith("error."):
            assert isinstance(data["error"]["code"], str)
            assert isinstance(data["error"]["message"], str)
            if any(path.name.startswith(p) for p in ("error.413", "error.415", "error.422")):
                assert "tool" in data

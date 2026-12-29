"""Container HEALTHCHECK probe: GET /v1/health with EXPORTER_SECRET."""

from __future__ import annotations

import json
import os
import sys
import urllib.request


def main() -> int:
    secret = os.environ.get("EXPORTER_SECRET", "")
    port = os.environ.get("EXPORTER_PORT", "8080")
    req = urllib.request.Request(
        f"http://127.0.0.1:{port}/v1/health",
        headers={"Authorization": f"Bearer {secret}"},
    )
    try:
        with urllib.request.urlopen(req, timeout=4) as res:
            if res.status != 200:
                return 1
            body = json.loads(res.read(65536))
            return 0 if body.get("schema_version") == 1 else 1
    except (OSError, ValueError):
        return 1


if __name__ == "__main__":
    sys.exit(main())

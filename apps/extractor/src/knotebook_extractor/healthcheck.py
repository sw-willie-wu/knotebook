import http.client
import os
import sys

from .server import PORT


def check(host: str, port: int, secret: str, timeout_s: float = 4.0) -> int:
    conn = http.client.HTTPConnection(host, port, timeout=timeout_s)
    try:
        conn.request("GET", "/v1/health", headers={"Authorization": f"Bearer {secret}"})
        return 0 if conn.getresponse().status == 200 else 1
    except (OSError, ValueError, http.client.HTTPException):
        return 1
    finally:
        conn.close()


def main() -> None:
    sys.exit(check("127.0.0.1", PORT, os.environ.get("EXTRACTOR_SECRET", "")))


if __name__ == "__main__":
    main()

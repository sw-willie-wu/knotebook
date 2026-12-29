"""License check for apps/exporter (mirrors apps/extractor/scripts/check_licenses.py)."""

from __future__ import annotations

import re
import sys
from collections.abc import Iterable
from importlib import metadata

MIN_PACKAGES = 5
_GPL = re.compile(r"GPL|General Public License", re.IGNORECASE)
_UNKNOWN = {"", "unknown"}


def license_strings(meta: metadata.PackageMetadata) -> list[str]:
    found: list[str] = []
    for key in ("License-Expression", "License"):
        value = (meta.get(key) or "").strip()
        if value.lower() not in _UNKNOWN:
            found.append(value)
    for classifier in meta.get_all("Classifier") or []:
        if classifier.startswith("License ::"):
            found.append(classifier)
    return found


def find_violations(metas: Iterable[metadata.PackageMetadata]) -> list[str]:
    violations: list[str] = []
    count = 0
    for meta in metas:
        count += 1
        name = meta.get("Name") or "<unnamed>"
        strings = license_strings(meta)
        if not strings:
            violations.append(f"{name}: missing license metadata")
            continue
        for s in strings:
            if _GPL.search(s):
                violations.append(f"{name}: disallowed license {s!r}")
                break
    if count < MIN_PACKAGES:
        violations.append(f"Only {count} distributions found (expected >= {MIN_PACKAGES}).")
    return violations


def main() -> int:
    metas = [dist.metadata for dist in metadata.distributions()]
    violations = find_violations(metas)
    if violations:
        for v in violations:
            print(f"LICENSE VIOLATION: {v}", file=sys.stderr)
        return 1
    print(f"licenses OK ({len(metas)} distributions checked)")
    return 0


if __name__ == "__main__":
    sys.exit(main())

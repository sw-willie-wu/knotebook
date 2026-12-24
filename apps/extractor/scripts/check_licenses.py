# Same rule as scripts/check-licenses.mjs: a licence string containing GPL (LGPL, AGPL too) or no licence at all fails.
# Package metadata cannot see native libraries vendored inside wheels, so those are checked against BUNDLED_LIBRARIES.
import platform
import re
import sys
import sysconfig
from collections.abc import Iterable
from importlib import metadata
from pathlib import Path
from typing import NamedTuple

EXEMPTIONS: dict[str, str] = {}

# The project's own environment has far more; fewer means the wrong interpreter or a failed sync.
MIN_PACKAGES = 20


class Bundled(NamedTuple):
    licence: str
    reason: str
    # Wheels for other architectures vendor a different set; there a missing file is expected, not stale.
    machines: frozenset[str] | None = None


_PERMISSIVE = "permissive; attribution in THIRD_PARTY_NOTICES.md"
_DUAL = "dual-licensed; used under the permissive option"
_LGPL = "LGPL, shipped unmodified as a separate shared library the user can replace; extractor images only"
_GCC_EXCEPTION = "GCC Runtime Library Exception permits shipping it with independent code; extractor images only"

# (distribution, library stem) -> licence. Stems drop the hash auditwheel adds and the version suffixes.
# Each entry gives the file's licence and why it is acceptable, naming the statically linked projects identified in it.
# THIRD_PARTY_NOTICES.md is built from the wheels' own licence files and upstream texts, not from these strings.
BUNDLED_LIBRARIES: dict[tuple[str, str], Bundled] = {
    ("numpy", "libscipy_openblas64_"): Bundled(
        "BSD-3-Clause (OpenBLAS, LAPACKE) and BSD-3-Clause-Open-MPI (LAPACK), with libgfortran linked in: "
        "GPL-3.0-or-later WITH GCC-exception-3.1 (numpy's LICENSE.txt)",
        _GCC_EXCEPTION,
    ),
    ("onnxruntime", "libonnxruntime"): Bundled(
        "MIT, plus the components in onnxruntime/ThirdPartyNotices.txt, among them Eigen (MPL-2.0) "
        "and Mbed TLS (Apache-2.0 OR GPL-2.0-or-later, used under Apache-2.0)",
        _PERMISSIVE,
    ),
    ("onnxruntime", "libonnxruntime_providers_shared"): Bundled("MIT", _PERMISSIVE),
    ("pypdfium2", "libpdfium"): Bundled("BSD-3-Clause AND Apache-2.0, plus the components in BUILD_LICENSES", _PERMISSIVE),
    ("pillow", "libXau"): Bundled("MIT", _PERMISSIVE),
    ("pillow", "libavif"): Bundled(
        "BSD-2-Clause, with libaom (BSD-2-Clause, with the AOM Patent License 1.0), dav1d (BSD-2-Clause) "
        "and libsharpyuv (BSD-3-Clause) linked in",
        _PERMISSIVE,
    ),
    ("pillow", "libbrotlicommon"): Bundled("MIT", _PERMISSIVE),
    ("pillow", "libbrotlidec"): Bundled("MIT", _PERMISSIVE),
    ("pillow", "libfreetype"): Bundled("FTL OR GPL-2.0-or-later, with bzip2 (bzip2-1.0.6) linked in", _DUAL),
    ("pillow", "libharfbuzz"): Bundled("MIT-Modern-Variant", _PERMISSIVE),
    ("pillow", "libjpeg"): Bundled("IJG AND BSD-3-Clause AND Zlib (libjpeg-turbo)", _PERMISSIVE),
    ("pillow", "liblcms2"): Bundled("MIT", _PERMISSIVE),
    ("pillow", "liblzma"): Bundled("0BSD (public domain before xz 5.6)", _PERMISSIVE),
    ("pillow", "libopenjp2"): Bundled("BSD-2-Clause", _PERMISSIVE),
    ("pillow", "libpng16"): Bundled("libpng-2.0", _PERMISSIVE),
    ("pillow", "libsharpyuv"): Bundled("BSD-3-Clause", _PERMISSIVE),
    ("pillow", "libtiff"): Bundled("libtiff", _PERMISSIVE),
    ("pillow", "libwebp"): Bundled("BSD-3-Clause", _PERMISSIVE),
    ("pillow", "libwebpdemux"): Bundled("BSD-3-Clause", _PERMISSIVE),
    ("pillow", "libwebpmux"): Bundled("BSD-3-Clause", _PERMISSIVE),
    ("pillow", "libxcb"): Bundled("MIT", _PERMISSIVE),
    ("pillow", "libzstd"): Bundled("BSD-3-Clause OR GPL-2.0-only", _DUAL),
    ("opencv-python-headless", "libaom"): Bundled("BSD-2-Clause, with the AOM Patent License 1.0", _PERMISSIVE),
    ("opencv-python-headless", "libavcodec"): Bundled("LGPL-2.1-or-later (FFmpeg)", _LGPL),
    ("opencv-python-headless", "libavformat"): Bundled(
        "LGPL-2.1-or-later (FFmpeg), with OpenSSL 1.1.1 linked in: OpenSSL AND SSLeay "
        "(cv2's LICENSE-3RD-PARTY.txt)",
        _LGPL,
    ),
    ("opencv-python-headless", "libavutil"): Bundled("LGPL-2.1-or-later (FFmpeg)", _LGPL),
    ("opencv-python-headless", "libswresample"): Bundled("LGPL-2.1-or-later (FFmpeg)", _LGPL),
    ("opencv-python-headless", "libswscale"): Bundled("LGPL-2.1-or-later (FFmpeg)", _LGPL),
    ("opencv-python-headless", "libavif"): Bundled("BSD-2-Clause, with libyuv (BSD-3-Clause) linked in", _PERMISSIVE),
    ("opencv-python-headless", "libdav1d"): Bundled("BSD-2-Clause", _PERMISSIVE),
    ("opencv-python-headless", "libgfortran"): Bundled("GPL-3.0-or-later WITH GCC-exception-3.1", _GCC_EXCEPTION),
    ("opencv-python-headless", "libopenblasp-r0"): Bundled(
        "BSD-3-Clause (OpenBLAS, LAPACKE) and BSD-3-Clause-Open-MPI (LAPACK); "
        "cv2's LICENSE-3RD-PARTY.txt does not cover it",
        _PERMISSIVE,
    ),
    ("opencv-python-headless", "libpng16"): Bundled("libpng-2.0", _PERMISSIVE),
    ("opencv-python-headless", "libquadmath"): Bundled(
        "LGPL-2.1-or-later, some files LGPL-2.0-or-later", _LGPL, machines=frozenset({"x86_64"})
    ),
    ("opencv-python-headless", "libvpx"): Bundled("BSD-3-Clause", _PERMISSIVE),
    ("shapely", "libgeos"): Bundled(
        "LGPL-2.1 (GEOS), with nlohmann/json (MIT) and Ryu (Apache-2.0 OR BSL-1.0) compiled in", _LGPL
    ),
    ("shapely", "libgeos_c"): Bundled("LGPL-2.1 (GEOS)", _LGPL),
}

_GPL = re.compile(r"GPL|General Public License", re.IGNORECASE)
_UNKNOWN = {"", "unknown"}
_EXTENSION = re.compile(r"\.(cpython-[^.]+|abi3)\.so$")
_SHARED = re.compile(r"^(?P<stem>.+?)(?:-[0-9a-f]{8})?(?:\.\d+)*\.so(?:\.\d+)*$")


def normalize_name(name: str) -> str:
    return re.sub(r"[-_.]+", "-", name).lower()


def license_strings(meta) -> list[str]:
    found = []
    for key in ("License-Expression", "License"):
        value = (meta.get(key) or "").strip()
        if value.lower() not in _UNKNOWN:
            found.append(value)
    for classifier in meta.get_all("Classifier") or []:
        if classifier.startswith("License ::"):
            found.append(classifier)
    return found


def find_violations(metas: Iterable) -> list[str]:
    violations = []
    for meta in metas:
        name = meta.get("Name") or "?"
        if normalize_name(name) in EXEMPTIONS:
            continue
        licenses = license_strings(meta)
        if not licenses:
            violations.append(f"{name}: unknown licence")
            continue
        gpl = [s for s in licenses if _GPL.search(s)]
        if gpl:
            violations.append(f"{name}: {' | '.join(_short(s) for s in gpl)}")
    return violations


def _short(value: str) -> str:
    # Some packages put the whole licence text in the License field.
    return value if len(value) <= 120 and "\n" not in value else f"License field text ({len(value)} chars) mentions GPL"


def library_stem(filename: str) -> str | None:
    if _EXTENSION.search(filename):
        return None
    match = _SHARED.match(filename)
    return match["stem"] if match else None


def scan_bundled(site_dirs: Iterable, owners: dict[str, str]) -> list[tuple[str, str, str]]:
    found = []
    for site in site_dirs:
        for path in sorted(Path(site).rglob("*.so*")):
            stem = library_stem(path.name) if path.is_file() else None
            if stem:
                found.append((owners.get(str(path.resolve()), "(no package)"), stem, str(path)))
    return found


def check_bundled(found, installed: set[str], table=None, machine: str | None = None) -> tuple[list[str], list[str]]:
    table = BUNDLED_LIBRARIES if table is None else table
    machine = platform.machine() if machine is None else machine
    violations = []
    seen = set()
    for owner, stem, path in found:
        key = (owner, stem)
        if key in table:
            seen.add(key)
        else:
            violations.append(f"{owner}: {path} is not in BUNDLED_LIBRARIES")
    stale = [
        f"{dist}: {stem}"
        for (dist, stem), entry in table.items()
        if dist in installed
        and (dist, stem) not in seen
        and (entry.machines is None or machine in entry.machines)
    ]
    return violations, stale


def check_metadata(metas: Iterable) -> int:
    metas = list(metas)
    names = {normalize_name(m.get("Name") or "") for m in metas}
    if len(metas) < MIN_PACKAGES or "knotebook-extractor" not in names:
        print(
            f"check_licenses: {len(metas)} packages found, knotebook-extractor "
            f"{'present' if 'knotebook-extractor' in names else 'missing'}; run it inside the synced environment",
            file=sys.stderr,
        )
        return 1
    violations = find_violations(metas)
    if violations:
        print("Packages with a GPL-family or unknown licence:", file=sys.stderr)
        for v in sorted(violations):
            print(f"  - {v}", file=sys.stderr)
        print("Exempt a package only in EXEMPTIONS in scripts/check_licenses.py, with a reason.", file=sys.stderr)
        return 1
    print(f"check_licenses: {len(metas)} packages, no violations")
    return 0


def _owners(dists) -> dict[str, str]:
    owners = {}
    for dist in dists:
        name = normalize_name(dist.metadata["Name"])
        for file in dist.files or []:
            owners[str(Path(dist.locate_file(file)).resolve())] = name
    return owners


def main() -> int:
    dists = list(metadata.distributions())
    status = check_metadata(d.metadata for d in dists)
    if not sys.platform.startswith("linux"):
        # Other platforms' wheels ship .dylib/.dll files; the table describes the Linux images.
        print(f"check_licenses: the bundled-library check runs on Linux only, not {sys.platform}", file=sys.stderr)
        return 1
    site_dirs = {sysconfig.get_paths()[key] for key in ("purelib", "platlib")}
    found = scan_bundled(site_dirs, _owners(dists))
    violations, stale = check_bundled(found, {normalize_name(d.metadata["Name"]) for d in dists})
    if violations:
        print("Bundled native libraries without a licence entry (add them to BUNDLED_LIBRARIES with a reason):", file=sys.stderr)
        for v in violations:
            print(f"  - {v}", file=sys.stderr)
    if stale:
        print("BUNDLED_LIBRARIES entries that match no installed file (remove or fix them):", file=sys.stderr)
        for s in stale:
            print(f"  - {s}", file=sys.stderr)
    if violations or stale:
        return 1
    print(f"check_licenses: {len(found)} bundled native libraries, all listed")
    return status


if __name__ == "__main__":
    sys.exit(main())

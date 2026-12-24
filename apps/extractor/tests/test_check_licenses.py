from email.message import Message

import check_licenses
import pytest
from check_licenses import Bundled


def meta(name, expression=None, license=None, classifiers=()):
    m = Message()
    m["Name"] = name
    if expression is not None:
        m["License-Expression"] = expression
    if license is not None:
        m["License"] = license
    for c in classifiers:
        m["Classifier"] = c
    return m


def environment(*extra):
    filler = [meta(f"pkg-{i}", expression="MIT") for i in range(check_licenses.MIN_PACKAGES)]
    return [meta("knotebook-extractor", expression="MIT"), *filler, *extra]


def test_gpl_in_expression_fails():
    violations = check_licenses.find_violations([meta("foo", expression="GPL-3.0-only")])
    assert len(violations) == 1
    assert "foo" in violations[0]
    assert "GPL-3.0-only" in violations[0]


def test_lgpl_and_agpl_fail():
    violations = check_licenses.find_violations(
        [
            meta("lib-a", license="LGPL-2.1"),
            meta("lib-b", classifiers=["License :: OSI Approved :: GNU Affero General Public License v3 (AGPL-3.0)"]),
            meta("lib-c", expression="lgpl-2.1-or-later"),
        ]
    )
    assert len(violations) == 3


@pytest.mark.parametrize(
    "license",
    [
        "GNU General Public License v3",
        "GNU Lesser General Public License",
        "GNU Library General Public License",
        "GNU Affero General Public License",
        "gnu general public license",
    ],
)
def test_spelled_out_gpl_names_fail(license):
    assert len(check_licenses.find_violations([meta("spelled", license=license)])) == 1


def test_gpl_found_in_any_source_fails():
    violations = check_licenses.find_violations(
        [meta("dual", expression="MIT", classifiers=["License :: OSI Approved :: GNU General Public License (GPL)"])]
    )
    assert len(violations) == 1


@pytest.mark.parametrize("license", [None, "", "UNKNOWN", "  "])
def test_unknown_license_fails(license):
    violations = check_licenses.find_violations([meta("mystery", license=license, classifiers=["Programming Language :: Python"])])
    assert len(violations) == 1
    assert "unknown" in violations[0]
    assert "mystery" in violations[0]


def test_exempt_package_passes(monkeypatch):
    monkeypatch.setitem(check_licenses.EXEMPTIONS, "foo-bar", "test reason")
    assert check_licenses.find_violations([meta("Foo_Bar", expression="GPL-2.0-only")]) == []
    assert check_licenses.find_violations([meta("foo.bar")]) == []


def test_exemptions_have_reasons():
    for name, reason in check_licenses.EXEMPTIONS.items():
        assert isinstance(reason, str) and reason.strip(), name
        assert name == check_licenses.normalize_name(name), name


def test_permissive_passes():
    assert (
        check_licenses.find_violations(
            [
                meta("a", expression="MIT"),
                meta("b", license="BSD-3-Clause"),
                meta("c", classifiers=["License :: OSI Approved :: Apache Software License"]),
            ]
        )
        == []
    )


def test_metadata_check_fails_when_too_few_packages_were_scanned(capsys):
    assert check_licenses.check_metadata([]) == 1
    few = environment()[: check_licenses.MIN_PACKAGES - 1]
    assert check_licenses.check_metadata(few) == 1
    assert "packages" in capsys.readouterr().err
    assert check_licenses.check_metadata(environment()) == 0


def test_metadata_check_fails_outside_the_project_environment(capsys):
    others = [meta(f"other-{i}", expression="MIT") for i in range(check_licenses.MIN_PACKAGES + 5)]
    assert check_licenses.check_metadata(others) == 1
    assert "knotebook-extractor" in capsys.readouterr().err


def test_metadata_check_reports_violations(capsys):
    assert check_licenses.check_metadata(environment(meta("bad", expression="AGPL-3.0-or-later"))) == 1
    assert "bad" in capsys.readouterr().err


@pytest.mark.parametrize(
    ("filename", "stem"),
    [
        ("libavcodec-e863e0e1.so.63.1.102", "libavcodec"),
        ("libscipy_openblas64_-4b78795a.so", "libscipy_openblas64_"),
        ("libopenblasp-r0-59ffcd50.3.15.so", "libopenblasp-r0"),
        ("libonnxruntime.so.1.32.0", "libonnxruntime"),
        ("libpdfium.so", "libpdfium"),
        ("libgeos_c-ac38a227.so.1.20.5", "libgeos_c"),
        ("_imaging.cpython-312-x86_64-linux-gnu.so", None),
        ("_speedups.abi3.so", None),
        ("module.py", None),
        ("notes.so.txt", None),
    ],
)
def test_library_stem(filename, stem):
    assert check_licenses.library_stem(filename) == stem


def bundled_tree(tmp_path, files):
    site = tmp_path / "site-packages"
    owners = {}
    for rel, owner in files.items():
        path = site / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"\x7fELF")
        if owner is not None:
            owners[str(path.resolve())] = owner
    return site, owners


def test_unlisted_bundled_library_fails(tmp_path):
    site, owners = bundled_tree(tmp_path, {"foo.libs/libbar-1a2b3c4d.so.1.2": "foo"})
    found = check_licenses.scan_bundled([site], owners)
    violations, stale = check_licenses.check_bundled(found, {"foo"}, {})
    assert len(violations) == 1
    assert "libbar" in violations[0] and "foo" in violations[0]
    assert stale == []


def test_listed_bundled_library_passes(tmp_path):
    site, owners = bundled_tree(tmp_path, {"foo.libs/libbar-1a2b3c4d.so.1.2": "foo", "foo/libbaz.so": "foo"})
    table = {("foo", "libbar"): Bundled("MIT", "test"), ("foo", "libbaz"): Bundled("MIT", "test")}
    found = check_licenses.scan_bundled([site], owners)
    assert check_licenses.check_bundled(found, {"foo"}, table) == ([], [])


def test_extension_modules_are_not_bundled_libraries(tmp_path):
    site, owners = bundled_tree(
        tmp_path, {"foo/_x.cpython-312-x86_64-linux-gnu.so": "foo", "foo/_y.abi3.so": "foo", "foo/z.py": "foo"}
    )
    assert check_licenses.scan_bundled([site], owners) == []


def test_shared_object_no_package_owns_fails(tmp_path):
    site, owners = bundled_tree(tmp_path, {"stray/libstray.so.1": None})
    found = check_licenses.scan_bundled([site], owners)
    violations, _ = check_licenses.check_bundled(found, set(), {("stray", "libstray"): Bundled("MIT", "test")})
    assert len(violations) == 1
    assert "libstray" in violations[0]


def test_entry_matching_nothing_is_reported(tmp_path):
    site, owners = bundled_tree(tmp_path, {"foo.libs/libbar.so": "foo"})
    table = {
        ("foo", "libbar"): Bundled("MIT", "test"),
        ("foo", "libgone"): Bundled("MIT", "test"),
        ("not-installed", "libother"): Bundled("MIT", "test"),
    }
    found = check_licenses.scan_bundled([site], owners)
    violations, stale = check_licenses.check_bundled(found, {"foo"}, table)
    assert violations == []
    assert len(stale) == 1
    assert "libgone" in stale[0]


def test_entry_for_other_machines_is_not_stale(tmp_path):
    site, owners = bundled_tree(tmp_path, {"foo.libs/libbar.so": "foo"})
    table = {
        ("foo", "libbar"): Bundled("MIT", "test"),
        ("foo", "libx86only"): Bundled("MIT", "test", machines=frozenset({"x86_64"})),
    }
    found = check_licenses.scan_bundled([site], owners)
    assert check_licenses.check_bundled(found, {"foo"}, table, machine="aarch64") == ([], [])
    _, stale = check_licenses.check_bundled(found, {"foo"}, table, machine="x86_64")
    assert len(stale) == 1 and "libx86only" in stale[0]


def test_unmarked_entry_missing_on_another_machine_is_stale(tmp_path):
    site, owners = bundled_tree(tmp_path, {"foo.libs/libbar.so": "foo"})
    table = {("foo", "libbar"): Bundled("MIT", "test"), ("foo", "libgone"): Bundled("MIT", "test")}
    found = check_licenses.scan_bundled([site], owners)
    _, stale = check_licenses.check_bundled(found, {"foo"}, table, machine="aarch64")
    assert len(stale) == 1 and "libgone" in stale[0]


def test_unlisted_library_fails_on_any_machine(tmp_path):
    site, owners = bundled_tree(tmp_path, {"foo.libs/libnew.so": "foo"})
    table = {("foo", "libnew"): Bundled("MIT", "test", machines=frozenset({"x86_64"}))}
    found = check_licenses.scan_bundled([site], owners)
    assert check_licenses.check_bundled(found, {"foo"}, table, machine="x86_64") == ([], [])
    violations, _ = check_licenses.check_bundled(found, {"foo"}, {}, machine="aarch64")
    assert len(violations) == 1 and "libnew" in violations[0]


def test_bundled_scan_refuses_non_linux_hosts(monkeypatch, capsys):
    monkeypatch.setattr(check_licenses.sys, "platform", "darwin")
    assert check_licenses.main() == 1
    err = capsys.readouterr().err
    assert "Linux" in err
    assert "match no installed file" not in err


def test_bundled_table_entries_have_licence_and_reason():
    assert check_licenses.BUNDLED_LIBRARIES
    for (dist, stem), entry in check_licenses.BUNDLED_LIBRARIES.items():
        assert dist == check_licenses.normalize_name(dist), dist
        assert check_licenses.library_stem(stem + ".so") == stem, stem
        assert entry.licence.strip() and entry.reason.strip(), (dist, stem)

#!/usr/bin/env bash
# End-to-end container tests for the optional document export sidecar (apps/exporter).
# Run from the repository root after building the image:
#   KNOTEBOOK_VERSION=ci bash apps/exporter/scripts/container_test.sh standard
#   KNOTEBOOK_VERSION=ci bash apps/exporter/scripts/container_test.sh pdf
set -euo pipefail

flavor=${1:-standard}
case "$flavor" in
  standard) suffix="" ;;
  pdf) suffix="-pdf" ;;
  *) echo "usage: $0 [standard|pdf]" >&2; exit 2 ;;
esac

root=$(git rev-parse --show-toplevel)
version=${KNOTEBOOK_VERSION:-ci}
image="ghcr.io/sw-willie-wu/knotebook-exporter:${version}${suffix}"
secret="test-exporter-secret-0123456789abcdef"
project="knotebook-exp-test-${flavor}-$$"

tmp=$(mktemp -d)
env_file="$tmp/.env"
cat >"$env_file" <<EOF
KNOTEBOOK_VERSION=${version}
EXPORTER_IMAGE_SUFFIX=${suffix}
EXPORTER_SECRET=${secret}
EOF
cat >"$tmp/override.yml" <<'EOF'
services:
  app:
    env_file: !reset []
EOF

compose=(docker compose -p "$project" --env-file "$env_file" -f "$root/docker-compose.yml" -f "$tmp/override.yml")

cleanup() {
  local rc=$?
  if [ "$rc" -ne 0 ]; then
    echo "=== exporter logs ===" >&2
    "${compose[@]}" --profile exporter logs --no-color --tail 60 exporter >&2 || true
  fi
  "${compose[@]}" --profile exporter down -v --remove-orphans >/dev/null 2>&1 || true
  rm -rf "$tmp"
  exit "$rc"
}
trap cleanup EXIT

fail() { echo "FAIL: $1" >&2; exit 1; }
ok() { echo "PASS: $1"; }

echo "== compose configuration ($flavor)"
default_config=$("${compose[@]}" config --format json)
services=$(jq -r '.services | keys | join(" ")' <<<"$default_config")
[ "$services" = "app db" ] || fail "without profile expected 'app db', got '$services'"
jq -e '.services.app.depends_on | keys == ["db"]' <<<"$default_config" >/dev/null || fail "app must depend only on db"
jq -e '.services.app.networks | keys == ["default", "exporter", "extractor"]' <<<"$default_config" >/dev/null || fail "app networks mismatch"
ok "default compose profile leaves exporter off"

cfg=$("${compose[@]}" --profile exporter config --format json)
jq -e --arg img "$image" '
  .services.exporter.image == $img
  and .services.exporter.read_only == true
  and .services.exporter.init == true
  and .services.exporter.cap_drop == ["ALL"]
  and .services.exporter.security_opt == ["no-new-privileges:true"]
  and (.services.exporter.networks | keys) == ["exporter"]
  and .services.exporter.deploy.resources.limits.pids == 256
  and .networks.exporter.internal == true
' <<<"$cfg" >/dev/null || fail "exporter compose security/hardening config mismatch"
if [ "$flavor" = pdf ]; then
  jq -e '.services.exporter.build.args.FLAVOR == "-pdf"' <<<"$cfg" >/dev/null || fail "EXPORTER_IMAGE_SUFFIX=-pdf did not propagate to build FLAVOR"
fi
ok "exporter service hardening and flavor args match"

echo "== starting exporter ($image)"
"${compose[@]}" --profile exporter up -d --no-build --wait --wait-timeout 180 exporter
in_exp() { "${compose[@]}" exec -T exporter "$@"; }

[ "$(in_exp id -u)" = "10001" ] || fail "expected uid 10001"
[ "$(in_exp grep -Ec '^Cap(Eff|Bnd):[[:space:]]+0+$' /proc/self/status)" = "2" ] || fail "expected zero capabilities"
in_exp grep -Eq '^[^ ]+ / [^ ]+ ro[, ]' /proc/mounts || fail "root filesystem is not read-only"
[ "$(in_exp stat -c '%u %a' /work)" = "10001 700" ] || fail "/work owner/mode mismatch"
in_exp sh -c 'touch /tmp/w && rm /tmp/w && touch /work/w && rm /work/w' || fail "/tmp or /work not writable"
ok "container runs non-root, read-only, zero caps"

# Verify outbound network isolation on internal network.
in_exp python -c '
import socket, sys
try:
    socket.create_connection(("1.1.1.1", 80), timeout=2)
    sys.exit(1)
except OSError:
    sys.exit(0)
' || fail "outbound TCP succeeded from internal exporter network"
ok "internal network blocks outbound TCP"

echo "== health and real document conversions ($flavor)"
in_exp python - "$secret" "$flavor" <<'PY'
import io
import json
import sys
import urllib.error
import urllib.request
import zipfile
from PIL import Image

secret = sys.argv[1]
flavor = sys.argv[2]
base = "http://127.0.0.1:8080"

def req(path, method="GET", token=secret, body=None):
    headers = {}
    if token is not None:
        headers["Authorization"] = f"Bearer {token}"
    if body is not None:
        headers["Content-Type"] = "application/zip"
    r = urllib.request.Request(base + path, data=body, headers=headers, method=method)
    try:
        with urllib.request.urlopen(r, timeout=60) as resp:
            return resp.status, dict(resp.headers), resp.read()
    except urllib.error.HTTPError as e:
        return e.code, dict(e.headers), e.read()

# 1. Unauthenticated rejected
st, _, _ = req("/v1/health", token=None)
assert st == 401, f"expected 401 without token, got {st}"

# 2. Health contract
st, _, raw = req("/v1/health")
assert st == 200, f"health returned {st}"
health = json.loads(raw)
expected_formats = ["pdf", "docx"] if flavor == "pdf" else ["docx"]
assert health["capabilities"]["formats"] == expected_formats, health
assert health["tool"]["flavor"] == flavor, health

# 3. Build a real Export IR bundle with CJK text, PNG, SVG, numbered list with start=3, and merged table.
u_png = "11111111-1111-4111-8111-111111111111"
u_svg = "22222222-2222-4222-8222-222222222222"
png_buf = io.BytesIO()
Image.new("RGB", (64, 48), color=(30, 120, 200)).save(png_buf, format="PNG")
png_bytes = png_buf.getvalue()
svg_bytes = b'<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><circle cx="20" cy="20" r="16" fill="blue"/></svg>'

ir = {
    "schema_version": 1,
    "title": "容器測試文件 Container Test",
    "exportedAt": "2026-12-29T00:00:00.000Z",
    "frameScripts": "off",
    "assets": [
        {"id": u_png, "mime": "image/png", "fileName": "pic.png", "size": len(png_bytes)},
        {"id": u_svg, "mime": "image/svg+xml", "fileName": "icon.svg", "size": len(svg_bytes)},
    ],
    "blocks": [
        {"id": "h1", "type": "heading", "level": 2, "content": [{"type": "text", "text": "章節一"}]},
        {"id": "n1", "type": "numberedListItem", "start": 3, "content": [{"type": "text", "text": "Item three"}]},
        {"id": "n2", "type": "numberedListItem", "content": [{"type": "text", "text": "Item four"}]},
        {
            "id": "t1",
            "type": "table",
            "headerRows": 1,
            "rows": [
                [{"content": [{"type": "text", "text": "A"}], "rowspan": 2}, {"content": [{"type": "text", "text": "B"}], "colspan": 2}],
                [{"content": [{"type": "text", "text": "C"}]}, {"content": [{"type": "text", "text": "D"}]}],
            ],
        },
        {"id": "i1", "type": "image", "url": f"/api/uploads/{u_png}", "assetId": u_png},
        {"id": "i2", "type": "image", "url": f"/api/uploads/{u_svg}", "assetId": u_svg},
    ],
}
zip_buf = io.BytesIO()
with zipfile.ZipFile(zip_buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
    zf.writestr("document.json", json.dumps(ir).encode("utf-8"))
    zf.writestr(f"assets/{u_png}", png_bytes)
    zf.writestr(f"assets/{u_svg}", svg_bytes)
bundle = zip_buf.getvalue()

# 4. Convert to Word (.docx)
st, hdrs, data = req("/v1/export?format=docx", method="POST", body=bundle)
assert st == 200, f"docx failed: {st} {data!r}"
with zipfile.ZipFile(io.BytesIO(data), "r") as zf:
    assert "word/document.xml" in zf.namelist()
    xml = zf.read("word/document.xml").decode("utf-8")
    assert "容器測試文件" in xml

# 5. Convert to PDF (or expect 415 on standard flavor)
if flavor == "standard":
    st, _, _ = req("/v1/export?format=pdf", method="POST", body=bundle)
    assert st == 415, f"standard flavor expected 415 for pdf, got {st}"
else:
    for idx in range(15):
        st, hdrs, data = req("/v1/export?format=pdf", method="POST", body=bundle)
        assert st == 200, f"pdf run {idx + 1} failed: {st} {data!r}"
        assert data.startswith(b"%PDF-"), f"pdf run {idx + 1} did not start with %PDF-"

print(f"conversions OK ({flavor})")
PY
ok "real document conversions succeeded"

if [ "$flavor" = pdf ]; then
  # Confirm init: true reaped all Chromium helper processes (no zombie <defunct> entries).
  zombies=$(in_exp python -c '
import glob
z = 0
for p in glob.glob("/proc/[0-9]*/stat"):
    try:
        s = open(p).read()
        if ") Z " in s:
            z += 1
    except OSError:
        pass
print(z)
')
  [ "$zombies" = "0" ] || fail "found $zombies zombie processes after 15 PDF conversions"
  ok "zero zombie processes after 15 consecutive PDF conversions"
fi

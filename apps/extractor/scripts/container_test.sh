#!/usr/bin/env bash
# shellcheck disable=SC2016 # the single-quoted scripts expand inside the containers
# Usage: KNOTEBOOK_VERSION=<tag> apps/extractor/scripts/container_test.sh standard|ocr
#
# Runs the extractor service of docker-compose.yml, as written there, next to a probe on app's networks.
# Nothing is pulled or built here. Build from apps/extractor first, for the flavour under test:
#   ghcr.io/sw-willie-wu/knotebook-extractor:<tag>      runtime stage, FLAVOR=standard
#   ghcr.io/sw-willie-wu/knotebook-extractor:<tag>-ocr  runtime stage, FLAVOR=ocr
# and for both: knotebook-extractor-test:<tag>          test stage, FLAVOR=ocr (the probe; it builds the fixtures)
# The checks that the extractor cannot reach the internet need a host that can.
set -euo pipefail

flavor=${1:-}
case "$flavor" in
  standard) suffix="" ;;
  ocr) suffix="-ocr" ;;
  *) echo "usage: KNOTEBOOK_VERSION=<tag> $0 standard|ocr" >&2; exit 2 ;;
esac
: "${KNOTEBOOK_VERSION:?set KNOTEBOOK_VERSION to the tag of the images under test}"

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)
[ -n "$root" ] && [ -f "$root/docker-compose.yml" ] && [ -f "$root/apps/extractor/Dockerfile" ] || { echo "not a knotebook checkout: '$root'" >&2; exit 2; }
cd "$root"

# The checks of what runs by default must not see the caller's profile, .env or secret.
unset COMPOSE_PROFILES COMPOSE_FILE COMPOSE_PROJECT_NAME
unset EXTRACTOR_CPUS EXTRACTOR_MEMORY EXTRACTOR_TASK_MEMORY_MB EXTRACTOR_MAX_BODY_BYTES
export KNOTEBOOK_VERSION EXTRACTOR_IMAGE_SUFFIX="$suffix"
EXTRACTOR_SECRET=$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')
export EXTRACTOR_SECRET
# One project per run, so that runs side by side on one machine never take down each other's containers.
project="knotebook-extractor-test-$flavor-$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')"
compose=(docker compose --env-file /dev/null -p "$project" -f docker-compose.yml -f apps/extractor/tests/container/compose.probe.yml)
image="ghcr.io/sw-willie-wu/knotebook-extractor:$KNOTEBOOK_VERSION$suffix"
probe_image="knotebook-extractor-test:$KNOTEBOOK_VERSION"
volume="${project}_extractor_work"
own="$project-own"

passed=0
failed=0
out=""
slow=""
started_up=0
on_exit() {
  local status=$?
  if [ -n "$slow" ]; then kill "$slow" 2>/dev/null || true; fi
  if [ "$status" != 0 ]; then
    echo "FAIL: the run stopped early (exit $status)" >&2
    failed=$((failed + 1))
    if [ "$started_up" = 1 ]; then
      echo "== state of $project"
      { "${compose[@]}" --profile extractor ps -a
        for id in $("${compose[@]}" --profile extractor ps -aq); do
          docker inspect "$id" | jq -c '.[0] | {name: .Name, state: (.State | {Status, ExitCode, OOMKilled, Error,
            health: (.Health.Log // [] | .[-3:] | map({ExitCode, Output}))})}'
        done
        for service in extractor probe; do
          echo "-- last log lines of $service"
          "${compose[@]}" --profile extractor logs --no-color --tail 40 "$service"
        done
        if docker inspect "$own" >/dev/null 2>&1; then echo "-- last log lines of $own"; docker logs --tail 40 "$own"; fi
      } 2>&1 | redact || true
    fi
  fi
  if [ "$started_up" = 1 ]; then
    docker rm -f "$own" >/dev/null 2>&1 || true
    "${compose[@]}" --profile extractor down -v --remove-orphans >/dev/null 2>&1 || true
  fi
  if [ -n "$out" ]; then rm -f "$out"; fi
  echo "== $flavor: $passed checks passed, $failed failed"
  [ "$failed" = 0 ] || exit 1
}
redact() { while IFS= read -r line; do printf '%s\n' "${line//"$EXTRACTOR_SECRET"/(secret)}"; done; }
trap on_exit EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

fail() { echo "FAIL: $*" >&2; exit 1; }
# A failed check is reported and the run goes on, so one run shows every check that fails.
expect() {
  local what=$1; shift
  if "$@"; then echo "ok: $what"; passed=$((passed + 1)); else echo "FAIL: $what" >&2; failed=$((failed + 1)); fi
}
json() { jq -e "$1" <<<"$2" >/dev/null; }
none() { [ -z "$1" ]; }
# onnxruntime's native code writes host-dependent warnings (device discovery on virtual machines, for one) straight to
# stderr, around colour codes; only those are let through.
request_lines_only() {
  local rest
  rest=$(grep -Ev $'^(\e\\[[0-9;]*m)?[0-9-]+ [0-9:.]+ \\[W:onnxruntime:' <<<"$1" || true)
  [ -z "$rest" ] || ! grep -Evq '^[0-9-]+ [0-9:,]+ [A-Z]+ [a-z]+ [0-9]{3} [0-9]+ms [a-z_-]+$' <<<"$rest"
}
in_extractor() { "${compose[@]}" exec -T extractor "$@"; }
in_probe() { "${compose[@]}" exec -T probe "$@"; }
probe() { in_probe python -m tests.container.probe "$@"; }
in_own() { docker exec "$own" "$@"; }
probe_own() { "${compose[@]}" exec -T -e EXTRACTOR_HOST=own probe python -m tests.container.probe "$@"; }
counted() {
  local got status=0
  got=$("$@") || status=$?
  printf '%s\n' "$got"
  passed=$((passed + $(grep -c '^ok: ' <<<"$got" || true)))
  [ "$status" = 0 ] || failed=$((failed + 1))
}

for img in "$image" "$probe_image"; do
  docker image inspect "$img" >/dev/null 2>&1 || fail "image $img is missing; build it first"
done

echo "== $(docker compose version), Docker Engine $(docker version --format '{{.Server.Version}}')"
echo "== what runs by default"
services=$("${compose[@]}" config --services | sort | tr '\n' ' ')
expect "without the extractor profile only app and db are defined (got: $services)" test "$services" = "app db "
default_config=$("${compose[@]}" config --format json)
expect "app does not depend on the extractor" json '.services.app.depends_on | keys == ["db"]' "$default_config"
expect "app is on the default, exporter and extractor networks" json '.services.app.networks | keys == ["default", "exporter", "extractor"]' "$default_config"

expect "no volume is defined for the extractor" json '.volumes | keys == ["db_data", "uploads"]' "$default_config"

echo "== the extractor service as configured"
config=$("${compose[@]}" --profile extractor config --format json)
# Every setting of the service, so that an added one fails as surely as a changed one. pull_policy comes from the
# probe overlay. Compose versions differ in the empty and null fields they print, so those are dropped first. The
# secret is matched here and left out of the message, which goes to the CI log.
want=$(jq -n --arg image "$image" --arg context "$root/apps/extractor" '{
  profiles: ["extractor"],
  image: $image,
  build: {context: $context, dockerfile: "Dockerfile", args: {FLAVOR: "standard"}},
  pull_policy: "never",
  environment: {EXTRACTOR_SECRET: "(the secret of this run)", EXTRACTOR_WORK_DIR: "/work", EXTRACTOR_TASK_MEMORY_MB: "",
    EXTRACTOR_MAX_BODY_BYTES: ""},
  networks: {extractor: null},
  read_only: true,
  tmpfs: ["/tmp:size=256m"],
  volumes: [{type: "volume", source: "extractor_work", target: "/work"}],
  cap_drop: ["ALL"],
  security_opt: ["no-new-privileges:true"],
  deploy: {resources: {limits: {cpus: "1", memory: "2147483648", pids: "256"}}},
  logging: {driver: "json-file", options: {"max-file": "5", "max-size": "50m"}},
  restart: "unless-stopped"
}')
differs=$(jq -r --argjson want "$want" --arg secret "$EXTRACTOR_SECRET" '
  def prune: walk(if type == "object" then with_entries(select(.value != {})) else . end);
  (.services.extractor | with_entries(select(.value != null))
    | if .environment.EXTRACTOR_SECRET == $secret then .environment.EXTRACTOR_SECRET = "(the secret of this run)" else . end
    | if .networks then .networks |= map_values(if . == {} then null else . end) else . end
    | prune
    | if .build then .build.dockerfile //= "Dockerfile" else . end
    | if .deploy.resources.limits then .deploy.resources.limits |= map_values(tostring) else . end
  ) as $have
  | ($want | keys) + ($have | keys) | unique[] as $k
  | select($have[$k] != $want[$k])
  | "\($k)=\(if $have | has($k) then $have[$k] | tojson else "(absent)" end)"' <<<"$config" | tr '\n' ' ') || differs="(the comparison failed)"
expect "the extractor service has exactly the expected settings (differs: ${differs:-none})" none "$differs"
expect "the extractor network is internal and has no other settings" json \
  "(.networks.extractor | with_entries(select(.value != {} and .value != null))) == {name: \"${project}_extractor\", internal: true}" "$config"
changed=$(EXTRACTOR_CPUS=2.5 EXTRACTOR_MEMORY=3584m EXTRACTOR_TASK_MEMORY_MB=3072 EXTRACTOR_MAX_BODY_BYTES=1073741824 \
  "${compose[@]}" --profile extractor config --format json)
expect "CPUs, memory and the largest file come from .env" json '.services.extractor
  | (.deploy.resources.limits | (.cpus | tostring) == "2.5" and (.memory | tostring) == "3758096384" and (.pids | tostring) == "256")
    and .environment.EXTRACTOR_TASK_MEMORY_MB == "3072" and .environment.EXTRACTOR_MAX_BODY_BYTES == "1073741824"' "$changed"

echo "== start ($image, project $project)"
started_up=1
# An image without /work leaves an empty volume that belongs to root, as after a start with an older extractor.
docker volume create --label "com.docker.compose.project=$project" --label com.docker.compose.volume=extractor_work "$volume" >/dev/null
before=$(docker run --rm --network none -v "$volume:/work" "$probe_image" stat -c '%u %a' /work)
expect "the volume belonged to root before the first start ($before)" test "$before" = "0 755"
"${compose[@]}" --profile extractor up -d --no-build --wait --wait-timeout 180 extractor probe
cid=$("${compose[@]}" ps -q extractor)
[ -n "$cid" ] || fail "no extractor container"
inspect() { docker inspect "$cid" | jq -e "$1" >/dev/null; }
image_health=$(docker image inspect "$image" | jq -c '.[0].Config.Healthcheck')

echo "== container settings"
expect "HEALTHCHECK reports healthy" inspect '.[0].State.Health.Status == "healthy"'
expect "the image's own HEALTHCHECK is used (healthcheck)" inspect \
  ".[0].Config.Healthcheck == $image_health and .[0].Config.Healthcheck.Test == [\"CMD\", \"python\", \"-m\", \"knotebook_extractor.healthcheck\"]"
expect "the root filesystem is read-only (read_only)" inspect '.[0].HostConfig.ReadonlyRootfs == true'
expect "/tmp is a 256 MiB tmpfs (tmpfs)" inspect '.[0].HostConfig.Tmpfs == {"/tmp": "size=256m"}'
expect "the only other mount is the extractor_work volume (volumes)" inspect \
  "(.[0].Mounts | map({Type, Name, Destination, RW})) == [{Type: \"volume\", Name: \"$volume\", Destination: \"/work\", RW: true}]"
expect "all capabilities are dropped (cap_drop)" inspect '.[0].HostConfig.CapDrop == ["ALL"]'
expect "no capability is added (cap_add)" inspect '(.[0].HostConfig.CapAdd // []) == []'
expect "the container is not privileged (privileged)" inspect '.[0].HostConfig.Privileged == false'
expect "no devices are passed in (devices)" inspect '(.[0].HostConfig.Devices // []) == [] and (.[0].HostConfig.DeviceRequests // []) == []'
expect "no host PID, IPC, UTS or user namespace (pid, ipc, uts, userns_mode)" inspect \
  '(.[0].HostConfig | (.PidMode // "") == "" and (.IpcMode | test("^(private|shareable)$")) and (.UTSMode // "") == "" and (.UsernsMode // "") == "")'
expect "the network mode is the extractor network (network_mode)" inspect ".[0].HostConfig.NetworkMode == \"${project}_extractor\""
expect "no-new-privileges is set (security_opt)" inspect '.[0].HostConfig.SecurityOpt == ["no-new-privileges:true"]'
expect "pids are limited to 256 (pids)" inspect '.[0].HostConfig.PidsLimit == 256'
expect "memory is limited to 2 GiB (memory)" inspect '.[0].HostConfig.Memory == 2147483648'
expect "CPU is limited to 1 (cpus)" inspect '.[0].HostConfig.NanoCpus == 1000000000'
expect "no init process is injected (init)" inspect '.[0].HostConfig.Init != true'
expect "the restart policy is unless-stopped (restart)" inspect '.[0].HostConfig.RestartPolicy.Name == "unless-stopped"'
expect "no port is published (ports)" inspect '(.[0].HostConfig.PortBindings // {}) == {} and (.[0].NetworkSettings.Ports // {} | map(select(. != null)) | length) == 0'
expect "the logs rotate at 5 x 50 MB (logging)" inspect '.[0].HostConfig.LogConfig == {"Type": "json-file", "Config": {"max-file": "5", "max-size": "50m"}}'
expect "the container is attached to the extractor network only (networks)" inspect "(.[0].NetworkSettings.Networks | keys) == [\"${project}_extractor\"]"
expect "the extractor network is internal" test "$(docker network inspect -f '{{.Internal}}' "${project}_extractor")" = true

echo "== inside the extractor"
expect "it runs as uid 10001" test "$(in_extractor id -u)" = 10001
expect "python is PID 1" test "$(in_extractor cat /proc/1/cmdline | tr '\0' ' ')" = "python -m knotebook_extractor "
expect "PID 1 has no effective and no bounding capabilities" test \
  "$(in_extractor grep -Ec '^Cap(Eff|Bnd):[[:space:]]+0+$' /proc/1/status)" = 2
expect "the root filesystem is mounted read-only" in_extractor grep -Eq '^[^ ]+ / [^ ]+ ro[, ]' /proc/mounts
expect "/tmp is writable" in_extractor sh -c 'touch /tmp/write-check && rm /tmp/write-check'
expect "/work belongs to uid 10001 alone" test "$(in_extractor stat -c '%u %a' /work)" = "10001 700"
expect "/work is writable" in_extractor sh -c 'touch /work/write-check && rm /work/write-check'
expect "nothing of the extractor is in /tmp" in_extractor sh -c '! ls -d /tmp/knotebook-extractor-* /tmp/.lock 2>/dev/null'
expect "the log names the largest file and the folder" grep -Eq 'largest file [0-9]+ bytes, work folder /work$' <<<"$(docker logs "$cid" 2>&1)"
expect "the image environment caps threads and arenas" in_extractor sh -c \
  'test "$MALLOC_ARENA_MAX" = 2 && test "$OMP_NUM_THREADS" = 1 && test "$OPENBLAS_NUM_THREADS" = 1 && test "$ORT_DISABLE_TELEMETRY" = 1'
expect "a TCP connection to an outside address fails" in_extractor python -c '
import socket, sys
try:
    socket.create_connection(("1.1.1.1", 443), timeout=10).close()
except OSError:
    sys.exit(0)
sys.exit(1)'
expect "a DNS lookup of an outside name fails" in_extractor python -c '
import socket, sys
try:
    socket.getaddrinfo("example.com", 443)
except OSError:
    sys.exit(0)
sys.exit(1)'

echo "== from the probe"
counted probe outbound
counted probe health "$flavor"
counted probe text
counted probe limit "$(in_extractor python -c '
import shutil
total = shutil.disk_usage("/work").total
print(min(4 << 30, total - min(1 << 30, total // 32)))')"

if [ "$flavor" = ocr ]; then
  echo "== a blank scanned page in the OCR image"
  before=$(docker logs "$cid" 2>&1 | wc -l)
  counted probe blank-scan
  sleep 1
  new=$(docker logs "$cid" 2>&1 | tail -n +"$((before + 1))")
  printf '%s\n' "$new"
  # Health checks log a request line too, so the number of lines varies.
  expect "the container log has only request lines and onnxruntime warnings" request_lines_only "$new"
  expect "the blank page's request is in the log" grep -Eq "POST extract 200 [0-9]+ms -$" <<<"$new"
fi

echo "== memory-hungry office files under the 2 GiB limit"
counted probe office
expect "the container was not restarted" inspect '.[0].RestartCount == 0'
expect "no process was killed by the cgroup OOM killer" inspect '.[0].State.OOMKilled == false'
expect "it is still healthy" inspect '.[0].State.Health.Status == "healthy"'

# The upload sits in the server's work folder until its job ends.
copies() { in_extractor sh -c 'ls /work/knotebook-extractor-*/ 2>/dev/null | wc -l'; }

echo "== killed during a job"
in_extractor sh -c 'mkdir /work/other && touch /work/other/keep'
out=$(mktemp)
probe slow >"$out" 2>&1 &
slow=$!
uploads=0
for _ in $(seq 1 120); do
  uploads=$(copies)
  [ "$uploads" -ge 1 ] && break
  sleep 0.5
done
expect "the file being read is on the volume ($uploads)" test "$uploads" = 1
docker kill "$cid" >/dev/null
wait "$slow" || true
slow=""
rm -f "$out"
out=""
in_volume() { docker run --rm --network none -v "$volume:/work" "$probe_image" "$@"; }
expect "the kill left the copy behind" test "$(in_volume sh -c 'ls /work/knotebook-extractor-*/ | wc -l')" = 1
"${compose[@]}" --profile extractor up -d --no-build --wait --wait-timeout 180 extractor
expect "the same container was started again" test "$("${compose[@]}" ps -q extractor)" = "$cid"
expect "the copy is gone after the restart" test "$(copies)" = 0
expect "only the new folder of the extractor is there" in_extractor sh -c 'test "$(ls -d /work/knotebook-extractor-* | wc -l)" = 1'
expect "other files on the volume are left alone" in_extractor test -f /work/other/keep
counted probe text

echo "== a second extractor on the same volume"
second=0
second_out=$(docker run --rm --network none --read-only --tmpfs /tmp -v "$volume:/work" -e EXTRACTOR_WORK_DIR=/work -e EXTRACTOR_SECRET "$image" 2>&1) || second=$?
expect "it exits 1 and says why ($second_out)" test "$second $second_out" = "1 knotebook-extractor: another extractor is using /work"
counted probe text

echo "== a compose file of one's own, without the volume and EXTRACTOR_WORK_DIR"
docker run -d --name "$own" --network "${project}_extractor" --network-alias own --read-only --tmpfs /tmp:size=256m \
  --cap-drop ALL --security-opt no-new-privileges --cpus 1 --memory 2g --pids-limit 256 -e EXTRACTOR_SECRET "$image" >/dev/null
for _ in $(seq 1 120); do
  [ "$(docker inspect -f '{{.State.Health.Status}}' "$own")" = healthy ] && break
  sleep 0.5
done
expect "it starts" test "$(docker inspect -f '{{.State.Health.Status}} {{.RestartCount}}' "$own")" = "healthy 0"
counted probe_own limit $((248 * 1024 * 1024))
counted probe_own text
own_copies() { in_own sh -c 'ls /tmp/knotebook-extractor-*/ | wc -l'; }

echo "== a disk that is full"
in_own sh -c 'head -c 250m /dev/zero > /tmp/fill'
counted probe_own size 1 503 busy
in_own sh -c 'head -c 238m /dev/zero > /tmp/fill'
counted probe_own size 12 413 too_large
counted probe_own text
in_own rm /tmp/fill
out=$(mktemp)
probe_own fills >"$out" 2>&1 &
slow=$!
for _ in $(seq 1 120); do
  [ -n "$(in_own find /tmp -path '/tmp/knotebook-extractor-*' -type f -size +14M)" ] && break
  sleep 0.5
done
in_own sh -c 'head -c 300m /dev/zero > /tmp/fill' 2>/dev/null || true
expect "the disk is full" in_own sh -c '! (echo x > /tmp/one-more) 2>/dev/null'
in_probe touch /tmp/go
slow_status=0
wait "$slow" || slow_status=$?
slow=""
result=$(cat "$out")
rm -f "$out"
out=""
printf '%s\n' "$result"
passed=$((passed + $(grep -c '^ok: ' <<<"$result" || true)))
[ "$slow_status" = 0 ] || failed=$((failed + 1))
expect "the part that was written is gone" test "$(own_copies)" = 0
in_own rm -f /tmp/fill /tmp/one-more
counted probe_own text
in_own sh -c 'mkdir -p /tmp/full/knotebook-extractor-old && head -c 300m /dev/zero > /tmp/full/knotebook-extractor-old/copy' 2>/dev/null || true
expect "a start on a disk filled by an old copy deletes it" in_own python -c '
import os
from knotebook_extractor.server import WorkFolder
folder = WorkFolder("/tmp/full")
assert sorted(os.listdir("/tmp/full")) == sorted([".lock", os.path.basename(folder.job_dir)])'
docker logs "$own" 2>&1 | grep -E 'no room|cannot store' || true
docker rm -f "$own" >/dev/null

echo "== SIGTERM during a job"
# Children of PID 1 that are not zombies: a finished job's child can linger until it is reaped. A docker exec process
# has PPID 0, so the check does not count itself.
live_children='children() {
  for s in /proc/[0-9]*/status; do
    grep -q "^PPid:[[:space:]]*1$" "$s" 2>/dev/null && ! grep -q "^State:[[:space:]]*Z" "$s" 2>/dev/null && echo "${s%/status}"
  done
  true
}; children'
out=$(mktemp)
probe slow >"$out" 2>&1 &
slow=$!
children=0
for _ in $(seq 1 120); do
  uploads=$(copies)
  children=$(in_extractor sh -c "$live_children" | wc -l)
  [ "$uploads" -ge 1 ] && [ "$children" -ge 2 ] && break
  sleep 0.5
done
expect "a running job has a running child and a standby child ($children)" test "$children" -ge 2
expect "each child has the image's thread and arena settings" in_extractor sh -c "$live_children"' | while read -r p; do
    env=$(tr "\0" "\n" < "$p/environ")
    for v in MALLOC_ARENA_MAX=2 OMP_NUM_THREADS=1 OPENBLAS_NUM_THREADS=1 ORT_DISABLE_TELEMETRY=1; do
      printf "%s\n" "$env" | grep -qx "$v" || exit 1
    done
  done'
started=$(date +%s%N)
"${compose[@]}" stop -t 30 extractor >/dev/null 2>&1
stopped_ms=$((($(date +%s%N) - started) / 1000000))
docker logs "$cid" 2>&1 | tail -n 3
slow_status=0
wait "$slow" || slow_status=$?
slow=""
result=$(cat "$out")
printf '%s\n' "$result"
passed=$((passed + $(grep -c '^ok: ' <<<"$result" || true)))
[ "$slow_status" = 0 ] || failed=$((failed + 1))
echo "stopped in ${stopped_ms} ms"
expect "the container exited 0" inspect '.[0].State.ExitCode == 0'
expect "it stopped before Docker's default 10 s kill timeout" test "$stopped_ms" -lt 10000
expect "nothing of the extractor is left on the volume" test "$(in_volume ls -A /work | sort | tr '\n' ' ')" = ".lock other "

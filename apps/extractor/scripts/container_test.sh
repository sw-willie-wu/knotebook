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
export KNOTEBOOK_VERSION EXTRACTOR_IMAGE_SUFFIX="$suffix"
EXTRACTOR_SECRET=$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')
export EXTRACTOR_SECRET
# One project per run, so that runs side by side on one machine never take down each other's containers.
project="knotebook-extractor-test-$flavor-$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')"
compose=(docker compose --env-file /dev/null -p "$project" -f docker-compose.yml -f apps/extractor/tests/container/compose.probe.yml)
image="ghcr.io/sw-willie-wu/knotebook-extractor:$KNOTEBOOK_VERSION$suffix"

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
      } 2>&1 | redact || true
    fi
  fi
  if [ "$started_up" = 1 ]; then "${compose[@]}" --profile extractor down -v --remove-orphans >/dev/null 2>&1 || true; fi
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
probe() { "${compose[@]}" exec -T probe python -m tests.container.probe "$@"; }
counted() {
  local got status=0
  got=$("$@") || status=$?
  printf '%s\n' "$got"
  passed=$((passed + $(grep -c '^ok: ' <<<"$got" || true)))
  [ "$status" = 0 ] || failed=$((failed + 1))
}

for img in "$image" "knotebook-extractor-test:$KNOTEBOOK_VERSION"; do
  docker image inspect "$img" >/dev/null 2>&1 || fail "image $img is missing; build it first"
done

echo "== $(docker compose version), Docker Engine $(docker version --format '{{.Server.Version}}')"
echo "== what runs by default"
services=$("${compose[@]}" config --services | sort | tr '\n' ' ')
expect "without the extractor profile only app and db are defined (got: $services)" test "$services" = "app db "
default_config=$("${compose[@]}" config --format json)
expect "app does not depend on the extractor" json '.services.app.depends_on | keys == ["db"]' "$default_config"
expect "app is on the default and extractor networks" json '.services.app.networks | keys == ["default", "extractor"]' "$default_config"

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
  environment: {EXTRACTOR_SECRET: "(the secret of this run)"},
  networks: {extractor: null},
  read_only: true,
  tmpfs: ["/tmp:size=256m"],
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

echo "== start ($image, project $project)"
started_up=1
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
expect "nothing else is mounted: no binds or volumes (volumes)" inspect \
  '.[0].Mounts == [] and (.[0].HostConfig.Binds // []) == [] and (.[0].HostConfig.Mounts // []) == []'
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
  # The upload sits in the server's temp directory until its job ends.
  uploads=$(in_extractor sh -c 'ls /tmp/knotebook-extractor-*/ 2>/dev/null | wc -l')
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

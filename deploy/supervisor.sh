#!/usr/bin/env bash
# The container's supervisor (ADR 0016 O1 A; going-public stop 3, the owner's Q1 = A; notes N437 and N438).
#
# tini is PID 1 (it reaps orphans and forwards SIGTERM and SIGINT to this script). This script starts the container's three processes
# and stops the WHOLE container as soon as any one of them exits, so the host sees a dead container and restarts it. A half-dead
# container (the site up and the worker gone, or the API gone behind a Caddy that still answers) is the risk O1 A was accepted with.
#
#   - SIGTERM or SIGINT (the host stops the container): forwarded to all three. Caddy lets in-flight requests finish (grace_period), the
#     API and the worker run their shutdown (packages/core/src/shutdown.ts) within SHUTDOWN_TIMEOUT_MS. Exit 0 when all three exit 0,
#     1 otherwise.
#   - One process exits by itself (a crash, or a refusal to start such as 78 or 69): the other two get SIGTERM and drain the same way.
#     The container exits with that first process's code, so the host's log shows why; a 0 becomes 1, because an unexpected exit is a
#     failure.
#   - Whatever still runs at the deadline (SHUTDOWN_TIMEOUT_MS plus a margin) gets SIGKILL.
#
# Proven only by running the container (tools/src/image): each process killed in turn stops the container, and SIGTERM with a request
# held open lets that request finish. Bash's signal handling is subtle, which is the strongest argument against this choice (N437).

set -u

log() { printf 'supervisor: %s\n' "$*"; }

# EX_CONFIG, like the apps: a setting is missing or invalid, restarting will not help.
readonly EXIT_CONFIG=78

if [[ -z "${CADDY_TRUSTED_PROXIES:-}" ]]; then
  log "CADDY_TRUSTED_PROXIES is required: the addresses whose X-Forwarded-For Caddy keeps (measured on the host, never guessed)"
  exit "$EXIT_CONFIG"
fi
timeout_ms="${SHUTDOWN_TIMEOUT_MS:-10000}"
if [[ ! "$timeout_ms" =~ ^[1-9][0-9]{0,6}$ ]]; then
  log "SHUTDOWN_TIMEOUT_MS must be a whole number of milliseconds"
  exit "$EXIT_CONFIG"
fi
timeout_s=$(((timeout_ms + 999) / 1000))
export CADDY_GRACE_PERIOD="${timeout_s}s"
# The margin lets the Node processes close their database after their own limit, and lets Caddy answer what they answered.
readonly KILL_AFTER_S=$((timeout_s + 5))

declare -A name_of=()
declare -A status_of=()
pids=()
stopping=""
first_code=0
killer=""

stop_all() {
  [[ -n "$stopping" ]] && return
  stopping="$1"
  local pid
  for pid in "${pids[@]}"; do
    [[ -z "${status_of[$pid]:-}" ]] && kill -TERM "$pid" 2>/dev/null
  done
  # The deadline runs in a subshell of its own; it is stopped when every process has exited in time.
  (
    sleep "$KILL_AFTER_S"
    log "processes still running after ${KILL_AFTER_S}s: sending SIGKILL"
    kill -KILL "${pids[@]}" 2>/dev/null
  ) &
  killer=$!
}

on_signal() {
  log "received SIG$1: stopping all processes"
  stop_all signal
}
trap 'on_signal TERM' TERM
trap 'on_signal INT' INT

start() {
  local name="$1"
  shift
  "$@" &
  local pid=$!
  name_of[$pid]="$name"
  pids+=("$pid")
  log "started $name (pid $pid)"
}

start caddy caddy run --config /etc/caddy/Caddyfile --adapter caddyfile
start api node /app/apps/api/dist/src/main.js
start worker node /app/apps/worker/dist/src/main.js

# A signal that arrived while the processes were starting has set `stopping` without reaching the ones started after it.
if [[ -n "$stopping" ]]; then
  for pid in "${pids[@]}"; do kill -TERM "$pid" 2>/dev/null; done
fi

remaining=("${pids[@]}")
while ((${#remaining[@]} > 0)); do
  exited=""
  wait -n -p exited "${remaining[@]}"
  code=$?
  # A trapped signal ends `wait` early without a process: the trap has run, wait again. Bash then leaves `exited` UNSET, not empty,
  # so it is read with a default: under `set -u` a bare "$exited" ended the script here with exit 1 and no drain (the image check's
  # second run, N438).
  [[ -z "${exited:-}" ]] && continue
  status_of[$exited]="$code"
  log "${name_of[$exited]} (pid $exited) exited with code $code"
  next=()
  for pid in "${remaining[@]}"; do [[ "$pid" != "$exited" ]] && next+=("$pid"); done
  remaining=("${next[@]}")
  if [[ -z "$stopping" ]]; then
    first_code="$code"
    log "${name_of[$exited]} exited on its own: stopping the container"
    stop_all child
  fi
done

[[ -n "$killer" ]] && kill -TERM "$killer" 2>/dev/null

if [[ "$stopping" == "child" ]]; then
  ((first_code == 0)) && first_code=1
  log "exiting with code $first_code"
  exit "$first_code"
fi
for pid in "${pids[@]}"; do
  if [[ "${status_of[$pid]}" != 0 ]]; then
    log "exiting with code 1: not every process stopped cleanly"
    exit 1
  fi
done
log "every process stopped cleanly"
exit 0

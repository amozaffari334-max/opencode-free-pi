#!/usr/bin/env bash
# Supervise the OpenCode Free bridge.
#
# start-remote.sh starts this script once. It adopts an already-running bridge
# when possible, otherwise it starts node bridge.mjs as a child. If the bridge
# exits (including SIGKILL or an uncaught exception), the watchdog restarts it
# with exponential backoff. A long-running healthy process resets the backoff.
#
# Environment:
#   OPENCODE_FREE_PORT             bridge port (default 8787)
#   OPENCODE_FREE_HOST             bridge bind address (default 127.0.0.1)
#   OPENCODE_FREE_BRIDGE_ENTRY     bridge entry file (default ./bridge.mjs)
#   OPENCODE_FREE_BRIDGE_MATCH     process-args match for adoption (default entry basename)
#   OPENCODE_FREE_WATCHDOG_LOG     watchdog log (default ~/.pi/agent/opencode-free-watchdog.log)
#   OPENCODE_FREE_WATCHDOG_BACKOFF start delay in seconds (default 1)
#   OPENCODE_FREE_WATCHDOG_MAX_BACKOFF maximum delay (default 30)
#   OPENCODE_FREE_WATCHDOG_STABLE_SECONDS reset backoff after this uptime (default 30)
set -u

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
AGENT_DIR="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
PORT="${OPENCODE_FREE_PORT:-8787}"
HOST="${OPENCODE_FREE_HOST:-127.0.0.1}"
ENTRY="${OPENCODE_FREE_BRIDGE_ENTRY:-$SCRIPT_DIR/bridge.mjs}"
BRIDGE_PID_FILE="$AGENT_DIR/opencode-free-bridge.pid"
WATCHDOG_PID_FILE="$AGENT_DIR/opencode-free-watchdog.pid"
WATCHDOG_LOCK="$AGENT_DIR/opencode-free-watchdog.lock"
WATCHDOG_LOG="${OPENCODE_FREE_WATCHDOG_LOG:-$AGENT_DIR/opencode-free-watchdog.log}"
BRIDGE_LOG="${OPENCODE_FREE_LOG:-$AGENT_DIR/opencode-free-bridge.log}"
NODE_BIN="${OPENCODE_FREE_NODE_BIN:-node}"
MATCH="${OPENCODE_FREE_BRIDGE_MATCH:-$(basename "$ENTRY")}"
START_DELAY="${OPENCODE_FREE_WATCHDOG_BACKOFF:-1}"
MAX_DELAY="${OPENCODE_FREE_WATCHDOG_MAX_BACKOFF:-30}"
STABLE_SECONDS="${OPENCODE_FREE_WATCHDOG_STABLE_SECONDS:-30}"
PROBE_HOST="$HOST"
case "$PROBE_HOST" in
  0.0.0.0 | "") PROBE_HOST=127.0.0.1 ;;
  "::") PROBE_HOST="::1" ;;
esac

mkdir -p "$AGENT_DIR"
touch "$BRIDGE_LOG" "$WATCHDOG_LOG"

log() {
  printf '%s [watchdog] %s\n' "$(date -Is)" "$*" >>"$WATCHDOG_LOG"
}

# Serialize watchdogs. The startup lock in start-remote.sh prevents duplicate
# lifecycle hooks; this lock is specific to the supervisor itself.
exec 8>"$WATCHDOG_LOCK"
if command -v flock >/dev/null 2>&1; then
  if ! flock -n 8; then
    log "another bridge watchdog is already running"
    exit 0
  fi
fi

CHILD=""
ADOPTED=""
CHILD_STARTED_AT=0

cleanup() {
  trap - TERM INT
  if [ -n "$CHILD" ] && kill -0 "$CHILD" 2>/dev/null; then
    log "stopping bridge pid $CHILD"
    kill "$CHILD" 2>/dev/null || true
    # Reap promptly instead of mistaking a zombie for a running process. The
    # timer forces a stuck bridge down after three seconds.
    ( sleep 3; kill -9 "$CHILD" 2>/dev/null || true ) &
    KILLER=$!
    wait "$CHILD" 2>/dev/null || true
    kill "$KILLER" 2>/dev/null || true
  fi
  rm -f "$WATCHDOG_PID_FILE"
  log "watchdog stopped"
  exit 0
}
trap cleanup TERM INT

printf '%s\n' "$$" >"$WATCHDOG_PID_FILE"
log "watchdog starting for port $PORT (entry=$ENTRY)"

is_bridge_pid() {
  local pid="$1"
  [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null &&
    ps -p "$pid" -o args= 2>/dev/null | grep -Fq -- "$MATCH"
}

existing_bridge_pid() {
  local pid
  pid="$(cat "$BRIDGE_PID_FILE" 2>/dev/null || true)"
  if is_bridge_pid "$pid"; then
    printf '%s\n' "$pid"
    return 0
  fi
  return 1
}

port_in_use() {
  (exec 3<>"/dev/tcp/$PROBE_HOST/$PORT") 2>/dev/null
}

next_delay() {
  awk -v current="$1" -v maximum="$MAX_DELAY" 'BEGIN {
    value = current * 2
    if (value > maximum) value = maximum
    printf "%.3f", value
  }'
}

delay="$START_DELAY"
attempt=0

# Adopt a bridge left running by an earlier start-remote invocation. This
# avoids a restart on every lifecycle hook and still lets the watchdog take
# over as soon as that process exits.
if pid="$(existing_bridge_pid)"; then
  ADOPTED="$pid"
  log "adopting existing bridge pid $ADOPTED"
fi

while true; do
  if [ -n "$ADOPTED" ]; then
    if is_bridge_pid "$ADOPTED"; then
      sleep 1
      continue
    fi
    log "adopted bridge pid $ADOPTED exited"
    ADOPTED=""
    delay="$START_DELAY"
  fi

  if [ -n "$CHILD" ]; then
    # wait() both blocks and reaps; unlike polling kill -0 it never mistakes a
    # zombie for a live bridge and wakes immediately on SIGKILL.
    wait "$CHILD" 2>/dev/null
    status=$?
    uptime=$(( $(date +%s) - CHILD_STARTED_AT ))
    CHILD=""
    if [ "$uptime" -ge "$STABLE_SECONDS" ]; then
      delay="$START_DELAY"
    fi
    log "bridge exited status=$status after ${uptime}s; restarting in ${delay}s"
    sleep "$delay"
    # Back off only for a bridge that did not stay healthy. The first restart
    # waits the configured initial delay.
    if [ "$uptime" -lt "$STABLE_SECONDS" ]; then
      delay="$(next_delay "$delay")"
    fi
  fi

  if [ ! -f "$ENTRY" ]; then
    log "bridge entry not found: $ENTRY; retrying in ${delay}s"
    sleep "$delay"
    delay="$(next_delay "$delay")"
    continue
  fi

  if port_in_use; then
    log "port $PORT is already in use; refusing to start a duplicate bridge (retrying in ${delay}s)"
    sleep "$delay"
    delay="$(next_delay "$delay")"
    continue
  fi

  attempt=$((attempt + 1))
  log "starting bridge attempt $attempt: $NODE_BIN $ENTRY"
  "$NODE_BIN" "$ENTRY" >>"$BRIDGE_LOG" 2>&1 8>&- &
  CHILD=$!
  CHILD_STARTED_AT=$(date +%s)
done

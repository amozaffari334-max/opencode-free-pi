#!/usr/bin/env bash
# Start the OpenCode Free bridge and the srv.us tunnel in the background.
#
# Safe to run repeatedly: a healthy bridge and a live tunnel supervisor are
# reused. Intended for Codespaces lifecycle hooks, but also works manually:
#
#   ./opencode-free/start-remote.sh
#
# Environment:
#   OPENCODE_FREE_PORT           local bridge port (default 8787)
#   OPENCODE_FREE_HOST           bridge bind address (default 127.0.0.1)
#   OPENCODE_FREE_API_KEY        API key override; otherwise the key file is used
#   OPENCODE_FREE_API_KEY_FILE   default ~/.pi/agent/opencode-free-api-key
#   OPENCODE_FREE_SSH_KEY        default ~/.ssh/id_ed25519
#   OPENCODE_FREE_PERSIST_DIR    default <checkout>/.opencode-free
#   OPENCODE_FREE_EGRESS_PROXY   default http://127.0.0.1:8080 when OUC is up
#   OPENCODE_FREE_ROTATE_ON_429  set to 0 to disable bridge-triggered rotation
#   PI_CODING_AGENT_DIR          default ~/.pi/agent
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
# shellcheck source=startup-lib.sh
source "$SCRIPT_DIR/startup-lib.sh"

AGENT_DIR="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
DEST="$AGENT_DIR/extensions/opencode-free"
PORT="${OPENCODE_FREE_PORT:-8787}"
BIND="${OPENCODE_FREE_HOST:-127.0.0.1}"
API_KEY_FILE="${OPENCODE_FREE_API_KEY_FILE:-$AGENT_DIR/opencode-free-api-key}"
BRIDGE_LOG="${OPENCODE_FREE_LOG:-$AGENT_DIR/opencode-free-bridge.log}"
BRIDGE_PID_FILE="$AGENT_DIR/opencode-free-bridge.pid"
WATCHDOG_LOG="${OPENCODE_FREE_WATCHDOG_LOG:-$AGENT_DIR/opencode-free-watchdog.log}"
WATCHDOG_PID_FILE="$AGENT_DIR/opencode-free-watchdog.pid"
TUNNEL_LOG="$AGENT_DIR/srv.us-tunnel.log"
TUNNEL_PID_FILE="$AGENT_DIR/srv.us-tunnel.pid"
TUNNEL_URL_FILE="$AGENT_DIR/srv.us-url"
STARTUP_LOG="$AGENT_DIR/opencode-free-startup.log"
SSH_KEY="${OPENCODE_FREE_SSH_KEY:-$HOME/.ssh/id_ed25519}"
LOCAL_URL="http://127.0.0.1:$PORT"

mkdir -p "$AGENT_DIR" "$HOME/.ssh"
chmod 700 "$HOME/.ssh" 2>/dev/null || true

log() {
  printf '%s [startup] %s\n' "$(date -Is)" "$*"
}

# The lifecycle hook and the interactive-shell fallback can overlap. Serialize
# startup so two instances cannot race and create duplicate daemons.
if command -v flock >/dev/null 2>&1; then
  exec 9>"$AGENT_DIR/opencode-free-startup.lock"
  if ! flock -n 9; then
    log "Another startup instance is already running; nothing to do"
    exit 0
  fi
fi

# Make every start self-contained. bootstrap.sh is idempotent; it installs
# missing base tools, Node, OpenCode, Pi, and the rotation stack, restores the
# persisted keys/config, and refreshes the shell hooks. Running it here means
# the existing postStartCommand and ~/.bashrc hook need no devcontainer rebuild.
if [ "${OPENCODE_FREE_SKIP_BOOTSTRAP:-0}" != "1" ]; then
  if ! "$SCRIPT_DIR/bootstrap.sh" >/dev/null 2>>"$STARTUP_LOG"; then
    log "warning: bootstrap did not complete; continuing with installed tools"
  fi
fi

# bootstrap.sh may have installed portable Node, OpenCode, or Pi into $HOME.
# PATH changes made by a child process do not reach this shell, so add the
# standard install locations explicitly before using them below.
export PATH="$HOME/.local/node/bin:$HOME/.opencode/bin:$HOME/.local/bin:$HOME/.pi/agent/bin:$PATH"
hash -r

# Restore secrets/config after a rebuild, then keep the checkout copy current.
persist_init
restore_persisted_state
persist_ouc_assets

# The bridge must never be exposed without authentication. Read the configured
# key, or generate one on the first run.
if [ -n "${OPENCODE_FREE_API_KEY:-}" ]; then
  API_KEY="$OPENCODE_FREE_API_KEY"
else
  if [ ! -s "$API_KEY_FILE" ]; then
    log "Generating API key at $API_KEY_FILE"
    (
      umask 077
      if command -v openssl >/dev/null 2>&1; then
        openssl rand -hex 32 >"$API_KEY_FILE"
      else
        node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex")+"\n")' >"$API_KEY_FILE"
      fi
      chmod 600 "$API_KEY_FILE"
    )
  fi
  API_KEY="$(cat "$API_KEY_FILE")"
fi

# srv.us authenticates the tunnel by SSH public key.
if [ ! -f "$SSH_KEY" ]; then
  log "Generating SSH key at $SSH_KEY"
  mkdir -p "$(dirname "$SSH_KEY")"
  ssh-keygen -t ed25519 -N "" -C "srv.us tunnel" -f "$SSH_KEY" \
    >>"$STARTUP_LOG" 2>&1
fi
chmod 600 "$SSH_KEY" 2>/dev/null || true

# Bring up WARP/Psiphon first so the OpenCode service inherits the rotating
# egress proxy. OUC is optional: if it is not installed, remote access still
# works directly, just without automatic IP rotation.
OUC_READY=0
if ensure_ouc_stack 90; then
  OUC_READY=1
  export_ouc_proxy
  if command -v ouc >/dev/null 2>&1; then
    export OPENCODE_FREE_OUC_BIN="$(command -v ouc)"
  fi
  log "WARP/Psiphon rotation proxy is ready at $OPENCODE_FREE_EGRESS_PROXY"
else
  log "warning: WARP/Psiphon proxy is not available; OpenCode will use direct egress"
fi

opencode_status() {
  local binary="$1"
  "$binary" service status 2>/dev/null | head -n 1 | grep -q '^http'
}

start_opencode() {
  local binary="$1"
  "$binary" service start >>"$STARTUP_LOG" 2>&1 9>&- || true
  for _ in $(seq 1 30); do
    opencode_status "$binary" && return 0
    sleep 1
  done
  return 1
}

# OpenCode normally starts on login, but lifecycle hooks can run before it.
OPENCODE_BIN="$(command -v opencode || true)"
if [ -z "$OPENCODE_BIN" ] && [ -x "$HOME/.opencode/bin/opencode" ]; then
  OPENCODE_BIN="$HOME/.opencode/bin/opencode"
fi
if [ -n "$OPENCODE_BIN" ]; then
  if ! opencode_status "$OPENCODE_BIN"; then
    log "Starting OpenCode service"
    start_opencode "$OPENCODE_BIN" || log "warning: OpenCode did not become ready"
  elif [ "$OUC_READY" -eq 1 ] && ! opencode_has_proxy; then
    # A login-shell service may have started before the OUC proxy existed.
    # Restart it once so free-tier requests actually use WARP/Psiphon.
    log "Restarting OpenCode so it inherits the rotation proxy"
    "$OPENCODE_BIN" service stop >>"$STARTUP_LOG" 2>&1 9>&- || true
    for _ in $(seq 1 30); do
      [ -z "$(opencode_pid)" ] && break
      sleep 0.5
    done
    start_opencode "$OPENCODE_BIN" || log "warning: OpenCode did not become ready"
    if opencode_has_proxy; then
      log "OpenCode is using $OPENCODE_FREE_EGRESS_PROXY"
    else
      log "warning: OpenCode did not inherit the rotation proxy"
    fi
  elif [ "$OUC_READY" -eq 1 ]; then
    log "OpenCode is already using the rotation proxy"
  fi
else
  log "warning: OpenCode is not installed; run opencode-free/bootstrap.sh"
fi

# Keep the installed Pi extension in sync with this checkout. install.sh also
# stops an old watchdog and bridge, so it is only run when one of the files
# actually differs.
NEED_INSTALL=0
for file in bridge.mjs bridge-watchdog.sh lib.mjs index.ts; do
  if [ ! -f "$DEST/$file" ] || ! cmp -s "$SCRIPT_DIR/$file" "$DEST/$file"; then
    NEED_INSTALL=1
  fi
done
if [ "$NEED_INSTALL" -eq 1 ]; then
  log "Installing provider into $DEST"
  if ! "$SCRIPT_DIR/install.sh" >>"$STARTUP_LOG" 2>&1; then
    log "warning: provider install failed; see $STARTUP_LOG"
  fi
fi

bridge_health() {
  local body
  body="$(curl -sS --max-time 3 \
    -H "Authorization: Bearer $API_KEY" "$LOCAL_URL/health" 2>/dev/null || true)"
  printf '%s' "$body" | grep -q '"bridge":"opencode-free"' &&
    printf '%s' "$body" | grep -q '"authRequired":true'
}

bridge_healthy() {
  bridge_health
}

bridge_model_count() {
  local body
  body="$(curl -sS --max-time 20 \
    -H "Authorization: Bearer $API_KEY" "$LOCAL_URL/v1/models" 2>/dev/null || true)"
  printf '%s' "$body" | grep -o '"id":"' | wc -l | tr -d ' '
}

watchdog_running() {
  local pid
  pid="$(cat "$WATCHDOG_PID_FILE" 2>/dev/null || true)"
  [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null &&
    ps -p "$pid" -o args= 2>/dev/null | grep -q 'bridge-watchdog[.]sh'
}

start_watchdog() {
  if [ ! -f "$DEST/bridge.mjs" ]; then
    log "error: bridge not installed at $DEST/bridge.mjs"
    return 1
  fi

  local watchdog_script="$DEST/bridge-watchdog.sh"
  if [ ! -f "$watchdog_script" ]; then
    watchdog_script="$SCRIPT_DIR/bridge-watchdog.sh"
  fi

  rm -f "$WATCHDOG_PID_FILE"
  log "Starting bridge watchdog for $BIND:$PORT"
  OPENCODE_FREE_PORT="$PORT" \
    OPENCODE_FREE_HOST="$BIND" \
    OPENCODE_FREE_LOG="$BRIDGE_LOG" \
    OPENCODE_FREE_API_KEY="$API_KEY" \
    OPENCODE_FREE_BRIDGE_ENTRY="$DEST/bridge.mjs" \
    OPENCODE_FREE_WATCHDOG_LOG="$WATCHDOG_LOG" \
    OPENCODE_FREE_EGRESS_PROXY="${OPENCODE_FREE_EGRESS_PROXY:-}" \
    OPENCODE_FREE_ROTATE_ON_429="${OPENCODE_FREE_ROTATE_ON_429:-1}" \
    OPENCODE_FREE_OUC_BIN="${OPENCODE_FREE_OUC_BIN:-ouc}" \
    nohup bash "$watchdog_script" >>"$WATCHDOG_LOG" 2>&1 </dev/null 9>&- &

  for _ in $(seq 1 50); do
    watchdog_running && return 0
    sleep 0.1
  done
  return 1
}

stop_watchdog() {
  local pid
  pid="$(cat "$WATCHDOG_PID_FILE" 2>/dev/null || true)"
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null &&
    ps -p "$pid" -o args= 2>/dev/null | grep -q 'bridge-watchdog[.]sh'; then
    log "Stopping bridge watchdog process $pid"
    kill "$pid" 2>/dev/null || true
    for _ in $(seq 1 30); do
      kill -0 "$pid" 2>/dev/null || break
      sleep 0.1
    done
    if kill -0 "$pid" 2>/dev/null &&
      ps -p "$pid" -o args= 2>/dev/null | grep -q 'bridge-watchdog[.]sh'; then
      kill -9 "$pid" 2>/dev/null || true
    fi
  fi
  rm -f "$WATCHDOG_PID_FILE"
}

# The watchdog is the only process that starts the bridge. It adopts an
# existing healthy bridge, so repeated lifecycle hooks do not cause a restart.
if ! watchdog_running; then
  if ! start_watchdog; then
    log "error: bridge watchdog did not start"
    exit 1
  fi
fi

# A bridge can need a moment to start.
if ! bridge_healthy; then
  for _ in $(seq 1 50); do
    bridge_healthy && break
    sleep 0.2
  done
fi

# If it is still unhealthy, restart both the supervisor and the bridge so a
# changed port, bind address, or API key takes effect. A supervisor that kept
# its old environment would otherwise restart the bridge with stale settings.
if ! bridge_healthy; then
  stop_watchdog

  OLD_PID="$(cat "$BRIDGE_PID_FILE" 2>/dev/null || true)"
  if [ -n "$OLD_PID" ] && kill -0 "$OLD_PID" 2>/dev/null; then
    if ps -p "$OLD_PID" -o args= 2>/dev/null | grep -q 'bridge.mjs'; then
      log "Stopping unhealthy bridge process $OLD_PID"
      kill "$OLD_PID" 2>/dev/null || true
      for _ in $(seq 1 30); do
        kill -0 "$OLD_PID" 2>/dev/null || break
        sleep 0.1
      done
      if kill -0 "$OLD_PID" 2>/dev/null &&
        ps -p "$OLD_PID" -o args= 2>/dev/null | grep -q 'bridge.mjs'; then
        kill -9 "$OLD_PID" 2>/dev/null || true
      fi
    fi
  fi
  rm -f "$BRIDGE_PID_FILE"

  if ! start_watchdog; then
    log "error: bridge watchdog did not restart"
    exit 1
  fi

  for _ in $(seq 1 150); do
    bridge_healthy && break
    sleep 0.2
  done
fi

if ! bridge_healthy; then
  log "error: bridge did not become healthy on $LOCAL_URL"
  exit 1
fi

# OpenCode populates its model catalog asynchronously after the service starts.
# Warm the bridge catalog before reporting readiness so the first Pi run or
# `/model` picker never sees a transient empty list. This is bounded and only a
# warning: a genuinely unavailable catalog should not break the tunnel.
MODEL_COUNT=0
MODEL_DEADLINE=$((SECONDS + 90))
while [ "$SECONDS" -lt "$MODEL_DEADLINE" ]; do
  MODEL_COUNT="$(bridge_model_count)"
  [ "$MODEL_COUNT" -gt 0 ] && break
  sleep 1
done

# Check for the supervisor first, then for a manually started srv.us SSH
# process, so a second tunnel is not added on repeated runs.
TUNNEL_RUNNING=0
if [ -f "$TUNNEL_PID_FILE" ]; then
  TUNNEL_PID="$(cat "$TUNNEL_PID_FILE" 2>/dev/null || true)"
  if [ -n "$TUNNEL_PID" ] && kill -0 "$TUNNEL_PID" 2>/dev/null &&
    ps -p "$TUNNEL_PID" -o args= 2>/dev/null | grep -q 'srvus-tunnel.sh'; then
    TUNNEL_RUNNING=1
  else
    rm -f "$TUNNEL_PID_FILE"
  fi
fi
if [ "$TUNNEL_RUNNING" -eq 0 ] &&
  pgrep -f "ssh .*srv[.]us -R [0-9][0-9]*:localhost:$PORT" >/dev/null 2>&1; then
  log "An srv.us SSH tunnel is already running; leaving it in place"
  TUNNEL_RUNNING=1
fi

if [ "$TUNNEL_RUNNING" -eq 0 ]; then
  TUNNEL_LOG_OFFSET=0
  if [ -f "$TUNNEL_LOG" ]; then
    TUNNEL_LOG_OFFSET="$(wc -c <"$TUNNEL_LOG")"
  fi
  log "Starting srv.us tunnel supervisor"
  nohup bash "$SCRIPT_DIR/srvus-tunnel.sh" >>"$TUNNEL_LOG" 2>&1 </dev/null 9>&- &
  echo $! >"$TUNNEL_PID_FILE"
fi

# The URL is printed by srv.us on connect and is stable for this SSH key.
# Wait briefly so the URL file is populated, but do not block startup on it.
TUNNEL_URL=""
if [ "$TUNNEL_RUNNING" -eq 1 ]; then
  TUNNEL_URL="$(cat "$TUNNEL_URL_FILE" 2>/dev/null || true)"
fi
for _ in $(seq 1 20); do
  if [ -z "$TUNNEL_URL" ]; then
    if [ -n "${TUNNEL_LOG_OFFSET:-}" ]; then
      TUNNEL_URL="$(tail -c "+$((TUNNEL_LOG_OFFSET + 1))" "$TUNNEL_LOG" 2>/dev/null |
        grep -oE 'https://[a-z0-9]+[.]srv[.]us/?' | tail -n 1 || true)"
    else
      TUNNEL_URL="$(grep -oE 'https://[a-z0-9]+[.]srv[.]us/?' "$TUNNEL_LOG" 2>/dev/null | tail -n 1 || true)"
    fi
  fi
  if [ -n "$TUNNEL_URL" ]; then
    TUNNEL_URL="${TUNNEL_URL%/}"
    printf '%s\n' "$TUNNEL_URL" >"$TUNNEL_URL_FILE"
    break
  fi
  sleep 0.5
done

backup_persisted_state
persist_ouc_assets

log "Bridge is healthy at $LOCAL_URL (API key required)"
if [ "$MODEL_COUNT" -gt 0 ]; then
  log "Model catalog is ready ($MODEL_COUNT free model(s))"
else
  log "warning: the bridge is up but its model catalog is not ready yet"
fi
if [ "$TUNNEL_RUNNING" -eq 1 ]; then
  log "srv.us tunnel was already running"
else
  log "srv.us tunnel supervisor started (PID $(cat "$TUNNEL_PID_FILE"))"
fi
if [ -n "$TUNNEL_URL" ]; then
  log "Public API: $TUNNEL_URL/v1"
else
  log "srv.us URL not seen yet; check $TUNNEL_LOG"
fi

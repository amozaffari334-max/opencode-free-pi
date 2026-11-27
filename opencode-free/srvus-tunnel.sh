#!/usr/bin/env bash
# Keep a reverse SSH tunnel to srv.us alive.
#
# This script is normally started by start-remote.sh, which writes the PID file
# and redirects output to ~/.pi/agent/srv.us-tunnel.log. It can also be run
# directly for debugging:
#
#   ./opencode-free/srvus-tunnel.sh
#
# Do not add ssh -N: srv.us needs the remote session to register the tunnel.
set -u

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
AGENT_DIR="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
PORT="${OPENCODE_FREE_PORT:-8787}"
REMOTE_PORT="${OPENCODE_FREE_SRVUS_REMOTE_PORT:-1}"
SSH_KEY="${OPENCODE_FREE_SSH_KEY:-$HOME/.ssh/id_ed25519}"
TUNNEL_LOG="${OPENCODE_FREE_SRVUS_LOG:-$AGENT_DIR/srv.us-tunnel.log}"
URL_FILE="$AGENT_DIR/srv.us-url"
RECONNECT_SECONDS="${OPENCODE_FREE_SRVUS_RECONNECT_SECONDS:-5}"

mkdir -p "$AGENT_DIR" "$(dirname "$SSH_KEY")"
touch "$TUNNEL_LOG"

log() {
  printf '%s [srv.us] %s\n' "$(date -Is)" "$*"
}

CHILD=""
cleanup() {
  trap - TERM INT
  if [ -n "$CHILD" ] && kill -0 "$CHILD" 2>/dev/null; then
    kill "$CHILD" 2>/dev/null || true
    # Do not let a wedged ssh process block shutdown forever.
    ( sleep 5; kill -9 "$CHILD" 2>/dev/null || true ) &
    KILLER=$!
    wait "$CHILD" 2>/dev/null || true
    kill "$KILLER" 2>/dev/null || true
  fi
  log "supervisor stopped"
  exit 0
}
trap cleanup TERM INT

if [ ! -f "$SSH_KEY" ]; then
  log "error: SSH key not found at $SSH_KEY"
  exit 1
fi

log "supervisor starting for localhost:$PORT as srv.us tunnel $REMOTE_PORT"

while true; do
  log "connecting to srv.us"
  START_OFFSET="$(wc -c <"$TUNNEL_LOG" 2>/dev/null || printf 0)"
  ssh -T \
    -i "$SSH_KEY" \
    -o IdentitiesOnly=yes \
    -o BatchMode=yes \
    -o StrictHostKeyChecking=accept-new \
    -o UserKnownHostsFile="$HOME/.ssh/known_hosts" \
    -o ExitOnForwardFailure=yes \
    -o ConnectTimeout=15 \
    -o ServerAliveInterval=30 \
    -o ServerAliveCountMax=3 \
    -o TCPKeepAlive=yes \
    srv.us -R "$REMOTE_PORT:localhost:$PORT" \
    >>"$TUNNEL_LOG" 2>&1 &
  CHILD=$!

  # Capture the public URL as soon as srv.us prints it. The URL is stable for
  # this SSH key, but writing it each time keeps the file correct after a key
  # rotation. Only inspect output written by this connection.
  for _ in $(seq 1 20); do
    URL="$(tail -c "+$((START_OFFSET + 1))" "$TUNNEL_LOG" 2>/dev/null |
      grep -oE 'https://[a-z0-9]+[.]srv[.]us/?' | tail -n 1 || true)"
    if [ -n "$URL" ]; then
      printf '%s\n' "${URL%/}" >"$URL_FILE"
      break
    fi
    kill -0 "$CHILD" 2>/dev/null || break
    sleep 0.5
  done

  wait "$CHILD"
  STATUS=$?
  CHILD=""
  log "ssh exited with status $STATUS; reconnecting in ${RECONNECT_SECONDS}s"
  sleep "$RECONNECT_SECONDS"
done

#!/usr/bin/env bash
# Install or update the OpenCode Free provider extension for Pi Coding Agent.
#
# Usage:
#   ./opencode-free/install.sh
#
# Environment:
#   PI_CODING_AGENT_DIR  Pi agent directory (default: ~/.pi/agent)
#   OPENCODE_FREE_PORT   Bridge port (default: 8787)
#   OPENCODE_SERVICE_FILE
#                        OpenCode service descriptor
#                        (default: ~/.local/state/opencode/service.json)
set -euo pipefail

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
AGENT_DIR="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
DEST="$AGENT_DIR/extensions/opencode-free"
PID_FILE="$AGENT_DIR/opencode-free-bridge.pid"
WATCHDOG_PID_FILE="$AGENT_DIR/opencode-free-watchdog.pid"
LOG_FILE="${OPENCODE_FREE_LOG:-$AGENT_DIR/opencode-free-bridge.log}"
SERVICE_FILE="${OPENCODE_SERVICE_FILE:-$HOME/.local/state/opencode/service.json}"

if ! command -v node >/dev/null 2>&1; then
  echo "error: Node.js is required (Node 22 or newer)." >&2
  exit 1
fi

if ! command -v pi >/dev/null 2>&1; then
  echo "warning: 'pi' is not on PATH. Install Pi before using this provider." >&2
fi

if [ ! -f "$SERVICE_FILE" ]; then
  echo "warning: OpenCode service descriptor not found at $SERVICE_FILE" >&2
  echo "         Start it with: opencode service start" >&2
fi

node --check "$SRC/lib.mjs" >/dev/null
node --check "$SRC/bridge.mjs" >/dev/null

# Stop the old supervisor first so it cannot restart the old bridge while the
# new copy is being activated, and so no running script is overwritten.
# start-remote.sh starts the updated watchdog afterward.
if [ -f "$WATCHDOG_PID_FILE" ]; then
  WATCHDOG_PID="$(cat "$WATCHDOG_PID_FILE" 2>/dev/null || true)"
  if [ -n "${WATCHDOG_PID:-}" ] && kill -0 "$WATCHDOG_PID" 2>/dev/null; then
    if ps -p "$WATCHDOG_PID" -o args= 2>/dev/null | grep -q "bridge-watchdog[.]sh"; then
      kill "$WATCHDOG_PID" 2>/dev/null || true
      for _ in $(seq 1 30); do
        kill -0 "$WATCHDOG_PID" 2>/dev/null || break
        sleep 0.1
      done
      if kill -0 "$WATCHDOG_PID" 2>/dev/null &&
        ps -p "$WATCHDOG_PID" -o args= 2>/dev/null | grep -q "bridge-watchdog[.]sh"; then
        kill -9 "$WATCHDOG_PID" 2>/dev/null || true
      fi
    else
      echo "note: ignoring stale watchdog PID file (PID $WATCHDOG_PID is not the watchdog)" >&2
    fi
  fi
  rm -f "$WATCHDOG_PID_FILE"
fi

mkdir -p "$DEST"
cp "$SRC/index.ts" "$SRC/lib.mjs" "$SRC/bridge.mjs" "$SRC/bridge-watchdog.sh" "$DEST/"
chmod 644 "$DEST/index.ts" "$DEST/lib.mjs" "$DEST/bridge.mjs"
chmod 755 "$DEST/bridge-watchdog.sh"

# Restart a bridge started from the previous copy so it picks up code changes.
if [ -f "$PID_FILE" ]; then
  PID="$(cat "$PID_FILE" 2>/dev/null || true)"
  if [ -n "${PID:-}" ] && kill -0 "$PID" 2>/dev/null; then
    if ps -p "$PID" -o args= 2>/dev/null | grep -q "opencode-free.*bridge.mjs"; then
      kill "$PID" 2>/dev/null || true
      for _ in $(seq 1 20); do
        kill -0 "$PID" 2>/dev/null || break
        sleep 0.1
      done
      if kill -0 "$PID" 2>/dev/null &&
        ps -p "$PID" -o args= 2>/dev/null | grep -q "opencode-free.*bridge.mjs"; then
        kill -9 "$PID" 2>/dev/null || true
      fi
    else
      echo "note: ignoring stale bridge PID file (PID $PID is not the bridge)" >&2
    fi
  fi
  rm -f "$PID_FILE"
fi

echo "Installed OpenCode Free provider to $DEST"
echo "Pi starts the bridge automatically on session start."
echo
echo "Next:"
echo "  pi --list-models | grep opencode-free"
echo "  pi --provider opencode-free --model <model-id-from-the-list>"
echo
echo "The model list is fetched live from the local OpenCode catalog on every Pi run."
echo "Bridge log: $LOG_FILE"

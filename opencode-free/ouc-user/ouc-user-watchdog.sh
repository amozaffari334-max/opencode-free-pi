#!/usr/bin/env bash
# Keep the unprivileged OUC supervisor alive.
set -u

export OUC_STATE_DIR="${OUC_STATE_DIR:-$HOME/.local/state/opencode-unlimited}"
STATE="$OUC_STATE_DIR"
BIN_DIR="${OUC_BIN_DIR:-$HOME/.local/bin}"
LOG="${OUC_WATCHDOG_LOG:-$STATE/user-watchdog.log}"
LOCK="$STATE/user-watchdog.lock"
PIDFILE="$STATE/user-watchdog.pid"
PYTHON="${OUC_PYTHON:-$(command -v python3 || true)}"
export PATH="$BIN_DIR:/usr/local/bin:/usr/bin:/bin:${PATH:-}"
mkdir -p "$STATE"

if [ -z "$PYTHON" ]; then
  printf '%s [watchdog] python3 is required\n' "$(date -Is)" >>"$LOG"
  exit 127
fi

exec 9>"$LOCK"
if command -v flock >/dev/null 2>&1; then
  if ! flock -n 9; then
    exit 0
  fi
fi

printf '%s\n' "$$" >"$PIDFILE"
trap 'rm -f "$PIDFILE"; exit 0' TERM INT

while true; do
  "$PYTHON" "$BIN_DIR/ouc-supervise-user.py" >>"$LOG" 2>&1
  rc=$?
  printf '%s [watchdog] supervisor exited rc=%s; restarting in 5s\n' \
    "$(date -Is)" "$rc" >>"$LOG"
  sleep 5
done

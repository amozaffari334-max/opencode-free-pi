#!/usr/bin/env bash
# Start the unprivileged OUC supervisor and wait for its HTTP bridge.
set -euo pipefail

export OUC_STATE_DIR="${OUC_STATE_DIR:-$HOME/.local/state/opencode-unlimited}"
STATE="$OUC_STATE_DIR"
HTTP_PORT="${OUC_PROXY_HTTP_PORT:-8080}"
BIN_DIR="${OUC_BIN_DIR:-$HOME/.local/bin}"
WATCHDOG="$BIN_DIR/ouc-user-watchdog.sh"
PIDFILE="$STATE/user-watchdog.pid"
LOG="$STATE/user-watchdog.log"
export PATH="$BIN_DIR:/usr/local/bin:/usr/bin:/bin:${PATH:-}"
mkdir -p "$STATE"

unset HTTP_PROXY HTTPS_PROXY ALL_PROXY http_proxy https_proxy all_proxy

if [ ! -x "$WATCHDOG" ]; then
  echo "start-opencode-unlimited: $WATCHDOG is not installed" >&2
  exit 1
fi

alive() {
  local pid
  pid="$(cat "$PIDFILE" 2>/dev/null || true)"
  [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null &&
    ps -p "$pid" -o args= 2>/dev/null | grep -q 'ouc-user-watchdog[.]sh'
}

if ! alive; then
  rm -f "$PIDFILE"
  nohup setsid bash "$WATCHDOG" >>"$LOG" 2>&1 </dev/null &
fi

for _ in $(seq 1 240); do
  if (exec 3<>"/dev/tcp/127.0.0.1/$HTTP_PORT") 2>/dev/null; then
    exit 0
  fi
  sleep 0.5
done

echo "OUC HTTP bridge did not open on 127.0.0.1:$HTTP_PORT" >&2
exit 1

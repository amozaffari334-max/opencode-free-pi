#!/usr/bin/env bash
# Prove the three-rung ladder before the timed soak. Every transition is
# recorded; a failed rung is reported, not hidden.
set -u

OUT="${1:-$HOME/soak-preflight}"
PROXY="${OUC_PROXY_HTTP_PORT:-8080}"
mkdir -p "$OUT"
LOG="$OUT/preflight.log"
: >"$LOG"

log() { printf '%s %s\n' "$(date -u +%FT%TZ)" "$*" | tee -a "$LOG"; }

status() {
  local label="$1"
  {
    printf '\n--- status: %s ---\n' "$label"
    ouc status 2>&1 || true
    printf '\n--- egress through 127.0.0.1:%s ---\n' "$PROXY"
    curl -fsS --max-time 30 -x "http://127.0.0.1:$PROXY" \
      https://api64.ipify.org 2>&1 || true
    printf '\n'
  } | tee -a "$LOG"
}

hop() {
  local label="$1"; shift
  local rc
  log "hop: $label ($*)"
  timeout 240 ouc hop "$@" >>"$LOG" 2>&1
  rc=$?
  if [ "$rc" -ne 0 ]; then
    log "hop: $label failed rc=$rc; retrying with sudo -n"
    timeout 240 sudo -n ouc hop "$@" >>"$LOG" 2>&1
    rc=$?
  fi
  log "hop: $label rc=$rc"
  status "$label"
}

status "initial"
hop "warp-primary" --backend warp --wait 120
hop "psiphon" --backend psiphon --wait 120
hop "riseup" --backend riseup --wait 180
hop "warp-return" --backend warp --wait 120
status "final"

{
  printf '\n--- ladder log lines ---\n'
  grep -Ei 'backend:|escalat|fallback|riseup|psiphon' \
    "${OUC_STATE_DIR:-/var/lib/opencode-unlimited}/supervisor.log" 2>/dev/null |
    tail -120 || true
} | tee -a "$LOG"

log "preflight complete: $LOG"

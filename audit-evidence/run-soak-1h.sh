#!/usr/bin/env bash
# Run the corrected one-hour soak and archive the evidence bundle.
# The host must already be configured by configure-soak-host.sh and the Pi
# bridge must be running. This script never writes tokens or private keys.
set -u

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="${SOAK_REPO:-$(cd "$SCRIPT_DIR/.." && pwd)}"
ROOT="${SOAK_ROOT:-$HOME/soak-1h}"
DURATION="${SOAK_SECONDS:-3600}"
WORKERS="${SOAK_WORKERS:-2}"
MODEL="${SOAK_MODEL:-deepseek-v4.1-flash-free}"
STATE="${OUC_STATE_DIR:-/var/lib/opencode-unlimited}"
AGENT="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
mkdir -p "$ROOT"

export PATH="$HOME/.local/bin:$HOME/.opencode/bin:$HOME/.pi/agent/bin:$PATH"
export OUC_BACKEND_MODE=auto
export OUC_WARP_MODE=proxy
export OUC_RISEUP_MODE=proxy
export OUC_PSIPHON_REGIONS="${OUC_PSIPHON_REGIONS:-US,DE,NL,CA,GB,FR,JP,SG,CH,AT,SE}"

log() { printf '%s %s\n' "$(date -u +%FT%TZ)" "$*" | tee -a "$ROOT/run.log"; }

log "soak bundle start root=$ROOT duration=${DURATION}s workers=$WORKERS"
{
  date -u
  uname -a
  printf 'codespace=%s\n' "${CODESPACE_NAME:-unknown}"
  printf 'model=%s\n' "$MODEL"
  printf 'workers=%s\n' "$WORKERS"
  printf 'regions=%s\n' "$OUC_PSIPHON_REGIONS"
  printf 'ouc=%s\n' "$(ouc --version 2>/dev/null | head -1 || true)"
  printf 'pi=%s\n' "$(pi --version 2>/dev/null | head -1 || true)"
  printf 'node=%s\n' "$(node --version 2>/dev/null || true)"
  printf 'git=%s\n' "$(git -C "$REPO" log --oneline -1 2>/dev/null || true)"
  printf '\n--- ouc status ---\n'
  ouc status 2>&1 || true
  printf '\n--- ouc doctor ---\n'
  ouc doctor 2>&1 || true
  printf '\n--- bridge health ---\n'
  curl -fsS --max-time 5 http://127.0.0.1:8787/health 2>&1 || true
  printf '\n'
} >"$ROOT/environment.txt" 2>&1

log "starting soak.sh"
SOAK_SECONDS="$DURATION" SOAK_WORKERS="$WORKERS" SOAK_ROOT="$ROOT" \
  SOAK_MODEL="$MODEL" bash "$REPO/audit-evidence/soak.sh" \
  >>"$ROOT/run.log" 2>&1
log "soak.sh returned rc=$?"

python3 "$REPO/audit-evidence/soak-summary.py" "$ROOT/soak-events.jsonl" \
  >"$ROOT/summary.json" 2>"$ROOT/summary.err" || true

{
  ouc status 2>&1 || true
} >"$ROOT/ouc-status-final.txt" 2>&1

for pair in \
  "$STATE/supervisor.log:supervisor.log" \
  "$STATE/psiphon/psiphon.log:psiphon.log" \
  "$STATE/bridge-events.jsonl:bridge-events.jsonl" \
  "$STATE/bridge.log:ouc-bridge.log" \
  "$AGENT/opencode-free-bridge.log:bridge.log" \
  "$AGENT/opencode-free-watchdog.log:bridge-watchdog.log" \
  "$AGENT/opencode-free-startup.log:startup.log"; do
  src="${pair%%:*}"
  dst="${pair##*:}"
  if [ -r "$src" ]; then
    cp "$src" "$ROOT/$dst" 2>/dev/null || true
  elif sudo -n test -r "$src" 2>/dev/null; then
    sudo -n cp "$src" "$ROOT/$dst" 2>/dev/null || true
    sudo -n chown "$(id -u):$(id -g)" "$ROOT/$dst" 2>/dev/null || true
  fi
done

{
  printf 'events=%s\n' "$(wc -l < "$ROOT/soak-events.jsonl" 2>/dev/null || echo 0)"
  printf 'summary=%s\n' "$ROOT/summary.json"
  printf 'finished=%s\n' "$(date -u +%FT%TZ)"
} >>"$ROOT/run.log"
log "bundle complete"

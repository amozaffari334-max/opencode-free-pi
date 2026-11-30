#!/usr/bin/env bash
# Controlled failover drill. Run only after the timed soak has finished; none
# of this counts toward the soak metrics.
#
# The host stays on real WARP. A failing `warp-cli` shim is passed to `ouc`
# through OUC_WARP_BIN, and OUC_WARP_FALLBACK_THRESHOLD=1 makes the ladder
# escalate on the first failed probe. Both fallback tunnels are real:
# Psiphon via psiphon-tunnel-core, Riseup via the sing-box userspace helper.
#
# Two transitions are measured:
#   1. automatic WARP -> Psiphon after a failed WARP rotation.
#   2. automatic Psiphon-exhausted -> Riseup. The exhaustion condition is
#      simulated by marking every configured region as visited, because
#      cycling all 11 live regions would take longer than the drill budget.
#      This is reported as simulated, not as a live 11-region failure.
set -u

OUT="${DRILL_OUT:-$HOME/failover-drill}"
STATE="${OUC_STATE_DIR:-/var/lib/opencode-unlimited}/state.json"
PROXY="${OUC_PROXY_HTTP_PORT:-8080}"
REGIONS="${OUC_PSIPHON_REGIONS:-US,DE,NL,CA,GB,FR,JP,SG,CH,AT,SE}"
FAKE="${OUT}/fake-warp"
mkdir -p "$OUT"
LOG="$OUT/drill.log"
: >"$LOG"

log() { printf '%s %s\n' "$(date -u +%FT%TZ)" "$*" | tee -a "$LOG"; }

status() {
  local label="$1"
  {
    printf '\n--- status: %s ---\n' "$label"
    ouc status 2>&1 || true
    printf '\n--- egress via 127.0.0.1:%s ---\n' "$PROXY"
    curl -fsS --max-time 30 -x "http://127.0.0.1:$PROXY" \
      https://api64.ipify.org 2>&1 || true
    printf '\n'
  } | tee -a "$LOG"
}

probe() {
  local label="$1"
  local dir="$OUT/probe-$label"
  local out="$OUT/probe-$label.jsonl"
  local rc
  rm -rf "$dir"
  mkdir -p "$dir"
  log "pi probe: $label"
  ( cd "$dir" && timeout 240 pi -p --mode json --approve \
      --provider opencode-free --model deepseek-v4.1-flash-free \
      --thinking off "Reply with exactly: probe-ok. Do not create files." \
      >"$out" 2>"$OUT/probe-$label.err" )
  rc=$?
  python3 "$(dirname "${BASH_SOURCE[0]}")/soak-classify.py" \
    --output "$out" --rc "$rc" | tee -a "$LOG"
  log "pi probe rc=$rc"
}

hop() {
  local label="$1"; shift
  local rc
  log "hop: $label ($*)"
  timeout 300 ouc hop "$@" >>"$LOG" 2>&1
  rc=$?
  log "hop: $label rc=$rc"
  return "$rc"
}

# An unprivileged `ouc hop` only drops a request for the root supervisor, so
# env overrides would be ignored. Run the simulated-failure hops directly as
# root; the tunnel work is the same code path the supervisor uses.
hop_root() {
  local label="$1"; shift
  local rc
  log "hop(root): $label ($*)"
  sudo -n env OUC_WARP_BIN="$FAKE" OUC_WARP_FALLBACK_THRESHOLD=1 \
    OUC_BACKEND_MODE=auto timeout 300 ouc hop "$@" >>"$LOG" 2>&1
  rc=$?
  log "hop(root): $label rc=$rc"
  return "$rc"
}

cat >"$FAKE" <<'SH'
#!/usr/bin/env sh
# Simulated broken WARP CLI for the failover drill only. The real warp-cli
# and the real WARP tunnel are untouched.
echo "fake-warp: simulated WARP failure" >&2
exit 1
SH
chmod +x "$FAKE"

log "drill start; real WARP untouched, fake warp-cli=$FAKE"
log "regions=$REGIONS state=$STATE"
status "initial"

# ---------------------------------------------------------- 1. WARP -> Psiphon
log "drill A: auto escalation WARP -> Psiphon (simulated WARP rotation failure)"
hop_root "auto-warp-to-psiphon" --wait 180 || true
status "after-auto-psiphon"
probe "psiphon"

# Restore the real WARP route before the next transition. This also clears
# psiphon_cycle_visited by design.
hop "restore-warp" --backend warp --wait 120 || true
status "after-restore-warp"

# ------------------------------------------- 2. Psiphon exhausted -> Riseup
log "drill B: auto escalation Psiphon-exhausted -> Riseup (simulated exhaustion)"
sudo -n cp "$STATE" "$OUT/state.json.pre-drill" 2>/dev/null || cp "$STATE" "$OUT/state.json.pre-drill"
cat >"$OUT/mark-exhausted.py" <<'PY'
import json
import sys

path, regions = sys.argv[1], sys.argv[2].split(",")
with open(path) as fh:
    state = json.load(fh)
state["psiphon_cycle_visited"] = [r.strip().upper() for r in regions if r.strip()]
state["active_backend"] = "warp"
state["active_socks_host"] = "127.0.0.1"
state["active_socks_port"] = 40000
with open(path, "w") as fh:
    json.dump(state, fh, indent=2, sort_keys=True)
print("marked visited:", state["psiphon_cycle_visited"])
PY
if ! sudo -n python3 "$OUT/mark-exhausted.py" "$STATE" "$REGIONS"; then
  python3 "$OUT/mark-exhausted.py" "$STATE" "$REGIONS"
fi

hop_root "auto-exhausted-to-riseup" --wait 240 || true
status "after-auto-riseup"
probe "riseup"

# ------------------------------------------------------------------- restore
hop "restore-warp-final" --backend warp --wait 120 || true
status "final"

{
  printf '\n--- escalation lines ---\n'
  sudo -n grep -E 'escalating to (Psiphon|Riseup)|every Psiphon region|rotation done in' \
    "${OUC_STATE_DIR:-/var/lib/opencode-unlimited}/supervisor.log" 2>/dev/null |
    tail -40 || true
} | tee -a "$LOG"

log "drill complete: $LOG"

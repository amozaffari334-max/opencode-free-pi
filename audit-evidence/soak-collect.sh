#!/usr/bin/env bash
# Collect the soak evidence bundle on the disposable Codespace.
set -u
export PATH="$HOME/.local/bin:$PATH"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="${SOAK_ROOT:-$HOME/soak}"
OUT="${SOAK_BUNDLE:-$HOME/soak-bundle}"
rm -rf "$OUT"
mkdir -p "$OUT"

cp "$ROOT/soak.log" "$OUT/" 2>/dev/null || true
cp "$ROOT/soak-events.jsonl" "$OUT/" 2>/dev/null || true
cp "$ROOT/run.log" "$OUT/" 2>/dev/null || true
cp "$ROOT/summary.json" "$OUT/" 2>/dev/null || true
cp "$ROOT/summary.err" "$OUT/" 2>/dev/null || true

BRIDGE="$HOME/.pi/agent/opencode-free-bridge.log"
grep -E "free-tier wall detected|egress rotated|egress rotation failed|rate limit retry|failed: Free usage|listening on" \
  "$BRIDGE" >"$OUT/bridge-rotations.log" 2>/dev/null || true
grep -E "\[ERROR\]|\[WARN\]" "$BRIDGE" >"$OUT/bridge-errors.log" 2>/dev/null || true

ouc status >"$OUT/ouc-status.txt" 2>&1 || true
cp "$HOME/.local/state/opencode-unlimited/ouc.log" "$OUT/" 2>/dev/null || true
cp "$HOME/.local/state/opencode-unlimited/supervisor.log" "$OUT/" 2>/dev/null || true

{
  date -u
  uname -a
  echo "codespace=${CODESPACE_NAME:-unknown}"
  echo "ouc=$(ouc --version 2>/dev/null | head -1)"
  echo "pi=$(pi --version 2>/dev/null)"
  echo "node=$(node --version 2>/dev/null)"
  echo "--- git ---"
  git -C /workspaces/opencode-free-pi log --oneline -1 2>/dev/null
  echo "--- models ---"
  pi --list-models 2>/dev/null | grep opencode-free | head -10
} >"$OUT/environment.txt" 2>&1 || true

python3 "$SCRIPT_DIR/soak-summary.py" "$ROOT/soak-events.jsonl" \
  >"$OUT/summary.json" 2>"$OUT/summary.err" || true
python3 - "$OUT/summary.json" >"$OUT/summary.txt" <<'PY' || true
import json, sys
d = json.load(open(sys.argv[1]))
keys = [
    "attempts", "successes", "failures", "true_successes", "true_failures",
    "success_rate", "rate_limit_attempts", "rotations",
    "requests_surviving_rotation", "requests_failing_during_rotation",
    "total_tokens", "input_tokens", "output_tokens", "cache_read_tokens",
    "tokens_per_success", "assistant_messages", "assistant_error_messages",
    "events_with_assistant_errors", "first_ts", "last_ts",
    "first_rate_limit_ts", "tokens_before_first_rate_limit",
]
for key in keys:
    print(f"{key}: {d.get(key)}")
print("\nper-event token sources:", {k: d.get(k) for k in (
    "events_with_session_tokens", "events_with_stdout_tokens",
    "events_without_tokens", "events_with_tokens", "zero_token_events")})
PY

tar czf "$HOME/soak-evidence.tar.gz" -C "$(dirname "$OUT")" "$(basename "$OUT")"
echo "bundle=$HOME/soak-evidence.tar.gz"
du -h "$HOME/soak-evidence.tar.gz"

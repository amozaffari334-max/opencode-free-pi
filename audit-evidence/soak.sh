#!/usr/bin/env bash
# Real-world soak: Pi -> opencode-free-pi bridge -> OUC WARP/Psiphon/Riseup
# ladder. Each attempt is one `pi -p --mode json` coding task. On a 429 the
# harness waits out the bridge's 30s rotation cooldown and retries the same
# task; zero-token/error-only turns are retried too. The classifier, not Pi's
# exit code, decides whether an attempt succeeded.
set -u
export PATH="$HOME/.local/bin:$PATH"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CLASSIFIER="$SCRIPT_DIR/soak-classify.py"
ROOT="${SOAK_ROOT:-$HOME/soak}"
DURATION="${SOAK_SECONDS:-7200}"
MODEL="${SOAK_MODEL:-deepseek-v4.1-flash-free}"
PI_BIN="${SOAK_PI_BIN:-pi}"
WORKERS="${SOAK_WORKERS:-2}"
REQ_TIMEOUT="${SOAK_REQUEST_TIMEOUT:-420}"
DEADLINE=$(( $(date +%s) + DURATION ))
mkdir -p "$ROOT"
EVENTS="$ROOT/soak-events.jsonl"
: > "$EVENTS"
echo "$DEADLINE" > "$ROOT/deadline"

log() { printf '%s %s\n' "$(date -u +%FT%TZ)" "$*" | tee -a "$ROOT/soak.log"; }

TASKS=(
"Create a responsive landing page for a coffee shop in the current directory. Use index.html and css/style.css, semantic HTML, a hero, three feature cards, and a footer. Do not use external assets."
"Add an about.html page for the coffee shop. Link it from every existing page and keep the navigation consistent. Include the story, team, and opening hours."
"Add a services.html page with three service cards (beans, brewing, workshops). Link it from every page and reuse the existing CSS conventions."
"Add a contact.html page with a contact form. Include name, email, message, and a submit button. Add client-side validation in js/main.js and link the script from every page."
"Add a blog.html page with three article cards, each with a title, date, excerpt, and a Read more link. Keep the styling consistent with the other pages."
"Improve js/main.js: add a responsive mobile navigation toggle and wire the contact form validation to show inline error messages. Do not use external libraries."
"Do an accessibility pass across all pages: alt text, form labels, focus-visible styles, landmark elements, and color contrast. Update the CSS and HTML as needed."
"Add a dark mode toggle to every page. Persist the choice in localStorage and respect prefers-color-scheme on first visit. Document the behavior in the README."
"Make the CSS fully responsive with breakpoints at 480px, 768px, and 1024px. Check the navigation, cards, and form on narrow widths. Explain the changes."
"Write a README.md that documents the site structure, how to preview it locally with python3 -m http.server, and the design decisions. Then verify every page links to the others."
"Write a Python script tools/check_site.py that checks every HTML file for a title, a viewport meta tag, and at least one internal link. Run it and fix any issues it finds."
"Refactor css/style.css into variables and clearly commented sections. Keep the visual result identical. Summarize the refactor."
"Add a dependency-free Node test for the contact form validation in test/validation.test.mjs. Export the validation helpers from js/main.js in a way that works in both the browser and Node, then run the test."
"Add a simple sitemap and a consistent footer across all pages. Include the current year and a link to every page. Verify the links with the Python checker."
)

rotations() {
  ouc status 2>/dev/null | sed -n 's/.*rotations: \([0-9][0-9]*\).*/\1/p' | head -1
}
egress() {
  # WARP exits are IPv6; do not restrict this to digits and dots.
  ouc status 2>/dev/null | sed -n 's/.*egress: \([^ ]*\).*/\1/p' | head -1
}
backend_name() {
  ouc status 2>/dev/null | sed -n 's/.*backend: \([^ ]*\).*/\1/p' | head -1
}

run_task() {
  local worker=$1 idx=$2 attempt=$3
  local dir="$ROOT/work$worker"
  local task="${TASKS[$(( (idx + worker * 3) % ${#TASKS[@]} ))]}"
  local out="$ROOT/out-w${worker}-t${idx}-a${attempt}.jsonl"
  local err="$ROOT/err-w${worker}-t${idx}-a${attempt}.log"
  local start end rc rot_before rot_after ip backend usage rate timeout_flag
  local classification class_rc true_ok
  start=$(date +%s%3N)
  rot_before=$(rotations); rot_before=${rot_before:-0}
  ( cd "$dir" && timeout "$REQ_TIMEOUT" "$PI_BIN" -p --mode json --approve \
      --provider opencode-free --model "$MODEL" --thinking off "$task" \
      >"$out" 2>"$err" )
  rc=$?
  end=$(date +%s%3N)
  rot_after=$(rotations); rot_after=${rot_after:-0}
  ip=$(egress)
  backend=$(backend_name); backend=${backend:-unknown}
  usage=$(python3 - "$out" <<'PY'
import json, sys
best = {}
try:
    for line in open(sys.argv[1], errors="ignore"):
        line = line.strip()
        if not line:
            continue
        try:
            data = json.loads(line)
        except Exception:
            continue
        message = data.get("message") if isinstance(data, dict) else None
        if (isinstance(message, dict) and message.get("role") == "assistant"
                and isinstance(message.get("usage"), dict)):
            usage = message["usage"]
            if int(usage.get("totalTokens") or 0) >= int(best.get("totalTokens") or 0):
                best = usage
except FileNotFoundError:
    pass
print(json.dumps(best, separators=(",", ":")))
PY
)
  rate=0
  if grep -qiE 'free usage limit|rate.?limit|429' "$out" "$err" 2>/dev/null; then
    rate=1
  fi
  timeout_flag=0
  [ "$rc" -eq 124 ] && timeout_flag=1
  # Pi exits 0 after an error-only turn. The classifier, not the exit code,
  # decides whether this attempt actually completed.
  classification="$(python3 "$CLASSIFIER" --output "$out" --rc "$rc" 2>/dev/null)"
  class_rc=$?
  [ -n "$classification" ] || classification='{}'
  true_ok=0
  [ "$class_rc" -eq 0 ] && true_ok=1
  python3 "$SCRIPT_DIR/soak-record.py" --events "$EVENTS" --worker "$worker" --task "$idx" \
    --attempt "$attempt" --rc "$rc" --classification "$classification" \
    --wall-ms "$((end-start))" \
    --rot-before "$rot_before" --rot-after "$rot_after" --egress "$ip" \
    --backend "$backend" \
    --rate-limit "$rate" --timeout "$timeout_flag" --usage "$usage" --model "$MODEL"
  log "w=$worker t=$idx a=$attempt pi_rc=$rc true=$true_ok wall=$(( (end-start)/1000 ))s rot=${rot_before}->${rot_after} backend=$backend rate=$rate ip=$ip"
  # Keep failed output for evidence. Successful JSONL can be large; the
  # record already has the usage.
  [ "$true_ok" -eq 1 ] && rm -f "$out"
  [ "$true_ok" -eq 1 ] && return 0
  return 1
}

worker_loop() {
  local worker=$1 idx=0 attempt ok
  mkdir -p "$ROOT/work$worker"
  while [ "$(date +%s)" -lt "$DEADLINE" ]; do
    attempt=0
    while [ "$attempt" -lt 4 ] && [ "$(date +%s)" -lt "$DEADLINE" ]; do
      run_task "$worker" "$idx" "$attempt"; ok=$?
      [ "$ok" -eq 0 ] && break
      if grep -qiE 'free usage limit|rate.?limit|429' \
          "$ROOT/err-w${worker}-t${idx}-a${attempt}.log" \
          "$ROOT/out-w${worker}-t${idx}-a${attempt}.jsonl" 2>/dev/null; then
        log "w=$worker t=$idx a=$attempt rate-limited; waiting 45s for the rotation cooldown"
        sleep 45
      else
        # A zero-token/error-only turn is retryable too. The old harness
        # stopped here because Pi returned 0.
        log "w=$worker t=$idx a=$attempt failed without a completion; retrying in 10s"
        sleep 10
      fi
      attempt=$((attempt+1))
    done
    idx=$((idx+1))
  done
}

log "soak start model=$MODEL workers=$WORKERS duration=${DURATION}s root=$ROOT"
log "baseline: $(ouc status 2>/dev/null | grep -E 'rotations|egress|backend' | tr '\n' ' ')"
log "bridge_log_lines=$(wc -l < "$HOME/.pi/agent/opencode-free-bridge.log" 2>/dev/null || echo 0)"

for w in $(seq 1 "$WORKERS"); do
  worker_loop "$w" &
done
wait

log "soak stop; summarizing"
python3 "$SCRIPT_DIR/soak-summary.py" "$EVENTS" > "$ROOT/summary.json" 2>"$ROOT/summary.err"
cat "$ROOT/summary.json" | tee -a "$ROOT/soak.log"
touch "$ROOT/soak.done"

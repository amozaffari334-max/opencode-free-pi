#!/usr/bin/env bash
# Configure the disposable Codespace for the full WARP -> Psiphon -> Riseup
# soak. Run as the normal `codespace` user with passwordless sudo.
#
# This script does not run the soak; it only proves the ladder is configured
# and leaves the supervisor on `auto` with WARP primary.
set -u

STATE_DIR="${OUC_STATE_DIR:-/var/lib/opencode-unlimited}"
HTTP_PORT="${OUC_PROXY_HTTP_PORT:-8080}"
REGIONS="${OUC_PSIPHON_REGIONS:-US,DE,NL,CA,GB,FR,JP,SG,CH,AT,SE}"
SUDO=""
if [ "$(id -u)" -ne 0 ]; then
  SUDO="sudo -n"
fi

say() { printf '\n== %s ==\n' "$*"; }

say "WARP proxy"
if command -v warp-cli >/dev/null 2>&1; then
  $SUDO warp-cli --accept-tos mode proxy 2>&1 || true
  $SUDO warp-cli --accept-tos proxy port "${OUC_PROXY_SOCKS_PORT:-40000}" 2>&1 || true
  $SUDO warp-cli --accept-tos connect 2>&1 || true
  for _ in $(seq 1 20); do
    if $SUDO warp-cli --accept-tos status 2>/dev/null | head -1 | grep -qi connected; then
      break
    fi
    sleep 2
  done
  $SUDO warp-cli --accept-tos status 2>&1 || true
else
  echo "warp-cli is not installed" >&2
fi

say "persist Riseup proxy mode"
$SUDO python3 - "$STATE_DIR/config.json" <<'PY'
import json
import os
import sys

path = sys.argv[1]
cfg = {}
try:
    with open(path) as fh:
        cfg = json.load(fh) or {}
except Exception:
    cfg = {}
cfg["riseup_mode"] = "proxy"
os.makedirs(os.path.dirname(path), exist_ok=True)
with open(path, "w") as fh:
    json.dump(cfg, fh, indent=2, sort_keys=True)
print(path)
PY

say "restart OUC on the full ladder"
$SUDO ouc stop >/dev/null 2>&1 || true
sleep 2
$SUDO env \
  OUC_BACKEND_MODE=auto \
  OUC_WARP_MODE=proxy \
  OUC_RISEUP_MODE=proxy \
  OUC_PSIPHON_REGIONS="$REGIONS" \
  OUC_PSIPHON_START_WAIT=60 \
  OUC_ROTATION_TIMEOUT=90 \
  OUC_VERIFY=0 \
  OUC_DISABLE_KILL_SWITCH=1 \
  ouc start --portable 2>&1 || true

say "wait for the HTTP bridge on 127.0.0.1:$HTTP_PORT"
for _ in $(seq 1 240); do
  if (exec 3<>"/dev/tcp/127.0.0.1/$HTTP_PORT") 2>/dev/null; then
    break
  fi
  sleep 0.5
done

say "ouc status"
ouc status 2>&1 || true

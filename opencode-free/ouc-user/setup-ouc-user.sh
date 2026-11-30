#!/usr/bin/env bash
# Install and start OpenCode Unlimited without root.
#
# This is the deployment path for hosts that have no passwordless sudo, no
# /dev/net/tun, and no global IPv6 (containers, CI runners, unprivileged VMs).
# It runs OUC in portable proxy mode with Psiphon as the pinned egress backend
# and carries the bundled Riseup userspace helper for opt-in third-rung use:
#
#   * OUC's controller, supervisor and HTTP-to-SOCKS bridge run as the current
#     user under ~/.local/state/opencode-unlimited
#   * Psiphon is installed under ~/.local/bin and pinned with OUC_BACKEND_MODE
#   * the Riseup helper is built under ~/.local/share/opencode-unlimited when
#     Go is available; it needs no root and no /dev/net/tun
#   * the local HTTP proxy listens on 127.0.0.1:8080 by default
#
# Usage:
#   ./opencode-free/ouc-user/setup-ouc-user.sh
#   ./opencode-free/ouc-user/setup-ouc-user.sh --install-only
#
# Environment:
#   OUC_SOURCE                 existing OUC checkout containing ouc.py
#   OUC_INSTALL_DIR            patched OUC copy (default ~/.local/share/opencode-unlimited)
#   OUC_BIN_DIR                scripts and Psiphon (default ~/.local/bin)
#   OUC_STATE_DIR              runtime state (default ~/.local/state/opencode-unlimited)
#   OUC_PROXY_HTTP_PORT        local HTTP proxy port (default 8080)
#   OUC_PSIPHON_REGIONS        ordered regions (default US,DE,NL,CA,GB,FR,JP,SG,CH,AT,SE)
#   OUC_PSIPHON_START_WAIT     per-region tunnel budget (default 45)
#   OUC_ROTATION_TIMEOUT       whole rotation budget (default 45)
#   OUC_PSIPHON_BIN_SRC        install this Psiphon binary instead of downloading
#   OUC_RISEUP_PROXY_SKIP_BUILD
#                              1 = carry the Riseup helper source but do not
#                              compile sing-box (fast installs)
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
INSTALL_DIR="${OUC_INSTALL_DIR:-$HOME/.local/share/opencode-unlimited}"
BIN_DIR="${OUC_BIN_DIR:-$HOME/.local/bin}"
STATE_DIR="${OUC_STATE_DIR:-$HOME/.local/state/opencode-unlimited}"
HTTP_PORT="${OUC_PROXY_HTTP_PORT:-8080}"
PSIPHON_BIN="${OUC_PSIPHON_BIN:-$BIN_DIR/psiphon-tunnel-core}"
PSIPHON_URL="${OUC_PSIPHON_URL:-https://github.com/Psiphon-Labs/psiphon-tunnel-core-binaries/raw/master/linux/psiphon-tunnel-core-x86_64}"
SERVER_LIST_URL="${OUC_PSIPHON_SERVER_LIST_URL:-https://s3.amazonaws.com/psiphon/web/mjr4-p23r-puwl/server_list_compressed}"
SOURCE="${OUC_SOURCE:-}"
START=1

for arg in "$@"; do
  case "$arg" in
    --install-only | --no-start) START=0 ;;
    -h | --help)
      sed -n '2,32p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "setup-ouc-user: unknown option: $arg" >&2
      exit 2
      ;;
  esac
done

say() { printf '  %s\n' "$*"; }
ok() { printf '  [ok] %s\n' "$*"; }
warn() { printf '  [warn] %s\n' "$*" >&2; }
die() {
  printf '  [error] %s\n' "$*" >&2
  exit 1
}

need() {
  command -v "$1" >/dev/null 2>&1 || die "$1 is required"
}

need python3
need curl
need patch
PYTHON="$(command -v python3)"

"$PYTHON" - <<'PY' 2>/dev/null || die "Python 3.10 or newer is required"
import sys
sys.exit(0 if sys.version_info >= (3, 10) else 1)
PY

mkdir -p "$INSTALL_DIR" "$BIN_DIR" "$STATE_DIR"
chmod 700 "$STATE_DIR" 2>/dev/null || true

# ---------------------------------------------------------------- OUC source
if [ -n "$SOURCE" ]; then
  [ -f "$SOURCE/ouc.py" ] || die "OUC_SOURCE=$SOURCE does not contain ouc.py"
elif [ -f "$INSTALL_DIR/ouc.py" ]; then
  SOURCE="$INSTALL_DIR"
else
  for candidate in \
    "$REPO_DIR/.opencode-free/ouc-src" \
    "$HOME/opencode-unlimited" \
    "$HOME/app/opencode-unlimited" \
    "$STATE_DIR/source"; do
    if [ -f "$candidate/ouc.py" ]; then
      SOURCE="$candidate"
      break
    fi
  done
fi

if [ -z "$SOURCE" ]; then
  need git
  SOURCE="$STATE_DIR/source"
  say "Cloning OpenCode Unlimited source into $SOURCE"
  rm -rf "$SOURCE"
  if ! git clone --depth 1 \
    https://github.com/aminmozaffari23-cmyk/opencode-unlimited.git \
    "$SOURCE"; then
    die "could not clone OpenCode Unlimited; set OUC_SOURCE to an existing checkout"
  fi
fi

if [ "$(cd "$SOURCE" && pwd)" != "$(cd "$INSTALL_DIR" && pwd)" ]; then
  install -m 0755 "$SOURCE/ouc.py" "$INSTALL_DIR/ouc.py"
fi
chmod 0755 "$INSTALL_DIR/ouc.py"

# ------------------------------------------------------- Riseup userspace proxy
# Carry the bundled helper so a no-root host can use Riseup as a third rung
# without TUN or host-mode OpenVPN. Psiphon remains the pinned backend by
# default; this only makes OUC_RISEUP_MODE=proxy (or OUC_BACKEND_MODE=auto)
# usable. A missing helper or toolchain is not fatal.
HELPER_SRC="$SOURCE/helpers/riseup-proxy"
HELPER_DST="$INSTALL_DIR/helpers/riseup-proxy"
if [ -d "$HELPER_SRC" ]; then
  if [ "$(cd "$HELPER_SRC" && pwd)" != "$(cd "$HELPER_DST" 2>/dev/null && pwd || true)" ]; then
    mkdir -p "$HELPER_DST"
    cp -a "$HELPER_SRC/." "$HELPER_DST/"
  fi
  if [ -x "$HELPER_DST/bin/ouc-riseup-proxy" ] &&
    [ -x "$HELPER_DST/bin/sing-box" ]; then
    ok "Riseup userspace proxy is already built"
  elif [ "${OUC_RISEUP_PROXY_SKIP_BUILD:-0}" = "1" ]; then
    say "Riseup helper source copied; build it with $HELPER_DST/build.sh"
  elif [ -n "${OUC_RISEUP_PROXY_BIN:-}" ] && [ -x "$OUC_RISEUP_PROXY_BIN" ]; then
    ok "Riseup userspace proxy: operator helper $OUC_RISEUP_PROXY_BIN"
  else
    go_bin="${GO:-$(command -v go 2>/dev/null || true)}"
    for candidate in /usr/local/go/bin/go "$HOME/.local/go/bin/go" \
      "$HOME/go/bin/go"; do
      [ -n "$go_bin" ] && break
      [ -x "$candidate" ] && go_bin="$candidate"
    done
    if [ -n "$go_bin" ] && [ -x "$HELPER_DST/build.sh" ]; then
      say "Building the Riseup userspace proxy (sing-box, strict TLS)"
      if OUC_RISEUP_BUILD_CACHE="${OUC_RISEUP_BUILD_CACHE:-$STATE_DIR/riseup/build-cache}" \
        GO="$go_bin" bash "$HELPER_DST/build.sh" \
        --prefix "$HELPER_DST/bin" >>"$STATE_DIR/riseup-build.log" 2>&1; then
        ok "Riseup userspace proxy installed in $HELPER_DST/bin"
      else
        warn "could not build the Riseup proxy; see $STATE_DIR/riseup-build.log"
        warn "Psiphon remains available; rerun with Go, or set OUC_RISEUP_PROXY_BIN"
      fi
    else
      say "Riseup helper source copied; Go is unavailable, so it was not built"
    fi
  fi
else
  say "Riseup helper source is not in this checkout; proxy mode stays unavailable"
fi

# ------------------------------------------------------------- OUC patches
# Older OUC ignored the caller's larger `wait` budget inside Psiphon's own
# EstablishTunnelTimeoutSeconds and rewound a failed Psiphon-pinned rotation to
# a WARP backend that does not exist on this host. OUC 2.7.x applies the wait
# budget itself; the old combined patch is only needed for older checkouts.
# The Psiphon-pinned failed-fallback fix is still required on 2.7.x.
#
# Current Psiphon tunnel cores also ignore the legacy
# RemoteServerListDownloadFilename, so a pre-seeded list must be passed with
# -serverList. The server-list patch does that; the installer extracts the
# entries below.
apply_ouc_patch() {
  local file="$1" marker="$2" label="$3"
  if grep -q -- "$marker" "$INSTALL_DIR/ouc.py"; then
    ok "$label already applied"
    return
  fi
  say "Applying $label"
  if ! patch -d "$INSTALL_DIR" -p1 --forward <"$SCRIPT_DIR/$file"; then
    die "could not apply $SCRIPT_DIR/$file"
  fi
  ok "$label applied"
}

if grep -q 'def write_config(self, region: str, wait' "$INSTALL_DIR/ouc.py"; then
  ok "Psiphon wait budget already applied by OUC"
else
  apply_ouc_patch ouc-psiphon.patch \
    'EstablishTunnelTimeoutSeconds.*own deadline' 'Psiphon rotation patch'
fi
apply_ouc_patch ouc-psiphon-pinned.patch \
  'ensure_fallback() restarts the tunnel' 'Psiphon-pinned fallback patch'
apply_ouc_patch ouc-server-list.patch \
  '\-serverList' 'embedded server-list patch'
"$PYTHON" -m py_compile "$INSTALL_DIR/ouc.py" ||
  die "patched ouc.py does not compile"

# ---------------------------------------------------------------- Psiphon
if [ -x "$PSIPHON_BIN" ]; then
  ok "Psiphon is installed at $PSIPHON_BIN"
elif [ -n "${OUC_PSIPHON_BIN_SRC:-}" ] && [ -f "$OUC_PSIPHON_BIN_SRC" ]; then
  install -m 0755 "$OUC_PSIPHON_BIN_SRC" "$PSIPHON_BIN"
  ok "Psiphon installed from $OUC_PSIPHON_BIN_SRC"
elif command -v psiphon-tunnel-core >/dev/null 2>&1; then
  install -m 0755 "$(command -v psiphon-tunnel-core)" "$PSIPHON_BIN"
  ok "Psiphon installed from $(command -v psiphon-tunnel-core)"
elif [ -x "$REPO_DIR/.opencode-free/ouc-bin/psiphon-tunnel-core" ]; then
  install -m 0755 "$REPO_DIR/.opencode-free/ouc-bin/psiphon-tunnel-core" \
    "$PSIPHON_BIN"
  ok "Psiphon installed from the packaged fallback binary"
else
  case "$(uname -m)" in
    x86_64 | amd64) ;;
    *) die "Psiphon publishes no Linux build for $(uname -m); set OUC_PSIPHON_BIN_SRC" ;;
  esac
  say "Downloading Psiphon tunnel core"
  tmp="$(mktemp -d "${TMPDIR:-/tmp}/ouc-psiphon.XXXXXX")"
  trap 'rm -rf "$tmp"' EXIT
  if ! curl -fsSL --retry 3 --max-time 300 "$PSIPHON_URL" \
    -o "$tmp/psiphon-tunnel-core"; then
    die "could not download Psiphon; set OUC_PSIPHON_BIN_SRC to a local binary"
  fi
  if [ "$(head -c 4 "$tmp/psiphon-tunnel-core" | od -An -tx1 | tr -d ' \n')" != "7f454c46" ]; then
    die "downloaded Psiphon is not an ELF binary"
  fi
  install -m 0755 "$tmp/psiphon-tunnel-core" "$PSIPHON_BIN"
  rm -rf "$tmp"
  trap - EXIT
  ok "Psiphon installed at $PSIPHON_BIN"
fi

# ---------------------------------------------------------------- launchers
for file in ouc ouc-user-watchdog.sh start-opencode-unlimited.sh; do
  install -m 0755 "$SCRIPT_DIR/$file" "$BIN_DIR/$file"
done
install -m 0755 "$SCRIPT_DIR/ouc-supervise-user.py" \
  "$BIN_DIR/ouc-supervise-user.py"
ok "Installed ouc and its user-level supervisor into $BIN_DIR"

# Psiphon normally fetches its server list directly. Some restricted hosts
# cannot reach that endpoint even though the tunnel itself works, so seed the
# list when it is absent. This is best effort: a failed seed is not fatal.
seed_dir="$STATE_DIR/psiphon/data/ca.psiphon.PsiphonTunnel.tunnel-core"
seed_file="$seed_dir/remote_server_list"
if [ -s "$seed_file" ]; then
  ok "Psiphon server list is already seeded"
else
  mkdir -p "$seed_dir"
  if curl -fsSL --retry 2 --max-time 60 "$SERVER_LIST_URL" \
    -o "$seed_file.tmp" && [ -s "$seed_file.tmp" ]; then
    mv "$seed_file.tmp" "$seed_file"
    ok "Seeded the Psiphon server list"
  else
    rm -f "$seed_file.tmp"
    warn "could not pre-seed the Psiphon server list; Psiphon will fetch it"
  fi
fi

# Current Psiphon cores ignore a pre-seeded remote_server_list: the download
# filename config is deprecated and the list is imported only after a
# successful fetch. Extract the signed package's embedded server entries and
# let the server-list patch pass them to the tunnel core with -serverList.
entries_file="$STATE_DIR/psiphon/server_entries.txt"
if [ -s "$seed_file" ] &&
  { [ ! -s "$entries_file" ] || [ "$seed_file" -nt "$entries_file" ]; }; then
  if "$PYTHON" - "$seed_file" "$entries_file" <<'PY'
import json
import sys
import zlib

source, destination = sys.argv[1], sys.argv[2]
with open(source, "rb") as handle:
    payload = json.loads(zlib.decompress(handle.read()))["data"]
lines = [line for line in payload.splitlines() if line.strip()]
if not lines:
    raise SystemExit("empty server list")
with open(destination, "w") as handle:
    handle.write("\n".join(lines) + "\n")
PY
  then
    ok "Extracted $(wc -l <"$entries_file" | tr -d ' ') embedded Psiphon entries"
  else
    rm -f "$entries_file"
    warn "could not extract the embedded Psiphon list; Psiphon will fetch one"
  fi
elif [ -s "$entries_file" ]; then
  ok "Embedded Psiphon server list is ready"
else
  warn "no Psiphon server list is available; Psiphon will fetch one"
fi

cat <<EOF

  OpenCode Unlimited (unprivileged Psiphon proxy)
    controller: $BIN_DIR/ouc
    source:     $INSTALL_DIR/ouc.py
    state:      $STATE_DIR
    proxy:      http://127.0.0.1:$HTTP_PORT
    riseup:     ${HELPER_DST}/bin (optional, proxy mode)
EOF

if [ "$START" -eq 0 ]; then
  say "Installed only; start it with: $BIN_DIR/start-opencode-unlimited.sh"
  exit 0
fi

# ------------------------------------------------------------------- start
# The controller and supervisor must load the patched copy, not the stock
# checkout they were installed from. OUC_SOURCE is only an installer input.
export OUC_INSTALL_DIR="$INSTALL_DIR"
unset OUC_SOURCE
"$BIN_DIR/start-opencode-unlimited.sh"
"$BIN_DIR/ouc" status || true

# --------------------------------------------------------------- verify
proxy="http://127.0.0.1:$HTTP_PORT"
direct_ip="$(env -u HTTP_PROXY -u HTTPS_PROXY -u ALL_PROXY \
  -u http_proxy -u https_proxy -u all_proxy \
  curl -fsS --max-time 20 https://api.ipify.org 2>/dev/null || true)"
proxy_ip=""
deadline=$((SECONDS + 90))
while [ "$SECONDS" -lt "$deadline" ]; do
  proxy_ip="$(env -u HTTP_PROXY -u HTTPS_PROXY -u ALL_PROXY \
    -u http_proxy -u https_proxy -u all_proxy \
    curl -fsS --max-time 20 -x "$proxy" https://api.ipify.org 2>/dev/null || true)"
  [ -n "$proxy_ip" ] && break
  sleep 5
done

if [ -z "$proxy_ip" ]; then
  warn "the proxy did not answer an egress probe"
  warn "check $STATE_DIR/user-watchdog.log and $STATE_DIR/psiphon/psiphon.log"
  exit 1
fi

ok "proxy egress is $proxy_ip"
if [ -n "$direct_ip" ] && [ "$proxy_ip" != "$direct_ip" ]; then
  ok "direct egress is $direct_ip (rotation is active)"
else
  warn "direct egress is ${direct_ip:-unknown}; compare with the proxy before relying on rotation"
fi

cat <<EOF

  Next:
    export PATH="$BIN_DIR:\$PATH"
    export HTTP_PROXY=$proxy HTTPS_PROXY=$proxy
    export NO_PROXY=localhost,127.0.0.1,::1
    $BIN_DIR/ouc hop --wait 90

  The OpenCode Free bridge discovers this proxy automatically when it starts
  after OUC. Keep the supervisor alive with $BIN_DIR/ouc-user-watchdog.sh.
EOF

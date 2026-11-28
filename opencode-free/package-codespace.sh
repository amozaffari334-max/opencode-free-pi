#!/usr/bin/env bash
# Build a self-contained Codespace zip.
#
#   ./opencode-free/package-codespace.sh
#
# The archive contains the project source, the empty-Codespace devcontainer
# used for testing, and the OpenCode Unlimited installer plus Psiphon fallback
# binary. Secrets, logs, PID files, sessions, and the rest of the runtime state
# are deliberately excluded so a fresh copy generates its own keys and tunnel
# URL. The result is written to dist/ and can be unzipped into any Codespace:
#
#   unzip opencode-free-pi-<version>-codespace.zip
#   cd opencode-free-pi
#   bash start.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
DIST_DIR="${OPENCODE_FREE_DIST_DIR:-$REPO_DIR/dist}"
VERSION="${OPENCODE_FREE_PACKAGE_VERSION:-}"

if [ -z "$VERSION" ]; then
  if command -v node >/dev/null 2>&1; then
    VERSION="$(node -p "JSON.parse(require('node:fs').readFileSync('$REPO_DIR/package.json','utf8')).version")"
  else
    VERSION="$(sed -n 's/^[[:space:]]*"version":[[:space:]]*"\([^"]*\)".*/\1/p' "$REPO_DIR/package.json" | head -n 1)"
  fi
fi
if [ -z "$VERSION" ]; then
  echo "error: could not determine the project version" >&2
  exit 1
fi

STAGE="$(mktemp -d "${TMPDIR:-/tmp}/opencode-free-package.XXXXXX")"
PROJECT="$STAGE/project"
OUT="$DIST_DIR/opencode-free-pi-$VERSION-codespace.zip"
cleanup() {
  rm -rf "$STAGE"
}
trap cleanup EXIT

mkdir -p "$PROJECT" "$DIST_DIR"

# Copy the tracked project plus any new, non-ignored files from the working
# tree. This preserves executable bits and works before a commit is made.
(
  cd "$REPO_DIR"
  {
    git ls-files -z
    git ls-files --others --exclude-standard -z
  } | tar --null -T - -cf - | tar -xf - -C "$PROJECT"
)
chmod 755 "$PROJECT/start.sh" "$PROJECT"/opencode-free/*.sh 2>/dev/null || true

copy_asset() {
  local source="$1"
  local target="$2"
  local mode="${3:-644}"
  [ -s "$source" ] || return 0
  mkdir -p "$(dirname "$target")"
  cp -p "$source" "$target"
  chmod "$mode" "$target" 2>/dev/null || true
  return 0
}

# Vendor the OpenCode Unlimited source and fallback binary so the zip does not
# need a separate clone or binary download during first startup.
OUC_SOURCE=""
for candidate in \
  "$REPO_DIR/.opencode-free/ouc-src" \
  "$HOME/opencode-unlimited" \
  "/usr/local/lib/opencode-unlimited"; do
  if [ -f "$candidate/install.sh" ]; then
    OUC_SOURCE="$candidate"
    break
  fi
done

if [ -n "$OUC_SOURCE" ]; then
  for file in install.sh uninstall.sh ouc.py opencode-warp; do
    copy_asset "$OUC_SOURCE/$file" "$PROJECT/.opencode-free/ouc-src/$file" 755
  done
  if [ -d "$OUC_SOURCE/helpers/riseup-proxy" ]; then
    mkdir -p "$PROJECT/.opencode-free/ouc-src/helpers"
    cp -a "$OUC_SOURCE/helpers/riseup-proxy" \
      "$PROJECT/.opencode-free/ouc-src/helpers/" 2>/dev/null || true
  fi
else
  echo "warning: OpenCode Unlimited source not found; bootstrap will try to clone it" >&2
fi

for candidate in \
  "$REPO_DIR/.opencode-free/start-opencode-unlimited.sh" \
  "$HOME/start-opencode-unlimited.sh"; do
  if [ -s "$candidate" ]; then
    copy_asset "$candidate" "$PROJECT/.opencode-free/start-opencode-unlimited.sh" 755
    break
  fi
done

for candidate in \
  "$REPO_DIR/.opencode-free/ouc-bin/psiphon-tunnel-core" \
  "/usr/local/bin/psiphon-tunnel-core"; do
  if [ -s "$candidate" ]; then
    copy_asset "$candidate" "$PROJECT/.opencode-free/ouc-bin/psiphon-tunnel-core" 755
    break
  fi
done

# The zip must never contain live credentials. Keep a tiny marker so the
# installer can still tell that this is a packaged checkout.
mkdir -p "$PROJECT/.opencode-free"
cat >"$PROJECT/.opencode-free/README.txt" <<'EOF'
This directory contains OpenCode Unlimited assets bundled with the Codespace
zip. Secrets and runtime configuration are intentionally not included. The
first start generates fresh bridge and srv.us keys in $HOME and persists them
back here.
EOF

rm -f "$OUT"
(
  cd "$PROJECT"
  zip -qr "$OUT" .
)

if ! unzip -tq "$OUT" >/dev/null 2>&1; then
  echo "error: created archive failed its integrity check" >&2
  exit 1
fi

SIZE="$(du -h "$OUT" | awk '{print $1}')"
echo "Created $OUT ($SIZE)"
echo
echo "Contents include:"
echo "  - project source, tests, and .devcontainer configs"
echo "  - .opencode-free/ouc-src (including the Riseup helper source) and the"
echo "    Psiphon fallback binary"
echo "  - start.sh, which bootstraps and starts everything"
echo
echo "Not included (generated on first start):"
echo "  - API key, SSH key, srv.us URL, logs, PIDs, sessions, and configs"
echo
echo "Use it in an empty Codespace:"
echo "  mkdir -p ~/opencode-free-pi"
echo "  unzip -q $(basename "$OUT") -d ~/opencode-free-pi"
echo "  cd ~/opencode-free-pi"
echo "  bash start.sh"

#!/usr/bin/env bash
# One-command entry point for a fresh or zipped Codespace.
#
#   bash start.sh
#
# start-remote.sh runs bootstrap.sh first, so this installs missing tools,
# restores persisted state, installs the Pi provider, and starts OpenCode,
# WARP/Psiphon, the bridge, and the srv.us tunnel. It is idempotent and safe to
# run after every Codespace start.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec "$ROOT/opencode-free/start-remote.sh"

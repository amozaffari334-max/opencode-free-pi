#!/usr/bin/env bash
# Prepare a Codespace for the OpenCode Free bridge and the srv.us tunnel.
#
# Run automatically as the devcontainer's postCreateCommand. It is idempotent
# and can also be run manually:
#
#   ./opencode-free/bootstrap.sh
#   ./opencode-free/bootstrap.sh --restore-only
#
# What it does:
#   * restores the API key, SSH key, srv.us URL and small client configs from
#     the checkout's .opencode-free/ directory
#   * installs OpenCode and Pi only when they are missing
#   * installs/restores OpenCode Unlimited (WARP/Psiphon rotation) when missing
#   * adds the interactive-shell fallback hooks
#
# Codespaces preserves /workspaces across rebuilds but recreates $HOME. The
# persistence directory therefore lives in the checkout and is gitignored.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
# shellcheck source=startup-lib.sh
source "$SCRIPT_DIR/startup-lib.sh"

AGENT_DIR="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
API_KEY_FILE="${OPENCODE_FREE_API_KEY_FILE:-$AGENT_DIR/opencode-free-api-key}"
SSH_KEY="${OPENCODE_FREE_SSH_KEY:-$HOME/.ssh/id_ed25519}"
STARTUP_LOG="${OPENCODE_FREE_STARTUP_LOG:-$AGENT_DIR/opencode-free-startup.log}"
RESTORE_ONLY=0

if [ "${1:-}" = "--restore-only" ]; then
  RESTORE_ONLY=1
fi

mkdir -p "$AGENT_DIR" "$HOME/.ssh" "$HOME/.config/opencode"
chmod 700 "$HOME/.ssh" 2>/dev/null || true

log() {
  printf '%s [bootstrap] %s\n' "$(date -Is)" "$*" | tee -a "$STARTUP_LOG"
}

persist_init
restore_persisted_state
ensure_shell_hook "$HOME/.bashrc"
ensure_shell_hook "$HOME/.zshrc"

if [ "$RESTORE_ONLY" -eq 1 ]; then
  backup_persisted_state
  persist_ouc_assets
  log "Restored persisted state (restore-only mode)"
  exit 0
fi

opencode_path() {
  if command -v opencode >/dev/null 2>&1; then
    command -v opencode
  elif [ -x "$HOME/.opencode/bin/opencode" ]; then
    printf '%s\n' "$HOME/.opencode/bin/opencode"
  fi
}

ensure_opencode() {
  local binary
  binary="$(opencode_path || true)"
  if [ -n "$binary" ]; then
    log "OpenCode is installed at $binary"
    return 0
  fi

  log "Installing OpenCode"
  if curl -fsSL --max-time 300 https://opencode.ai/install |
    bash -s -- --no-modify-path >>"$STARTUP_LOG" 2>&1; then
    hash -r
  fi
  binary="$(opencode_path || true)"
  if [ -n "$binary" ]; then
    log "Installed OpenCode at $binary"
    return 0
  fi
  log "warning: OpenCode installation failed; see $STARTUP_LOG"
  return 1
}

ensure_pi() {
  if command -v pi >/dev/null 2>&1 || [ -x "$HOME/.pi/agent/bin/pi" ]; then
    log "Pi is installed"
    return 0
  fi

  log "Installing Pi"
  if curl -fsSL --max-time 300 https://pi.dev/install.sh |
    sh >>"$STARTUP_LOG" 2>&1; then
    hash -r
  fi
  if command -v pi >/dev/null 2>&1 || [ -x "$HOME/.pi/agent/bin/pi" ]; then
    log "Installed Pi"
    return 0
  fi
  log "warning: Pi installation failed; see $STARTUP_LOG"
  return 1
}

ouc_source_dir() {
  local root
  root="$(persist_root)"
  if [ -f "$root/ouc-src/install.sh" ]; then
    printf '%s\n' "$root/ouc-src"
  elif [ -f "$HOME/opencode-unlimited/install.sh" ]; then
    printf '%s\n' "$HOME/opencode-unlimited"
  fi
}

ensure_ouc_source() {
  local root source
  root="$(persist_root)"
  source="$(ouc_source_dir || true)"
  if [ -n "$source" ]; then
    persist_ouc_assets
    return 0
  fi

  # Last resort: fetch the companion project's source into the persistence
  # directory. The installed controller is preferred, so this only runs on a
  # fresh checkout without any persisted OUC assets.
  log "Fetching OpenCode Unlimited source for future rebuilds"
  if command -v git >/dev/null 2>&1 &&
    git clone --depth 1 \
      https://github.com/aminmozaffari23-cmyk/opencode-unlimited.git \
      "$root/ouc-src-repo" >>"$STARTUP_LOG" 2>&1; then
    local file
    for file in install.sh uninstall.sh ouc.py opencode-warp; do
      if [ -f "$root/ouc-src-repo/$file" ]; then
        backup_file "$root/ouc-src-repo/$file" "$root/ouc-src/$file" 755
      fi
    done
    return 0
  fi
  log "warning: could not fetch OpenCode Unlimited source"
  return 1
}

install_ouc() {
  local root source psiphon
  root="$(persist_root)"
  source="$(ouc_source_dir || true)"
  if [ -z "$source" ]; then
    log "warning: OpenCode Unlimited installer not found; rate-limit rotation unavailable"
    return 1
  fi
  if ! sudo -n true >/dev/null 2>&1; then
    log "warning: passwordless sudo is unavailable; cannot install OpenCode Unlimited"
    return 1
  fi

  psiphon="$root/ouc-bin/psiphon-tunnel-core"
  local -a env_args=(
    "OUC_TARGET_USER=$(id -un)"
    "OUC_TARGET_HOME=$HOME"
  )
  if [ -s "$psiphon" ]; then
    env_args+=("OUC_PSIPHON_BIN_SRC=$psiphon")
  fi

  log "Installing OpenCode Unlimited (WARP proxy + Psiphon fallback)"
  if sudo -n env "${env_args[@]}" \
    bash "$source/install.sh" --proxy --portable -y --with-warp \
    >>"$STARTUP_LOG" 2>&1; then
    log "OpenCode Unlimited installed"
    return 0
  fi
  log "warning: OpenCode Unlimited installation failed; see $STARTUP_LOG"
  return 1
}

ensure_ouc() {
  if command -v ouc >/dev/null 2>&1; then
    log "OpenCode Unlimited is installed"
  else
    ensure_ouc_source || true
    install_ouc || true
  fi

  if command -v ouc >/dev/null 2>&1; then
    if ensure_ouc_stack 90; then
      export_ouc_proxy
      log "WARP/Psiphon proxy is ready at $OPENCODE_FREE_EGRESS_PROXY"
    else
      log "warning: OpenCode Unlimited proxy is not ready yet"
    fi
  fi
}

ensure_opencode || true
ensure_pi || true
ensure_ouc || true
persist_ouc_assets
backup_persisted_state

log "Bootstrap complete"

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

# A fresh Codespace image normally ships curl, git, tar, and OpenSSH. Install
# anything missing before downloading Node, OpenCode, or Pi. This keeps the
# zipped project usable even when the base image is minimal.
ensure_base_tools() {
  local -a missing=()
  local command_name
  for command_name in curl tar git ssh ssh-keygen; do
    command -v "$command_name" >/dev/null 2>&1 || missing+=("$command_name")
  done
  if [ "${#missing[@]}" -eq 0 ]; then
    return 0
  fi

  log "Installing missing base tools: ${missing[*]}"
  if command -v apt-get >/dev/null 2>&1 && sudo -n true >/dev/null 2>&1; then
    sudo -n apt-get update -qq >>"$STARTUP_LOG" 2>&1 || true
    sudo -n env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq \
      ca-certificates curl git openssh-client tar >>"$STARTUP_LOG" 2>&1 || true
    hash -r
  fi

  for command_name in curl tar git ssh ssh-keygen; do
    if ! command -v "$command_name" >/dev/null 2>&1; then
      log "warning: required command '$command_name' is still missing"
      return 1
    fi
  done
  return 0
}

node_is_supported() {
  local version major minor
  version="$(node --version 2>/dev/null)" || return 1
  version="${version#v}"
  major="${version%%.*}"
  minor="${version#*.}"
  minor="${minor%%.*}"
  case "$major" in ''|*[!0-9]*) return 1 ;; esac
  case "$minor" in ''|*[!0-9]*) return 1 ;; esac
  [ "$major" -gt 22 ] || { [ "$major" -eq 22 ] && [ "$minor" -ge 19 ]; }
}

# Pi requires Node 22.19+. Use the image's Node when it is new enough;
# otherwise install an official portable build under $HOME. This avoids sudo,
# distro packages that are years behind, and any need to rebuild the container.
ensure_node() {
  local version="${OPENCODE_FREE_NODE_VERSION:-22.19.0}"
  local arch root dir staging tarball

  if node_is_supported; then
    log "Node.js $(node --version) is installed"
    return 0
  fi
  if [ -x "$HOME/.local/node/bin/node" ]; then
    export PATH="$HOME/.local/node/bin:$PATH"
    hash -r
    if node_is_supported; then
      log "Node.js $(node --version) is installed at $HOME/.local/node"
      return 0
    fi
  fi

  case "$(uname -m)" in
    x86_64 | amd64) arch="x64" ;;
    aarch64 | arm64) arch="arm64" ;;
    *)
      log "warning: cannot install portable Node.js on $(uname -m)"
      return 1
      ;;
  esac

  root="$HOME/.local/node"
  dir="$HOME/.local/node-v$version"
  tarball="$HOME/.cache/node-v$version-linux-$arch.tar.gz"

  if [ ! -x "$dir/bin/node" ]; then
    log "Installing portable Node.js $version (linux-$arch)"
    mkdir -p "$HOME/.local" "$HOME/.cache"
    if ! curl -fsSL --retry 3 --max-time 300 \
      "https://nodejs.org/dist/v$version/node-v$version-linux-$arch.tar.gz" \
      -o "$tarball" >>"$STARTUP_LOG" 2>&1; then
      log "warning: Node.js download failed"
      return 1
    fi
    staging="$(mktemp -d "$HOME/.local/node-install.XXXXXX")"
    if ! tar -xzf "$tarball" -C "$staging" --strip-components=1 >>"$STARTUP_LOG" 2>&1; then
      rm -rf "$staging"
      log "warning: Node.js archive could not be extracted"
      return 1
    fi
    rm -rf "$dir"
    mv "$staging" "$dir"
  fi

  ln -sfn "$dir" "$root"
  export PATH="$root/bin:$PATH"
  hash -r
  if ! node_is_supported; then
    log "warning: portable Node.js installation is not usable"
    return 1
  fi
  log "Installed Node.js $(node --version) at $root"
}

opencode_path() {
  # Prefer the per-user install so a stale distro or OpenCode 1 binary earlier
  # in PATH cannot shadow the OpenCode 2 client this project starts.
  if [ -x "$HOME/.opencode/bin/opencode" ]; then
    printf '%s\n' "$HOME/.opencode/bin/opencode"
  elif command -v opencode >/dev/null 2>&1; then
    command -v opencode
  fi
}

opencode_version() {
  local binary="$1" version
  version="$("$binary" --version 2>/dev/null |
    grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -n 1)" || return 1
  [ -n "$version" ] || return 1
  printf '%s\n' "$version"
}

opencode_is_v2() {
  local binary="$1" version major
  version="$(opencode_version "$binary")" || return 1
  major="${version%%.*}"
  case "$major" in
    '' | *[!0-9]*) return 1 ;;
  esac
  [ "$major" -ge 2 ]
}

ensure_opencode() {
  local binary version
  binary="$(opencode_path || true)"
  if [ -n "$binary" ] && opencode_is_v2 "$binary"; then
    log "OpenCode $(opencode_version "$binary") is installed at $binary"
    return 0
  fi

  if [ -n "$binary" ]; then
    # opencode.ai/install only serves OpenCode 1 and explicitly refuses 2.x.
    # The bridge requires the v2 service API, so replace any v1 client.
    log "Upgrading OpenCode at $binary to OpenCode 2"
  else
    log "Installing OpenCode 2"
  fi
  if curl -fsSL --max-time 600 https://opencode.ai/v2/install |
    bash -s -- --no-modify-path >>"$STARTUP_LOG" 2>&1; then
    hash -r
  fi
  export PATH="$HOME/.opencode/bin:$PATH"
  binary="$(opencode_path || true)"
  if [ -n "$binary" ] && opencode_is_v2 "$binary"; then
    log "Installed OpenCode $(opencode_version "$binary") at $binary"
    return 0
  fi
  log "warning: OpenCode 2 installation failed; see $STARTUP_LOG"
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
  elif [ -f "$HOME/app/opencode-unlimited/install.sh" ]; then
    printf '%s\n' "$HOME/app/opencode-unlimited"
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
    if [ -d "$root/ouc-src-repo/helpers/riseup-proxy" ]; then
      mkdir -p "$root/ouc-src/helpers"
      rm -rf "$root/ouc-src/helpers/riseup-proxy"
      cp -a "$root/ouc-src-repo/helpers/riseup-proxy" \
        "$root/ouc-src/helpers/" 2>/dev/null || true
    fi
    return 0
  fi
  log "warning: could not fetch OpenCode Unlimited source"
  return 1
}

install_ouc() {
  local root source psiphon
  root="$(persist_root)"

  if ! sudo -n true >/dev/null 2>&1; then
    if [ "${OPENCODE_FREE_OUC_USER:-1}" != "0" ] &&
      [ -x "$SCRIPT_DIR/ouc-user/setup-ouc-user.sh" ]; then
      log "Passwordless sudo is unavailable; installing the unprivileged Psiphon proxy"
      if "$SCRIPT_DIR/ouc-user/setup-ouc-user.sh" --install-only >>"$STARTUP_LOG" 2>&1; then
        export PATH="$HOME/.local/bin:$PATH"
        hash -r
        log "Unprivileged OpenCode Unlimited is installed"
        return 0
      fi
      log "warning: unprivileged OpenCode Unlimited installation failed; see $STARTUP_LOG"
    fi
    log "warning: passwordless sudo is unavailable; cannot install OpenCode Unlimited"
    return 1
  fi

  source="$(ouc_source_dir || true)"
  if [ -z "$source" ]; then
    log "warning: OpenCode Unlimited installer not found; rate-limit rotation unavailable"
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
  case ":$PATH:" in
    *":$HOME/.local/bin:"*) ;;
    *) export PATH="$HOME/.local/bin:$PATH" ;;
  esac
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

ensure_base_tools || true
ensure_node || true
ensure_opencode || true
ensure_pi || true
ensure_ouc || true
persist_ouc_assets
backup_persisted_state

# Refresh the hooks after the installers and OUC assets exist so a new shell
# can find portable Node and start the full stack.
ensure_shell_hook "$HOME/.bashrc"
ensure_shell_hook "$HOME/.zshrc"

log "Bootstrap complete"

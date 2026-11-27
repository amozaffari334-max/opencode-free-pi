#!/usr/bin/env bash
# Shared helpers for the Codespaces bootstrap and startup scripts.
#
# Sourced by bootstrap.sh and start-remote.sh. Keeps secrets and the small
# configuration files that make the srv.us URL and the local clients stable
# across a container rebuild. Codespaces preserves /workspaces, but recreates
# the rest of the container, including $HOME.
#
# The persistence directory is deliberately inside the checkout and is already
# covered by .gitignore (.opencode-free/). It is chmod 0700, and secret files
# are chmod 0600. Never commit it.

# Callers set REPO_DIR, AGENT_DIR, API_KEY_FILE, SSH_KEY and STARTUP_LOG before
# calling these helpers.

persist_root() {
  printf '%s\n' "${OPENCODE_FREE_PERSIST_DIR:-$REPO_DIR/.opencode-free}"
}

persist_init() {
  local root
  root="$(persist_root)"
  mkdir -p \
    "$root/secrets" \
    "$root/config/pi" \
    "$root/config/opencode" \
    "$root/ouc-src" \
    "$root/ouc-bin" \
    "$root/logs"
  chmod 700 "$root" "$root/secrets" 2>/dev/null || true
}

copy_if_missing() {
  local source="$1"
  local target="$2"
  local mode="${3:-600}"
  [ -s "$source" ] || return 0
  if [ -s "$target" ]; then
    return 0
  fi
  mkdir -p "$(dirname "$target")"
  cp -p "$source" "$target"
  chmod "$mode" "$target" 2>/dev/null || true
  return 0
}

backup_file() {
  local source="$1"
  local target="$2"
  local mode="${3:-600}"
  [ -s "$source" ] || return 0
  mkdir -p "$(dirname "$target")"
  if [ -f "$target" ] && cmp -s "$source" "$target"; then
    chmod "$mode" "$target" 2>/dev/null || true
    return 0
  fi
  cp -p "$source" "$target"
  chmod "$mode" "$target" 2>/dev/null || true
  return 0
}

restore_persisted_state() {
  local root
  root="$(persist_root)"
  persist_init

  copy_if_missing "$root/secrets/opencode-free-api-key" "$API_KEY_FILE" 600
  copy_if_missing "$root/secrets/id_ed25519" "$SSH_KEY" 600
  copy_if_missing "$root/secrets/id_ed25519.pub" "$SSH_KEY.pub" 644
  copy_if_missing "$root/secrets/srv.us-url" "$AGENT_DIR/srv.us-url" 644
  copy_if_missing "$root/start-opencode-unlimited.sh" \
    "$HOME/start-opencode-unlimited.sh" 755

  local file
  for file in auth.json settings.json models-store.json; do
    copy_if_missing "$root/config/pi/$file" "$AGENT_DIR/$file" 600
  done
  copy_if_missing "$root/config/opencode/opencode.json" \
    "$HOME/.config/opencode/opencode.json" 644

  if [ -s "$API_KEY_FILE" ]; then
    chmod 600 "$API_KEY_FILE" 2>/dev/null || true
  fi
  if [ -s "$SSH_KEY" ]; then
    chmod 600 "$SSH_KEY" 2>/dev/null || true
  fi
}

backup_persisted_state() {
  local root
  root="$(persist_root)"
  persist_init

  backup_file "$API_KEY_FILE" "$root/secrets/opencode-free-api-key" 600
  backup_file "$SSH_KEY" "$root/secrets/id_ed25519" 600
  backup_file "$SSH_KEY.pub" "$root/secrets/id_ed25519.pub" 644
  backup_file "$AGENT_DIR/srv.us-url" "$root/secrets/srv.us-url" 644
  backup_file "$HOME/start-opencode-unlimited.sh" \
    "$root/start-opencode-unlimited.sh" 755

  local file
  for file in auth.json settings.json models-store.json; do
    backup_file "$AGENT_DIR/$file" "$root/config/pi/$file" 600
  done
  backup_file "$HOME/.config/opencode/opencode.json" \
    "$root/config/opencode/opencode.json" 644
}

# Preserve the OpenCode Unlimited installer, controller and fallback engine.
# They normally live outside /workspaces and would otherwise disappear on a
# rebuild. The source checkout is used when it exists; the installed copies are
# a second-best fallback.
persist_ouc_assets() {
  local root
  root="$(persist_root)"
  persist_init

  local source_dir="${OUC_SOURCE_DIR:-$HOME/opencode-unlimited}"
  local file
  for file in install.sh uninstall.sh ouc.py opencode-warp; do
    if [ -f "$source_dir/$file" ]; then
      backup_file "$source_dir/$file" "$root/ouc-src/$file" 755
    elif [ -f "/usr/local/lib/opencode-unlimited/$file" ]; then
      backup_file "/usr/local/lib/opencode-unlimited/$file" \
        "$root/ouc-src/$file" 755
    fi
  done
  backup_file "$HOME/start-opencode-unlimited.sh" \
    "$root/start-opencode-unlimited.sh" 755

  if [ -x /usr/local/bin/psiphon-tunnel-core ]; then
    backup_file /usr/local/bin/psiphon-tunnel-core \
      "$root/ouc-bin/psiphon-tunnel-core" 755
  fi
}

proxy_listening() {
  local port="${1:-8080}"
  (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null
}

# Export the OUC HTTP proxy for the OpenCode service and any children. The
# bridge itself talks to localhost only, so NO_PROXY keeps that direct.
export_ouc_proxy() {
  local proxy="${OPENCODE_FREE_EGRESS_PROXY:-http://127.0.0.1:8080}"
  export OPENCODE_FREE_EGRESS_PROXY="$proxy"
  export HTTP_PROXY="$proxy"
  export HTTPS_PROXY="$proxy"
  export ALL_PROXY="$proxy"
  export http_proxy="$proxy"
  export https_proxy="$proxy"
  export all_proxy="$proxy"
  export NO_PROXY="${NO_PROXY:-localhost,127.0.0.1,::1}"
  export no_proxy="${NO_PROXY:-localhost,127.0.0.1,::1}"
}

ouc_supervisor_running() {
  command -v ouc >/dev/null 2>&1 &&
    ouc status 2>/dev/null | grep -q "supervisor: running"
}

# Make the WARP/Psiphon stack available and wait for its local HTTP proxy.
# Returns 0 only when the proxy accepts connections.
ensure_ouc_stack() {
  local wait_seconds="${1:-90}"
  if ! command -v ouc >/dev/null 2>&1; then
    return 1
  fi

  if ! ouc_supervisor_running; then
    if [ -x "$HOME/start-opencode-unlimited.sh" ]; then
      # The helper starts warp-svc, the supervisor, the HTTP bridge and a
      # detached WARP watchdog, then exits. Run it detached so a slow WARP
      # connection cannot hold the lifecycle hook open.
      nohup bash "$HOME/start-opencode-unlimited.sh" \
        >>"${STARTUP_LOG:-$HOME/.opencode-unlimited-start.log}" 2>&1 \
        </dev/null 9>&- &
    else
      sudo -n ouc start --portable --if-dead \
        >>"${STARTUP_LOG:-/dev/null}" 2>&1 9>&- || true
    fi
  fi

  local attempts=$((wait_seconds * 2))
  local attempt
  for attempt in $(seq 1 "$attempts"); do
    proxy_listening 8080 && return 0
    sleep 0.5
  done
  return 1
}

opencode_pid() {
  pgrep -f "opencode serve --service" 2>/dev/null | head -n 1
}

opencode_has_proxy() {
  local pid
  pid="$(opencode_pid)"
  [ -n "$pid" ] || return 1
  tr '\0' '\n' <"/proc/$pid/environ" 2>/dev/null |
    grep -q '^HTTP_PROXY='
}

# Add shell-startup fallbacks without duplicating existing hooks.
ensure_shell_hook() {
  local file="$1"
  mkdir -p "$(dirname "$file")"
  touch "$file"

  if ! grep -q "opencode-free: portable Node.js path" "$file" 2>/dev/null; then
    cat >>"$file" <<'EOF'

# opencode-free: portable Node.js path
case ":$PATH:" in
  *":$HOME/.local/node/bin:"*) ;;
  *) export PATH="$HOME/.local/node/bin:$PATH" ;;
esac
EOF
  fi

  if ! grep -q "opencode-free: tool paths" "$file" 2>/dev/null; then
    cat >>"$file" <<'EOF'

# opencode-free: tool paths
case ":$PATH:" in
  *":$HOME/.opencode/bin:"*) ;;
  *) export PATH="$HOME/.opencode/bin:$HOME/.local/bin:$HOME/.pi/agent/bin:$PATH" ;;
esac
EOF
  fi

  if [ -x "$HOME/start-opencode-unlimited.sh" ] &&
    ! grep -q "opencode-unlimited: start the local WARP" "$file" 2>/dev/null; then
    cat >>"$file" <<'EOF'

# opencode-unlimited: start the local WARP + ouc supervisor stack on shell startup.
if [[ $- == *i* ]] && [ -x "$HOME/start-opencode-unlimited.sh" ]; then
    ( "$HOME/start-opencode-unlimited.sh" >/dev/null 2>&1 & )
fi
EOF
  fi

  if ! grep -q "opencode-free: start the local bridge + srv.us tunnel" "$file" 2>/dev/null; then
    cat >>"$file" <<EOF

# opencode-free: start the local bridge + srv.us tunnel on shell startup.
if [[ \$- == *i* ]] && [ -x "$REPO_DIR/opencode-free/start-remote.sh" ]; then
    ( "$REPO_DIR/opencode-free/start-remote.sh" >>"\$HOME/.pi/agent/opencode-free-startup.log" 2>&1 & )
fi
EOF
  fi
  return 0
}

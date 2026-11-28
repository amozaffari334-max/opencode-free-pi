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
    "$root/ouc-user" \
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
  for file in ouc ouc-supervise-user.py ouc-user-watchdog.sh \
    start-opencode-unlimited.sh; do
    copy_if_missing "$root/ouc-user/$file" "$HOME/.local/bin/$file" 755
  done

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

  # The unprivileged install keeps the patched ouc.py; prefer it over a stock
  # source checkout so a rebuild restores the rotation fixes too.
  local source_dir file
  if [ -f "$HOME/.local/share/opencode-unlimited/ouc.py" ]; then
    backup_file "$HOME/.local/share/opencode-unlimited/ouc.py" \
      "$root/ouc-src/ouc.py" 755
  fi
  for file in install.sh uninstall.sh opencode-warp; do
    for source_dir in \
      "${OUC_SOURCE_DIR:-$HOME/opencode-unlimited}" \
      "$HOME/app/opencode-unlimited" \
      "/usr/local/lib/opencode-unlimited"; do
      if [ -f "$source_dir/$file" ]; then
        backup_file "$source_dir/$file" "$root/ouc-src/$file" 755
        break
      fi
    done
  done
  if [ ! -f "$root/ouc-src/ouc.py" ]; then
    for source_dir in \
      "${OUC_SOURCE_DIR:-$HOME/opencode-unlimited}" \
      "$HOME/app/opencode-unlimited" \
      "/usr/local/lib/opencode-unlimited"; do
      if [ -f "$source_dir/ouc.py" ]; then
        backup_file "$source_dir/ouc.py" "$root/ouc-src/ouc.py" 755
        break
      fi
    done
  fi

  # Preserve the Riseup helper source (and a prebuilt pair, when present) so a
  # rebuilt Codespace can keep no-root proxy mode without another clone.
  local helper_src
  for helper_src in \
    "${OUC_SOURCE_DIR:-$HOME/opencode-unlimited}/helpers/riseup-proxy" \
    "$HOME/app/opencode-unlimited/helpers/riseup-proxy" \
    "/usr/local/lib/opencode-unlimited/helpers/riseup-proxy" \
    "$HOME/.local/share/opencode-unlimited/helpers/riseup-proxy"; do
    if [ -d "$helper_src" ]; then
      mkdir -p "$root/ouc-src/helpers"
      rm -rf "$root/ouc-src/helpers/riseup-proxy"
      cp -a "$helper_src" "$root/ouc-src/helpers/" 2>/dev/null || true
      break
    fi
  done

  backup_file "$HOME/start-opencode-unlimited.sh" \
    "$root/start-opencode-unlimited.sh" 755
  for file in ouc ouc-supervise-user.py ouc-user-watchdog.sh \
    start-opencode-unlimited.sh; do
    backup_file "$HOME/.local/bin/$file" "$root/ouc-user/$file" 755
  done

  if [ -x "$HOME/.local/bin/psiphon-tunnel-core" ]; then
    backup_file "$HOME/.local/bin/psiphon-tunnel-core" \
      "$root/ouc-bin/psiphon-tunnel-core" 755
  elif [ -x /usr/local/bin/psiphon-tunnel-core ]; then
    backup_file /usr/local/bin/psiphon-tunnel-core \
      "$root/ouc-bin/psiphon-tunnel-core" 755
  fi
}

# The local OUC HTTP proxy port. Kept in one place so the bridge, the readiness
# probe, and the exported proxy environment cannot drift apart.
ouc_http_port() {
  printf '%s\n' "${OUC_PROXY_HTTP_PORT:-8080}"
}

# Upgrade an existing unprivileged OUC install in place when it predates the
# current patches or launcher. The installer is idempotent, but the running
# supervisor has already imported the old code, so stop the watchdog and
# supervisor first; ensure_ouc_stack starts them again below.
refresh_ouc_user_stack() {
  local setup="$1" log="$2" install state watchdog supervisor
  install="${OUC_INSTALL_DIR:-$HOME/.local/share/opencode-unlimited}"
  state="${OUC_STATE_DIR:-$HOME/.local/state/opencode-unlimited}"
  [ -x "$HOME/.local/bin/ouc" ] || return 0
  [ "$(command -v ouc 2>/dev/null)" = "$HOME/.local/bin/ouc" ] || return 0
  [ -f "$install/ouc.py" ] || return 0
  if grep -q -- '-serverList' "$install/ouc.py" 2>/dev/null &&
    grep -q 'OUC_INSTALL_DIR:-${OUC_SOURCE' "$HOME/.local/bin/ouc" 2>/dev/null; then
    return 0
  fi
  printf '%s [ouc] upgrading the unprivileged install\n' \
    "$(date -Is)" >>"$log"
  watchdog="$(cat "$state/user-watchdog.pid" 2>/dev/null || true)"
  [ -n "$watchdog" ] && kill "$watchdog" 2>/dev/null || true
  supervisor="$(cat "$state/supervisor.pid" 2>/dev/null || true)"
  [ -n "$supervisor" ] && kill "$supervisor" 2>/dev/null || true
  if [ -n "$supervisor" ]; then
    for _ in $(seq 1 20); do
      kill -0 "$supervisor" 2>/dev/null || break
      sleep 0.25
    done
  fi
  "$setup" --install-only >>"$log" 2>&1 || true
}

proxy_listening() {
  local port="${1:-$(ouc_http_port)}"
  (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null
}

# Export the OUC HTTP proxy for the OpenCode service and any children. The
# bridge itself talks to localhost only, so NO_PROXY keeps that direct.
export_ouc_proxy() {
  local proxy="${OPENCODE_FREE_EGRESS_PROXY:-http://127.0.0.1:$(ouc_http_port)}"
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
  local setup helper log

  case ":$PATH:" in
    *":$HOME/.local/bin:"*) ;;
    *) export PATH="$HOME/.local/bin:$PATH" ;;
  esac

  setup="${OPENCODE_FREE_OUC_SETUP:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/ouc-user/setup-ouc-user.sh}"
  log="${STARTUP_LOG:-$HOME/.opencode-unlimited-start.log}"
  if [ "${OPENCODE_FREE_OUC_USER:-1}" != "0" ] && [ -x "$setup" ]; then
    if ! command -v ouc >/dev/null 2>&1; then
      # No root and no controller: install the unprivileged Psiphon proxy. The
      # installer is idempotent and leaves the stack stopped; this function
      # starts it below.
      "$setup" --install-only >>"$log" 2>&1 || true
      hash -r
    else
      # An existing unprivileged install may predate the current patches.
      refresh_ouc_user_stack "$setup" "$log"
      hash -r
    fi
  fi

  # The launcher must load the patched install, not the stock checkout named
  # by OUC_SOURCE. The installer cannot export into this shell, so do it here.
  if [ -f "${OUC_INSTALL_DIR:-$HOME/.local/share/opencode-unlimited}/ouc.py" ]; then
    export OUC_INSTALL_DIR="${OUC_INSTALL_DIR:-$HOME/.local/share/opencode-unlimited}"
    unset OUC_SOURCE
  fi

  if ! command -v ouc >/dev/null 2>&1; then
    return 1
  fi

  if ! ouc_supervisor_running; then
    helper="$HOME/start-opencode-unlimited.sh"
    [ -x "$helper" ] || helper="$HOME/.local/bin/start-opencode-unlimited.sh"
    if [ -x "$helper" ]; then
      # The helper starts warp-svc, the supervisor, the HTTP bridge and a
      # detached WARP watchdog, then exits. Run it detached so a slow WARP
      # connection cannot hold the lifecycle hook open.
      nohup bash "$helper" \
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
    proxy_listening "$(ouc_http_port)" && return 0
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

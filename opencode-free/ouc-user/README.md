# Unprivileged OpenCode Unlimited

This directory installs and runs OpenCode Unlimited (OUC) on a host where the
normal root installer cannot be used:

* no passwordless `sudo`
* no `/dev/net/tun`
* no global IPv6
* no systemd user session

OUC still runs in portable proxy mode. The controller, supervisor, HTTP-to-SOCKS
bridge, and Psiphon tunnel all run as the current user, and OpenCode reaches
them through `http://127.0.0.1:8080`.

## Requirements

* Linux x86_64
* Python 3.10 or newer
* `curl` and `patch`
* outbound network access (Psiphon's own relays must be reachable)
* optional: Go 1.21+ (plus `git` and `patch`) to build the bundled Riseup
  userspace proxy; Psiphon works without it

## Install and start

```bash
./opencode-free/ouc-user/setup-ouc-user.sh
```

The installer:

1. finds an OUC checkout (`OUC_SOURCE`), or clones one
2. copies `ouc.py` to `~/.local/share/opencode-unlimited`
3. applies the Psiphon patches: the combined 2.6.x rotation patch when the
   checkout still needs it, the Psiphon-pinned fallback patch, and the
   server-list patch
4. installs `psiphon-tunnel-core` under `~/.local/bin` (or uses
   `OUC_PSIPHON_BIN_SRC`)
5. installs `ouc`, the user supervisor, the watchdog, and the start helper
6. copies and, when Go is available, builds the bundled Riseup userspace proxy
   under `~/.local/share/opencode-unlimited/helpers/riseup-proxy/bin`
7. seeds Psiphon's signed server list and extracts its embedded server entries
8. starts the stack and verifies that the proxy egress differs from direct
   egress

Use `--install-only` to stop before starting the stack. This is what
`opencode-free/bootstrap.sh` and `opencode-free/start-remote.sh` call when
passwordless sudo is unavailable. They also re-run it on startup when an
existing unprivileged install predates the current patches, then restart the
supervisor so the new controller is loaded.

## Wire it into the bridge

`start-remote.sh` does this automatically. For a manual run:

```bash
export OPENCODE_FREE_EGRESS_PROXY=http://127.0.0.1:8080
export OPENCODE_FREE_OUC_BIN="$HOME/.local/bin/ouc"
export OPENCODE_FREE_ROTATE_ON_429=1
./opencode-free/start-remote.sh
```

OpenCode itself must inherit the proxy. `start-remote.sh` restarts the OpenCode
service when it is already running without `HTTP_PROXY`/`HTTPS_PROXY`.

## Use Riseup as an opt-in third rung

Psiphon stays the pinned backend (`OUC_BACKEND_MODE=psiphon`) because it needs
no root and no TUN. The bundled Riseup helper is installed in proxy mode, so it
can take over when Psiphon's regions are exhausted:

```bash
export OUC_BACKEND_MODE=auto      # WARP -> Psiphon -> Riseup ladder
# or pin the third rung directly:
export OUC_BACKEND_MODE=riseup
~/.local/bin/start-opencode-unlimited.sh
```

The helper verifies the gateway certificate with strict TLS; there is no
fail-open path. `OUC_RISEUP_PROXY_SKIP_BUILD=1` keeps the source but skips the
sing-box compile, and `OUC_RISEUP_PROXY_BIN` can point at an equivalent helper.

## Verify

```bash
~/.local/bin/ouc status
curl -fsS -x http://127.0.0.1:8080 https://api.ipify.org
~/.local/bin/ouc hop --wait 90
curl -fsS -x http://127.0.0.1:8080 https://api.ipify.org
```

The two addresses should differ. The bridge calls the same `ouc hop --wait 90`
when OpenCode returns 429.

## What the patches change

`ouc-psiphon.patch` is the combined patch for OUC 2.6.x:

* `Psiphon.start()` applies the caller's `wait` budget to Psiphon's own
  `EstablishTunnelTimeoutSeconds`. Before this, `ouc hop --wait 90` still let
  the tunnel core exit at the original 10-45 second deadline, so the retry only
  waited longer for a process that was already gone.
* A failed rotation in a Psiphon-pinned deployment stays on Psiphon instead of
  rewinding `state.json` to WARP. On a host with no WARP backend, the rewind
  pointed the bridge at a dead SOCKS port and the supervisor never repaired it.

OUC 2.7.x already applies the wait budget, so the installer skips the combined
patch there. `ouc-psiphon-pinned.patch` carries only the failed-fallback fix
against the 2.7.x restore path, where a Psiphon-pinned rotation would otherwise
still fall back to a WARP route that does not exist.

`ouc-server-list.patch` makes the pre-seeded list effective. Current Psiphon
cores ignore the legacy `RemoteServerListDownloadFilename`; the list is
imported only after a successful download. The installer extracts the signed
package's embedded entries to `server_entries.txt`, and the patch passes that
file to the tunnel core with `-serverList`. This lets a cold start connect even
when Psiphon's own server-list fetch is blocked.

The user supervisor also pins `state.json` to Psiphon before its first tick, so
a fresh state file does not start by trying to repair a WARP tunnel that cannot
exist on this host.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `OUC_SOURCE` | auto-detected | OUC checkout containing `ouc.py` |
| `OUC_INSTALL_DIR` | `~/.local/share/opencode-unlimited` | patched controller |
| `OUC_BIN_DIR` | `~/.local/bin` | launchers and Psiphon |
| `OUC_STATE_DIR` | `~/.local/state/opencode-unlimited` | runtime state and logs |
| `OUC_PROXY_HTTP_PORT` | `8080` | local HTTP proxy |
| `OUC_PROXY_SOCKS_PORT` | `40000` | WARP SOCKS port (unused when pinned) |
| `OUC_PSIPHON_SOCKS_PORT` | `9060` | Psiphon SOCKS port |
| `OUC_PSIPHON_REGIONS` | `US,DE,NL,CA,GB,FR,JP,SG,CH,AT,SE` | ordered Psiphon regions |
| `OUC_PSIPHON_START_WAIT` | `45` | per-region tunnel budget |
| `OUC_ROTATION_TIMEOUT` | `45` | whole rotation budget |
| `OUC_PSIPHON_BIN_SRC` | unset | install this binary instead of downloading |

`OUC_PROXY_HTTP_PORT` is also honored by `startup-lib.sh`, so the bridge,
readiness probe, and exported proxy environment use the same port.

## Logs

* `~/.local/state/opencode-unlimited/user-watchdog.log`
* `~/.local/state/opencode-unlimited/supervisor.log`
* `~/.local/state/opencode-unlimited/psiphon/psiphon.log`
* `~/.local/state/opencode-unlimited/bridge.log`

If Psiphon cannot fetch its server list directly, the installer seeds
`psiphon/data/ca.psiphon.PsiphonTunnel.tunnel-core/remote_server_list` and
extracts the signed package's embedded entries to
`psiphon/server_entries.txt`. The default URL can be overridden with
`OUC_PSIPHON_SERVER_LIST_URL`.

## Stop

```bash
kill "$(cat ~/.local/state/opencode-unlimited/user-watchdog.pid)"
kill "$(cat ~/.local/state/opencode-unlimited/supervisor.pid)"
```

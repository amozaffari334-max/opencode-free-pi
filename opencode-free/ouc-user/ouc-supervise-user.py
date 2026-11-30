#!/usr/bin/env python3
"""Run OUC's supervisor without root in proxy/Psiphon mode.

OUC's stock `ouc supervise` refuses to run unprivileged because it normally
manages a TUN device and firewall. In proxy mode with the Psiphon backend those
operations are no-ops: the supervisor only keeps the Psiphon tunnel and the
HTTP-to-SOCKS bridge alive, and processes `ouc hop` requests. This launcher
supplies the pid file and heartbeat that `ouc hop`/`ouc status` expect, plus an
independent heartbeat thread so a long rotation never makes the supervisor look
dead.
"""
import fcntl
import os
import sys
import threading

HOME = os.path.expanduser("~")
BIN_DIR = os.environ.get("OUC_BIN_DIR") or os.path.join(HOME, ".local/bin")
DEFAULTS = {
    "OUC_STATE_DIR": os.path.join(HOME, ".local/state/opencode-unlimited"),
    "OUC_FORCE_MODE": "portable",
    "OUC_TARGET_HOME": HOME,
    "OUC_WARP_MODE": "proxy",
    "OUC_BACKEND_MODE": "psiphon",
    "OUC_RISEUP_MODE": "proxy",
    "OUC_VERIFY": "0",
    "OUC_DISABLE_KILL_SWITCH": "1",
    "OUC_PIN": "0",
    "OUC_PSIPHON_BIN": os.path.join(BIN_DIR, "psiphon-tunnel-core"),
    "OUC_PSIPHON_REGIONS": "US,DE,NL,CA,GB,FR,JP,SG,CH,AT,SE",
    "OUC_PSIPHON_START_WAIT": "45",
    "OUC_ROTATION_TIMEOUT": "45",
    "OUC_PROXY_HTTP_PORT": "8080",
    "OUC_PROXY_SOCKS_PORT": "40000",
    "OUC_PSIPHON_SOCKS_PORT": "9060",
    "OUC_PSIPHON_HTTP_PORT": "9061",
    "OUC_OC_BIN": os.path.join(HOME, ".opencode/bin/opencode"),
    "OUC_TICK_SECONDS": "2",
}
for key, value in DEFAULTS.items():
    os.environ.setdefault(key, value)

SOURCE = (
    os.environ.get("OUC_INSTALL_DIR")
    or os.environ.get("OUC_SOURCE")
    or os.path.join(HOME, ".local/share/opencode-unlimited")
)
sys.path.insert(0, SOURCE)
import ouc  # noqa: E402


def main() -> int:
    # The supervisor starts Psiphon. Strip the bridge proxy so Psiphon's
    # bootstrap and the controller's probes never recurse through the bridge.
    for key in (
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
    ):
        os.environ.pop(key, None)

    cfg = ouc.Config()
    ouc.mkdirp(cfg.state_dir)
    if cfg.backend_mode == ouc.BACKEND_PSIPHON:
        # A fresh state file defaults to WARP. On a host with no WARP backend,
        # the first tick would then repair a tunnel that cannot exist and the
        # bridge would point at a dead SOCKS port. Start pinned to Psiphon.
        state = ouc.State(cfg)
        data = state.load()
        if data.get("active_backend") != ouc.BACKEND_PSIPHON:
            state.update(
                active_backend=ouc.BACKEND_PSIPHON,
                active_socks_port=cfg.psiphon_socks_port,
                backend_before_fallback=ouc.BACKEND_PSIPHON,
            )

    lock = open(cfg.instance_lock, "a+")
    try:
        fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        print("ouc user supervisor already running", file=sys.stderr)
        return 0

    with open(cfg.pid_file, "w") as fh:
        fh.write(str(os.getpid()))

    stop = threading.Event()

    def heartbeat() -> None:
        while not stop.wait(5):
            try:
                ouc.atomic_write_json(
                    cfg.heartbeat,
                    {
                        "pid": os.getpid(),
                        "ts": ouc.now(),
                        "note": "user-supervisor",
                    },
                )
            except OSError:
                pass

    threading.Thread(
        target=heartbeat, name="ouc-heartbeat", daemon=True
    ).start()

    log = ouc.Log(cfg.supervisor_log, echo=True)
    try:
        ouc.Supervisor(cfg, log).run_forever()
    finally:
        stop.set()
        try:
            os.unlink(cfg.pid_file)
        except OSError:
            pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

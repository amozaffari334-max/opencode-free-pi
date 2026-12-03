import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const root = path.resolve(import.meta.dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");

test("package and bridge versions stay in sync", () => {
  const packageVersion = JSON.parse(read("package.json")).version;
  const lockfile = JSON.parse(read("package-lock.json"));
  const bridgeVersion = /export const BRIDGE_VERSION = "([^"]+)";/.exec(
    read("opencode-free/lib.mjs"),
  )?.[1];
  assert.equal(bridgeVersion, packageVersion);
  assert.equal(lockfile.version, packageVersion);
  assert.equal(lockfile.packages[""].version, packageVersion);
});

test("bootstrap installs OpenCode 2, not the OpenCode 1 installer", () => {
  const bootstrap = read("opencode-free/bootstrap.sh");
  assert.match(bootstrap, /https:\/\/opencode\.ai\/v2\/install/);
  assert.match(bootstrap, /opencode_is_v2/);
  assert.doesNotMatch(bootstrap, /curl[^\n]*https:\/\/opencode\.ai\/install/);
});

test("start-remote bootstraps missing tools before using them", () => {
  const startRemote = read("opencode-free/start-remote.sh");
  const bootstrapCall = startRemote.indexOf("bootstrap.sh");
  const providerInstall = startRemote.indexOf("install.sh");
  const bridgeStart = startRemote.indexOf("Starting bridge");
  assert.ok(bootstrapCall >= 0, "start-remote must call bootstrap.sh");
  assert.ok(bootstrapCall < providerInstall, "bootstrap must run before the provider install");
  assert.ok(bootstrapCall < bridgeStart, "bootstrap must run before the bridge starts");
  assert.match(startRemote, /HOME\/\.local\/node\/bin/);
  assert.match(startRemote, /HOME\/\.opencode\/bin/);
});

test("start.sh is the single entry point for a fresh or zipped checkout", () => {
  const start = read("start.sh");
  assert.match(start, /start-remote\.sh/);
  assert.match(start, /set -euo pipefail/);
});

test("Codespaces lifecycle and shell hooks use the full startup path", () => {
  const devcontainer = JSON.parse(read(".devcontainer/devcontainer.json"));
  assert.match(devcontainer.postStartCommand, /start-remote\.sh/);
  assert.match(devcontainer.postCreateCommand, /bootstrap\.sh/);

  const startupLib = read("opencode-free/startup-lib.sh");
  assert.match(startupLib, /start-remote\.sh/);
  assert.match(startupLib, /portable Node\.js path/);
});

test("start-remote waits for the live model catalog before reporting ready", () => {
  const startRemote = read("opencode-free/start-remote.sh");
  assert.match(startRemote, /bridge_model_count/);
  assert.match(startRemote, /\/v1\/models/);
  assert.match(startRemote, /Model catalog is ready/);
});

test("start-remote launches the watchdog instead of the bridge directly", () => {
  const startRemote = read("opencode-free/start-remote.sh");
  const install = read("opencode-free/install.sh");
  const packageJson = JSON.parse(read("package.json"));

  assert.match(startRemote, /bridge-watchdog\.sh/);
  assert.match(startRemote, /watchdog_running/);
  assert.match(startRemote, /OPENCODE_FREE_BRIDGE_ENTRY/);
  assert.doesNotMatch(startRemote, /nohup node "\$DEST\/bridge\.mjs"/);
  assert.ok(
    startRemote.indexOf("Starting bridge watchdog") <
      startRemote.indexOf("if ! bridge_healthy;"),
    "the watchdog must start before the bridge health check",
  );

  assert.match(install, /bridge-watchdog\.sh/);
  assert.match(install, /WATCHDOG_PID_FILE/);
  assert.match(install, /chmod 755[^\n]*bridge-watchdog\.sh/);
  assert.match(packageJson.scripts.check, /bridge-watchdog\.sh/);
});

test("Pi extension starts and stops the bridge watchdog", () => {
  const index = read("opencode-free/index.ts");
  assert.match(index, /bridge-watchdog\.sh/);
  assert.match(index, /WATCHDOG_PID_FILE/);
  assert.match(index, /isWatchdogPid/);
  assert.match(index, /runningPid\(WATCHDOG_PID_FILE, isWatchdogPid\)/);
  assert.match(index, /spawn\("bash", \[WATCHDOG_SCRIPT\]/);
  assert.match(index, /OPENCODE_FREE_BRIDGE_ENTRY: bridgePath/);
  assert.match(index, /await stopSupervisor\(\)/);
  assert.match(index, /Never race the supervisor/);
  assert.ok(
    index.indexOf("runningPid(WATCHDOG_PID_FILE, isWatchdogPid)") <
      index.indexOf('spawn("bash", [WATCHDOG_SCRIPT]'),
    "the extension must wait for a running watchdog before starting one",
  );
});

test("CI runs checks and tests on Node 22 for main", () => {
  const workflow = read(".github/workflows/test.yml");
  assert.match(workflow, /^on:/m);
  assert.match(workflow, /^  push:/m);
  assert.match(workflow, /^  pull_request:/m);
  assert.match(workflow, /branches: \[main\]/);
  assert.match(workflow, /runs-on: ubuntu-latest/);
  assert.match(workflow, /actions\/checkout@v7/);
  assert.match(workflow, /actions\/setup-node@v7/);
  assert.match(workflow, /node-version: 22/);
  assert.match(workflow, /cache: npm/);
  assert.match(workflow, /npm ci/);
  assert.match(workflow, /npm run check/);
  assert.match(workflow, /npm test/);
  assert.match(workflow, /npm run test:chaos/);

  const lockfile = JSON.parse(read("package-lock.json"));
  assert.equal(lockfile.lockfileVersion, 3);
});

test("packaged zip excludes live secrets and includes the rotation assets", () => {
  const packager = read("opencode-free/package-codespace.sh");
  assert.match(packager, /ouc-src/);
  assert.match(packager, /psiphon-tunnel-core/);
  assert.match(packager, /start\.sh/);
  assert.match(packager, /helpers\/riseup-proxy/);
  assert.doesNotMatch(packager, /cp[^\n]*secrets\//);
  assert.match(packager, /secrets and runtime configuration are intentionally not included/i);
});

test("unprivileged OUC setup works without root and keeps Psiphon pinned", () => {
  const setup = read("opencode-free/ouc-user/setup-ouc-user.sh");
  const launcher = read("opencode-free/ouc-user/ouc");
  const supervisor = read("opencode-free/ouc-user/ouc-supervise-user.py");
  const watchdog = read("opencode-free/ouc-user/ouc-user-watchdog.sh");
  const start = read("opencode-free/ouc-user/start-opencode-unlimited.sh");
  const patch = read("opencode-free/ouc-user/ouc-psiphon.patch");
  const pinnedPatch = read("opencode-free/ouc-user/ouc-psiphon-pinned.patch");
  const serverListPatch = read("opencode-free/ouc-user/ouc-server-list.patch");
  const startupLib = read("opencode-free/startup-lib.sh");
  const bootstrap = read("opencode-free/bootstrap.sh");

  assert.doesNotMatch(setup, /^\s*sudo\b/m);
  assert.match(setup, /--install-only/);
  assert.match(setup, /OUC_PSIPHON_BIN_SRC/);
  assert.match(setup, /remote_server_list/);
  assert.match(setup, /ouc-psiphon\.patch/);
  assert.match(setup, /ouc-psiphon-pinned\.patch/);
  assert.match(setup, /write_config\(self, region: str, wait/);
  assert.match(setup, /ouc-server-list\.patch/);
  assert.match(pinnedPatch, /cfg\.backend_mode == BACKEND_PSIPHON/);
  assert.match(pinnedPatch, /ensure_fallback\(\) restarts the tunnel/);
  assert.match(setup, /server_entries\.txt/);
  assert.match(setup, /zlib\.decompress/);
  assert.match(setup, /helpers\/riseup-proxy/);
  assert.match(setup, /OUC_RISEUP_PROXY_SKIP_BUILD/);
  assert.match(setup, /build\.sh/);
  assert.match(launcher, /OUC_BACKEND_MODE:-psiphon/);
  assert.match(launcher, /OUC_PSIPHON_REGIONS:-US,DE,NL,CA,GB,FR,JP,SG,CH,AT,SE/);
  assert.match(launcher, /OUC_RISEUP_MODE="\$\{OUC_RISEUP_MODE:-proxy\}"/);
  assert.match(launcher, /unset HTTP_PROXY HTTPS_PROXY ALL_PROXY/);
  assert.match(launcher, /SOURCE="\$\{OUC_INSTALL_DIR:-\$\{OUC_SOURCE/);
  assert.match(setup, /export OUC_INSTALL_DIR="\$INSTALL_DIR"/);
  assert.match(setup, /unset OUC_SOURCE/);
  assert.match(supervisor, /BACKEND_PSIPHON/);
  assert.match(supervisor, /active_socks_port=cfg\.psiphon_socks_port/);
  assert.match(supervisor, /"OUC_RISEUP_MODE": "proxy"/);
  assert.match(supervisor, /"OUC_PSIPHON_REGIONS": "US,DE,NL,CA,GB,FR,JP,SG,CH,AT,SE"/);
  assert.match(watchdog, /ouc-supervise-user\.py/);
  assert.match(start, /OUC_PROXY_HTTP_PORT/);
  assert.match(patch, /EstablishTunnelTimeoutSeconds/);
  assert.match(patch, /BACKEND_PSIPHON if cfg\.backend_mode/);
  assert.match(serverListPatch, /-serverList/);
  assert.match(serverListPatch, /server_entries\.txt/);
  assert.match(startupLib, /ouc-user\/setup-ouc-user\.sh/);
  assert.match(startupLib, /ouc_http_port/);
  assert.match(startupLib, /refresh_ouc_user_stack/);
  assert.match(startupLib, /helpers\/riseup-proxy/);
  assert.match(startupLib, /-serverList/);
  assert.match(startupLib, /proxy_listening "\$\(ouc_http_port\)"/);
  assert.match(startupLib, /unset OUC_SOURCE/);
  assert.match(bootstrap, /\$SCRIPT_DIR\/ouc-user\/setup-ouc-user\.sh/);
  assert.match(bootstrap, /helpers\/riseup-proxy/);
  assert.match(bootstrap, /OPENCODE_FREE_OUC_USER/);
});

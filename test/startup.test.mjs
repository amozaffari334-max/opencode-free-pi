import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const root = path.resolve(import.meta.dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");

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

test("packaged zip excludes live secrets and includes the rotation assets", () => {
  const packager = read("opencode-free/package-codespace.sh");
  assert.match(packager, /ouc-src/);
  assert.match(packager, /psiphon-tunnel-core/);
  assert.match(packager, /start\.sh/);
  assert.doesNotMatch(packager, /cp[^\n]*secrets\//);
  assert.match(packager, /secrets and runtime configuration are intentionally not included/i);
});

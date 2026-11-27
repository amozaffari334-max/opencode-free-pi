import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const repoDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const watchdogFile = path.join(repoDir, "opencode-free", "bridge-watchdog.sh");

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(check, { timeout = 8000, interval = 25, label = "condition" } = {}) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    await delay(interval);
  }
  const suffix = last ? ` (last error: ${last.message})` : "";
  throw new Error(`timed out waiting for ${label}${suffix}`);
}

function readIfExists(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

function bridgePid(agentDir) {
  const value = readIfExists(path.join(agentDir, "opencode-free-bridge.pid")).trim();
  return value ? Number(value) : 0;
}

function startLines(eventsFile) {
  return readIfExists(eventsFile)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("start "));
}

async function waitForHealth(port, timeout = 8000) {
  return waitFor(
    async () => {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/health`, {
          signal: AbortSignal.timeout(500),
        });
        if (!response.ok) return false;
        const body = await response.json();
        return body.bridge === "opencode-free" ? body : false;
      } catch {
        return false;
      }
    },
    { timeout, label: `bridge health on port ${port}` },
  );
}

function startDir(t, label) {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), `opencode-free-${label}-`));
  const agentDir = path.join(temporary, "agent");
  const eventsFile = path.join(temporary, "events.log");
  fs.mkdirSync(agentDir, { recursive: true });
  const children = [];
  const servers = [];

  t.after(async () => {
    for (const child of children) {
      if (child.exitCode !== null || child.signalCode !== null) continue;
      child.kill("SIGTERM");
      await Promise.race([
        new Promise((resolve) => child.once("exit", resolve)),
        delay(5000),
      ]);
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await delay(100);
      }
    }
    for (const line of startLines(eventsFile)) {
      const pid = Number(line.split(/\s+/)[1]);
      if (pid > 0) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
    }
    for (const server of servers) {
      if (server.listening) {
        await new Promise((resolve) => server.close(resolve));
      }
    }
    fs.rmSync(temporary, { recursive: true, force: true });
  });

  return { temporary, agentDir, eventsFile, children, servers };
}

function writeFakeBridge(file) {
  fs.writeFileSync(
    file,
    `import fs from "node:fs";
import http from "node:http";
import path from "node:path";

const port = Number(process.env.OPENCODE_FREE_PORT);
const agentDir = process.env.PI_CODING_AGENT_DIR;
const events = process.env.FAKE_EVENTS;
const pidFile = path.join(agentDir, "opencode-free-bridge.pid");
fs.appendFileSync(events, \`start \${process.pid}\\n\`);
fs.writeFileSync(pidFile, String(process.pid));

const server = http.createServer((request, response) => {
  if (request.url === "/health") {
    const body = JSON.stringify({ bridge: "opencode-free", authRequired: false });
    response.writeHead(200, { "content-type": "application/json" });
    response.end(body);
    return;
  }
  response.writeHead(404);
  response.end();
});
server.listen(port, "127.0.0.1");

const shutdown = () => {
  try {
    fs.rmSync(pidFile, { force: true });
  } catch {}
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 250).unref();
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
`,
  );
}

function spawnWatchdog(environment, { entry, port, backoff = "0.05", maxBackoff = "0.2" }) {
  const child = spawn("bash", [watchdogFile], {
    env: {
      ...process.env,
      HOME: environment.temporary,
      PI_CODING_AGENT_DIR: environment.agentDir,
      OPENCODE_FREE_API_KEY: "test-key",
      OPENCODE_FREE_PORT: String(port),
      OPENCODE_FREE_HOST: "127.0.0.1",
      OPENCODE_FREE_BRIDGE_ENTRY: entry,
      OPENCODE_FREE_BRIDGE_MATCH: path.basename(entry),
      OPENCODE_FREE_WATCHDOG_BACKOFF: backoff,
      OPENCODE_FREE_WATCHDOG_MAX_BACKOFF: maxBackoff,
      OPENCODE_FREE_WATCHDOG_STABLE_SECONDS: "30",
      FAKE_EVENTS: environment.eventsFile,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
  });
  environment.children.push(child);
  return { child, stderr: () => stderr };
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return server.address().port;
}

test("watchdog restarts a SIGKILLed bridge within seconds", { timeout: 20_000 }, async (t) => {
  const environment = startDir(t, "watchdog-kill");
  const entry = path.join(environment.temporary, "fake-bridge.mjs");
  writeFakeBridge(entry);

  const portServer = http.createServer();
  const port = await listen(portServer);
  await new Promise((resolve) => portServer.close(resolve));

  const watchdog = spawnWatchdog(environment, { entry, port });
  await waitForHealth(port);
  const firstPid = await waitFor(() => bridgePid(environment.agentDir), {
    label: "the first bridge PID file",
  });
  assert.ok(firstPid > 0);
  assert.notEqual(firstPid, watchdog.child.pid);

  const killedAt = Date.now();
  process.kill(firstPid, "SIGKILL");

  const secondPid = await waitFor(
    async () => {
      const pid = bridgePid(environment.agentDir);
      if (!pid || pid === firstPid) return false;
      try {
        process.kill(pid, 0);
        await waitForHealth(port);
        return pid;
      } catch {
        return false;
      }
    },
    { timeout: 8000, label: "a replacement bridge process" },
  );

  assert.notEqual(secondPid, firstPid);
  assert.ok(Date.now() - killedAt < 5000, "restart must happen within seconds");
  assert.ok(startLines(environment.eventsFile).length >= 2);
  assert.equal(watchdog.child.exitCode, null, "the watchdog itself must stay alive");

  await waitFor(
    () => /bridge exited status=137/.test(readIfExists(path.join(environment.agentDir, "opencode-free-watchdog.log"))),
    { label: "the SIGKILL exit to be logged" },
  );

  watchdog.child.kill("SIGTERM");
  await new Promise((resolve) => watchdog.child.once("exit", resolve));
  assert.equal(watchdog.child.exitCode, 0);
});

test("watchdog adopts a running bridge instead of starting a duplicate", { timeout: 20_000 }, async (t) => {
  const environment = startDir(t, "watchdog-adopt");
  const entry = path.join(environment.temporary, "fake-bridge.mjs");
  writeFakeBridge(entry);

  const portServer = http.createServer();
  const port = await listen(portServer);
  await new Promise((resolve) => portServer.close(resolve));

  const fake = spawn(process.execPath, [entry], {
    env: {
      ...process.env,
      HOME: environment.temporary,
      PI_CODING_AGENT_DIR: environment.agentDir,
      OPENCODE_FREE_PORT: String(port),
      FAKE_EVENTS: environment.eventsFile,
    },
    stdio: ["ignore", "ignore", "inherit"],
  });
  environment.children.push(fake);
  await waitForHealth(port);
  const adoptedPid = await waitFor(() => bridgePid(environment.agentDir), {
    label: "the manually started bridge PID",
  });

  const watchdog = spawnWatchdog(environment, { entry, port });
  const logFile = path.join(environment.agentDir, "opencode-free-watchdog.log");
  await waitFor(
    () => readIfExists(logFile).includes(`adopting existing bridge pid ${adoptedPid}`),
    { label: "the watchdog to adopt the existing bridge" },
  );
  await delay(1200);
  assert.equal(startLines(environment.eventsFile).length, 1, "the bridge must not be duplicated");
  assert.equal(bridgePid(environment.agentDir), adoptedPid);

  process.kill(adoptedPid, "SIGKILL");
  const replacementPid = await waitFor(
    async () => {
      const pid = bridgePid(environment.agentDir);
      if (!pid || pid === adoptedPid) return false;
      try {
        process.kill(pid, 0);
        await waitForHealth(port);
        return pid;
      } catch {
        return false;
      }
    },
    { timeout: 8000, label: "a replacement after the adopted bridge dies" },
  );
  assert.notEqual(replacementPid, adoptedPid);
  assert.ok(startLines(environment.eventsFile).length >= 2);

  watchdog.child.kill("SIGTERM");
  await new Promise((resolve) => watchdog.child.once("exit", resolve));
  assert.equal(watchdog.child.exitCode, 0);
});

test("watchdog handles a port conflict without spawning a duplicate", { timeout: 20_000 }, async (t) => {
  const environment = startDir(t, "watchdog-port");
  const entry = path.join(environment.temporary, "fake-bridge.mjs");
  writeFakeBridge(entry);

  const blocker = http.createServer((request, response) => {
    response.writeHead(503);
    response.end("occupied");
  });
  const port = await listen(blocker);
  environment.servers.push(blocker);

  const watchdog = spawnWatchdog(environment, { entry, port });
  const logFile = path.join(environment.agentDir, "opencode-free-watchdog.log");
  await waitFor(
    () => readIfExists(logFile).includes(`port ${port} is already in use`),
    { label: "the watchdog to report the port conflict" },
  );
  assert.equal(startLines(environment.eventsFile).length, 0, "no bridge may start on a busy port");

  await new Promise((resolve) => blocker.close(resolve));
  await waitForHealth(port);
  await waitFor(() => bridgePid(environment.agentDir), {
    label: "the bridge PID after the port frees",
  });
  assert.equal(startLines(environment.eventsFile).length, 1);
  assert.match(readIfExists(logFile), /starting bridge attempt 1/);

  watchdog.child.kill("SIGTERM");
  await new Promise((resolve) => watchdog.child.once("exit", resolve));
  assert.equal(watchdog.child.exitCode, 0);
});

test("watchdog backs off exponentially across a startup crash loop", { timeout: 20_000 }, async (t) => {
  const environment = startDir(t, "watchdog-crash");
  const entry = path.join(environment.temporary, "crashing-bridge.mjs");
  fs.writeFileSync(
    entry,
    `import fs from "node:fs";
fs.appendFileSync(process.env.FAKE_EVENTS, \`crash \${process.pid}\\n\`);
process.exit(1);
`,
  );

  const portServer = http.createServer();
  const port = await listen(portServer);
  await new Promise((resolve) => portServer.close(resolve));

  const watchdog = spawnWatchdog(environment, {
    entry,
    port,
    backoff: "0.05",
    maxBackoff: "0.2",
  });
  const logFile = path.join(environment.agentDir, "opencode-free-watchdog.log");

  await waitFor(
    () =>
      (readIfExists(logFile).match(/restarting in [\d.]+s/g) || []).length >= 3 &&
      (readIfExists(logFile).match(/starting bridge attempt/g) || []).length >= 4,
    { timeout: 8000, label: "three crash-restart cycles" },
  );

  const log = readIfExists(logFile);
  assert.ok((log.match(/starting bridge attempt/g) || []).length >= 4);
  const delays = [...log.matchAll(/restarting in ([\d.]+)s/g)].map((match) =>
    Number(match[1]),
  );
  assert.ok(delays.length >= 3);
  assert.equal(delays[0], 0.05, "the first restart waits the initial delay");
  for (let index = 1; index < delays.length; index += 1) {
    assert.ok(
      delays[index] >= delays[index - 1],
      `backoff must not shrink: ${delays.join(", ")}`,
    );
  }
  assert.ok(delays[delays.length - 1] > delays[0], "backoff must grow");
  assert.equal(
    delays[delays.length - 1],
    0.2,
    "backoff must stop at the configured maximum",
  );
  assert.equal(watchdog.child.exitCode, null);
  await waitFor(
    () => (readIfExists(environment.eventsFile).match(/^crash /gm) || []).length >= 4,
    { label: "four crashed bridge starts" },
  );

  watchdog.child.kill("SIGTERM");
  await new Promise((resolve) => watchdog.child.once("exit", resolve));
  assert.equal(watchdog.child.exitCode, 0);
});

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import {
  bridgePid,
  createHarness,
  createSseReader,
  delay,
  httpRequest,
  openSse,
  pidAlive,
  readIfExists,
  startBridge,
  tunnelFile,
  waitFor,
  watchdogPid,
  writeServiceFile,
} from "./helpers.mjs";

function ppidOf(pid) {
  try {
    const status = fs.readFileSync(`/proc/${pid}/status`, "utf8");
    const match = /^PPid:\s+(\d+)$/m.exec(status);
    return match ? Number(match[1]) : 0;
  } catch {
    return 0;
  }
}

test(
  "SIGKILL mid-stream: watchdog restores service in <5s and the next startup sweeps the ledger",
  { timeout: 45_000 },
  async (t) => {
    const chunks = [];
    for (let index = 0; index < 120; index += 1) {
      chunks.push(`S${index} `);
    }
    const harness = await createHarness(t, {
      useWatchdog: true,
      promptHandler: async ({ mock, sessionId }) => {
        await mock.broadcastDeltas(sessionId, ['{"type":"final","text":"']);
        for (const chunk of chunks) {
          await mock.broadcastDeltas(sessionId, [chunk]);
          await delay(40);
        }
        await mock.broadcastDeltas(sessionId, ['"}']);
        await mock.complete(
          sessionId,
          '{"type":"final","text":"' + chunks.join("") + '"}',
        );
      },
    });
    const { bridge, mock } = harness;
    const watchdog = bridge.watchdog;
    assert.ok(watchdog > 0, "the watchdog must be running");
    const firstPid = bridge.pid;
    assert.ok(firstPid > 0);
    assert.equal(ppidOf(firstPid), watchdog);

    const { request, response } = await openSse(bridge.port, bridge.key, {
      model: "mock-free",
      messages: [{ role: "user", content: "stream until killed" }],
      stream: true,
    });
    response.on("error", () => {});
    request.on("error", () => {});
    const reader = createSseReader(response);
    let firstContentAt = 0;
    for (;;) {
      const item = await reader.next();
      if (item.done) break;
      if (typeof item.frame.choices?.[0]?.delta?.content === "string") {
        firstContentAt = Date.now();
        break;
      }
    }
    assert.ok(firstContentAt > 0, "content must be streaming before the kill");

    const sessionId = mock.sessionCreates[0]?.id;
    assert.match(String(sessionId), /^ses_/);
    await waitFor(() => bridge.ledger().includes(sessionId), {
      timeout: 3000,
      label: "the active session to enter the ledger",
    });
    assert.deepEqual(bridge.ledger(), [sessionId]);

    const killedAt = Date.now();
    process.kill(firstPid, "SIGKILL");
    response.destroy();
    request.destroy();

    const replacementPid = await waitFor(
      async () => {
        const pid = bridge.pid;
        if (!pid || pid === firstPid || !pidAlive(pid)) return false;
        await bridge.waitHealth({ timeout: 5000 });
        return pid;
      },
      { timeout: 5000, interval: 25, label: "watchdog to replace the SIGKILLed bridge" },
    );
    const recoveryMs = Date.now() - killedAt;
    assert.ok(recoveryMs < 5000, `recovery took ${recoveryMs}ms`);
    assert.notEqual(replacementPid, firstPid);
    assert.equal(bridge.watchdog, watchdog, "the watchdog itself must survive");
    assert.equal(ppidOf(replacementPid), watchdog);

    await waitFor(
      () => bridge.ledger().length === 0 && mock.sessionDeletes.includes(sessionId),
      {
        timeout: 5000,
        interval: 50,
        label: "the new bridge startup sweep to remove the dead session",
      },
    );
    const health = await bridge.health();
    assert.equal(health.sessions, 0);
    assert.match(
      bridge.watchdogLog(),
      /bridge exited status=137 after \d+s; restarting in 0\.1s/,
    );

    mock.promptHandler = null;
    const recovered = await httpRequest(bridge.port, {
      key: bridge.key,
      body: {
        model: "mock-free",
        messages: [{ role: "user", content: "after recovery" }],
      },
    });
    assert.equal(recovered.status, 200, JSON.stringify(recovered.body));
    assert.equal(recovered.body.choices[0].message.content, "MOCK_OK");
    assert.equal(bridge.child.exitCode, null);
    t.diagnostic(
      `sigkill: first_pid=${firstPid} replacement_pid=${replacementPid} recovery_ms=${recoveryMs} ledger_before=1 ledger_after=0 swept=${sessionId}`,
    );
  },
);

test(
  "an unresponsive upstream times out cleanly and recovers without a restart",
  { timeout: 30_000 },
  async (t) => {
    const harness = await createHarness(t, {
      useWatchdog: true,
      extraEnv: {
        OPENCODE_FREE_TIMEOUT_MS: "1200",
        OPENCODE_FREE_RETRY_EMPTY: "0",
      },
    });
    const { bridge, mock } = harness;
    mock.mode = "hang";

    const startedAt = Date.now();
    const timedOut = await httpRequest(bridge.port, {
      key: bridge.key,
      body: {
        model: "mock-free",
        messages: [{ role: "user", content: "hang" }],
      },
      timeout: 8000,
    });
    const elapsed = Date.now() - startedAt;
    assert.equal(timedOut.status, 502, JSON.stringify(timedOut.body));
    assert.match(timedOut.body.error.message, /timed out/i);
    assert.ok(elapsed >= 1000 && elapsed < 5000, `timeout took ${elapsed}ms`);
    assert.equal(bridge.watchdog > 0, true);

    mock.mode = "normal";
    const recovered = await httpRequest(bridge.port, {
      key: bridge.key,
      body: {
        model: "mock-free",
        messages: [{ role: "user", content: "recover" }],
      },
    });
    assert.equal(recovered.status, 200, JSON.stringify(recovered.body));
    assert.equal(recovered.body.choices[0].message.content, "MOCK_OK");

    // A hard network drop (socket destruction) is a different failure shape
    // from a black-holed request and must also produce a clean 502.
    mock.mode = "drop";
    const dropped = await httpRequest(bridge.port, {
      key: bridge.key,
      body: {
        model: "mock-free",
        messages: [{ role: "user", content: "drop" }],
      },
    });
    assert.equal(dropped.status, 502, JSON.stringify(dropped.body));
    assert.equal(dropped.body.error.code, "catalog_unavailable");
    mock.mode = "normal";
    const health = await bridge.health();
    assert.equal(health.ok, true);
    assert.equal(health.sessions, 0);
    const ledger = bridge.ledger();
    assert.deepEqual(ledger, []);
    t.diagnostic(
      `upstream-drop: timeout_ms=${elapsed} timeout_status=502 drop_status=502 recovered=200 ledger=0`,
    );
  },
);

test(
  "the srv.us supervisor reconnects after its ssh child is killed and keeps the URL stable",
  { timeout: 25_000 },
  async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-free-tunnel-"));
    const agentDir = path.join(root, "agent");
    const binDir = path.join(root, "bin");
    const sshKey = path.join(root, "id_ed25519");
    const pidLog = path.join(root, "ssh-pids.log");
    const tunnelLog = path.join(root, "tunnel.log");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(sshKey, "dummy-key\n", { mode: 0o600 });
    fs.writeFileSync(
      path.join(binDir, "ssh"),
      `#!/usr/bin/env bash
printf '%s\\n' "$$" >> ${JSON.stringify(pidLog)}
printf '%s\\n' "https://stable.srv.us"
trap 'exit 0' TERM INT
while true; do sleep 1; done
`,
      { mode: 0o755 },
    );

    const child = spawn("bash", [tunnelFile], {
      env: {
        ...process.env,
        HOME: root,
        PATH: `${binDir}:${process.env.PATH}`,
        PI_CODING_AGENT_DIR: agentDir,
        OPENCODE_FREE_SSH_KEY: sshKey,
        OPENCODE_FREE_SRVUS_LOG: tunnelLog,
        OPENCODE_FREE_PORT: "6553",
        OPENCODE_FREE_SRVUS_RECONNECT_SECONDS: "0.2",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    let stdout = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
        await Promise.race([
          new Promise((resolve) => child.once("exit", resolve)),
          delay(7000),
        ]);
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
      }
      fs.rmSync(root, { recursive: true, force: true });
    });

    const urlFile = path.join(agentDir, "srv.us-url");
    await waitFor(() => readIfExists(urlFile).trim() === "https://stable.srv.us", {
      timeout: 5000,
      label: "the tunnel URL file",
    });
    const firstPid = await waitFor(
      () => {
        const pids = readIfExists(pidLog).trim().split("\n").filter(Boolean);
        return pids.length === 1 ? Number(pids[0]) : 0;
      },
      { timeout: 5000, label: "the first ssh child" },
    );
    assert.ok(firstPid > 0);
    assert.ok(pidAlive(firstPid));

    const killedAt = Date.now();
    process.kill(firstPid, "SIGKILL");
    const secondPid = await waitFor(
      () => {
        const pids = readIfExists(pidLog).trim().split("\n").filter(Boolean);
        return pids.length >= 2 ? Number(pids[pids.length - 1]) : 0;
      },
      { timeout: 8000, interval: 50, label: "the reconnected ssh child" },
    );
    const reconnectMs = Date.now() - killedAt;
    assert.notEqual(secondPid, firstPid);
    assert.ok(pidAlive(secondPid));
    assert.ok(pidAlive(child.pid), "the supervisor must survive");
    assert.equal(readIfExists(urlFile).trim(), "https://stable.srv.us");
    assert.match(
      stdout,
      /ssh exited with status 137; reconnecting in 0\.2s/,
    );
    assert.ok(reconnectMs < 5000, `reconnect took ${reconnectMs}ms`);
    t.diagnostic(
      `tunnel: first_pid=${firstPid} second_pid=${secondPid} reconnect_ms=${reconnectMs} url=https://stable.srv.us`,
    );
  },
);

test(
  "a 429 flood retries once, honors the rotation cooldown, and does not spin",
  { timeout: 45_000 },
  async (t) => {
    const helperDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "opencode-free-rotation-"),
    );
    const rotationLog = path.join(helperDir, "rotation.log");
    const fakeOuc = path.join(helperDir, "ouc");
    fs.writeFileSync(
      fakeOuc,
      `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(rotationLog)}
sleep 0.15
exit 0
`,
      { mode: 0o755 },
    );
    t.after(() => fs.rmSync(helperDir, { recursive: true, force: true }));

    const harness = await createHarness(t, {
      extraEnv: {
        OPENCODE_FREE_ROTATE_ON_429: "1",
        OPENCODE_FREE_OUC_BIN: fakeOuc,
        OPENCODE_FREE_TIMEOUT_MS: "5000",
      },
    });
    const { bridge, mock } = harness;
    mock.mode = "rateLimit";

    const startedAt = Date.now();
    const first = await httpRequest(bridge.port, {
      key: bridge.key,
      body: {
        model: "mock-free",
        messages: [{ role: "user", content: "limit 1" }],
      },
    });
    const firstElapsed = Date.now() - startedAt;
    assert.equal(first.status, 429, JSON.stringify(first.body));
    assert.equal(first.body.error.code, "rate_limit_exceeded");
    assert.equal(first.headers["retry-after"], "15");
    assert.equal(
      mock.promptAttempts.length,
      2,
      "the first 429 may retry exactly once after rotation",
    );
    assert.equal(
      readIfExists(rotationLog).trim().split("\n").filter(Boolean).length,
      1,
      "rotation must run once",
    );

    const secondStartedAt = Date.now();
    const second = await httpRequest(bridge.port, {
      key: bridge.key,
      body: {
        model: "mock-free",
        messages: [{ role: "user", content: "limit 2" }],
      },
    });
    const secondElapsed = Date.now() - secondStartedAt;
    assert.equal(second.status, 429);
    assert.equal(
      mock.promptAttempts.length,
      3,
      "the cooldown must prevent another rotation retry",
    );
    assert.equal(
      readIfExists(rotationLog).trim().split("\n").filter(Boolean).length,
      1,
      "the 30s rotation cooldown must hold",
    );
    assert.ok(secondElapsed < 1500, `cooldown response was slow (${secondElapsed}ms)`);

    const third = await httpRequest(bridge.port, {
      key: bridge.key,
      body: {
        model: "mock-free",
        messages: [{ role: "user", content: "limit 3" }],
      },
    });
    assert.equal(third.status, 429);
    assert.equal(mock.promptAttempts.length, 4);
    assert.ok(firstElapsed < 5000);

    mock.mode = "normal";
    mock.promptHandler = null;
    const recovered = await httpRequest(bridge.port, {
      key: bridge.key,
      body: {
        model: "mock-free",
        messages: [{ role: "user", content: "after the flood" }],
      },
    });
    assert.equal(recovered.status, 200, JSON.stringify(recovered.body));
    assert.equal(recovered.body.choices[0].message.content, "MOCK_OK");
    assert.equal(
      readIfExists(rotationLog).trim().split("\n").filter(Boolean).length,
      1,
    );
    assert.equal(bridge.child.exitCode, null);
    t.diagnostic(
      `429-flood: requests=3 attempts=${mock.promptAttempts.length} rotations=1 first_ms=${firstElapsed} cooldown_ms=${secondElapsed} recovered=200`,
    );
  },
);

test(
  "killing OpenCode returns 502, and a restarted service recovers without a bridge restart",
  { timeout: 30_000 },
  async (t) => {
    const harness = await createHarness(t);
    const { bridge, mock } = harness;
    const firstPid = bridge.pid;
    const servicePort = mock.port;

    await mock.close();
    const down = await httpRequest(bridge.port, {
      key: bridge.key,
      body: {
        model: "mock-free",
        messages: [{ role: "user", content: "opencode is down" }],
      },
    });
    assert.equal(down.status, 502, JSON.stringify(down.body));
    assert.equal(down.body.error.code, "catalog_unavailable");
    const downHealth = await bridge.health();
    assert.equal(downHealth.ok, true, "the bridge process itself stays healthy");
    assert.equal(downHealth.opencode, false);
    assert.equal(bridge.pid, firstPid, "the bridge must not restart");

    await mock.restart(servicePort);
    const recovered = await httpRequest(bridge.port, {
      key: bridge.key,
      body: {
        model: "mock-free",
        messages: [{ role: "user", content: "opencode is back" }],
      },
    });
    assert.equal(recovered.status, 200, JSON.stringify(recovered.body));
    assert.equal(recovered.body.choices[0].message.content, "MOCK_OK");
    const upHealth = await bridge.health();
    assert.equal(upHealth.opencode, true);

    fs.rmSync(bridge.serviceFile, { force: true });
    const missing = await httpRequest(bridge.port, {
      key: bridge.key,
      body: {
        model: "mock-free",
        messages: [{ role: "user", content: "descriptor missing" }],
      },
    });
    assert.equal(missing.status, 503, JSON.stringify(missing.body));
    assert.equal(missing.body.error.code, "service_unavailable");
    writeServiceFile(bridge.serviceFile, servicePort);
    const final = await httpRequest(bridge.port, {
      key: bridge.key,
      body: {
        model: "mock-free",
        messages: [{ role: "user", content: "descriptor restored" }],
      },
    });
    assert.equal(final.status, 200, JSON.stringify(final.body));
    assert.equal(bridge.child.exitCode, null);
    t.diagnostic(
      `opencode-kill: down=502 opencode_down_health=200 recovered=200 missing_descriptor=503 final=200 bridge_pid_unchanged=${bridge.pid === firstPid}`,
    );
  },
);

test(
  "a client disconnect aborts upstream work and leaves no zombie session",
  { timeout: 30_000 },
  async (t) => {
    const harness = await createHarness(t, {
      promptHandler: async ({ mock, sessionId }) => {
        await mock.broadcastDeltas(sessionId, ['{"type":"final","text":"START']);
        for (let index = 0; index < 200; index += 1) {
          await mock.broadcastDeltas(sessionId, [` C${index}`]);
          await delay(40);
        }
      },
    });
    const { bridge, mock } = harness;
    const { request, response } = await openSse(bridge.port, bridge.key, {
      model: "mock-free",
      messages: [{ role: "user", content: "disconnect me" }],
      stream: true,
    });
    response.on("error", () => {});
    request.on("error", () => {});
    const reader = createSseReader(response);
    for (;;) {
      const item = await reader.next();
      if (item.done) break;
      if (typeof item.frame.choices?.[0]?.delta?.content === "string") break;
    }
    const sessionId = mock.sessionCreates[0]?.id;
    assert.ok(sessionId);
    await waitFor(() => bridge.ledger().includes(sessionId), {
      timeout: 3000,
      label: "the live session ledger entry",
    });

    response.destroy();
    request.destroy();
    await waitFor(
      () =>
        bridge.ledger().length === 0 &&
        mock.sessionDeletes.includes(sessionId) &&
        mock.interrupts.includes(sessionId),
      {
        timeout: 5000,
        interval: 50,
        label: "client disconnect cleanup (interrupt + delete)",
      },
    );
    const health = await bridge.health();
    assert.equal(health.sessions, 0);
    assert.equal(mock.sessionDeletes.filter((id) => id === sessionId).length, 1);
    assert.equal(bridge.child.exitCode, null);
    t.diagnostic(
      `disconnect: session=${sessionId} interrupts=${mock.interrupts.length} deletes=${mock.sessionDeletes.length} ledger=0`,
    );
  },
);

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const repoDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const bridgeFile = path.join(repoDir, "opencode-free", "bridge.mjs");

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

async function freePort() {
  const server = http.createServer();
  const port = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function json(response, status, body) {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(text),
  });
  response.end(text);
}

async function waitForBridge(port, key) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`, {
        headers: { authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(500),
      });
      if (response.ok) return await response.json();
    } catch {
      // The bridge is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("bridge did not become healthy");
}

test("a free-tier 429 rotates egress and retries in a fresh session", { timeout: 30_000 }, async () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-free-bridge-test-"));
  const agentDir = path.join(temporary, "agent");
  const projectDir = path.join(temporary, "project");
  const logFile = path.join(temporary, "bridge.log");
  const rotationLog = path.join(temporary, "rotation.log");
  const fakeOuc = path.join(temporary, "ouc");
  const serviceFile = path.join(temporary, "service.json");
  const key = "test-key";

  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(
    fakeOuc,
    `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> ${JSON.stringify(rotationLog)}\nexit 0\n`,
    { mode: 0o755 },
  );

  const created = [];
  const deleted = [];
  const generated = [];
  let catalog = [
    {
      providerID: "opencode",
      modelID: "mock-free",
      name: "Mock Free",
      cost: [],
      limit: { context: 4096, output: 1024 },
      variants: [],
    },
  ];
  const mock = http.createServer((request, response) => {
    request.resume();
    const url = new URL(request.url, "http://localhost");
    if (url.pathname === "/api/info") {
      return json(response, 200, { data: { ok: true } });
    }
    if (url.pathname === "/api/model") {
      return json(response, 200, { data: catalog });
    }
    if (url.pathname === "/api/session" && request.method === "GET") {
      return json(response, 200, {
        data: [
          {
            id: "stale-session",
            title: "Pi bridge inference",
            location: { directory: projectDir },
          },
          {
            id: "user-session",
            title: "my own work",
            location: { directory: projectDir },
          },
        ],
      });
    }
    if (url.pathname === "/api/session" && request.method === "POST") {
      const id = `session-${created.length + 1}`;
      created.push(id);
      return json(response, 200, { data: { id } });
    }
    const sessionMatch = /^\/api\/session\/([^/]+)$/.exec(url.pathname);
    if (sessionMatch && request.method === "DELETE") {
      deleted.push(sessionMatch[1]);
      return json(response, 200, { data: {} });
    }
    const generateMatch = /^\/api\/session\/([^/]+)\/generate$/.exec(url.pathname);
    if (generateMatch && request.method === "POST") {
      const id = generateMatch[1];
      generated.push(id);
      if (id === "session-1" || id === "session-3") {
        return json(response, 429, { message: "Free usage limit reached" });
      }
      return json(response, 200, {
        data: {
          text: '{"type":"final","text":"ROTATED_OK"}',
          tokens: { input: 10, output: 3 },
        },
      });
    }
    json(response, 404, { message: `no route ${request.method} ${url.pathname}` });
  });

  const mockPort = await listen(mock);
  fs.writeFileSync(
    serviceFile,
    JSON.stringify({
      id: "mock-service",
      version: "test",
      url: `http://127.0.0.1:${mockPort}`,
      password: "test-password",
    }),
  );

  const bridgePort = await freePort();
  const child = spawn(process.execPath, [bridgeFile], {
    cwd: repoDir,
    env: {
      ...process.env,
      HOME: temporary,
      PI_CODING_AGENT_DIR: agentDir,
      OPENCODE_FREE_API_KEY: key,
      OPENCODE_FREE_PORT: String(bridgePort),
      OPENCODE_FREE_HOST: "127.0.0.1",
      OPENCODE_FREE_LOG: logFile,
      OPENCODE_FREE_PROJECT_DIR: projectDir,
      OPENCODE_FREE_OUC_BIN: fakeOuc,
      OPENCODE_FREE_ROTATE_ON_429: "1",
      OPENCODE_FREE_TIMEOUT_MS: "15000",
      OPENCODE_SERVICE_FILE: serviceFile,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
  });

  try {
    const health = await waitForBridge(bridgePort, key);
    assert.equal(health.rateLimit.rotateOn429, true);

    // The catalog must be read from OpenCode on every request, not cached from
    // a hard-coded list. Change the mock upstream and confirm both the list and
    // retrieve routes follow it without restarting the bridge.
    const firstModels = await fetch(`http://127.0.0.1:${bridgePort}/v1/models`, {
      headers: { authorization: `Bearer ${key}` },
    }).then((response) => response.json());
    assert.equal(firstModels.data.length, 1);
    assert.equal(firstModels.data[0].id, "mock-free");
    assert.equal(firstModels.data[0].context_window, 4096);
    assert.equal(firstModels.data[0].max_output_tokens, 1024);

    catalog = [
      {
        providerID: "opencode",
        modelID: "mock-free-v2",
        name: "Mock Free V2",
        cost: [],
        limit: { context: 8192, output: 2048 },
        variants: [],
      },
    ];
    const secondModels = await fetch(`http://127.0.0.1:${bridgePort}/v1/models`, {
      headers: { authorization: `Bearer ${key}` },
    }).then((response) => response.json());
    assert.deepEqual(
      secondModels.data.map((model) => model.id),
      ["mock-free-v2"],
    );
    assert.equal(secondModels.data[0].context_window, 8192);
    assert.equal(secondModels.data[0].context_length, 8192);
    assert.equal(secondModels.data[0].max_output_tokens, 2048);
    assert.equal(secondModels.data[0].top_provider.context_length, 8192);

    const staleModel = await fetch(
      `http://127.0.0.1:${bridgePort}/v1/models/${encodeURIComponent("mock-free")}`,
      { headers: { authorization: `Bearer ${key}` } },
    );
    assert.equal(staleModel.status, 404);

    catalog = [
      {
        providerID: "opencode",
        modelID: "mock-free",
        name: "Mock Free",
        cost: [],
        limit: { context: 4096, output: 1024 },
        variants: [],
      },
    ];

    const chat = await fetch(`http://127.0.0.1:${bridgePort}/v1/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "mock-free",
        messages: [{ role: "user", content: "Say ROTATED_OK" }],
      }),
      signal: AbortSignal.timeout(10_000),
    });
    const body = await chat.json();
    assert.equal(chat.status, 200, JSON.stringify(body));
    assert.equal(body.choices[0].message.content, "ROTATED_OK");
    assert.deepEqual(created, ["session-1", "session-2"]);
    for (let attempt = 0; attempt < 50 && !deleted.includes("stale-session"); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(deleted.includes("stale-session"), "startup cleanup deletes leftover bridge sessions");
    assert.ok(!deleted.includes("user-session"), "startup cleanup leaves other sessions alone");
    assert.ok(deleted.includes("session-1"), "request cleanup deletes its session");
    assert.deepEqual(generated, ["session-1", "session-2"]);
    assert.equal(fs.readFileSync(rotationLog, "utf8").trim(), "hop --wait 45");

    // The cooldown prevents a second rotation for an immediate repeat 429.
    const limited = await fetch(`http://127.0.0.1:${bridgePort}/v1/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "mock-free",
        messages: [{ role: "user", content: "Say ROTATED_OK" }],
      }),
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get("retry-after"), "15");
    const limitedBody = await limited.json();
    assert.equal(limitedBody.error.code, "rate_limit_exceeded");
    assert.equal(fs.readFileSync(rotationLog, "utf8").trim(), "hop --wait 45");
  } catch (error) {
    if (stderr) error.message += `\nbridge stderr:\n${stderr}`;
    try {
      error.message += `\nbridge log:\n${fs.readFileSync(logFile, "utf8")}`;
    } catch {
      // No log file.
    }
    throw error;
  } finally {
    child.kill("SIGTERM");
    await new Promise((resolve) => {
      child.once("exit", resolve);
      setTimeout(resolve, 3000).unref();
    });
    await new Promise((resolve) => mock.close(resolve));
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test("a standard reasoning_effort clamps to the nearest live variant", { timeout: 30_000 }, async () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-free-clamp-test-"));
  const agentDir = path.join(temporary, "agent");
  const projectDir = path.join(temporary, "project");
  const logFile = path.join(temporary, "bridge.log");
  const serviceFile = path.join(temporary, "service.json");
  const key = "test-key";
  const sessionCreates = [];
  const generates = [];

  fs.mkdirSync(agentDir, { recursive: true });

  const catalog = [
    {
      providerID: "opencode",
      modelID: "mock-reasoner-free",
      name: "Mock Reasoner",
      cost: [],
      limit: { context: 200000, output: 32000 },
      variants: [
        { id: "low", settings: { reasoningEffort: "low" } },
        { id: "high", settings: { reasoningEffort: "high" } },
        { id: "max", settings: { reasoningEffort: "max" } },
      ],
    },
  ];
  const mock = http.createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => {
      raw += chunk.toString();
    });
    request.on("end", () => {
      const url = new URL(request.url, "http://localhost");
      if (url.pathname === "/api/info") {
        return json(response, 200, { data: { ok: true } });
      }
      if (url.pathname === "/api/model") {
        return json(response, 200, { data: catalog });
      }
      if (url.pathname === "/api/session" && request.method === "POST") {
        sessionCreates.push(JSON.parse(raw || "{}"));
        return json(response, 200, { data: { id: "session-clamp" } });
      }
      const sessionMatch = /^\/api\/session\/([^/]+)$/.exec(url.pathname);
      if (sessionMatch && request.method === "DELETE") {
        return json(response, 200, { data: {} });
      }
      const generateMatch = /^\/api\/session\/([^/]+)\/generate$/.exec(url.pathname);
      if (generateMatch && request.method === "POST") {
        generates.push(JSON.parse(raw || "{}"));
        return json(response, 200, {
          data: {
            text: '{"type":"final","text":"CLAMPED_OK"}',
            tokens: { input: 10, output: 3 },
          },
        });
      }
      return json(response, 404, { message: `no route ${request.method} ${url.pathname}` });
    });
  });

  const mockPort = await listen(mock);
  fs.writeFileSync(
    serviceFile,
    JSON.stringify({
      id: "mock-service",
      version: "test",
      url: `http://127.0.0.1:${mockPort}`,
      password: "test-password",
    }),
  );

  const bridgePort = await freePort();
  const child = spawn(process.execPath, [bridgeFile], {
    cwd: repoDir,
    env: {
      ...process.env,
      HOME: temporary,
      PI_CODING_AGENT_DIR: agentDir,
      OPENCODE_FREE_API_KEY: key,
      OPENCODE_FREE_PORT: String(bridgePort),
      OPENCODE_FREE_HOST: "127.0.0.1",
      OPENCODE_FREE_LOG: logFile,
      OPENCODE_FREE_PROJECT_DIR: projectDir,
      OPENCODE_FREE_ROTATE_ON_429: "0",
      OPENCODE_FREE_TIMEOUT_MS: "15000",
      OPENCODE_SERVICE_FILE: serviceFile,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
  });

  try {
    await waitForBridge(bridgePort, key);

    const chat = await fetch(`http://127.0.0.1:${bridgePort}/v1/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "mock-reasoner-free",
        messages: [{ role: "user", content: "Say CLAMPED_OK" }],
        reasoning_effort: "medium",
      }),
      signal: AbortSignal.timeout(10_000),
    });
    const body = await chat.json();
    assert.equal(chat.status, 200, JSON.stringify(body));
    assert.equal(body.choices[0].message.content, "CLAMPED_OK");
    assert.equal(sessionCreates.length, 1);
    assert.equal(sessionCreates[0].model.variant, "high");
    assert.equal(generates.length, 1);
    assert.equal(generates[0].reasoning_effort, "high");

    const unknown = await fetch(`http://127.0.0.1:${bridgePort}/v1/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "mock-reasoner-free",
        messages: [{ role: "user", content: "Say CLAMPED_OK" }],
        reasoning_effort: "bogus",
      }),
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(unknown.status, 400);
    const unknownBody = await unknown.json();
    assert.equal(unknownBody.error.code, "unsupported_thinking_level");
    assert.equal(sessionCreates.length, 1);
  } catch (error) {
    if (stderr) error.message += `\nbridge stderr:\n${stderr}`;
    try {
      error.message += `\nbridge log:\n${fs.readFileSync(logFile, "utf8")}`;
    } catch {
      // No log file.
    }
    throw error;
  } finally {
    child.kill("SIGTERM");
    await new Promise((resolve) => {
      child.once("exit", resolve);
      setTimeout(resolve, 3000).unref();
    });
    await new Promise((resolve) => mock.close(resolve));
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

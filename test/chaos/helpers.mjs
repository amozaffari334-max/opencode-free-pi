/**
 * Shared fixtures for the chaos suite.
 *
 * Every scenario runs against a local mock OpenCode service. The real
 * free-tier upstream is never contacted, so the suite consumes no quota even
 * when it deliberately breaks the bridge, the upstream, or the tunnel.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import net from "node:net";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

export const repoDir = path.dirname(
  path.dirname(path.dirname(fileURLToPath(import.meta.url))),
);
export const bridgeFile = path.join(repoDir, "opencode-free", "bridge.mjs");
export const watchdogFile = path.join(
  repoDir,
  "opencode-free",
  "bridge-watchdog.sh",
);
export const tunnelFile = path.join(
  repoDir,
  "opencode-free",
  "srvus-tunnel.sh",
);

export function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitFor(
  check,
  { timeout = 10_000, interval = 50, label = "condition" } = {},
) {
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

export function listen(server, port = 0) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server.address().port));
  });
}

export async function freePort() {
  const server = http.createServer();
  const port = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
}

export function readIfExists(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

export function readJsonIfExists(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

export function json(response, status, body, headers = {}) {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(text),
    ...headers,
  });
  response.end(text);
}

export function rssBytes(pid) {
  try {
    const status = fs.readFileSync(`/proc/${pid}/status`, "utf8");
    const match = /VmRSS:\s+(\d+)\s+kB/.exec(status);
    return match ? Number(match[1]) * 1024 : 0;
  } catch {
    return 0;
  }
}

export function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function defaultCatalog() {
  return [
    {
      providerID: "opencode",
      modelID: "mock-free",
      name: "Mock Free",
      cost: [],
      limit: { context: 131_072, output: 16_384 },
      variants: [],
    },
  ];
}

async function readRequestBody(request, limit = 32 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw new Error("mock request body too large");
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text.trim()) return {};
  return JSON.parse(text);
}

/**
 * A programmable OpenCode stand-in.
 *
 * `promptHandler(context)` may stream events with `context.mock.broadcast`,
 * return a normal answer with `context.mock.complete`, or deliberately do
 * nothing. Handlers are awaited; the mock applies backpressure to its own event
 * subscribers so a slow bridge does not make the mock grow without bound.
 */
export class MockOpenCode {
  constructor({ catalog = defaultCatalog(), promptHandler, generateHandler } = {}) {
    this.catalog = catalog;
    this.promptHandler = promptHandler || null;
    this.generateHandler = generateHandler || null;
    this.mode = "normal"; // normal | hang | drop | rateLimit | catalogDrop
    this.events = new Set();
    this.sockets = new Set();
    this.sessions = new Map();
    this.requests = [];
    this.sessionCreates = [];
    this.sessionDeletes = [];
    this.promptAttempts = [];
    this.generateAttempts = [];
    this.interrupts = [];
    this.errors = [];
    this.eventFramesSent = 0;
    this.eventBytesSent = 0;
    this.blockedWrites = 0;
    this.completedPrompts = 0;
    this.port = 0;
    this.server = this.createServer();
  }

  createServer() {
    const server = http.createServer((request, response) => {
      this.handle(request, response).catch((error) => {
        this.errors.push(error);
        if (!response.headersSent) {
          json(response, 500, { message: error.message });
        } else if (!response.writableEnded) {
          response.end();
        }
      });
    });
    server.on("connection", (socket) => {
      this.sockets.add(socket);
      socket.on("close", () => this.sockets.delete(socket));
      socket.on("error", () => this.sockets.delete(socket));
    });
    return server;
  }

  async start(port = 0) {
    this.port = await listen(this.server, port);
    return this.port;
  }

  async restart(port = this.port) {
    await this.close();
    this.server = this.createServer();
    await this.start(port);
  }

  async close() {
    for (const client of this.events) {
      try {
        client.destroy();
      } catch {
        // Already closed.
      }
    }
    this.events.clear();
    for (const socket of this.sockets) {
      try {
        socket.destroy();
      } catch {
        // Already closed.
      }
    }
    this.sockets.clear();
    if (this.server.listening) {
      await new Promise((resolve) => this.server.close(resolve));
    }
  }

  async handle(request, response) {
    const url = new URL(request.url || "/", "http://localhost");
    this.requests.push({ method: request.method, path: url.pathname });
    let body = {};
    if (request.method === "POST") {
      body = await readRequestBody(request);
    }

    if (url.pathname === "/api/info") {
      if (this.mode === "drop" || this.mode === "catalogDrop") {
        request.socket.destroy();
        return;
      }
      return json(response, 200, { data: { ok: true } });
    }

    if (url.pathname === "/api/model") {
      if (this.mode === "drop" || this.mode === "catalogDrop") {
        request.socket.destroy();
        return;
      }
      return json(response, 200, { data: this.catalog });
    }

    if (url.pathname === "/api/event") {
      if (this.mode === "drop") {
        request.socket.destroy();
        return;
      }
      response.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      response.write(
        `data: ${JSON.stringify({ type: "server.connected", data: {} })}\n\n`,
      );
      this.events.add(response);
      response.on("close", () => this.events.delete(response));
      response.on("error", () => this.events.delete(response));
      return;
    }

    if (url.pathname === "/api/session" && request.method === "POST") {
      if (this.mode === "drop") {
        request.socket.destroy();
        return;
      }
      const id = body.id || `ses_mock_${this.sessionCreates.length + 1}`;
      this.sessions.set(id, {
        id,
        title: body.title,
        metadata: body.metadata,
        model: body.model,
      });
      this.sessionCreates.push(body);
      return json(response, 200, { data: { id } });
    }

    const sessionMatch = /^\/api\/session\/([^/]+)$/.exec(url.pathname);
    if (sessionMatch && request.method === "GET") {
      if (this.mode === "drop") {
        request.socket.destroy();
        return;
      }
      const session = this.sessions.get(sessionMatch[1]);
      if (!session) return json(response, 404, { message: "session not found" });
      return json(response, 200, { data: session });
    }
    if (sessionMatch && request.method === "DELETE") {
      const id = sessionMatch[1];
      this.sessionDeletes.push(id);
      this.sessions.delete(id);
      return json(response, 200, { data: {} });
    }

    const promptMatch = /^\/api\/session\/([^/]+)\/prompt$/.exec(url.pathname);
    if (promptMatch && request.method === "POST") {
      const sessionId = promptMatch[1];
      const attempt = {
        sessionId,
        prompt: String(body.text || ""),
        at: Date.now(),
      };
      this.promptAttempts.push(attempt);
      if (this.mode === "drop") {
        request.socket.destroy();
        return;
      }
      if (this.mode === "rateLimit") {
        json(response, 200, { data: { id: "msg_mock", sessionID: sessionId } });
        setTimeout(() => {
          this.runPrompt({
            sessionId,
            payload: body,
            attempt,
            handler: this.promptHandler,
          }).catch((error) => this.errors.push(error));
        }, 0);
        return;
      }
      json(response, 200, { data: { id: "msg_mock", sessionID: sessionId } });
      const handler = this.promptHandler;
      setTimeout(() => {
        this.runPrompt({ sessionId, payload: body, attempt, handler }).catch(
          (error) => this.errors.push(error),
        );
      }, 0);
      return;
    }

    const generateMatch = /^\/api\/session\/([^/]+)\/generate$/.exec(url.pathname);
    if (generateMatch && request.method === "POST") {
      const sessionId = generateMatch[1];
      this.generateAttempts.push({
        sessionId,
        prompt: String(body.prompt || ""),
      });
      if (this.mode === "drop") {
        request.socket.destroy();
        return;
      }
      if (this.mode === "rateLimit") {
        return json(response, 429, { message: "Free usage limit reached" });
      }
      if (this.generateHandler) {
        this.generateHandler({ sessionId, payload: body, response });
        return;
      }
      return json(response, 200, {
        data: {
          text: JSON.stringify({ type: "final", text: "MOCK_GENERATE_OK" }),
          tokens: { input: 10, output: 4 },
        },
      });
    }

    const interruptMatch = /^\/api\/session\/([^/]+)\/interrupt$/.exec(
      url.pathname,
    );
    if (interruptMatch && request.method === "POST") {
      this.interrupts.push(interruptMatch[1]);
      return json(response, 200, { data: {} });
    }

    return json(response, 404, {
      message: `no route ${request.method} ${url.pathname}`,
    });
  }

  async runPrompt({ sessionId, payload, attempt, handler }) {
    if (this.mode === "hang") return;
    if (this.mode === "rateLimit") {
      await this.broadcast({
        type: "session.step.failed",
        data: {
          sessionID: sessionId,
          error: { message: "Free usage limit reached", status: 429 },
        },
      });
      return;
    }
    if (handler) {
      await handler({
        mock: this,
        sessionId,
        payload,
        attempt,
      });
      this.completedPrompts += 1;
      return;
    }
    const envelope = JSON.stringify({ type: "final", text: "MOCK_OK" });
    await this.broadcastDeltas(sessionId, [envelope]);
    await this.complete(sessionId, envelope);
  }

  async broadcast(event) {
    const frame = `data: ${JSON.stringify(event)}\n\n`;
    const clients = [...this.events].filter(
      (client) => !client.destroyed && !client.writableEnded,
    );
    for (const client of clients) {
      const ok = client.write(frame);
      this.eventFramesSent += 1;
      this.eventBytesSent += Buffer.byteLength(frame);
      if (!ok) {
        this.blockedWrites += 1;
        await new Promise((resolve) => {
          const done = () => {
            client.off("drain", done);
            client.off("close", done);
            client.off("error", done);
            resolve();
          };
          client.once("drain", done);
          client.once("close", done);
          client.once("error", done);
        });
      }
    }
  }

  async broadcastDeltas(sessionId, chunks) {
    for (const delta of chunks) {
      await this.broadcast({
        type: "session.text.delta",
        data: { sessionID: sessionId, delta },
      });
    }
  }

  async broadcastReasoning(sessionId, chunks) {
    for (const delta of chunks) {
      await this.broadcast({
        type: "session.reasoning.delta",
        data: { sessionID: sessionId, delta },
      });
    }
  }

  async complete(sessionId, text, tokens = { input: 10, output: 5 }) {
    await this.broadcast({
      type: "session.text.ended",
      data: { sessionID: sessionId, text },
    });
    await this.broadcast({
      type: "session.step.ended",
      data: { sessionID: sessionId, tokens, cost: 0 },
    });
    await this.broadcast({
      type: "session.execution.succeeded",
      data: { sessionID: sessionId },
    });
  }

  async fail(sessionId, message, status = 500) {
    await this.broadcast({
      type: "session.step.failed",
      data: { sessionID: sessionId, error: { message, status } },
    });
  }
}

export function writeServiceFile(file, port, password = "test-password") {
  fs.writeFileSync(
    file,
    JSON.stringify({
      id: "mock-service",
      version: "test",
      url: `http://127.0.0.1:${port}`,
      password,
    }),
  );
}

export async function waitForHealth(
  port,
  key,
  { ready = true, timeout = 10_000 } = {},
) {
  return waitFor(
    async () => {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/health`, {
          headers: key ? { authorization: `Bearer ${key}` } : {},
          signal: AbortSignal.timeout(500),
        });
        if (!response.ok) return false;
        const health = await response.json();
        if (health.bridge !== "opencode-free") return false;
        if (ready && health.startup?.complete !== true) return false;
        return health;
      } catch {
        return false;
      }
    },
    { timeout, interval: 50, label: `bridge health on port ${port}` },
  );
}

function bridgeEnvironment({
  temporary,
  agentDir,
  projectDir,
  logFile,
  serviceFile,
  port,
  key,
  extraEnv = {},
}) {
  return {
    ...process.env,
    HOME: temporary,
    PI_CODING_AGENT_DIR: agentDir,
    OPENCODE_FREE_API_KEY: key,
    OPENCODE_FREE_PORT: String(port),
    OPENCODE_FREE_HOST: "127.0.0.1",
    OPENCODE_FREE_LOG: logFile,
    OPENCODE_FREE_PROJECT_DIR: projectDir,
    OPENCODE_FREE_ROTATE_ON_429: "0",
    OPENCODE_FREE_TIMEOUT_MS: "15000",
    OPENCODE_SERVICE_FILE: serviceFile,
    ...extraEnv,
  };
}

export function bridgePid(agentDir) {
  const value = readIfExists(
    path.join(agentDir, "opencode-free-bridge.pid"),
  ).trim();
  return value ? Number(value) : 0;
}

export function watchdogPid(agentDir) {
  const value = readIfExists(
    path.join(agentDir, "opencode-free-watchdog.pid"),
  ).trim();
  return value ? Number(value) : 0;
}

export function readLedger(agentDir) {
  const parsed = readJsonIfExists(
    path.join(agentDir, "opencode-free-sessions.json"),
  );
  return Array.isArray(parsed?.sessions) ? parsed.sessions : [];
}

async function stopChild(child, timeout = 5000) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  await Promise.race([
    new Promise((resolve) => child.once("exit", resolve)),
    delay(timeout),
  ]);
  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
    await delay(100);
  }
}

/**
 * Start a bridge, optionally under the real watchdog.
 *
 * The mock upstream must already be running; its port is written into the
 * service descriptor before the bridge starts.
 */
export async function startBridge(
  t,
  {
    temporary,
    mock,
    useWatchdog = false,
    key = "chaos-test-key",
    extraEnv = {},
    waitReady = true,
    port,
  } = {},
) {
  const root =
    temporary ||
    fs.mkdtempSync(path.join(os.tmpdir(), "opencode-free-chaos-"));
  const agentDir = path.join(root, "agent");
  const projectDir = path.join(root, "project");
  const logFile = path.join(root, "bridge.log");
  const watchdogLog = path.join(root, "watchdog.log");
  const serviceFile = path.join(root, "service.json");
  fs.mkdirSync(agentDir, { recursive: true });
  if (mock) writeServiceFile(serviceFile, mock.port);
  const bridgePort = port || (await freePort());
  const env = bridgeEnvironment({
    temporary: root,
    agentDir,
    projectDir,
    logFile,
    serviceFile,
    port: bridgePort,
    key,
    extraEnv,
  });

  let child;
  let stderr = "";
  let stdout = "";
  if (useWatchdog) {
    child = spawn("bash", [watchdogFile], {
      env: {
        ...env,
        OPENCODE_FREE_BRIDGE_ENTRY: bridgeFile,
        OPENCODE_FREE_BRIDGE_MATCH: "bridge.mjs",
        OPENCODE_FREE_WATCHDOG_LOG: watchdogLog,
        OPENCODE_FREE_WATCHDOG_BACKOFF: "0.1",
        OPENCODE_FREE_WATCHDOG_MAX_BACKOFF: "1",
        OPENCODE_FREE_WATCHDOG_STABLE_SECONDS: "30",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
  } else {
    child = spawn(process.execPath, [bridgeFile], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
  }
  child.stderr?.on("data", (chunk) => {
    stderr += chunk.toString();
  });
  child.stdout?.on("data", (chunk) => {
    stdout += chunk.toString();
  });

  const bridge = {
    root,
    agentDir,
    projectDir,
    logFile,
    watchdogLog,
    serviceFile,
    port: bridgePort,
    key,
    child,
    useWatchdog,
    get pid() {
      return bridgePid(agentDir) || child.pid;
    },
    get watchdog() {
      return watchdogPid(agentDir);
    },
    health: () => waitForHealth(bridgePort, key, { ready: false }),
    waitHealth: (options) => waitForHealth(bridgePort, key, options),
    rss: () => rssBytes(bridgePid(agentDir) || child.pid),
    ledger: () => readLedger(agentDir),
    log: () => readIfExists(logFile),
    watchdogLog: () => readIfExists(watchdogLog),
    stderr: () => stderr,
    stdout: () => stdout,
    async stop() {
      if (useWatchdog) {
        const watchdog = watchdogPid(agentDir);
        const bridgeProcess = bridgePid(agentDir);
        if (watchdog) {
          try {
            process.kill(watchdog, "SIGTERM");
          } catch {
            // Already gone.
          }
        }
        if (bridgeProcess) {
          try {
            process.kill(bridgeProcess, "SIGTERM");
          } catch {
            // Already gone.
          }
        }
        await waitFor(() => !pidAlive(watchdog) && !pidAlive(bridgeProcess), {
          timeout: 6000,
          label: "watchdog and bridge shutdown",
        }).catch(() => {});
        if (pidAlive(watchdog)) process.kill(watchdog, "SIGKILL");
        if (pidAlive(bridgeProcess)) process.kill(bridgeProcess, "SIGKILL");
      }
      await stopChild(child);
    },
  };

  if (t) {
    t.after(async () => {
      await bridge.stop().catch(() => {});
      if (mock) await mock.close().catch(() => {});
      if (!temporary) fs.rmSync(root, { recursive: true, force: true });
    });
  }

  try {
    await waitForHealth(bridgePort, key, { ready: waitReady });
  } catch (error) {
    error.message += `\nbridge stderr:\n${stderr}\nbridge log:\n${readIfExists(logFile)}`;
    throw error;
  }
  return bridge;
}

export async function createHarness(t, options = {}) {
  const temporary = fs.mkdtempSync(
    path.join(os.tmpdir(), "opencode-free-chaos-"),
  );
  const mock = new MockOpenCode(options);
  await mock.start();
  const bridge = await startBridge(t, {
    temporary,
    mock,
    useWatchdog: options.useWatchdog,
    extraEnv: options.extraEnv,
    port: options.port,
    key: options.key,
  });
  return { temporary, mock, bridge };
}

/** HTTP request helper that preserves status, headers, and exact body. */
export function httpRequest(
  port,
  {
    method = "POST",
    path: requestPath = "/v1/chat/completions",
    key,
    body,
    rawBody,
    headers = {},
    timeout = 15_000,
  } = {},
) {
  return new Promise((resolve, reject) => {
    const payload =
      rawBody !== undefined
        ? Buffer.isBuffer(rawBody)
          ? rawBody
          : Buffer.from(rawBody)
        : body === undefined
          ? undefined
          : Buffer.from(JSON.stringify(body));
    const request = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: requestPath,
        headers: {
          ...(key ? { authorization: `Bearer ${key}` } : {}),
          ...(payload
            ? {
                "content-type": "application/json",
                "content-length": payload.length,
              }
            : {}),
          ...headers,
        },
      },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let parsed;
          try {
            parsed = text ? JSON.parse(text) : null;
          } catch {
            parsed = undefined;
          }
          resolve({
            status: response.statusCode,
            headers: response.headers,
            text,
            body: parsed,
          });
        });
        response.on("error", reject);
      },
    );
    request.setTimeout(timeout, () => {
      request.destroy(new Error(`request timed out after ${timeout}ms`));
    });
    request.on("error", reject);
    if (payload) request.write(payload);
    request.end();
  });
}

/** Send an invalid HTTP/1.1 request over a raw socket. */
export function rawHttp(port, text, timeout = 3000) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port }, () => {
      socket.write(text);
    });
    let data = "";
    const done = () => {
      socket.destroy();
      resolve(data);
    };
    socket.on("data", (chunk) => {
      data += chunk.toString("utf8");
    });
    socket.on("end", done);
    socket.on("close", done);
    socket.on("error", done);
    socket.setTimeout(timeout, done);
  });
}

/** Open an SSE chat request and resolve as soon as response headers arrive. */
export function openSse(port, key, body, timeout = 30_000) {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(JSON.stringify(body));
    const request = http.request(
      {
        host: "127.0.0.1",
        port,
        method: "POST",
        path: "/v1/chat/completions",
        headers: {
          authorization: `Bearer ${key}`,
          "content-type": "application/json",
          "content-length": payload.length,
          accept: "text/event-stream",
        },
      },
      (response) => resolve({ request, response }),
    );
    request.setTimeout(timeout, () => {
      request.destroy(new Error(`SSE request timed out after ${timeout}ms`));
    });
    request.on("error", reject);
    request.write(payload);
    request.end();
  });
}

/** Parse SSE frames from a paused, resumed, or flowing IncomingMessage. */
export function createSseReader(response) {
  const decoder = new TextDecoder();
  const pending = [];
  let buffer = "";
  let ended = false;
  let failure = null;
  let wake = null;

  const notify = () => {
    const resolve = wake;
    wake = null;
    resolve?.();
  };

  // Keep one persistent data listener. Attaching and detaching a listener for
  // every frame loses chunks on a fast stream, because a flowing Node stream
  // keeps emitting between the removal and the next read.
  response.on("data", (chunk) => {
    pending.push(chunk);
    notify();
  });
  response.once("end", () => {
    ended = true;
    notify();
  });
  response.once("error", (error) => {
    failure = error;
    ended = true;
    notify();
  });
  response.resume();

  const decodePending = () => {
    while (pending.length > 0) {
      buffer += decoder.decode(pending.shift(), { stream: true });
    }
  };

  const parseBuffer = () => {
    for (;;) {
      const boundary = buffer.indexOf("\n\n");
      if (boundary < 0) return null;
      const part = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      if (!part.startsWith("data: ")) continue;
      const data = part.slice(6);
      if (data === "[DONE]") return { done: true };
      return { done: false, frame: JSON.parse(data) };
    }
  };

  return {
    async next() {
      for (;;) {
        decodePending();
        const parsed = parseBuffer();
        if (parsed) return parsed;
        if (failure) throw failure;
        if (ended) {
          if (buffer.trim()) throw new Error(`truncated SSE frame: ${buffer}`);
          return { done: true };
        }
        await new Promise((resolve) => {
          wake = resolve;
        });
      }
    },
  };
}

export async function readSse(response) {
  const reader = createSseReader(response);
  const frames = [];
  for (;;) {
    const item = await reader.next();
    if (item.done) return frames;
    frames.push(item.frame);
  }
}

export function contentOf(frames) {
  return frames
    .map((frame) => frame.choices?.[0]?.delta?.content)
    .filter((value) => typeof value === "string" && value.length > 0);
}

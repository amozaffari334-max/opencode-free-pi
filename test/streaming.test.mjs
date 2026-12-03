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
      if (response.ok) {
        const health = await response.json();
        if (health.startup?.complete === true) return health;
      }
    } catch {
      // The bridge is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("bridge did not become healthy");
}

function createFrameReader(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  return {
    async next() {
      for (;;) {
        const boundary = buffer.indexOf("\n\n");
        if (boundary >= 0) {
          const part = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          if (!part.startsWith("data: ")) continue;
          const data = part.slice(6);
          if (data === "[DONE]") return { done: true };
          return { done: false, frame: JSON.parse(data) };
        }

        const { value, done } = await reader.read();
        if (done) {
          if (buffer.trim()) throw new Error(`truncated SSE frame: ${buffer}`);
          return { done: true };
        }
        buffer += decoder.decode(value, { stream: true });
      }
    },
    async cancel() {
      await reader.cancel();
    },
  };
}

async function readFrames(response) {
  const reader = createFrameReader(response.body);
  const frames = [];
  for (;;) {
    const item = await reader.next();
    if (item.done) return frames;
    frames.push(item.frame);
  }
}

async function startHarness(t) {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-free-stream-test-"));
  const agentDir = path.join(temporary, "agent");
  const projectDir = path.join(temporary, "project");
  const logFile = path.join(temporary, "bridge.log");
  const serviceFile = path.join(temporary, "service.json");
  const key = "test-key";
  fs.mkdirSync(agentDir, { recursive: true });

  const catalog = [
    {
      providerID: "opencode",
      modelID: "mock-free",
      name: "Mock Free",
      cost: [],
      limit: { context: 65536, output: 8192 },
      variants: [],
    },
  ];
  const eventClients = new Set();
  let promptHandler = null;

  const broadcast = (event) => {
    const frame = `data: ${JSON.stringify(event)}\n\n`;
    for (const client of eventClients) {
      if (!client.destroyed && !client.writableEnded) client.write(frame);
    }
  };

  const complete = (sessionId, text) => {
    broadcast({
      type: "session.text.ended",
      data: { sessionID: sessionId, text },
    });
    broadcast({
      type: "session.step.ended",
      data: {
        sessionID: sessionId,
        tokens: { input: 10, output: 5 },
        cost: 0,
      },
    });
    broadcast({
      type: "session.execution.succeeded",
      data: { sessionID: sessionId },
    });
  };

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
      if (url.pathname === "/api/event") {
        response.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        response.write(
          `data: ${JSON.stringify({ type: "server.connected", data: {} })}\n\n`,
        );
        eventClients.add(response);
        response.on("close", () => eventClients.delete(response));
        response.on("error", () => eventClients.delete(response));
        return;
      }
      if (url.pathname === "/api/session" && request.method === "POST") {
        const payload = JSON.parse(raw || "{}");
        return json(response, 200, { data: { id: payload.id } });
      }
      const sessionMatch = /^\/api\/session\/([^/]+)$/.exec(url.pathname);
      if (sessionMatch && request.method === "DELETE") {
        return json(response, 200, { data: {} });
      }
      const promptMatch = /^\/api\/session\/([^/]+)\/prompt$/.exec(url.pathname);
      if (promptMatch && request.method === "POST") {
        const id = promptMatch[1];
        const payload = JSON.parse(raw || "{}");
        json(response, 200, { data: { id: "msg_test", sessionID: id } });
        const handler = promptHandler;
        setTimeout(() => {
          if (handler) handler(id, payload);
          else complete(id, JSON.stringify({ type: "final", text: "OK" }));
        }, 10);
        return;
      }
      return json(response, 404, {
        message: `no route ${request.method} ${url.pathname}`,
      });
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

  t.after(async () => {
    child.kill("SIGTERM");
    await new Promise((resolve) => {
      child.once("exit", resolve);
      setTimeout(resolve, 3000).unref();
    });
    for (const client of eventClients) client.destroy();
    await new Promise((resolve) => mock.close(resolve));
    fs.rmSync(temporary, { recursive: true, force: true });
  });

  try {
    await waitForBridge(bridgePort, key);
  } catch (error) {
    error.message += `\nbridge stderr:\n${stderr}`;
    throw error;
  }

  return {
    bridgePort,
    key,
    broadcast,
    complete,
    setPromptHandler(handler) {
      promptHandler = handler;
    },
  };
}

function chatRequest(harness, body) {
  return fetch(`http://127.0.0.1:${harness.bridgePort}/v1/chat/completions`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${harness.key}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(12_000),
  });
}

function contentOf(frames) {
  return frames
    .map((frame) => frame.choices?.[0]?.delta?.content)
    .filter((value) => typeof value === "string" && value.length > 0);
}

test(
  "final answer deltas reach the client before the envelope completes",
  { timeout: 20_000 },
  async (t) => {
    const harness = await startHarness(t);
    const envelope = JSON.stringify({ type: "final", text: "HELLO, WORLD" });
    const chunks = ['{"type":"final","text":"HELLO', ", WORLD", '"}'];
    assert.equal(chunks.join(""), envelope);

    let finishRequest = null;
    let completedAt = 0;
    harness.setPromptHandler((sessionId) => {
      for (const chunk of chunks) {
        harness.broadcast({
          type: "session.text.delta",
          data: { sessionID: sessionId, delta: chunk },
        });
      }
      finishRequest = () => {
        completedAt = Date.now();
        harness.complete(sessionId, envelope);
      };
    });

    const response = await chatRequest(harness, {
      model: "mock-free",
      messages: [{ role: "user", content: "stream the answer" }],
      stream: true,
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /text\/event-stream/);

    const reader = createFrameReader(response.body);
    const frames = [];
    let content = "";
    let contentFrames = 0;
    let firstContentAt = 0;
    let stopAt = 0;
    const fallback = setTimeout(() => {
      if (finishRequest) {
        finishRequest();
        finishRequest = null;
      }
    }, 2500);

    try {
      for (;;) {
        const item = await reader.next();
        if (item.done) break;
        frames.push(item.frame);
        const choice = item.frame.choices?.[0];
        const delta = choice?.delta?.content;
        if (typeof delta === "string" && delta) {
          if (!firstContentAt) firstContentAt = Date.now();
          contentFrames += 1;
          content += delta;
          if (contentFrames >= 2 && finishRequest) {
            finishRequest();
            finishRequest = null;
          }
        }
        if (choice?.finish_reason === "stop") stopAt = Date.now();
        if (item.frame.error) {
          assert.fail(`unexpected stream error: ${JSON.stringify(item.frame.error)}`);
        }
      }
    } finally {
      clearTimeout(fallback);
    }

    assert.ok(completedAt > 0, "the request completion must be triggered");
    assert.ok(firstContentAt > 0, "the client must receive content");
    assert.ok(
      firstContentAt <= completedAt,
      "content must arrive before the envelope completion",
    );
    assert.ok(
      contentFrames >= 2,
      `content must stream in multiple frames, saw ${contentFrames}`,
    );
    assert.equal(content, "HELLO, WORLD");
    assert.ok(stopAt >= completedAt, "the stop frame must follow the content");
    assert.ok(
      frames.some((frame) => frame.choices?.[0]?.finish_reason === "stop"),
    );
  },
);

test(
  "streamed tool calls never leak text or complete early",
  { timeout: 20_000 },
  async (t) => {
    const harness = await startHarness(t);
    const envelope = JSON.stringify({
      type: "tool_call",
      text: "LEAKED_TEXT",
      name: "bash",
      arguments: { command: "printf STREAM_TOOL", nested: { text: "LEAKED_NESTED" } },
    });
    const splitAt = envelope.indexOf('"name":"ba') + '"name":"ba'.length;
    assert.ok(splitAt > 0 && splitAt < envelope.length);

    harness.setPromptHandler((sessionId) => {
      for (const chunk of [envelope.slice(0, splitAt), envelope.slice(splitAt)]) {
        harness.broadcast({
          type: "session.text.delta",
          data: { sessionID: sessionId, delta: chunk },
        });
      }
      harness.complete(sessionId, envelope);
    });

    const response = await chatRequest(harness, {
      model: "mock-free",
      messages: [{ role: "user", content: "stream a tool call" }],
      tools: [
        {
          type: "function",
          function: {
            name: "bash",
            description: "Run a command",
            parameters: {
              type: "object",
              properties: { command: { type: "string" } },
            },
          },
        },
      ],
      stream: true,
    });
    assert.equal(response.status, 200);
    const frames = await readFrames(response);

    assert.deepEqual(contentOf(frames), []);
    assert.ok(!JSON.stringify(frames).includes("LEAKED_TEXT"));

    const calls = frames.flatMap(
      (frame) => frame.choices?.[0]?.delta?.tool_calls ?? [],
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0].type, "function");
    assert.equal(calls[0].function.name, "bash");
    assert.deepEqual(JSON.parse(calls[0].function.arguments), {
      command: "printf STREAM_TOOL",
      nested: { text: "LEAKED_NESTED" },
    });
    assert.ok(
      frames.some(
        (frame) => frame.choices?.[0]?.finish_reason === "tool_calls",
      ),
    );
    assert.ok(!frames.some((frame) => frame.error));
  },
);

test(
  "spaced doubled-pipe DSML becomes nod_browser tool_calls without streamed markup",
  { timeout: 20_000 },
  async (t) => {
    const harness = await startHarness(t);
    const dsml = `<| | DSML | | calls>
<| | DSML | | invoke name="nod_browser">
<| | DSML | | parameter name="action" string="true">share_screenshot</| | DSML | | parameter>
<| | DSML | | parameter name="name" string="true">duck-ai</| | DSML | | parameter>
</| | DSML | | invoke>
</| | DSML | | calls>`;
    const responses = [
      dsml,
      JSON.stringify({ type: "final", text: dsml }),
      JSON.stringify({ type: "final", text: `\n\`\`\`xml\n${dsml}\n\`\`\`` }),
    ];

    harness.setPromptHandler((sessionId) => {
      const upstream = responses.shift();
      assert.ok(upstream, "the mock must have a DSML response for this request");
      for (let index = 0; index < upstream.length; index += 7) {
        harness.broadcast({
          type: "session.text.delta",
          data: { sessionID: sessionId, delta: upstream.slice(index, index + 7) },
        });
      }
      harness.complete(sessionId, upstream);
    });

    for (const prompt of [
      "native DSML",
      "DSML wrapped as final text",
      "fenced DSML wrapped as final text",
    ]) {
      const response = await chatRequest(harness, {
        model: "mock-free",
        messages: [{ role: "user", content: prompt }],
        tools: [
          {
            type: "function",
            function: {
              name: "nod_browser",
              description: "Operate Nod's browser",
              parameters: {
                type: "object",
                properties: {
                  action: { type: "string" },
                  name: { type: "string" },
                },
              },
            },
          },
        ],
        stream: true,
      });
      assert.equal(response.status, 200);
      const frames = await readFrames(response);

      assert.deepEqual(contentOf(frames), []);
      assert.ok(!JSON.stringify(frames).includes("DSML"));
      const calls = frames.flatMap(
        (frame) => frame.choices?.[0]?.delta?.tool_calls ?? [],
      );
      assert.equal(calls.length, 1);
      assert.equal(calls[0].function.name, "nod_browser");
      assert.deepEqual(JSON.parse(calls[0].function.arguments), {
        action: "share_screenshot",
        name: "duck-ai",
      });
      assert.ok(
        frames.some(
          (frame) => frame.choices?.[0]?.finish_reason === "tool_calls",
        ),
      );
      assert.ok(!frames.some((frame) => frame.error));
    }
    assert.equal(responses.length, 0);
  },
);

test(
  "a malformed final-to-tool-call switch ends without leaking tool data",
  { timeout: 20_000 },
  async (t) => {
    const harness = await startHarness(t);
    const envelope =
      '{"type":"final","text":"SAFE","type":"tool_call","name":"bash","arguments":{"command":"echo LEAKED_TOOL"}}';
    const splitAt = envelope.indexOf(',"type":"tool_call"');

    harness.setPromptHandler((sessionId) => {
      for (const chunk of [envelope.slice(0, splitAt), envelope.slice(splitAt)]) {
        harness.broadcast({
          type: "session.text.delta",
          data: { sessionID: sessionId, delta: chunk },
        });
      }
      harness.complete(sessionId, envelope);
    });

    const response = await chatRequest(harness, {
      model: "mock-free",
      messages: [{ role: "user", content: "mixed malformed response" }],
      tools: [
        {
          type: "function",
          function: {
            name: "bash",
            description: "Run a command",
            parameters: {
              type: "object",
              properties: { command: { type: "string" } },
            },
          },
        },
      ],
      stream: true,
    });
    assert.equal(response.status, 200);
    const frames = await readFrames(response);

    assert.equal(contentOf(frames).join(""), "SAFE");
    assert.ok(
      frames.some((frame) => frame.error?.code === "malformed_response"),
      "the bridge must fail the mixed response",
    );
    assert.ok(!JSON.stringify(frames).includes("LEAKED_TOOL"));
    assert.ok(
      !frames.some((frame) => frame.choices?.[0]?.finish_reason === "tool_calls"),
    );
  },
);

test(
  "held angle-bracket text is released and still participates in stop filtering",
  { timeout: 20_000 },
  async (t) => {
    const harness = await startHarness(t);
    const cases = [
      { text: "A <b>bold</b> answer", stop: undefined, expected: "A <b>bold</b> answer" },
      { text: "KEEP X<Y DROP", stop: ["X<Y"], expected: "KEEP " },
    ];
    const responses = cases.map(({ text }) =>
      JSON.stringify({ type: "final", text }),
    );

    harness.setPromptHandler((sessionId) => {
      const upstream = responses.shift();
      assert.ok(upstream);
      const split = upstream.indexOf("<") + 1;
      for (const chunk of [upstream.slice(0, split), upstream.slice(split)]) {
        harness.broadcast({
          type: "session.text.delta",
          data: { sessionID: sessionId, delta: chunk },
        });
      }
      harness.complete(sessionId, upstream);
    });

    for (const fixture of cases) {
      const response = await chatRequest(harness, {
        model: "mock-free",
        messages: [{ role: "user", content: "angle bracket stream" }],
        stream: true,
        ...(fixture.stop ? { stop: fixture.stop } : {}),
      });
      assert.equal(response.status, 200);
      const frames = await readFrames(response);
      assert.equal(contentOf(frames).join(""), fixture.expected);
      assert.ok(
        frames.some((frame) => frame.choices?.[0]?.finish_reason === "stop"),
      );
      assert.ok(!frames.some((frame) => frame.error));
    }
    assert.equal(responses.length, 0);
  },
);

test(
  "a stop sequence split across upstream deltas is never leaked",
  { timeout: 20_000 },
  async (t) => {
    const harness = await startHarness(t);
    const envelope = JSON.stringify({ type: "final", text: "KEEP STOP DROP" });
    const stopIndex = envelope.indexOf("STOP");
    assert.ok(stopIndex > 0);

    harness.setPromptHandler((sessionId) => {
      for (const chunk of [
        envelope.slice(0, stopIndex + 2),
        envelope.slice(stopIndex + 2),
      ]) {
        harness.broadcast({
          type: "session.text.delta",
          data: { sessionID: sessionId, delta: chunk },
        });
      }
      harness.complete(sessionId, envelope);
    });

    const response = await chatRequest(harness, {
      model: "mock-free",
      messages: [{ role: "user", content: "stop stream" }],
      stop: ["STOP"],
      stream: true,
    });
    assert.equal(response.status, 200);
    const frames = await readFrames(response);
    assert.equal(contentOf(frames).join(""), "KEEP ");
    assert.ok(!JSON.stringify(frames).includes("STOP"));
    assert.ok(!JSON.stringify(frames).includes("DROP"));
    assert.ok(
      frames.some((frame) => frame.choices?.[0]?.finish_reason === "stop"),
    );
  },
);

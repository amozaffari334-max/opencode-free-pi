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

test(
  "zero-touch discovery and native XML tool-call recovery",
  { timeout: 30_000 },
  async () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-free-zero-touch-"));
    const agentDir = path.join(temporary, "agent");
    const projectDir = path.join(temporary, "project");
    const logFile = path.join(temporary, "bridge.log");
    const serviceFile = path.join(temporary, "service.json");
    const key = "test-key";

    fs.mkdirSync(agentDir, { recursive: true });

    const sessionCreates = [];
    const generates = [];
    let nextText = '{"type":"final","text":"OK"}';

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
      {
        providerID: "opencode",
        modelID: "plain-free",
        name: "Plain",
        cost: [],
        limit: { context: 65536, output: 8192 },
        variants: [],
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
          return json(response, 200, { data: { id: `session-${sessionCreates.length}` } });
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
              text: nextText,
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
      const auth = { authorization: `Bearer ${key}` };

      const modelsResponse = await fetch(`http://127.0.0.1:${bridgePort}/models`, {
        headers: auth,
      });
      assert.equal(modelsResponse.status, 200);
      const modelsBody = await modelsResponse.json();
      assert.equal(modelsBody.data.length, 5);
      assert.deepEqual(
        modelsBody.data
          .filter((model) => model.alias)
          .map((model) => model.id),
        [
          "mock-reasoner-free-low",
          "mock-reasoner-free-high",
          "mock-reasoner-free-max",
        ],
      );

      const reasoner = modelsBody.data.find((model) => model.id === "mock-reasoner-free");
      const plain = modelsBody.data.find((model) => model.id === "plain-free");
      assert.equal(reasoner.reasoning, true);
      assert.deepEqual(reasoner.status, { value: "loaded" });
      assert.deepEqual(reasoner.meta, { n_ctx: 200000, n_ctx_train: 200000 });
      assert.deepEqual(reasoner.architecture, {
        input_modalities: ["text"],
        output_modalities: ["text"],
        modality: "text->text",
      });
      assert.equal(plain.reasoning, false);

      const propsReasoner = await fetch(
        `http://127.0.0.1:${bridgePort}/props?model=mock-reasoner-free`,
        { headers: auth },
      ).then((response) => response.json());
      assert.equal(propsReasoner.models_autoload, false);
      assert.match(propsReasoner.chat_template, /enable_thinking/);

      const propsPlain = await fetch(
        `http://127.0.0.1:${bridgePort}/props?model=plain-free`,
        { headers: auth },
      ).then((response) => response.json());
      assert.equal(propsPlain.chat_template, "");

      const propsNoAuth = await fetch(
        `http://127.0.0.1:${bridgePort}/props?model=mock-reasoner-free`,
      );
      assert.equal(propsNoAuth.status, 401);

      nextText = `<｜DSML｜ calls>
<｜DSML｜ invoke name="bash">
<｜DSML｜ parameter name="arguments" string="false">{"command":
 "printf DSML_OK"}</｜DSML｜
 parameter>
 <｜DSML｜ parameter name="name" string="true">bash</｜DSML｜
 parameter>
 </｜DSML｜ invoke>
 </｜DSML｜ calls>`;

      const chat = await fetch(`http://127.0.0.1:${bridgePort}/v1/chat/completions`, {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({
          model: "mock-reasoner-free",
          messages: [{ role: "user", content: "Run printf DSML_OK" }],
          tools: [
            {
              type: "function",
              function: {
                name: "bash",
                parameters: {
                  type: "object",
                  properties: { command: { type: "string" } },
                },
              },
            },
          ],
          chat_template_kwargs: { enable_thinking: true, preserve_thinking: true },
        }),
        signal: AbortSignal.timeout(10_000),
      });
      const chatBody = await chat.json();
      assert.equal(chat.status, 200, JSON.stringify(chatBody));
      assert.equal(chatBody.choices[0].finish_reason, "tool_calls");
      assert.equal(chatBody.choices[0].message.tool_calls[0].function.name, "bash");
      assert.deepEqual(
        JSON.parse(chatBody.choices[0].message.tool_calls[0].function.arguments),
        { command: "printf DSML_OK" },
      );
      assert.equal(sessionCreates[0].model.variant, "high");
      assert.equal(generates[0].reasoning_effort, "high");

      nextText = `<｜DSML｜ calls>\n<｜DSML｜ invoke name="bash">\n<｜DSML｜ parameter name="command" string="true">printf STREAM_DSML_OK</｜DSML｜ parameter>\n</｜DSML｜ invoke>\n</｜DSML｜ calls>`;
      const streamed = await fetch(`http://127.0.0.1:${bridgePort}/v1/chat/completions`, {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({
          model: "mock-reasoner-free",
          messages: [{ role: "user", content: "Run printf STREAM_DSML_OK" }],
          tools: [
            {
              type: "function",
              function: {
                name: "bash",
                parameters: {
                  type: "object",
                  properties: { command: { type: "string" } },
                },
              },
            },
          ],
          stream: true,
          chat_template_kwargs: { enable_thinking: false },
        }),
        signal: AbortSignal.timeout(10_000),
      });
      assert.equal(streamed.status, 200);
      const streamText = await streamed.text();
      const streamChunks = streamText
        .split("\n")
        .filter((line) => line.startsWith("data: "))
        .map((line) => line.slice("data: ".length))
        .filter((data) => data !== "[DONE]")
        .map((data) => JSON.parse(data));
      const streamedCall = streamChunks
        .flatMap((chunk) => chunk.choices?.[0]?.delta?.tool_calls || [])
        .find((call) => call.function?.name === "bash");
      assert.ok(streamedCall, streamText);
      assert.deepEqual(JSON.parse(streamedCall.function.arguments), {
        command: "printf STREAM_DSML_OK",
      });
      assert.ok(
        streamChunks.some(
          (chunk) => chunk.choices?.[0]?.finish_reason === "tool_calls",
        ),
      );
      assert.equal(sessionCreates[1].model.variant, undefined);
      assert.equal(generates[1].reasoning_effort, undefined);

      nextText = '{"type":"final","text":"THINKING_OFF"}';
      const offChat = await fetch(`http://127.0.0.1:${bridgePort}/v1/chat/completions`, {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({
          model: "mock-reasoner-free",
          messages: [{ role: "user", content: "Say THINKING_OFF" }],
          chat_template_kwargs: { enable_thinking: false, preserve_thinking: true },
        }),
        signal: AbortSignal.timeout(10_000),
      });
      const offBody = await offChat.json();
      assert.equal(offChat.status, 200, JSON.stringify(offBody));
      assert.equal(offBody.choices[0].message.content, "THINKING_OFF");
      assert.equal(sessionCreates[2].model.variant, undefined);
      assert.equal(generates[2].reasoning_effort, undefined);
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
  },
);

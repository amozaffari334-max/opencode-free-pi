#!/usr/bin/env node
/**
 * Remote smoke test for an exposed OpenCode Free bridge.
 *
 * Usage:
 *   OPENCODE_FREE_PUBLIC_URL=https://<id>.srv.us \
 *     node test/remote-smoke.mjs
 *
 * Optional:
 *   OPENCODE_FREE_LOCAL_URL   default http://127.0.0.1:8787
 *   OPENCODE_FREE_API_KEY     default read from the agent key file
 *   OPENCODE_FREE_API_KEY_FILE
 *   OPENCODE_FREE_TEST_MODEL  default deepseek-v4.1-flash-free
 *
 * This test sends a few chat completions, so it consumes a small amount of the
 * OpenCode free-tier quota. It is not part of `npm test`.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const publicRoot = normalizeRoot(
  process.env.OPENCODE_FREE_PUBLIC_URL ||
    readText(path.join(os.homedir(), ".pi", "agent", "srv.us-url")),
);
const localRoot = normalizeRoot(
  process.env.OPENCODE_FREE_LOCAL_URL || "http://127.0.0.1:8787",
);
const keyFile =
  process.env.OPENCODE_FREE_API_KEY_FILE ||
  path.join(os.homedir(), ".pi", "agent", "opencode-free-api-key");
const apiKey =
  String(process.env.OPENCODE_FREE_API_KEY || "").trim() ||
  readKey(keyFile);
const preferredModel =
  process.env.OPENCODE_FREE_TEST_MODEL || "deepseek-v4.1-flash-free";

if (!publicRoot) {
  console.error(
    "error: set OPENCODE_FREE_PUBLIC_URL or run start-remote.sh to create ~/.pi/agent/srv.us-url",
  );
  process.exit(2);
}
if (!apiKey) {
  console.error(`error: no API key in OPENCODE_FREE_API_KEY or ${keyFile}`);
  process.exit(2);
}

let passed = 0;
const failures = [];

function normalizeRoot(value) {
  if (!value) return "";
  return value.trim().replace(/\/+$/, "").replace(/\/v1$/, "");
}

function readText(file) {
  try {
    return fs.readFileSync(file, "utf8").trim();
  } catch {
    return "";
  }
}

function readKey(file) {
  return readText(file);
}

function check(name, condition, detail = "") {
  if (condition) {
    passed += 1;
    console.log(`PASS  ${name}${detail ? ` — ${detail}` : ""}`);
  } else {
    failures.push(name);
    console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

async function request(
  root,
  route,
  {
    method = "GET",
    auth = "none",
    headers = {},
    body,
    timeout = 20_000,
  } = {},
) {
  const requestHeaders = { ...headers };
  if (auth === "valid") {
    requestHeaders.authorization = `Bearer ${apiKey}`;
  } else if (auth === "wrong") {
    requestHeaders.authorization = "Bearer definitely-not-the-key";
  } else if (auth === "api-key") {
    requestHeaders["x-api-key"] = apiKey;
  }
  if (body !== undefined) {
    requestHeaders["content-type"] = "application/json";
  }

  const started = performance.now();
  try {
    const response = await fetch(`${root}${route}`, {
      method,
      headers: requestHeaders,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeout),
    });
    const text = await response.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // Streaming and non-JSON responses are expected in some tests.
    }
    return {
      status: response.status,
      headers: response.headers,
      text,
      json,
      ms: Math.round(performance.now() - started),
    };
  } catch (error) {
    return {
      status: 0,
      headers: new Headers(),
      text: "",
      json: null,
      ms: Math.round(performance.now() - started),
      error: error.message,
    };
  }
}

function parseSse(text) {
  const events = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    const lines = block.split(/\r?\n/);
    const data = lines
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .join("\n");
    if (data) events.push(data);
  }
  return events;
}

function chatBody(model, prompt, tools) {
  return {
    model,
    messages: [{ role: "user", content: prompt }],
    stream: false,
    ...(tools ? { tools } : {}),
  };
}

console.log(`Local:  ${localRoot}`);
console.log(`Public: ${publicRoot}`);
console.log("");

// Health and authentication.
const localHealthNoAuth = await request(localRoot, "/health");
check(
  "local /health rejects a missing token",
  localHealthNoAuth.status === 401,
  `HTTP ${localHealthNoAuth.status}`,
);

const localHealth = await request(localRoot, "/health", { auth: "valid" });
check(
  "local /health accepts the token",
  localHealth.status === 200 && localHealth.json?.bridge === "opencode-free",
  `HTTP ${localHealth.status}`,
);

const publicHealthNoAuth = await request(publicRoot, "/health");
check(
  "public /health rejects a missing token",
  publicHealthNoAuth.status === 401 &&
    publicHealthNoAuth.json?.error?.code === "invalid_api_key",
  `HTTP ${publicHealthNoAuth.status}`,
);
check(
  "public 401 includes WWW-Authenticate",
  /^Bearer\b/i.test(publicHealthNoAuth.headers.get("www-authenticate") || ""),
  publicHealthNoAuth.headers.get("www-authenticate") || "missing",
);

const publicHealthWrong = await request(publicRoot, "/health", {
  auth: "wrong",
});
check(
  "public /health rejects a wrong token",
  publicHealthWrong.status === 401,
  `HTTP ${publicHealthWrong.status}`,
);

const publicHealth = await request(publicRoot, "/health", { auth: "valid" });
check(
  "public /health accepts the token",
  publicHealth.status === 200 &&
    publicHealth.json?.bridge === "opencode-free" &&
    publicHealth.json?.authRequired === true,
  `HTTP ${publicHealth.status}, authRequired=${publicHealth.json?.authRequired}`,
);
check(
  "public health routes to the same bridge process",
  publicHealth.json?.pid === localHealth.json?.pid,
  `local pid=${localHealth.json?.pid}, public pid=${publicHealth.json?.pid}`,
);
check(
  "OpenCode server is reachable from the bridge",
  publicHealth.json?.opencode === true,
  `service=${publicHealth.json?.serviceUrl || "unknown"}`,
);
check(
  "health response is not cacheable",
  (publicHealth.headers.get("cache-control") || "").includes("no-store"),
  publicHealth.headers.get("cache-control") || "missing",
);

const publicHealthApiKey = await request(publicRoot, "/health", {
  auth: "api-key",
});
check(
  "public /health accepts x-api-key",
  publicHealthApiKey.status === 200,
  `HTTP ${publicHealthApiKey.status}`,
);

// Model discovery.
const publicModelsNoAuth = await request(publicRoot, "/v1/models");
check(
  "public /v1/models rejects a missing token",
  publicModelsNoAuth.status === 401,
  `HTTP ${publicModelsNoAuth.status}`,
);

const publicModels = await request(publicRoot, "/v1/models", {
  auth: "valid",
});
const localModels = await request(localRoot, "/v1/models", {
  auth: "valid",
});
const publicIds = Array.isArray(publicModels.json?.data)
  ? publicModels.json.data.map((model) => model.id).sort()
  : [];
const localIds = Array.isArray(localModels.json?.data)
  ? localModels.json.data.map((model) => model.id).sort()
  : [];
check(
  "public /v1/models returns a live catalog",
  publicModels.status === 200 && publicIds.length > 0,
  `HTTP ${publicModels.status}, ${publicIds.length} model(s)`,
);
check(
  "public catalog matches the local bridge",
  publicIds.length > 0 && JSON.stringify(publicIds) === JSON.stringify(localIds),
  `${publicIds.length} public / ${localIds.length} local`,
);
check(
  "models expose context and output limits under common aliases",
  (publicModels.json?.data || []).every(
    (model) =>
      typeof model.context_window === "number" &&
      typeof model.context_length === "number" &&
      typeof model.max_model_len === "number" &&
      typeof model.max_input_tokens === "number" &&
      typeof model.max_tokens === "number" &&
      typeof model.max_output_tokens === "number" &&
      typeof model.max_completion_tokens === "number" &&
      typeof model.top_provider?.context_length === "number",
  ),
);

const models = publicModels.json?.data || [];
const model =
  models.find((entry) => entry.id === preferredModel) ||
  models.find((entry) => entry.capabilities?.tools) ||
  models[0];
const modelId = model?.id;

// Model retrieval.
if (modelId) {
  const modelNoAuth = await request(
    publicRoot,
    `/v1/models/${encodeURIComponent(modelId)}`,
  );
  check(
    "public /v1/models/{id} rejects a missing token",
    modelNoAuth.status === 401,
    `HTTP ${modelNoAuth.status}`,
  );

  const modelOne = await request(
    publicRoot,
    `/v1/models/${encodeURIComponent(modelId)}`,
    { auth: "valid" },
  );
  check(
    "public /v1/models/{id} returns the model",
    modelOne.status === 200 &&
      modelOne.json?.id === modelId &&
      modelOne.json?.max_output_tokens === model.max_output_tokens,
    `HTTP ${modelOne.status}, id=${modelOne.json?.id || "missing"}`,
  );

  const modelMissing = await request(
    publicRoot,
    "/v1/models/not-a-real-model",
    { auth: "valid" },
  );
  check(
    "unknown model retrieve returns 404 model_not_found",
    modelMissing.status === 404 &&
      modelMissing.json?.error?.code === "model_not_found",
    `HTTP ${modelMissing.status}`,
  );
}

// Parameter validation does not consume quota.
const invalidChoices = await request(publicRoot, "/v1/chat/completions", {
  method: "POST",
  auth: "valid",
  body: {
    ...chatBody(modelId, "Reply with exactly: UNREACHABLE"),
    n: 2,
  },
});
check(
  "n greater than one returns 400 unsupported_parameter",
  invalidChoices.status === 400 &&
    invalidChoices.json?.error?.code === "unsupported_parameter",
  `HTTP ${invalidChoices.status}`,
);

// Chat authentication and routing.
const chatNoAuth = await request(publicRoot, "/v1/chat/completions", {
  method: "POST",
  body: chatBody(modelId, "Reply with exactly: UNREACHABLE"),
  timeout: 190_000,
});
check(
  "public /v1/chat/completions rejects a missing token",
  chatNoAuth.status === 401,
  `HTTP ${chatNoAuth.status}`,
);

const chatWrong = await request(publicRoot, "/v1/chat/completions", {
  method: "POST",
  auth: "wrong",
  body: chatBody(modelId, "Reply with exactly: UNREACHABLE"),
  timeout: 190_000,
});
check(
  "public /v1/chat/completions rejects a wrong token",
  chatWrong.status === 401,
  `HTTP ${chatWrong.status}`,
);

// Native tools stay suppressed while declared, so the bridge must return text.
const tools = [
  {
    type: "function",
    function: {
      name: "read",
      description: "Read a file",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
    },
  },
];
const chat = await request(publicRoot, "/v1/chat/completions", {
  method: "POST",
  auth: "valid",
  body: chatBody(modelId, "Reply with exactly: SRVUS_OK", tools),
  timeout: 190_000,
});
const chatContent = chat.json?.choices?.[0]?.message?.content;
check(
  "public non-streaming chat completes",
  chat.status === 200 &&
    chatContent === "SRVUS_OK" &&
    chat.json?.choices?.[0]?.finish_reason === "stop",
  `HTTP ${chat.status}, content=${JSON.stringify(chatContent)}, ${chat.ms}ms`,
);
check(
  "chat response includes usage",
  (chat.json?.usage?.total_tokens || 0) > 0,
  `total_tokens=${chat.json?.usage?.total_tokens ?? "missing"}`,
);
check(
  "chat with declared tools still returns text",
  chat.status === 200 &&
    !chat.json?.choices?.[0]?.message?.tool_calls,
  `HTTP ${chat.status}`,
);

// Streaming through the tunnel.
const stream = await request(publicRoot, "/v1/chat/completions", {
  method: "POST",
  auth: "valid",
  headers: { accept: "text/event-stream" },
  body: {
    ...chatBody(modelId, "Reply with exactly: STREAM_OK"),
    stream: true,
  },
  timeout: 190_000,
});
const events = parseSse(stream.text);
const streamedContent = events
  .filter((event) => event !== "[DONE]")
  .map((event) => {
    try {
      return JSON.parse(event)?.choices?.[0]?.delta?.content || "";
    } catch {
      return "";
    }
  })
  .join("");
check(
  "public streaming chat completes",
  stream.status === 200 &&
    streamedContent.includes("STREAM_OK") &&
    events.includes("[DONE]"),
  `HTTP ${stream.status}, ${events.length} event(s), ${stream.ms}ms`,
);

// OpenAI protocol extras: JSON mode and stop sequences.
const jsonMode = await request(publicRoot, "/v1/chat/completions", {
  method: "POST",
  auth: "valid",
  body: {
    ...chatBody(modelId, "Return a JSON object with the key ok set to true."),
    response_format: { type: "json_object" },
    max_tokens: 64,
  },
  timeout: 190_000,
});
const jsonContent = jsonMode.json?.choices?.[0]?.message?.content;
let jsonParsed = null;
try {
  jsonParsed = JSON.parse(jsonContent);
} catch {
  // The check below reports the raw content.
}
check(
  "response_format json_object returns parseable JSON",
  jsonMode.status === 200 &&
    jsonParsed?.ok === true,
  `HTTP ${jsonMode.status}, content=${JSON.stringify(jsonContent)}`,
);

const stop = await request(publicRoot, "/v1/chat/completions", {
  method: "POST",
  auth: "valid",
  body: {
    ...chatBody(modelId, "Reply with exactly: BEFORE_AFTER"),
    stop: ["_AFTER"],
  },
  timeout: 190_000,
});
const stopContent = stop.json?.choices?.[0]?.message?.content;
check(
  "stop sequences truncate the final answer",
  stop.status === 200 &&
    stopContent === "BEFORE" &&
    stop.json?.choices?.[0]?.finish_reason === "stop",
  `HTTP ${stop.status}, content=${JSON.stringify(stopContent)}`,
);

// Auth is evaluated before routing, so unknown paths do not leak their status.
const unknownNoAuth = await request(publicRoot, "/v1/not-a-route");
check(
  "unknown routes require auth",
  unknownNoAuth.status === 401,
  `HTTP ${unknownNoAuth.status}`,
);
const unknown = await request(publicRoot, "/v1/not-a-route", {
  auth: "valid",
});
check(
  "unknown routes return 404 after auth",
  unknown.status === 404,
  `HTTP ${unknown.status}`,
);
const preflight = await request(publicRoot, "/v1/chat/completions", {
  method: "OPTIONS",
  headers: {
    origin: "https://example.test",
    "access-control-request-method": "POST",
  },
});
check(
  "CORS preflight is allowed without a token",
  preflight.status === 204,
  `HTTP ${preflight.status}`,
);

// Repeated requests over the tunnel.
const sequential = [];
for (let index = 0; index < 20; index += 1) {
  sequential.push(await request(publicRoot, "/health", { auth: "valid" }));
}
check(
  "20 sequential health requests succeed",
  sequential.every((response) => response.status === 200),
  summarizeStatuses(sequential),
);

const concurrent = await Promise.all(
  Array.from({ length: 20 }, () =>
    request(publicRoot, "/health", { auth: "valid" }),
  ),
);
check(
  "20 concurrent health requests succeed",
  concurrent.every((response) => response.status === 200),
  summarizeStatuses(concurrent),
);

const healthTimes = [...sequential, ...concurrent]
  .map((response) => response.ms)
  .sort((left, right) => left - right);
check(
  "health latency stays reasonable",
  healthTimes[0] >= 0 && healthTimes[healthTimes.length - 1] < 10_000,
  `min=${healthTimes[0]}ms median=${healthTimes[Math.floor(healthTimes.length / 2)]}ms max=${healthTimes[healthTimes.length - 1]}ms`,
);

function summarizeStatuses(responses) {
  const counts = new Map();
  for (const response of responses) {
    const label = response.error ? `error:${response.error}` : String(response.status);
    counts.set(label, (counts.get(label) || 0) + 1);
  }
  return [...counts.entries()]
    .map(([status, count]) => `${status} x${count}`)
    .join(", ");
}

console.log("");
console.log(`Result: ${passed} passed, ${failures.length} failed`);
if (failures.length > 0) {
  console.log(`Failed checks: ${failures.join("; ")}`);
  process.exitCode = 1;
}

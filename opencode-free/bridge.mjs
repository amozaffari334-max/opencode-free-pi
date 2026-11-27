#!/usr/bin/env node
/**
 * OpenCode Free bridge: a tiny, dependency-free OpenAI-compatible endpoint
 * backed by a locally running OpenCode server.
 *
 * Pi speaks OpenAI Chat Completions to this process. This process discovers the
 * trusted local OpenCode server from ~/.local/state/opencode/service.json,
 * creates an inference-only session, and translates the response back to
 * OpenAI SSE. Pi executes every tool call; OpenCode only performs inference.
 */

import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";

import {
  BRIDGE_BIND_HOST,
  BRIDGE_PORT,
  BRIDGE_VERSION,
  applyStopSequence,
  bridgeProjectConfig,
  buildPrompt,
  discoverModels,
  fetchModels,
  formatServerError,
  isAuthorized,
  isFreeModel,
  isRateLimitError,
  isReasoningRejection,
  normalizeThinkingLevel,
  openaiError,
  opencodeFetch,
  parseModelOutput,
  readService,
  resolveApiKey,
  resolveVariantWithFallback,
  toOpenAIModel,
  toOpenAIUsage,
  variantLabels,
} from "./lib.mjs";

const AGENT_DIR =
  process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
const LOG_FILE =
  process.env.OPENCODE_FREE_LOG ||
  path.join(AGENT_DIR, "opencode-free-bridge.log");
const PID_FILE = path.join(AGENT_DIR, "opencode-free-bridge.pid");
const PROJECT_DIR =
  process.env.OPENCODE_FREE_PROJECT_DIR ||
  path.join(AGENT_DIR, "opencode-free-project");
const AUTH = resolveApiKey(AGENT_DIR);
const API_KEY = AUTH.key;
const LOOPBACK_BINDS = new Set(["127.0.0.1", "localhost", "::1"]);
const LOOPBACK_ONLY = LOOPBACK_BINDS.has(BRIDGE_BIND_HOST);
const DEBUG = process.env.OPENCODE_FREE_DEBUG === "1";
const GENERATE_TIMEOUT_MS = Number(process.env.OPENCODE_FREE_TIMEOUT_MS || 180000);
const RETRY_EMPTY = process.env.OPENCODE_FREE_RETRY_EMPTY !== "0";
const EGRESS_PROXY =
  process.env.OPENCODE_FREE_EGRESS_PROXY ||
  process.env.HTTPS_PROXY ||
  process.env.HTTP_PROXY ||
  null;
const ROTATE_ON_429 = process.env.OPENCODE_FREE_ROTATE_ON_429 !== "0";
const OUC_BIN = process.env.OPENCODE_FREE_OUC_BIN || "ouc";
let lastRotationAt = 0;
let rotationPromise = null;

function log(level, message) {
  const line = `${new Date().toISOString()} [${level}] ${message}\n`;
  try {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    fs.appendFileSync(LOG_FILE, line);
  } catch {
    // Logging must never break a request.
  }
  if (DEBUG || level === "ERROR") {
    try {
      process.stderr.write(line);
    } catch {
      // Ignore stderr failures.
    }
  }
}

function runCommand(command, args, timeoutMs = 75000) {
  return new Promise((resolve) => {
    let output = "";
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    let child;
    try {
      child = spawn(command, args, {
        stdio: ["ignore", "pipe", "pipe"],
        env: process.env,
      });
    } catch (error) {
      resolve({ ok: false, output: error.message });
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore.
      }
      finish({ ok: false, output: `${output}\nrotation timed out` });
    }, timeoutMs);
    child.stdout.on("data", (chunk) => {
      output += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      output += chunk.toString();
    });
    child.on("error", (error) => finish({ ok: false, output: error.message }));
    child.on("close", (code) => finish({ ok: code === 0, output }));
  });
}

/**
 * Ask OpenCode Unlimited for a fresh WARP/Psiphon egress address.
 *
 * The bridge retries a rate-limited generation once after this succeeds. OUC's
 * own supervisor also watches OpenCode's log, so this is a fast path rather
 * than the only path. A short cooldown and a shared promise prevent a burst of
 * 429s from triggering several rotations at once.
 */
async function rotateEgress() {
  if (!ROTATE_ON_429) return false;
  if (rotationPromise) return rotationPromise;
  const now = Date.now();
  if (now - lastRotationAt < 30000) return false;

  rotationPromise = (async () => {
    log("INFO", "free-tier wall detected; requesting a fresh egress address");
    let result = await runCommand(OUC_BIN, ["hop", "--wait", "45"]);
    if (!result.ok && /permission|not permitted|access denied/i.test(result.output)) {
      result = await runCommand("sudo", ["-n", OUC_BIN, "hop", "--wait", "45"]);
    }
    lastRotationAt = Date.now();
    if (result.ok) {
      log("INFO", `egress rotated: ${result.output.trim().split("\n").slice(-3).join(" | ")}`);
      return true;
    }
    log(
      "WARN",
      `egress rotation failed: ${result.output.trim().split("\n").slice(-3).join(" | ") || "no output"}`,
    );
    return false;
  })().finally(() => {
    rotationPromise = null;
  });
  return rotationPromise;
}

function setCors(response) {
  response.setHeader("access-control-allow-origin", "*");
  response.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
  response.setHeader("access-control-allow-headers", "content-type, authorization");
}

function sendJson(response, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    ...extraHeaders,
  });
  response.end(body);
}

function requireApiKey(request, response) {
  if (isAuthorized(request.headers, API_KEY)) return true;
  const body = JSON.stringify(
    openaiError(
      "Missing or invalid API key. Send: Authorization: Bearer <OPENCODE_FREE_API_KEY>.",
      "invalid_api_key",
      "authentication_error",
    ),
  );
  response.writeHead(401, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    "www-authenticate": 'Bearer realm="opencode-free"',
  });
  response.end(body);
  return false;
}

function readBody(request, limit = 25 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error(`request body too large (${size} bytes)`));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      if (!text.trim()) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch (error) {
        reject(new Error(`invalid JSON request body: ${error.message}`));
      }
    });
    request.on("error", reject);
  });
}

/**
 * Split `model` into the OpenCode model ID and an optional thinking suffix.
 *
 * Pi normally resolves `provider/model:level` itself and sends reasoning_effort
 * separately, but direct OpenAI-compatible clients may put the level in the
 * model field. Supporting both keeps the bridge usable on its own.
 */
function parseModelField(value) {
  let id = String(value || "").trim();
  if (id.startsWith("opencode-free/")) id = id.slice("opencode-free/".length);
  if (id.startsWith("opencode/")) id = id.slice("opencode/".length);

  let thinkingLevel = null;
  const colon = id.lastIndexOf(":");
  if (colon > 0) {
    const suffix = id.slice(colon + 1).trim();
    if (suffix && !suffix.includes("/")) {
      thinkingLevel = normalizeThinkingLevel(suffix);
      id = id.slice(0, colon);
    }
  }

  return { modelId: id, thinkingLevel };
}

/**
 * Pi's built-in llama.cpp provider maps its only two available thinking levels
 * to `chat_template_kwargs.enable_thinking` (on/off). Other OpenAI-compatible
 * clients use the qwen, deepseek, or zai fields. Treat any "thinking enabled"
 * signal as Pi's default `medium`; the normal variant fallback then clamps it
 * to the nearest level the live model actually advertises.
 */
function thinkingFromBody(body) {
  const chatTemplate = body?.chat_template_kwargs;
  if (chatTemplate && typeof chatTemplate === "object" && "enable_thinking" in chatTemplate) {
    if (chatTemplate.enable_thinking === true) return "medium";
    if (chatTemplate.enable_thinking === false) return "off";
  }
  if (typeof body?.enable_thinking === "boolean") {
    return body.enable_thinking ? "medium" : "off";
  }
  if (body?.thinking && typeof body.thinking === "object") {
    if (body.thinking.type === "enabled") return "medium";
    if (body.thinking.type === "disabled") return "off";
  }
  return normalizeThinkingLevel(body?.reasoning?.effort);
}

function callId() {
  return "call_" + randomUUID().replace(/-/g, "").slice(0, 24);
}

function chunkText(text, size = 160) {
  const chunks = [];
  const characters = Array.from(text);
  for (let index = 0; index < characters.length; index += size) {
    chunks.push(characters.slice(index, index + size).join(""));
  }
  return chunks;
}

function sse(response, payload) {
  response.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function baseChunk(id, model) {
  return {
    id,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
  };
}

function writeStream(response, id, model, parsed, usage) {
  response.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });

  const base = baseChunk(id, model);
  sse(response, {
    ...base,
    choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
  });

  if (parsed.type === "tool_call" || parsed.type === "tool_calls") {
    const calls = parsed.type === "tool_call" ? [parsed] : parsed.calls;
    calls.forEach((call, index) => {
      sse(response, {
        ...base,
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index,
                  id: call.id || callId(),
                  type: "function",
                  function: {
                    name: call.name,
                    arguments: JSON.stringify(call.arguments ?? {}),
                  },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      });
    });
    sse(response, {
      ...base,
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
    });
  } else {
    for (const chunk of chunkText(parsed.text || "")) {
      sse(response, {
        ...base,
        choices: [{ index: 0, delta: { content: chunk }, finish_reason: null }],
      });
    }
    sse(response, {
      ...base,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    });
  }

  if (usage) {
    sse(response, { ...base, choices: [], usage });
  }
  response.write("data: [DONE]\n\n");
  response.end();
}

function writeCompletion(response, id, model, parsed, usage) {
  const isToolCall = parsed.type === "tool_call" || parsed.type === "tool_calls";
  const calls = isToolCall ? (parsed.type === "tool_call" ? [parsed] : parsed.calls) : [];
  const message = isToolCall
    ? {
        role: "assistant",
        content: null,
        tool_calls: calls.map((call) => ({
          id: call.id || callId(),
          type: "function",
          function: {
            name: call.name,
            arguments: JSON.stringify(call.arguments ?? {}),
          },
        })),
      }
    : { role: "assistant", content: parsed.text || "" };

  sendJson(response, 200, {
    id,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message,
        finish_reason: isToolCall ? "tool_calls" : "stop",
      },
    ],
    usage,
  });
}

let projectState = null;
let fallbackProjectDirectory = null;

function prepareInferenceProject(directory, content, modelCount) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, "opencode.json");
  if (!projectState || projectState.file !== file || projectState.content !== content) {
    const temporary = path.join(directory, `.opencode.json.${process.pid}.tmp`);
    fs.writeFileSync(temporary, content, { mode: 0o600 });
    fs.renameSync(temporary, file);
    projectState = { file, content };
    log(
      "INFO",
      `inference project ready at ${directory} (${modelCount} free model(s), tool_choice=none)`,
    );
  }
  return directory;
}

function temporaryProjectDirectory() {
  if (!fallbackProjectDirectory) {
    fallbackProjectDirectory = fs.mkdtempSync(
      path.join(os.tmpdir(), "opencode-free-bridge-"),
    );
  }
  return fallbackProjectDirectory;
}

/**
 * Prepare a dedicated OpenCode project whose config sets `tool_choice: "none"`
 * for every live free model. OpenCode loads project config for the session's
 * `location`, so this does not modify the user's global OpenCode config.
 */
function ensureInferenceProject(freeModels) {
  const config = bridgeProjectConfig(freeModels);
  const content = JSON.stringify(config, null, 2) + "\n";
  const modelCount = Object.keys(config.providers.opencode.models || {}).length;
  let lastError;

  try {
    return prepareInferenceProject(PROJECT_DIR, content, modelCount);
  } catch (error) {
    lastError = error;
  }

  try {
    return prepareInferenceProject(temporaryProjectDirectory(), content, modelCount);
  } catch (error) {
    lastError = error;
  }

  throw new Error(
    `Could not prepare the OpenCode inference project (${lastError?.message || lastError})`,
  );
}

async function createSession(service, model, variant, directory) {
  const modelRef = { id: model.modelID || model.id, providerID: model.providerID };
  if (variant) modelRef.variant = variant;

  const payload = {
    title: "Pi bridge inference",
    agent: "build",
    model: modelRef,
  };
  if (directory) payload.location = { directory };

  const response = await opencodeFetch(service, "/api/session", {
    method: "POST",
    body: JSON.stringify(payload),
  });
  if (!response.ok || !response.data?.data?.id) {
    const error = new Error(
      `OpenCode session creation failed (HTTP ${response.status}): ${formatServerError(response.data)}`,
    );
    error.status = response.status;
    error.data = response.data;
    throw error;
  }
  return response.data.data.id;
}

async function deleteSession(service, sessionId) {
  if (!sessionId) return;
  try {
    await opencodeFetch(service, `/api/session/${encodeURIComponent(sessionId)}`, {
      method: "DELETE",
      signal: AbortSignal.timeout(10000),
    });
  } catch {
    // Best-effort cleanup.
  }
}

/**
 * Delete inference sessions left behind by an earlier bridge process.
 *
 * Normal requests remove their session in `finally`. A crash or `SIGKILL`
 * skips that path, so the next bridge startup sweeps sessions by the title the
 * bridge alone assigns. This runs after the new process owns the port, which
 * avoids deleting sessions belonging to a second bridge that failed to bind.
 */
async function cleanupStaleSessions(service) {
  let sessions;
  try {
    const response = await opencodeFetch(service, "/api/session", {
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok || !Array.isArray(response.data?.data)) return;
    sessions = response.data.data.filter(
      (session) => session?.id && session.title === "Pi bridge inference",
    );
  } catch (error) {
    log("WARN", `startup session cleanup could not list sessions: ${error.message}`);
    return;
  }
  if (sessions.length === 0) return;

  let removed = 0;
  for (const session of sessions) {
    try {
      const response = await opencodeFetch(
        service,
        `/api/session/${encodeURIComponent(session.id)}`,
        { method: "DELETE", signal: AbortSignal.timeout(5000) },
      );
      if (response.ok) removed += 1;
    } catch {
      // Try the remaining sessions.
    }
  }
  log(
    "INFO",
    `startup session cleanup removed ${removed}/${sessions.length} leftover inference session(s)`,
  );
}

async function generate(service, sessionId, prompt, signal, reasoningEffort) {
  const payload = { prompt };
  if (reasoningEffort) payload.reasoning_effort = reasoningEffort;

  const response = await opencodeFetch(
    service,
    `/api/session/${encodeURIComponent(sessionId)}/generate`,
    {
      method: "POST",
      body: JSON.stringify(payload),
      signal,
    },
  );
  if (!response.ok) {
    const error = new Error(
      `OpenCode generation failed (HTTP ${response.status}): ${formatServerError(response.data)}`,
    );
    error.status = response.status;
    error.data = response.data;
    throw error;
  }
  return response.data?.data || {};
}

/**
 * Run one generation, rotating the egress address and retrying once when the
 * free-tier wall is hit. The caller keeps the returned session ID so cleanup
 * always targets the live session.
 */
async function generateWithRotation(
  service,
  sessionId,
  prompt,
  signal,
  reasoningEffort,
  model,
  variant,
  projectDirectory,
) {
  try {
    return {
      result: await generate(service, sessionId, prompt, signal, reasoningEffort),
      sessionId,
    };
  } catch (error) {
    if (!error.data || !isRateLimitError(error.data) || !(await rotateEgress())) {
      throw error;
    }

    await deleteSession(service, sessionId);
    const nextSessionId = await createSession(service, model, variant, projectDirectory);
    log("INFO", `rate limit retry on fresh egress; opencodeSession=${nextSessionId}`);
    return {
      result: await generate(service, nextSessionId, prompt, signal, reasoningEffort),
      sessionId: nextSessionId,
    };
  }
}

async function handleChat(request, response, body) {
  const requestId = "chatcmpl-" + randomUUID().replace(/-/g, "").slice(0, 24);
  const startedAt = Date.now();
  const parsedModel = parseModelField(body.model);
  const modelId = parsedModel.modelId;
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const toolChoiceNone = body.tool_choice === "none";
  const tools = !toolChoiceNone && Array.isArray(body.tools) ? body.tools : [];
  const wantsStream = body.stream === true;
  const responseFormat =
    body.response_format && typeof body.response_format === "object"
      ? body.response_format
      : null;
  const stop = body.stop;
  const requestedThinking =
    parsedModel.thinkingLevel ||
    normalizeThinkingLevel(body.thinking_level) ||
    normalizeThinkingLevel(body.reasoning_effort) ||
    thinkingFromBody(body);

  if (!modelId) {
    return sendJson(
      response,
      400,
      openaiError("Missing required field: model", "invalid_request_error", "invalid_request_error"),
    );
  }
  if (messages.length === 0) {
    return sendJson(
      response,
      400,
      openaiError("Missing required field: messages", "invalid_request_error", "invalid_request_error"),
    );
  }
  if (body.n !== undefined && (!Number.isInteger(body.n) || body.n < 1)) {
    return sendJson(
      response,
      400,
      openaiError("n must be a positive integer", "invalid_request_error", "invalid_request_error", "n"),
    );
  }
  if (body.n !== undefined && body.n > 1) {
    return sendJson(
      response,
      400,
      openaiError(
        "This bridge supports one choice per request (n=1).",
        "unsupported_parameter",
        "invalid_request_error",
        "n",
      ),
    );
  }
  for (const field of ["max_tokens", "max_completion_tokens"]) {
    const value = body[field];
    if (value !== undefined && (!Number.isInteger(value) || value < 1)) {
      return sendJson(
        response,
        400,
        openaiError(
          `${field} must be a positive integer`,
          "invalid_request_error",
          "invalid_request_error",
          field,
        ),
      );
    }
  }
  if (
    stop !== undefined &&
    typeof stop !== "string" &&
    !(Array.isArray(stop) && stop.every((entry) => typeof entry === "string"))
  ) {
    return sendJson(
      response,
      400,
      openaiError(
        "stop must be a string or an array of strings",
        "invalid_request_error",
        "invalid_request_error",
        "stop",
      ),
    );
  }
  if (responseFormat) {
    if (!["text", "json_object", "json_schema"].includes(responseFormat.type)) {
      return sendJson(
        response,
        400,
        openaiError(
          `Unsupported response_format.type "${responseFormat.type}"`,
          "unsupported_parameter",
          "invalid_request_error",
          "response_format.type",
        ),
      );
    }
    if (
      responseFormat.type === "json_schema" &&
      (!responseFormat.json_schema ||
        typeof responseFormat.json_schema !== "object" ||
        typeof responseFormat.json_schema.schema !== "object")
    ) {
      return sendJson(
        response,
        400,
        openaiError(
          "response_format.json_schema.schema must be an object",
          "invalid_request_error",
          "invalid_request_error",
          "response_format.json_schema",
        ),
      );
    }
  }

  log(
    "INFO",
    `request ${requestId} model=${modelId} messages=${messages.length} tools=${tools.length} stream=${wantsStream}`,
  );

  let service;
  try {
    service = readService();
  } catch (error) {
    log("ERROR", `request ${requestId} service unavailable: ${error.message}`);
    return sendJson(
      response,
      503,
      openaiError(error.message, "service_unavailable", "server_error"),
    );
  }

  let catalog;
  try {
    catalog = await fetchModels(service);
  } catch (error) {
    log("ERROR", `request ${requestId} catalog failed: ${error.message}`);
    return sendJson(
      response,
      502,
      openaiError(
        `${error.message}. The bridge discovered ${service.url} but could not read its model catalog.`,
        "catalog_unavailable",
        "server_error",
      ),
    );
  }

  const freeModels = catalog.filter(isFreeModel);
  const model = freeModels.find(
    (candidate) =>
      candidate.providerID === "opencode" &&
      (candidate.modelID === modelId || candidate.id === modelId),
  );
  if (!model) {
    const available = freeModels.map((candidate) => candidate.modelID || candidate.id);
    log("ERROR", `request ${requestId} unknown or non-free model ${modelId}`);
    return sendJson(
      response,
      404,
      openaiError(
        `Unknown free model "${modelId}". Available free models: ${available.join(", ") || "(none)"}`,
        "model_not_found",
        "invalid_request_error",
        "model",
      ),
    );
  }

  let projectDirectory;
  try {
    projectDirectory = ensureInferenceProject(freeModels);
  } catch (error) {
    log("ERROR", `request ${requestId} ${error.message}`);
    return sendJson(
      response,
      503,
      openaiError(error.message, "inference_project_unavailable", "server_error"),
    );
  }

  const availableToolNames = new Set(
    tools.map((tool) => tool?.function?.name || tool?.name).filter(Boolean),
  );
  const prompt = buildPrompt(messages, tools, { responseFormat });
  log(
    "INFO",
    `request ${requestId} resolved model=${model.modelID || model.id} provider=${model.providerID} promptChars=${prompt.length} toolNames=${[...availableToolNames].join(",") || "(none)"}`,
  );

  const resolution = resolveVariantWithFallback(model, requestedThinking);
  if (requestedThinking && !resolution) {
    const available = variantLabels(model);
    log(
      "ERROR",
      `request ${requestId} unsupported thinking level "${requestedThinking}" for ${model.modelID || model.id}; variants=${available.join(",") || "(none)"}`,
    );
    return sendJson(
      response,
      400,
      openaiError(
        `Thinking level "${requestedThinking}" is not available for "${model.modelID || model.id}". Available variants: ${available.join(", ") || "(none)"}.`,
        "unsupported_thinking_level",
        "invalid_request_error",
        "reasoning_effort",
      ),
    );
  }
  if (resolution?.clamped) {
    const target = resolution.fallbackLevel
      ? `"${resolution.fallbackLevel}"`
      : "the model default";
    log(
      "WARN",
      `request ${requestId} reasoning level "${requestedThinking}" is not available for ${model.modelID || model.id}; clamping to ${target}`,
    );
  }

  let reasoningEffort = resolution?.effort ?? null;
  let variant = resolution?.variant;
  log(
    "INFO",
    `request ${requestId} thinking=${requestedThinking ?? "default"} reasoning_effort=${reasoningEffort ?? "off"} variant=${variant ?? "default"}`,
  );
  if (DEBUG) {
    log(
      "DEBUG",
      `request ${requestId} reasoning_effort: '${reasoningEffort ?? ""}' variant: '${variant ?? ""}'`,
    );
  }

  const abortController = new AbortController();
  const timeout = setTimeout(() => {
    abortController.abort(new Error("OpenCode generation timed out"));
  }, GENERATE_TIMEOUT_MS);

  let sessionId;
  try {
    try {
      sessionId = await createSession(service, model, variant, projectDirectory);
    } catch (error) {
      if (variant && isReasoningRejection(error)) {
        log(
          "WARN",
          `request ${requestId} OpenCode rejected variant "${variant}" (${formatServerError(error.data)}); retrying once without reasoning_effort`,
        );
        if (DEBUG) {
          log("DEBUG", `request ${requestId} retry reasoning_effort: '(omitted)'`);
        }
        variant = undefined;
        reasoningEffort = null;
        sessionId = await createSession(service, model, undefined, projectDirectory);
      } else {
        throw error;
      }
    }
    log("INFO", `request ${requestId} opencodeSession=${sessionId} project=${projectDirectory}`);

    let result;
    try {
      const generation = await generateWithRotation(
        service,
        sessionId,
        prompt,
        abortController.signal,
        reasoningEffort,
        model,
        variant,
        projectDirectory,
      );
      result = generation.result;
      sessionId = generation.sessionId;
    } catch (error) {
      if (reasoningEffort && isReasoningRejection(error)) {
        log(
          "WARN",
          `request ${requestId} OpenCode rejected reasoning_effort "${reasoningEffort}" (${formatServerError(error.data)}); retrying once without reasoning_effort`,
        );
        if (DEBUG) {
          log("DEBUG", `request ${requestId} retry reasoning_effort: '(omitted)'`);
        }
        await deleteSession(service, sessionId);
        reasoningEffort = null;
        variant = undefined;
        sessionId = await createSession(service, model, undefined, projectDirectory);
        const generation = await generateWithRotation(
          service,
          sessionId,
          prompt,
          abortController.signal,
          null,
          model,
          undefined,
          projectDirectory,
        );
        result = generation.result;
        sessionId = generation.sessionId;
      } else {
        throw error;
      }
    }

    let text = String(result.text || "");
    if (!text.trim() && RETRY_EMPTY) {
      log("WARN", `request ${requestId} empty response; retrying once with a protocol reminder`);
      const retryPrompt = `REMINDER: Native tools are disabled. Your previous response was empty. You must output exactly one JSON object now. Do not call native tools. Do not execute anything. Do not emit XML, DSML, <｜DSML｜ ...>, <tool_call>, or any other tool-call markup. Return either {"type":"final","text":"..."} or {"type":"tool_call","name":"...","arguments":{...}}.\n\n${prompt}`;
      const generation = await generateWithRotation(
        service,
        sessionId,
        retryPrompt,
        abortController.signal,
        reasoningEffort,
        model,
        variant,
        projectDirectory,
      );
      result = generation.result;
      sessionId = generation.sessionId;
      text = String(result.text || "");
    }

    const usage = toOpenAIUsage(result.tokens);
    let parsed = parseModelOutput(text, availableToolNames);
    if (parsed.type === "final") {
      parsed = { ...parsed, text: applyStopSequence(parsed.text, stop) };
    }
    const recoveredXml =
      parsed.type !== "final" &&
      parsed.type !== "empty" &&
      /DSML|<tool_call\b|<function_call\b|<invoke\b/i.test(text);
    if (recoveredXml) {
      log(
        "WARN",
        `request ${requestId} recovered native XML/DSML tool call from model text`,
      );
    }
    log(
      "INFO",
      `request ${requestId} response type=${parsed.type} chars=${(parsed.text || "").length} tools=${parsed.type === "tool_call" ? parsed.name : parsed.type === "tool_calls" ? parsed.calls.map((call) => call.name).join(",") : ""}${recoveredXml ? " via=xml" : ""} durationMs=${Date.now() - startedAt}`,
    );
    if (DEBUG) {
      log("DEBUG", `request ${requestId} response preview=${JSON.stringify(text.slice(0, 500))}`);
    }

    if (parsed.type === "empty") {
      return sendJson(
        response,
        502,
        openaiError(
          "The OpenCode backend returned no text. The bridge retried once automatically. Retry the request, or try another free model.",
          "empty_response",
          "server_error",
        ),
      );
    }

    if (wantsStream) {
      writeStream(response, requestId, modelId, parsed, usage);
    } else {
      writeCompletion(response, requestId, modelId, parsed, usage);
    }
  } catch (error) {
    const aborted = abortController.signal.aborted;
    const message = aborted
      ? `OpenCode generation timed out after ${GENERATE_TIMEOUT_MS} ms`
      : error.message || String(error);
    log("ERROR", `request ${requestId} failed: ${message}`);

    if (aborted && sessionId) {
      try {
        await opencodeFetch(
          service,
          `/api/session/${encodeURIComponent(sessionId)}/interrupt`,
          { method: "POST", signal: AbortSignal.timeout(5000) },
        );
      } catch {
        // Best-effort.
      }
    }

    if (error.data && isRateLimitError(error.data)) {
      return sendJson(
        response,
        429,
        openaiError(
          `${formatServerError(error.data)} The free-tier quota is enforced by the local OpenCode server. The bridge requests a fresh WARP/Psiphon egress address automatically; retry after a short delay.`,
          "rate_limit_exceeded",
          "rate_limit_error",
        ),
        { "retry-after": "15" },
      );
    }

    return sendJson(
      response,
      502,
      openaiError(
        `${message}. Ensure the OpenCode background service is running: opencode service status`,
        "opencode_error",
        "server_error",
      ),
    );
  } finally {
    clearTimeout(timeout);
    if (sessionId) await deleteSession(service, sessionId);
  }
}

/**
 * Pi's llama.cpp provider probes /props for each discovered model. Returning a
 * template containing `enable_thinking` tells Pi that the model accepts an
 * on/off thinking toggle. The bridge translates that toggle back into a normal
 * OpenCode variant, so no client-side thinkingLevelMap is needed.
 */
const REASONING_CHAT_TEMPLATE =
  "{% if enable_thinking %}reasoning enabled{% endif %}";

async function handleProps(response, url) {
  const modelId = String(url.searchParams.get("model") || "").trim();
  let chatTemplate = "";
  if (modelId) {
    try {
      const models = await discoverModels();
      const model = models.find((entry) => entry.id === modelId);
      if (model?.reasoning) chatTemplate = REASONING_CHAT_TEMPLATE;
    } catch (error) {
      log("WARN", `metadata lookup for /props?model=${modelId} failed: ${error.message}`);
    }
  }
  sendJson(response, 200, {
    models_autoload: false,
    chat_template: chatTemplate,
  });
}

async function handleModels(response) {
  try {
    const models = await discoverModels();
    const now = Math.floor(Date.now() / 1000);
    sendJson(response, 200, {
      object: "list",
      data: models.map((model) => toOpenAIModel(model, now)),
    });
  } catch (error) {
    sendJson(
      response,
      502,
      openaiError(`Could not list models: ${error.message}`, "catalog_unavailable", "server_error"),
    );
  }
}

async function handleModel(response, rawId) {
  try {
    const { modelId } = parseModelField(rawId);
    const models = await discoverModels();
    const model = models.find((entry) => entry.id === modelId);
    if (!model) {
      return sendJson(
        response,
        404,
        openaiError(
          `Model "${modelId}" was not found in the live free catalog.`,
          "model_not_found",
          "invalid_request_error",
          "model",
        ),
      );
    }
    const now = Math.floor(Date.now() / 1000);
    sendJson(response, 200, toOpenAIModel(model, now));
  } catch (error) {
    sendJson(
      response,
      502,
      openaiError(`Could not read model: ${error.message}`, "catalog_unavailable", "server_error"),
    );
  }
}

async function handleHealth(response) {
  let opencode = false;
  let serviceUrl = null;
  try {
    const service = readService();
    serviceUrl = service.url;
    const probe = await opencodeFetch(service, "/api/info", {
      signal: AbortSignal.timeout(1500),
    });
    opencode = probe.ok;
  } catch {
    // Keep health green for the bridge process itself; expose OpenCode state.
  }
  sendJson(response, 200, {
    ok: true,
    bridge: "opencode-free",
    version: BRIDGE_VERSION,
    pid: process.pid,
    opencode,
    serviceUrl,
    logFile: LOG_FILE,
    bind: `${BRIDGE_BIND_HOST}:${BRIDGE_PORT}`,
    authRequired: Boolean(API_KEY),
    rateLimit: {
      egressProxy: EGRESS_PROXY || null,
      rotateOn429: ROTATE_ON_429,
    },
  });
}

const server = http.createServer(async (request, response) => {
  setCors(response);
  if (request.method === "OPTIONS") {
    response.writeHead(204);
    response.end();
    return;
  }

  if (!requireApiKey(request, response)) return;

  const url = new URL(request.url || "/", `http://${request.headers.host || "localhost"}`);

  try {
    if (request.method === "GET" && (url.pathname === "/health" || url.pathname === "/")) {
      return await handleHealth(response);
    }
    if (request.method === "GET" && (url.pathname === "/v1/models" || url.pathname === "/models")) {
      return await handleModels(response);
    }
    if (request.method === "GET" && (url.pathname === "/v1/props" || url.pathname === "/props")) {
      return await handleProps(response, url);
    }
    const modelMatch = /^\/(?:v1\/)?models\/(.+)$/.exec(url.pathname);
    if (request.method === "GET" && modelMatch) {
      return await handleModel(response, decodeURIComponent(modelMatch[1]));
    }
    if (
      request.method === "POST" &&
      (url.pathname === "/v1/chat/completions" || url.pathname === "/chat/completions")
    ) {
      const body = await readBody(request);
      return await handleChat(request, response, body);
    }
    sendJson(response, 404, openaiError(`No route for ${request.method} ${url.pathname}`, "not_found"));
  } catch (error) {
    log("ERROR", `unhandled ${request.method} ${url.pathname}: ${error.message}`);
    if (!response.headersSent) {
      sendJson(response, 500, openaiError(error.message || String(error), "internal_error"));
    } else {
      response.end();
    }
  }
});

function shutdown(signal) {
  log("INFO", `received ${signal}; shutting down`);
  try {
    fs.unlinkSync(PID_FILE);
  } catch {
    // Ignore.
  }
  if (fallbackProjectDirectory) {
    try {
      fs.rmSync(fallbackProjectDirectory, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of the temporary project.
    }
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("uncaughtException", (error) => {
  log("ERROR", `uncaughtException: ${error.stack || error.message}`);
});
process.on("unhandledRejection", (error) => {
  log("ERROR", `unhandledRejection: ${error?.stack || error}`);
});

server.listen(BRIDGE_PORT, BRIDGE_BIND_HOST, () => {
  try {
    fs.mkdirSync(path.dirname(PID_FILE), { recursive: true });
    fs.writeFileSync(PID_FILE, String(process.pid));
  } catch {
    // Ignore.
  }
  log(
    "INFO",
    `OpenCode Free bridge ${BRIDGE_VERSION} listening on http://${BRIDGE_BIND_HOST}:${BRIDGE_PORT}`,
  );
  try {
    cleanupStaleSessions(readService()).catch((error) => {
      log("WARN", `startup session cleanup failed: ${error.message}`);
    });
  } catch (error) {
    log("WARN", `startup session cleanup skipped: ${error.message}`);
  }
  if (API_KEY) {
    log("INFO", `API key gate enabled (source: ${AUTH.source})`);
  } else {
    log("INFO", "API key gate disabled (no OPENCODE_FREE_API_KEY or key file)");
    if (!LOOPBACK_ONLY) {
      log(
        "ERROR",
        `Bridge is bound to ${BRIDGE_BIND_HOST} without an API key. Anyone who can reach this port can use the free models.`,
      );
    }
  }
  if (DEBUG) {
    process.stderr.write(
      `OpenCode Free bridge listening on http://${BRIDGE_BIND_HOST}:${BRIDGE_PORT}${API_KEY ? " (API key required)" : ""}\n`,
    );
  }
});

server.on("error", (error) => {
  log("ERROR", `server error: ${error.stack || error.message}`);
  if (error.code === "EADDRINUSE") {
    process.stderr.write(
      `Port ${BRIDGE_PORT} is already in use. Set OPENCODE_FREE_PORT to a free port, or stop the existing bridge.\n`,
    );
  }
  process.exit(1);
});

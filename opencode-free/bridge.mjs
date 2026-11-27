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
  COMPACTION_THRESHOLD,
  applyStopSequence,
  bridgeProjectConfig,
  buildPrompt,
  contentToText,
  contextOverflowMessage,
  createSessionId,
  discoverFreeModels,
  discoverModels,
  estimateTextTokens,
  fetchModels,
  findCompactionCut,
  formatServerError,
  isAuthorized,
  isContextOverflowError,
  isFreeModel,
  isRateLimitError,
  isReasoningRejection,
  modelAliasEntries,
  normalizeThinkingLevel,
  openaiError,
  opencodeFetch,
  parseModelOutput,
  readService,
  resolveApiKey,
  resolveVariantWithFallback,
  selectSummarizerModel,
  splitTextByTokenBudget,
  toOpenAIAliasModel,
  toOpenAIModel,
  toOpenAIUsage,
  toPiModel,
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
const SESSION_METADATA_KEY = "opencode-free";
const SESSION_METADATA_KIND = "inference";
const SESSION_LEDGER_FILE = path.join(AGENT_DIR, "opencode-free-sessions.json");
const BRIDGE_ID_FILE = path.join(AGENT_DIR, "opencode-free-bridge-id");
const BRIDGE_ID = loadBridgeId();
const ownedSessions = loadOwnedSessions();
let lastRotationAt = 0;
let rotationPromise = null;
let startupComplete = false;
let startupState = "starting";

/**
 * Stable, private identity for this bridge installation. It is only an
 * additional metadata check; ownership is ultimately the session ID ledger,
 * so a user session can never enter the sweep unless the bridge generated its
 * ID and recorded it before creation.
 */
function loadBridgeId() {
  const configured = String(process.env.OPENCODE_FREE_BRIDGE_ID || "").trim();
  if (configured) return configured;

  try {
    const saved = fs.readFileSync(BRIDGE_ID_FILE, "utf8").trim();
    if (/^[a-z0-9][a-z0-9._-]{7,127}$/i.test(saved)) return saved;
  } catch {
    // First run, or the file is unreadable.
  }

  const id = randomUUID().replace(/-/g, "");
  try {
    fs.mkdirSync(path.dirname(BRIDGE_ID_FILE), { recursive: true, mode: 0o700 });
    fs.writeFileSync(BRIDGE_ID_FILE, id + "\n", { mode: 0o600 });
  } catch {
    // The in-memory identity still keeps this process isolated.
  }
  return id;
}

/**
 * Durable list of sessions this bridge has created. The startup sweep only
 * visits these IDs; it never scans or deletes sessions merely because their
 * title looks like a bridge session.
 */
function loadOwnedSessions() {
  try {
    const parsed = JSON.parse(fs.readFileSync(SESSION_LEDGER_FILE, "utf8"));
    const ids = Array.isArray(parsed?.sessions) ? parsed.sessions : [];
    return new Set(
      ids.filter(
        (id) => typeof id === "string" && /^ses[a-z0-9_-]*$/i.test(id),
      ),
    );
  } catch {
    return new Set();
  }
}

function saveOwnedSessions() {
  try {
    fs.mkdirSync(path.dirname(SESSION_LEDGER_FILE), {
      recursive: true,
      mode: 0o700,
    });
    const temporary = `${SESSION_LEDGER_FILE}.${process.pid}.tmp`;
    const body =
      JSON.stringify(
        { version: 1, sessions: [...ownedSessions].sort() },
        null,
        2,
      ) + "\n";
    fs.writeFileSync(temporary, body, { mode: 0o600 });
    fs.renameSync(temporary, SESSION_LEDGER_FILE);
  } catch (error) {
    log("WARN", `could not persist the bridge session ledger: ${error.message}`);
  }
}

function rememberSession(sessionId) {
  if (!sessionId || ownedSessions.has(sessionId)) return;
  ownedSessions.add(sessionId);
  saveOwnedSessions();
}

function forgetSession(sessionId) {
  if (!sessionId || !ownedSessions.delete(sessionId)) return;
  saveOwnedSessions();
}

function sessionOwnershipMetadata() {
  return {
    [SESSION_METADATA_KEY]: {
      kind: SESSION_METADATA_KIND,
      owner: BRIDGE_ID,
    },
  };
}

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

  // Generate the ID ourselves so the ledger can be written before the session
  // exists. If the process dies between these two steps, the next startup sees
  // an ID whose GET returns 404 and simply drops it from the ledger.
  //
  // The ID must use OpenCode's native timestamp format. The free-tier gateway
  // rejects other IDs with a misleading 429 "Free usage limit reached".
  const sessionId = createSessionId();
  const payload = {
    id: sessionId,
    title: "Pi bridge inference",
    agent: "build",
    model: modelRef,
    metadata: sessionOwnershipMetadata(),
  };
  if (directory) payload.location = { directory };

  rememberSession(sessionId);
  let response;
  try {
    response = await opencodeFetch(service, "/api/session", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  } catch (error) {
    forgetSession(sessionId);
    throw error;
  }
  if (!response.ok || !response.data?.data?.id) {
    forgetSession(sessionId);
    const error = new Error(
      `OpenCode session creation failed (HTTP ${response.status}): ${formatServerError(response.data)}`,
    );
    error.status = response.status;
    error.data = response.data;
    throw error;
  }

  const createdId = response.data.data.id;
  if (createdId !== sessionId) {
    forgetSession(sessionId);
    rememberSession(createdId);
  }
  return createdId;
}

async function deleteSession(service, sessionId) {
  if (!sessionId) return;
  try {
    const response = await opencodeFetch(
      service,
      `/api/session/${encodeURIComponent(sessionId)}`,
      {
        method: "DELETE",
        signal: AbortSignal.timeout(10000),
      },
    );
    if (response.ok || response.status === 404) forgetSession(sessionId);
  } catch {
    // Keep the ID in the ledger so the next startup sweep can retry. If the
    // session is already gone, that sweep will see 404 and forget it.
  }
}

/**
 * Delete sessions left behind by an earlier bridge process.
 *
 * The sweep never scans the OpenCode session catalog. It visits only IDs this
 * bridge generated and persisted in its private ledger, then verifies the
 * per-session ownership metadata before deleting. A legitimate user session
 * therefore cannot be selected by a title, directory, or project heuristic.
 *
 * Normal requests remove their session in `finally`. A crash or SIGKILL skips
 * that path, so the ID remains in the ledger for the next startup.
 */
async function cleanupStaleSessions(service) {
  const ids = [...ownedSessions];
  if (ids.length === 0) {
    log("INFO", "startup session cleanup: no owned sessions to sweep");
    return;
  }

  let removed = 0;
  for (const sessionId of ids) {
    try {
      const current = await opencodeFetch(
        service,
        `/api/session/${encodeURIComponent(sessionId)}`,
        { signal: AbortSignal.timeout(5000) },
      );
      if (current.status === 404) {
        forgetSession(sessionId);
        continue;
      }
      if (!current.ok) {
        log(
          "WARN",
          `startup cleanup could not verify session ${sessionId} (HTTP ${current.status})`,
        );
        continue;
      }

      const marker = current.data?.data?.metadata?.[SESSION_METADATA_KEY];
      if (
        marker?.kind !== SESSION_METADATA_KIND ||
        marker?.owner !== BRIDGE_ID
      ) {
        log(
          "WARN",
          `startup cleanup refused session ${sessionId}: ownership metadata does not match this bridge`,
        );
        forgetSession(sessionId);
        continue;
      }

      const deleted = await opencodeFetch(
        service,
        `/api/session/${encodeURIComponent(sessionId)}`,
        { method: "DELETE", signal: AbortSignal.timeout(5000) },
      );
      if (deleted.ok || deleted.status === 404) {
        removed += 1;
        forgetSession(sessionId);
      }
    } catch {
      // Keep the ID for the next startup.
    }
  }
  log(
    "INFO",
    `startup session cleanup removed ${removed}/${ids.length} owned leftover session(s)`,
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
    try {
      return {
        result: await generate(service, nextSessionId, prompt, signal, reasoningEffort),
        sessionId: nextSessionId,
      };
    } catch (error) {
      // The outer handler still holds the old session ID. If the retry fails,
      // delete the replacement here or it remains in the ledger until restart.
      await deleteSession(service, nextSessionId);
      throw error;
    }
  }
}

/**
 * Build the live alias index for the current catalog.
 *
 * Aliases never shadow a real model ID. They are recomputed from the catalog
 * on every list/retrieve/chat call, so a variant added or removed in OpenCode
 * appears or disappears without a bridge restart.
 */
function buildAliasIndex(freeModels) {
  const baseIds = new Set(
    freeModels.map((model) => String(model.modelID || model.id)),
  );
  const aliases = [];
  const byId = new Map();
  for (const base of freeModels) {
    for (const alias of modelAliasEntries(base)) {
      if (baseIds.has(alias.id) || byId.has(alias.id)) continue;
      const entry = { ...alias, base };
      byId.set(alias.id, entry);
      aliases.push(entry);
    }
  }
  return { aliases, byId };
}

/** Compact an OpenAI-style conversation into readable text for summarization. */
function serializeMessagesForSummary(messages) {
  const parts = [];
  for (const message of messages) {
    if (!message || message.role === "system" || message.role === "developer") {
      continue;
    }
    if (message.role === "user") {
      parts.push(`USER:\n${contentToText(message.content)}`);
      continue;
    }
    if (message.role === "assistant") {
      const calls = Array.isArray(message.tool_calls)
        ? message.tool_calls
            .map((call) => {
              const name = call?.function?.name || call?.name || "unknown";
              const args =
                call?.function?.arguments ?? call?.arguments ?? {};
              return `${name}(${typeof args === "string" ? args : JSON.stringify(args)})`;
            })
            .join("\n")
        : "";
      parts.push(
        `ASSISTANT:\n${contentToText(message.content)}${calls ? `\nTOOL CALLS:\n${calls}` : ""}`,
      );
      continue;
    }
    if (message.role === "tool") {
      parts.push(
        `TOOL RESULT${message.name ? ` (${message.name})` : ""}:\n${contentToText(message.content)}`,
      );
    }
  }
  return parts.join("\n\n---\n\n");
}

function buildSummaryPrompt(text, label) {
  return `You are the compaction model for Pi Coding Agent. Summarize the conversation excerpt below so another model can continue the work without seeing the original messages.

Task: ${label}

Preserve, in plain text:
- the user's goals, requirements, and constraints
- decisions and their reasons
- files, commands, errors, and test results
- unresolved work and the next concrete step

Do not invent facts. Do not call tools. Return only the summary text, with no JSON envelope, no markdown fences, and no commentary about these instructions.

<conversation_excerpt>
${text}
</conversation_excerpt>`;
}

async function callSummarizer(service, model, projectDirectory, text, label) {
  const prompt = buildSummaryPrompt(text, label);
  let sessionId;
  try {
    sessionId = await createSession(
      service,
      model,
      undefined,
      projectDirectory,
    );
    const generation = await generateWithRotation(
      service,
      sessionId,
      prompt,
      AbortSignal.timeout(GENERATE_TIMEOUT_MS),
      null,
      model,
      undefined,
      projectDirectory,
    );
    sessionId = generation.sessionId;
    const summary = String(generation.result?.text || "")
      .trim()
      .replace(/^```(?:text|markdown)?\s*/i, "")
      .replace(/```$/i, "")
      .trim();
    if (!summary) throw new Error("summarizer returned an empty response");
    return summary;
  } finally {
    if (sessionId) await deleteSession(service, sessionId);
  }
}

/**
 * Summarize arbitrarily large text by chunking.
 *
 * The summarizer is already the largest-context model in the live catalog. If
 * even that window is too small, split the transcript into chunks, summarize
 * each, then recursively summarize the partial summaries. If the provider still
 * reports overflow, halve the chunk budget and retry. Nothing is truncated.
 */
async function summarizeText(text, options) {
  const {
    service,
    model,
    projectDirectory,
    label,
    depth = 0,
  } = options;
  const contextWindow = Number(model?.limit?.context) || 128000;
  const budget =
    Number(options.budget) || Math.max(1024, Math.floor(contextWindow * 0.55));

  if (estimateTextTokens(text) <= budget) {
    try {
      return await callSummarizer(
        service,
        model,
        projectDirectory,
        text,
        label,
      );
    } catch (error) {
      if (
        isContextOverflowError(error.data) &&
        budget > 1024 &&
        depth < 6
      ) {
        log(
          "WARN",
          `summarizer still overflowed; reducing chunk budget from ${budget} to ${Math.floor(budget / 2)} tokens`,
        );
        return summarizeText(text, {
          ...options,
          budget: Math.floor(budget / 2),
          depth: depth + 1,
        });
      }
      throw error;
    }
  }

  if (depth >= 6) {
    throw new Error("summarization did not converge below the context limit");
  }

  const chunks = splitTextByTokenBudget(text, budget);
  const partials = [];
  for (let index = 0; index < chunks.length; index += 1) {
    partials.push(
      await callSummarizer(
        service,
        model,
        projectDirectory,
        chunks[index],
        `${label} (part ${index + 1}/${chunks.length})`,
      ),
    );
  }
  return summarizeText(partials.join("\n\n"), {
    ...options,
    label: `${label} (combined)`,
    depth: depth + 1,
  });
}

/**
 * Replace the oldest complete turns with a generated summary.
 *
 * Pi 1.6.1 has native auto-compaction, but it compacts Pi's local transcript
 * and retries. The bridge receives one flattened prompt, so a single oversized
 * request cannot be repaired by Pi. This pass complements Pi: it compacts the
 * request the bridge is about to send, using the largest live context window
 * for the summarizer and chunking if even that window is insufficient.
 */
async function compactMessages({
  messages,
  tools,
  responseFormat,
  contextWindow,
  freeModels,
  activeModel,
  service,
  projectDirectory,
  requestId,
}) {
  const cut = findCompactionCut(messages, tools, {
    contextWindow,
    responseFormat,
  });
  if (cut === null) {
    log(
      "WARN",
      `request ${requestId} context is at ${Math.round(
        (estimateTextTokens(buildPrompt(messages, tools, { responseFormat })) /
          contextWindow) *
          100,
      )}% but there is no older complete turn to summarize`,
    );
    return null;
  }

  const oldMessages = messages.slice(0, cut);
  const oldText = serializeMessagesForSummary(oldMessages).trim();
  if (!oldText) return null;

  const summarizer = selectSummarizerModel(freeModels, activeModel);
  if (!summarizer) return null;

  const summarizerId = summarizer.modelID || summarizer.id;
  log(
    "INFO",
    `request ${requestId} auto-compacting ${oldMessages.length} older message(s) with ${summarizerId} (context=${summarizer.limit?.context || "unknown"})`,
  );
  const summary = await summarizeText(oldText, {
    service,
    model: summarizer,
    projectDirectory,
    label: `Conversation history before the current request (${oldMessages.length} messages)`,
  });
  if (!summary.trim()) return null;

  const summaryMessage = {
    role: "system",
    content: `[Bridge auto-compaction summary of ${oldMessages.length} earlier message(s)]\n${summary}`,
  };
  // Replace the summarized turns instead of keeping them beside the summary.
  // System/developer instructions are not conversation turns and must survive.
  const preserved = messages
    .slice(0, cut)
    .filter(
      (message) =>
        message?.role === "system" || message?.role === "developer",
    );
  const compacted = [...preserved, summaryMessage, ...messages.slice(cut)];

  return {
    messages: compacted,
    summary,
    summarizer,
    summarizedMessages: oldMessages.length,
    cut,
  };
}

async function handleChat(request, response, body) {
  if (!startupComplete) {
    log(
      "WARN",
      `rejecting chat request while startup session cleanup is ${startupState}`,
    );
    return sendJson(
      response,
      503,
      openaiError(
        "The bridge is still cleaning up stale inference sessions. Retry shortly.",
        "bridge_starting",
        "server_error",
      ),
      { "retry-after": "1" },
    );
  }

  const requestId = "chatcmpl-" + randomUUID().replace(/-/g, "").slice(0, 24);
  const startedAt = Date.now();
  const parsedModel = parseModelField(body.model);
  const modelId = parsedModel.modelId;
  let messages = Array.isArray(body.messages) ? body.messages : [];
  const toolChoiceNone = body.tool_choice === "none";
  const tools = !toolChoiceNone && Array.isArray(body.tools) ? body.tools : [];
  const wantsStream = body.stream === true;
  const responseFormat =
    body.response_format && typeof body.response_format === "object"
      ? body.response_format
      : null;
  const stop = body.stop;
  let requestedThinking =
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
  const aliasIndex = buildAliasIndex(freeModels);
  const alias = aliasIndex.byId.get(modelId);
  const baseModelId = alias
    ? String(alias.base.modelID || alias.base.id)
    : modelId;
  const model = freeModels.find(
    (candidate) =>
      candidate.providerID === "opencode" &&
      (candidate.modelID === baseModelId || candidate.id === baseModelId),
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
  if (alias) {
    if (requestedThinking && requestedThinking !== alias.level) {
      log(
        "WARN",
        `request ${requestId} alias ${modelId} fixes reasoning at "${alias.level}"; ignoring requested "${requestedThinking}"`,
      );
    }
    requestedThinking = alias.level;
    log(
      "INFO",
      `request ${requestId} alias ${modelId} resolved to ${baseModelId} with fixed thinking=${alias.level}`,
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
  let prompt = buildPrompt(messages, tools, { responseFormat });
  const contextWindow = Number(model.limit?.context) || 0;
  let estimatedPromptTokens = estimateTextTokens(prompt);
  if (
    contextWindow > 0 &&
    estimatedPromptTokens >= contextWindow * COMPACTION_THRESHOLD
  ) {
    log(
      "WARN",
      `request ${requestId} estimated context usage is ${Math.round(
        (estimatedPromptTokens / contextWindow) * 100,
      )}% (${estimatedPromptTokens}/${contextWindow}); attempting bridge-side compaction`,
    );
    try {
      const compaction = await compactMessages({
        messages,
        tools,
        responseFormat,
        contextWindow,
        freeModels,
        activeModel: model,
        service,
        projectDirectory,
        requestId,
      });
      if (compaction) {
        messages = compaction.messages;
        prompt = buildPrompt(messages, tools, { responseFormat });
        estimatedPromptTokens = estimateTextTokens(prompt);
        log(
          "INFO",
          `request ${requestId} compacted ${compaction.summarizedMessages} older message(s) with ${compaction.summarizer.modelID || compaction.summarizer.id}; prompt is now ~${estimatedPromptTokens} tokens (${Math.round(
            (estimatedPromptTokens / contextWindow) * 100,
          )}%)`,
        );
      }
    } catch (error) {
      log(
        "WARN",
        `request ${requestId} bridge-side compaction failed: ${
          formatServerError(error.data) || error.message
        }`,
      );
    }
  }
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

    if (error.data && isContextOverflowError(error.data)) {
      return sendJson(
        response,
        400,
        openaiError(
          contextOverflowMessage(error.data),
          "context_length_exceeded",
          "invalid_request_error",
        ),
      );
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
    const freeModels = await discoverFreeModels();
    const aliasIndex = buildAliasIndex(freeModels);
    const now = Math.floor(Date.now() / 1000);
    const data = [
      ...freeModels.map((model) => toOpenAIModel(toPiModel(model), now)),
      ...aliasIndex.aliases.map((alias) =>
        toOpenAIAliasModel(alias.base, alias, now),
      ),
    ];
    sendJson(response, 200, { object: "list", data });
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
    const freeModels = await discoverFreeModels();
    const aliasIndex = buildAliasIndex(freeModels);
    const now = Math.floor(Date.now() / 1000);

    const alias = aliasIndex.byId.get(modelId);
    if (alias) {
      return sendJson(
        response,
        200,
        toOpenAIAliasModel(alias.base, alias, now),
      );
    }

    const model = freeModels.find(
      (entry) => String(entry.modelID || entry.id) === modelId,
    );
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
    sendJson(response, 200, toOpenAIModel(toPiModel(model), now));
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
    startup: {
      complete: startupComplete,
      state: startupState,
    },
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
  startupState = "sweeping";
  void (async () => {
    try {
      await cleanupStaleSessions(readService());
      startupState = "ready";
    } catch (error) {
      startupState = `sweep failed: ${error.message}`;
      log("WARN", `startup session cleanup failed: ${error.message}`);
    } finally {
      startupComplete = true;
      log("INFO", "startup session cleanup complete; inference requests enabled");
    }
  })();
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

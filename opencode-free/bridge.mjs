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
  createIncrementalEnvelopeParser,
  createSessionId,
  discoverFreeModels,
  discoverModels,
  escapePromptSection,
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
  serviceAuth,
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
/** Parse a positive numeric limit, falling back for unset or invalid values. */
function limitFromEnv(value, fallback, minimum) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(minimum, Math.floor(parsed)) : fallback;
}
// Bound the memory one inference can consume. The largest free models expose a
// ~131k-token output window (roughly 500 KiB of UTF-8 text), so 8 MiB leaves
// ample headroom while stopping a malicious or broken upstream from growing the
// bridge without limit. The same cap protects the event-frame reader.
const MAX_RESPONSE_CHARS = limitFromEnv(
  process.env.OPENCODE_FREE_MAX_RESPONSE_CHARS,
  8 * 1024 * 1024,
  1024,
);
const MAX_EVENT_FRAME_CHARS = limitFromEnv(
  process.env.OPENCODE_FREE_MAX_EVENT_FRAME_CHARS,
  // A durable session.text.ended frame repeats the whole answer and JSON
  // escapes can double its size. Keep room for that while still refusing a
  // frame that cannot possibly fit under the response cap.
  Math.max(2 * 1024 * 1024, MAX_RESPONSE_CHARS * 2 + 64 * 1024),
  1024,
);
const MAX_BODY_BYTES = limitFromEnv(
  process.env.OPENCODE_FREE_MAX_BODY_BYTES,
  25 * 1024 * 1024,
  1024,
);
const MAX_BODY_DEPTH = limitFromEnv(
  process.env.OPENCODE_FREE_MAX_BODY_DEPTH,
  256,
  16,
);
// Read reasoning and stream it as it arrives from OpenCode's event feed. When
// disabled, or when the feed is unavailable, fall back to session.generate,
// which returns text and usage only.
const PROMPT_EVENTS = process.env.OPENCODE_FREE_PROMPT_EVENTS !== "0";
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

/*
 * Empty upstream answers are the hardest failures to diagnose because the
 * response body carries no clue. Count the event types that did arrive so a
 * reasoning-only completion, an immediate success with no text, and a silent
 * stream failure are distinguishable in the bridge log.
 */
function summarizeEventCounts(events) {
  if (!events || typeof events !== "object") return "(none)";
  const entries = Object.entries(events)
    .filter(([, count]) => Number(count) > 0)
    .sort(([left], [right]) => left.localeCompare(right));
  if (entries.length === 0) return "(none)";
  return entries.map(([type, count]) => `${type}=${count}`).join(",");
}

/** Quote a model response preview, including the empty string. */
function responsePreview(text, limit = 800) {
  const value = String(text ?? "");
  if (value.length <= limit) return JSON.stringify(value);
  return `${JSON.stringify(value.slice(0, limit))}...(${value.length} chars)`;
}

/** Compact diagnostics for the incremental parser's terminal state. */
function parserSnapshot(parser) {
  if (!parser) return "(none)";
  try {
    return JSON.stringify(parser.snapshot());
  } catch {
    return "(unavailable)";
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
    // A multi-region Psiphon rotation can spend up to its per-region start
    // budget on each candidate. 45s covered one slow region but not a failed
    // one followed by a second; 90s lets the full bounded ladder finish.
    let result = await runCommand(OUC_BIN, ["hop", "--wait", "90"], 120000);
    if (!result.ok && /permission|not permitted|access denied/i.test(result.output)) {
      result = await runCommand("sudo", ["-n", OUC_BIN, "hop", "--wait", "90"], 120000);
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
  if (response.writableEnded || response.destroyed) return;
  const body = JSON.stringify(payload);
  try {
    response.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "content-length": Buffer.byteLength(body),
      "cache-control": "no-store",
      ...extraHeaders,
    });
    response.end(body);
  } catch {
    // A client can disappear between the readiness check and writeHead.
    response.destroy();
  }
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

function requestError(message, status, code) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  return error;
}

function readBody(request, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let settled = false;
    const chunks = [];
    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };

    request.on("data", (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        chunks.length = 0;
        fail(
          requestError(
            `request body too large (${size} bytes; limit ${limit} bytes)`,
            413,
            "request_too_large",
          ),
        );
        // Discard the rest without buffering it. The response is sent by the
        // server catch block; the connection is closed after this error.
        request.resume();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (settled) return;
      settled = true;
      const text = Buffer.concat(chunks).toString("utf8");
      if (!text.trim()) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch (error) {
        reject(
          requestError(
            `invalid JSON request body: ${error.message}`,
            400,
            "invalid_json",
          ),
        );
      }
    });
    request.on("aborted", () => {
      fail(requestError("client aborted the request body", 400, "client_aborted"));
    });
    request.on("error", (error) => {
      fail(requestError(error.message, 400, "request_body_error"));
    });
  });
}

/** True when a parsed JSON value is nested deeper than the safe limit. */
function exceedsNestingLimit(value, limit = MAX_BODY_DEPTH) {
  const stack = [[value, 0]];
  while (stack.length > 0) {
    const [node, depth] = stack.pop();
    if (node === null || typeof node !== "object") continue;
    if (depth > limit) return true;
    if (Array.isArray(node)) {
      for (const item of node) stack.push([item, depth + 1]);
    } else {
      for (const key of Object.keys(node)) stack.push([node[key], depth + 1]);
    }
  }
  return false;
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

function baseChunk(id, model) {
  return {
    id,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
  };
}

function normalizeStopSequences(stop) {
  const values = Array.isArray(stop) ? stop : [stop];
  return values.filter((entry) => typeof entry === "string" && entry.length > 0);
}

function earliestStopIndex(text, sequences) {
  let cut = -1;
  for (const sequence of sequences) {
    const index = text.indexOf(sequence);
    if (index >= 0 && (cut === -1 || index < cut)) cut = index;
  }
  return cut;
}

/**
 * Hold back the longest possible stop-sequence prefix while streaming. This
 * lets a stop sequence that spans two upstream chunks match before any of its
 * characters reach the client.
 */
function createStopFilter(stop) {
  const sequences = normalizeStopSequences(stop);
  const hold = sequences.reduce((longest, sequence) => Math.max(longest, sequence.length), 0) - 1;
  let pending = "";
  let stopped = false;

  return {
    push(delta) {
      if (stopped || !delta) return "";
      pending += delta;
      const index = earliestStopIndex(pending, sequences);
      if (index >= 0) {
        const output = pending.slice(0, index);
        pending = "";
        stopped = true;
        return output;
      }
      if (hold <= 0) {
        const output = pending;
        pending = "";
        return output;
      }
      if (pending.length <= hold) return "";
      const output = pending.slice(0, pending.length - hold);
      pending = pending.slice(-hold);
      return output;
    },
    finish() {
      if (stopped) {
        pending = "";
        return "";
      }
      const index = earliestStopIndex(pending, sequences);
      const output = index >= 0 ? pending.slice(0, index) : pending;
      pending = "";
      stopped = true;
      return output;
    },
  };
}

function createStreamWriter(response, id, model, options = {}) {
  const base = baseChunk(id, model);
  const includeUsage = options.includeUsage === true;
  const stopFilter = createStopFilter(options.stop);
  const queue = [];
  let started = false;
  let closed = false;
  let reasoningEmitted = "";
  let textEmitted = "";
  // The incremental JSON decoder may expose a final answer before the
  // authoritative parser knows whether that answer is actually native
  // XML/DSML tool markup. Hold a possible opening fence and every suffix that
  // starts with '<' until finish() has classified the complete response. This
  // prevents even a tag split across upstream deltas from reaching content.
  let textInput = "";
  let leadingTextPending = "";
  let contentClassified = false;
  let holdingPotentialMarkup = false;
  let blockedPromise = null;
  let blockedResolve = null;

  const writable = () =>
    !closed && !response.writableEnded && !response.destroyed;

  const releaseBlocker = () => {
    if (!blockedPromise) return;
    const resolve = blockedResolve;
    blockedPromise = null;
    blockedResolve = null;
    resolve?.();
  };

  const markBlocked = () => {
    if (blockedPromise) return;
    blockedPromise = new Promise((resolve) => {
      blockedResolve = resolve;
    });
    const done = () => {
      response.off("drain", done);
      response.off("close", done);
      response.off("error", done);
      releaseBlocker();
      // Resume the queue as soon as the socket accepts more bytes.
      pumpQueue();
    };
    response.once("drain", done);
    response.once("close", done);
    response.once("error", done);
  };

  const writeFrame = (frame) => {
    if (!writable()) return false;
    try {
      if (response.write(frame) === false) {
        markBlocked();
        return false;
      }
      return true;
    } catch {
      closed = true;
      releaseBlocker();
      return false;
    }
  };

  function pumpQueue() {
    while (queue.length > 0 && writable() && !blockedPromise) {
      const frame = queue.shift();
      if (!writeFrame(frame)) break;
    }
  }

  const enqueue = (frame) => {
    if (!writable()) return;
    queue.push(frame);
    pumpQueue();
  };

  const frameFor = (payload) => `data: ${JSON.stringify(payload)}\n\n`;

  const start = () => {
    if (started || !writable()) return;
    started = true;
    try {
      response.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-accel-buffering": "no",
      });
    } catch {
      closed = true;
      return;
    }
    enqueue(
      frameFor({
        ...base,
        choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
      }),
    );
  };

  const emitContent = (text) => {
    if (!text || !writable()) return;
    textEmitted += text;
    for (const chunk of chunkText(text)) {
      enqueue(
        frameFor({
          ...base,
          choices: [{ index: 0, delta: { content: chunk }, finish_reason: null }],
        }),
      );
    }
  };

  const pushContentText = (text) => {
    if (!text) return;
    textInput += text;
    emitContent(stopFilter.push(text));
  };

  // Reasoning deltas arrive before the final JSON envelope, so they can be
  // forwarded immediately.
  const reasoning = (delta) => {
    if (!delta || !writable()) return;
    start();
    reasoningEmitted += delta;
    enqueue(
      frameFor({
        ...base,
        choices: [
          {
            index: 0,
            delta: { reasoning_content: delta },
            finish_reason: null,
          },
        ],
      }),
    );
  };

  const leadingTextKind = () => {
    const firstVisible = leadingTextPending.search(/\S/);
    if (firstVisible === -1) return "wait";
    const visible = leadingTextPending.slice(firstVisible);
    if (visible[0] === "<") return "markup";
    if (visible[0] !== "`") return "content";

    const newline = visible.indexOf("\n");
    if (newline === -1) {
      const lower = visible.trimEnd().toLowerCase();
      const possibleFences = ["```", "```xml", "```html"];
      return possibleFences.some((fence) => fence.startsWith(lower))
        ? "wait"
        : "content";
    }
    if (!/^```(?:xml|html)?\s*$/i.test(visible.slice(0, newline))) {
      return "content";
    }
    const fencedBody = visible.slice(newline + 1);
    const firstBodyCharacter = fencedBody.search(/\S/);
    if (firstBodyCharacter === -1) return "wait";
    return fencedBody[firstBodyCharacter] === "<" ? "markup" : "content";
  };

  // Answer text is decoded live by createIncrementalEnvelopeParser. Tool-call
  // envelopes never call this path; their arguments stay buffered until the
  // complete JSON has been parsed.
  const text = (delta) => {
    if (!delta || !writable()) return;
    start();
    if (holdingPotentialMarkup) return;

    let value = delta;
    if (!contentClassified) {
      leadingTextPending += value;
      const kind = leadingTextKind();
      if (kind === "wait") return;
      value = leadingTextPending;
      leadingTextPending = "";
      contentClassified = true;
      if (kind === "markup") {
        holdingPotentialMarkup = true;
        return;
      }
    }

    const markupIndex = value.indexOf("<");
    if (markupIndex === -1) {
      pushContentText(value);
      return;
    }
    pushContentText(value.slice(0, markupIndex));
    holdingPotentialMarkup = true;
  };

  const waitForDrain = async () => {
    for (;;) {
      if (!writable()) return;
      if (blockedPromise) {
        await blockedPromise;
        continue;
      }
      if (queue.length > 0) {
        pumpQueue();
        if (queue.length > 0 && !blockedPromise) continue;
      }
      if (!blockedPromise && queue.length === 0) return;
    }
  };

  const endResponse = async () => {
    await waitForDrain();
    if (!writable()) return;
    try {
      response.end();
    } catch {
      closed = true;
    }
  };

  const finish = async (parsed, usage, finalReasoning = "") => {
    start();
    if (finalReasoning && finalReasoning !== reasoningEmitted) {
      // Prefer the durable reasoning.ended value. Deltas can stop short if a
      // batch was lost; emit only the missing tail.
      let suffix = "";
      if (!reasoningEmitted) suffix = finalReasoning;
      else if (finalReasoning.startsWith(reasoningEmitted)) {
        suffix = finalReasoning.slice(reasoningEmitted.length);
      }
      if (suffix) {
        reasoningEmitted += suffix;
        enqueue(
          frameFor({
            ...base,
            choices: [
              {
                index: 0,
                delta: { reasoning_content: suffix },
                finish_reason: null,
              },
            ],
          }),
        );
      }
    }

    if (parsed.type === "tool_call" || parsed.type === "tool_calls") {
      if (textEmitted || textInput.trim()) {
        // A malformed model response mixed final text with a tool call. Never
        // append tool-call arguments after already-streamed content.
        await fail({
          message:
            "The model returned a malformed response that mixed final text with a tool call.",
          type: "server_error",
          code: "malformed_response",
        });
        return;
      }
      leadingTextPending = "";
      const calls = parsed.type === "tool_call" ? [parsed] : parsed.calls;
      calls.forEach((call, index) => {
        enqueue(
          frameFor({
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
          }),
        );
      });
      enqueue(
        frameFor({
          ...base,
          choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
        }),
      );
    } else {
      const rawFinalText = String(parsed.text || "");
      // Feed the authoritative suffix through the same stop filter. This both
      // releases harmless held HTML/XML at completion and lets a stop sequence
      // span the boundary immediately before a held '<'.
      if (rawFinalText.startsWith(textInput)) {
        pushContentText(rawFinalText.slice(textInput.length));
      }
      leadingTextPending = "";
      emitContent(stopFilter.finish());
      const finalText = applyStopSequence(rawFinalText, options.stop);
      // The authoritative answer normally extends the streamed preview. If a
      // malformed envelope produced a different answer, do not duplicate or
      // retract bytes that already reached the client.
      if (finalText.startsWith(textEmitted)) {
        emitContent(finalText.slice(textEmitted.length));
      }
      enqueue(
        frameFor({
          ...base,
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        }),
      );
    }

    // OpenAI only sends a usage chunk when the caller opts in with
    // stream_options.include_usage. Match that contract so a plain stream
    // never ends with an unsolicited usage frame.
    if (usage && includeUsage) {
      enqueue(frameFor({ ...base, choices: [], usage }));
    }
    enqueue("data: [DONE]\n\n");
    await endResponse();
  };

  const resetTextPreview = () => {
    // Safe for retries whose first attempt only produced held markup. If any
    // text entered the stop filter, its state can no longer be rewound.
    if (textEmitted || textInput) return false;
    leadingTextPending = "";
    contentClassified = false;
    holdingPotentialMarkup = false;
    return true;
  };

  const fail = async (error) => {
    if (!started) return false;
    enqueue(
      frameFor({
        error:
          typeof error === "string"
            ? { message: error, type: "server_error" }
            : error,
      }),
    );
    enqueue("data: [DONE]\n\n");
    await endResponse();
    return true;
  };

  return {
    start,
    reasoning,
    text,
    finish,
    fail,
    resetTextPreview,
    waitForDrain,
    isStarted: () => started,
    // Headers/reasoning may have been sent without any answer text. Only a
    // non-empty answer is irreversible and blocks a fresh-session retry.
    hasAnswerText: () => textEmitted.trim().length > 0,
  };
}

function writeCompletion(response, id, model, parsed, usage, reasoning) {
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
  if (reasoning) message.reasoning_content = reasoning;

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
  // Do not add a deny-all permission ruleset here. The free-tier gate rejects
  // sessions with restrictive permissions using the same 503/429 "Free usage
  // limit reached" message. Native tools are suppressed at the provider layer
  // by `tool_choice: "none"` in the inference project config instead.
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

function parseEventFrame(frame) {
  const data = [];
  for (const line of frame.split("\n")) {
    if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
  }
  if (data.length === 0) return null;
  try {
    return JSON.parse(data.join("\n"));
  } catch {
    return null;
  }
}

/** Incremental reader for OpenCode's `data: <json>\n\n` event feed. */
function createEventReader(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  return {
    async next() {
      for (;;) {
        let boundary = buffer.indexOf("\n\n");
        if (boundary === -1) {
          // Tolerate CRLF from an intermediary without changing the frame JSON.
          buffer = buffer.replace(/\r\n/g, "\n");
          boundary = buffer.indexOf("\n\n");
        }
        if (boundary !== -1) {
          if (boundary > MAX_EVENT_FRAME_CHARS) {
            throw requestError(
              `OpenCode event frame exceeded ${MAX_EVENT_FRAME_CHARS} characters`,
              502,
              "event_frame_too_large",
            );
          }
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const event = parseEventFrame(frame);
          if (event) return event;
          continue;
        }
        if (buffer.length > MAX_EVENT_FRAME_CHARS) {
          throw requestError(
            `OpenCode event stream produced an oversized frame (>${MAX_EVENT_FRAME_CHARS} characters)`,
            502,
            "event_frame_too_large",
          );
        }
        const { value, done } = await reader.read();
        if (done) return null;
        buffer += decoder.decode(value, { stream: true });
      }
    },
    async cancel() {
      try {
        await reader.cancel();
      } catch {
        // The stream is already closed.
      }
    },
  };
}

async function openEventStream(service, signal) {
  const base = String(service.url).replace(/\/+$/, "");
  const response = await fetch(`${base}/api/event`, {
    headers: {
      authorization: serviceAuth(service),
      accept: "text/event-stream",
    },
    signal,
  });
  if (!response.ok || !response.body) {
    let detail = "";
    try {
      detail = (await response.text()).slice(0, 300);
    } catch {
      // No error body.
    }
    const error = new Error(
      `OpenCode event subscription failed (HTTP ${response.status})${detail ? `: ${detail}` : ""}`,
    );
    error.status = response.status;
    error.code = "event_stream_unavailable";
    throw error;
  }
  return response;
}

function addTokenUsage(total, tokens) {
  if (!tokens) return total;
  const usage =
    total || { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };
  usage.input += Number(tokens.input || 0);
  usage.output += Number(tokens.output || 0);
  usage.reasoning += Number(tokens.reasoning || 0);
  usage.cache.read += Number(tokens.cache?.read || 0);
  usage.cache.write += Number(tokens.cache?.write || 0);
  return usage;
}

function eventFailure(event) {
  const source = event?.data?.error || event?.data || {};
  const error = new Error(formatServerError(source));
  error.data = source;
  error.status = source?.status;
  if (source?.retryAfterMs !== undefined) error.retryAfterMs = source.retryAfterMs;
  error.eventType = event?.type;
  return error;
}

/**
 * Generate through `session.prompt` and read the global OpenCode event feed.
 *
 * Unlike `session.generate`, which returns text and usage only, the runner
 * publishes reasoning deltas, durable reasoning boundaries, text deltas, and
 * step usage. The feed is global, so every event is matched against the exact
 * bridge-created session ID before any field is read or forwarded.
 */
async function generateViaPrompt(service, sessionId, prompt, signal, options = {}) {
  const response = await openEventStream(service, signal);
  const reader = createEventReader(response.body);
  const state = {
    text: "",
    reasoning: "",
    tokens: null,
    cost: 0,
    terminal: null,
    events: Object.create(null),
  };
  const outputStarted = () =>
    Boolean(options.outputStarted?.()) ||
    Boolean(options.onReasoningDelta && state.reasoning);
  const responseTooLarge = () => {
    const error = new Error(
      `OpenCode response exceeded the ${MAX_RESPONSE_CHARS}-character safety limit`,
    );
    error.code = "response_too_large";
    error.outputStarted = outputStarted();
    return error;
  };
  const withinLimit = (incoming = 0) =>
    state.text.length + state.reasoning.length + incoming <= MAX_RESPONSE_CHARS;
  // Deltas and durable boundaries are keyed by assistant message and ordinal.
  // A single step normally has one block, but providers may emit several; the
  // durable `*.ended` text replaces only its own block, never the whole answer.
  const fragments = new Map();
  const messageOrder = new Map();
  const fragmentFor = (data) => {
    const messageID = String(data.assistantMessageID || "unknown");
    if (!messageOrder.has(messageID)) messageOrder.set(messageID, messageOrder.size);
    const ordinal = Number.isInteger(data.ordinal) ? data.ordinal : 0;
    const key = `${messageID}\u0000${ordinal}`;
    let fragment = fragments.get(key);
    if (!fragment) {
      fragment = {
        messageID,
        ordinal,
        reasoningDelta: "",
        reasoningEnded: null,
        textDelta: "",
        textEnded: null,
      };
      fragments.set(key, fragment);
    }
    return fragment;
  };
  const combined = (deltaField, endedField, fallback) => {
    const text = [...fragments.values()]
      .sort(
        (left, right) =>
          messageOrder.get(left.messageID) - messageOrder.get(right.messageID) ||
          left.ordinal - right.ordinal,
      )
      .map((fragment) => fragment[endedField] || fragment[deltaField])
      .join("");
    return text || fallback;
  };
  let resolveTerminal;
  const terminal = new Promise((resolve) => {
    resolveTerminal = resolve;
  });
  let streamError = null;

  const pump = (async () => {
    try {
      for (;;) {
        const event = await reader.next();
        if (!event) break;
        if (event.type === "server.connected") continue;
        // Never forward, cache, or log another session's event. This check is
        // the boundary between OpenCode's global feed and the client response.
        if (event.data?.sessionID !== sessionId) continue;
        state.events[event.type] = (state.events[event.type] || 0) + 1;

        switch (event.type) {
          case "session.reasoning.delta":
            if (typeof event.data.delta === "string" && event.data.delta) {
              if (!withinLimit(event.data.delta.length)) {
                state.terminal = { ok: false, error: responseTooLarge() };
                resolveTerminal();
                return;
              }
              const fragment = fragmentFor(event.data);
              fragment.reasoningDelta += event.data.delta;
              state.reasoning += event.data.delta;
              if (options.onReasoningDelta) options.onReasoningDelta(event.data.delta);
            }
            break;
          case "session.reasoning.ended":
            if (typeof event.data.text === "string") {
              if (event.data.text.length > MAX_RESPONSE_CHARS) {
                state.terminal = { ok: false, error: responseTooLarge() };
                resolveTerminal();
                return;
              }
              fragmentFor(event.data).reasoningEnded = event.data.text;
            }
            break;
          case "session.text.delta":
            if (typeof event.data.delta === "string") {
              if (!withinLimit(event.data.delta.length)) {
                state.terminal = { ok: false, error: responseTooLarge() };
                resolveTerminal();
                return;
              }
              const fragment = fragmentFor(event.data);
              fragment.textDelta += event.data.delta;
              state.text += event.data.delta;
              if (options.onTextDelta) options.onTextDelta(event.data.delta);
            }
            break;
          case "session.text.ended":
            if (typeof event.data.text === "string") {
              if (event.data.text.length > MAX_RESPONSE_CHARS) {
                state.terminal = { ok: false, error: responseTooLarge() };
                resolveTerminal();
                return;
              }
              fragmentFor(event.data).textEnded = event.data.text;
            }
            break;
          case "session.step.ended":
            state.tokens = addTokenUsage(state.tokens, event.data.tokens);
            state.cost += Number(event.data.cost || 0);
            break;
          case "session.step.failed":
          case "session.execution.failed": {
            if (!state.terminal) {
              const error = eventFailure(event);
              // Never retry after any bytes have reached the client. Answer
              // text may now stream before the envelope is complete.
              error.outputStarted = outputStarted();
              state.terminal = { ok: false, error };
            }
            resolveTerminal();
            return;
          }
          case "session.execution.interrupted": {
            if (!state.terminal) {
              const error = new Error("OpenCode generation was interrupted");
              error.code = "interrupted";
              error.outputStarted = outputStarted();
              state.terminal = { ok: false, error };
            }
            resolveTerminal();
            return;
          }
          case "session.execution.succeeded":
            if (!state.terminal) state.terminal = { ok: true };
            resolveTerminal();
            return;
          case "permission.asked":
          case "session.tool.called": {
            if (!state.terminal) {
              const error = new Error(
                "OpenCode attempted to execute a native tool. Bridge inference is text-only and Pi executes every tool.",
              );
              error.code = "native_tool_attempted";
              error.outputStarted = outputStarted();
              state.terminal = { ok: false, error };
            }
            resolveTerminal();
            return;
          }
          default:
            break;
        }
        // Pause the upstream event reader while the client is not draining its
        // socket. Without this, a slow SSE consumer makes Node buffer the whole
        // answer in memory before the OS finally pushes back.
        if (options.waitForDrain) await options.waitForDrain();
      }
    } catch (error) {
      streamError = error;
    } finally {
      resolveTerminal();
    }
  })();

  let abortHandler;
  const aborted = new Promise((resolve) => {
    abortHandler = () => resolve(true);
    if (signal.aborted) abortHandler();
    else signal.addEventListener("abort", abortHandler, { once: true });
  });

  try {
    const prompted = await opencodeFetch(
      service,
      `/api/session/${encodeURIComponent(sessionId)}/prompt`,
      {
        method: "POST",
        body: JSON.stringify({ text: prompt }),
        signal,
      },
    );
    if (!prompted.ok) {
      const error = new Error(
        `OpenCode prompt failed (HTTP ${prompted.status}): ${formatServerError(prompted.data)}`,
      );
      error.status = prompted.status;
      error.data = prompted.data;
      throw error;
    }

    await Promise.race([terminal, aborted]);
    if (signal.aborted) {
      const reason =
        signal.reason instanceof Error
          ? signal.reason
          : new Error("OpenCode generation timed out");
      reason.code = "aborted";
      throw reason;
    }
    if (!state.terminal) {
      throw (
        streamError ||
        new Error("OpenCode event stream ended before the generation completed")
      );
    }
    if (!state.terminal.ok) throw state.terminal.error;

    return {
      text: combined("textDelta", "textEnded", state.text),
      reasoning: combined("reasoningDelta", "reasoningEnded", state.reasoning),
      tokens: state.tokens || undefined,
      cost: state.cost,
      events: state.events,
    };
  } finally {
    signal.removeEventListener("abort", abortHandler);
    await reader.cancel();
    await pump.catch(() => {});
  }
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
  const result = response.data?.data || {};
  const size =
    String(result.text || "").length + String(result.reasoning || "").length;
  if (size > MAX_RESPONSE_CHARS) {
    const error = new Error(
      `OpenCode response exceeded the ${MAX_RESPONSE_CHARS}-character safety limit`,
    );
    error.code = "response_too_large";
    throw error;
  }
  return result;
}

/**
 * Run one generation, rotating the egress address and retrying once when the
 * free-tier wall is hit. The caller keeps the returned session ID so cleanup
 * always targets the live session.
 *
 * `session.prompt` reports provider failures as events, not HTTP statuses, so
 * generateViaPrompt attaches the structured error and marks whether any
 * reasoning text was already streamed. A response that has started cannot be
 * retried without duplicating output.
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
  options = {},
) {
  const run = async (id) => {
    if (PROMPT_EVENTS) {
      try {
        return {
          result: await generateViaPrompt(service, id, prompt, signal, options),
          sessionId: id,
        };
      } catch (error) {
        if (error.code !== "event_stream_unavailable") throw error;
        log(
          "WARN",
          `event feed unavailable; falling back to session.generate: ${error.message}`,
        );
      }
    }
    return {
      result: await generate(service, id, prompt, signal, reasoningEffort),
      sessionId: id,
    };
  };

  try {
    return await run(sessionId);
  } catch (error) {
    if (
      !error.data ||
      !isRateLimitError(error.data) ||
      error.outputStarted ||
      !(await rotateEgress())
    ) {
      throw error;
    }

    await deleteSession(service, sessionId);
    // The first session produced no streamed output, so any partially decoded
    // envelope belongs to the discarded attempt.
    if (options.onRetry) options.onRetry();
    const nextSessionId = await createSession(service, model, variant, projectDirectory);
    log("INFO", `rate limit retry on fresh egress; opencodeSession=${nextSessionId}`);
    try {
      return await run(nextSessionId);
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
  // The excerpt is conversation history and therefore untrusted. Escape it so
  // a message cannot close the wrapper and replace the summarizer's rules.
  const excerpt = escapePromptSection(text);
  const task = escapePromptSection(label);
  return `You are the compaction model for Pi Coding Agent. Summarize the conversation excerpt below so another model can continue the work without seeing the original messages.

Task: ${task}

Preserve, in plain text:
- the user's goals, requirements, and constraints
- decisions and their reasons
- files, commands, errors, and test results
- unresolved work and the next concrete step

Do not invent facts. Do not call tools. Return only the summary text, with no JSON envelope, no markdown fences, and no commentary about these instructions.

<conversation_excerpt>
${excerpt}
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

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return sendJson(
      response,
      400,
      openaiError(
        "The request body must be a JSON object.",
        "invalid_request_body",
        "invalid_request_error",
      ),
    );
  }
  if (exceedsNestingLimit(body)) {
    return sendJson(
      response,
      400,
      openaiError(
        `The request body is nested too deeply (limit ${MAX_BODY_DEPTH} levels).`,
        "request_too_deep",
        "invalid_request_error",
      ),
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
  // OpenAI clients must opt in to usage in the final stream chunk. Pi always
  // does; other clients that omit stream_options should not receive it.
  const includeStreamUsage =
    wantsStream && body.stream_options?.include_usage === true;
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
  const streamWriter = wantsStream
    ? createStreamWriter(response, requestId, modelId, {
        includeUsage: includeStreamUsage,
        stop,
      })
    : null;
  const envelopeParser = streamWriter
    ? createIncrementalEnvelopeParser({
        onTextDelta: (delta) => streamWriter.text(delta),
      })
    : null;
  const reasoningStream = streamWriter
    ? (delta) => streamWriter.reasoning(delta)
    : null;
  const generationOptions = {
    onReasoningDelta: reasoningStream,
    waitForDrain: streamWriter
      ? () => streamWriter.waitForDrain()
      : undefined,
  };
  if (envelopeParser) {
    generationOptions.onTextDelta = (delta) => envelopeParser.push(delta);
    generationOptions.outputStarted = () => Boolean(streamWriter?.isStarted());
    generationOptions.onRetry = () => {
      envelopeParser.reset();
      streamWriter?.resetTextPreview();
    };
  }
  let clientClosed = false;
  const onClientClose = () => {
    if (response.writableEnded) return;
    clientClosed = true;
    abortController.abort(new Error("client disconnected"));
  };
  response.once("close", onClientClose);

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
        generationOptions,
      );
      result = generation.result;
      sessionId = generation.sessionId;
    } catch (error) {
      if (reasoningEffort && !error.outputStarted && isReasoningRejection(error)) {
        log(
          "WARN",
          `request ${requestId} OpenCode rejected reasoning_effort "${reasoningEffort}" (${formatServerError(error.data)}); retrying once without reasoning_effort`,
        );
        if (DEBUG) {
          log("DEBUG", `request ${requestId} retry reasoning_effort: '(omitted)'`);
        }
        await deleteSession(service, sessionId);
        if (envelopeParser) envelopeParser.reset();
        streamWriter?.resetTextPreview();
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
          generationOptions,
        );
        result = generation.result;
        sessionId = generation.sessionId;
      } else {
        throw error;
      }
    }

    let text = String(result.text || "");
    const checkResultSize = () => {
      const size =
        String(result.text || "").length + String(result.reasoning || "").length;
      if (size > MAX_RESPONSE_CHARS) {
        const error = new Error(
          `OpenCode response exceeded the ${MAX_RESPONSE_CHARS}-character safety limit`,
        );
        error.code = "response_too_large";
        error.outputStarted = Boolean(streamWriter?.isStarted());
        throw error;
      }
    };
    checkResultSize();
    // A truncated protocol envelope is rejected by parseModelOutput as empty.
    // Treat it like an empty answer so the one bounded retry runs instead of
    // returning a 502 on the first malformed upstream response.
    let parsed = text.trim()
      ? parseModelOutput(text, availableToolNames)
      : { type: "empty", text: "" };
    let emptyRetried = false;
    let reasoningSuppressed = false;
    // Reasoning frames start the SSE body before the JSON envelope is known.
    // They are not answer content, so an empty answer can still be retried in a
    // fresh session as long as no answer text has reached the client. The retry
    // suppresses its reasoning to avoid replaying the first attempt's thinking.
    if (parsed.type === "empty" && RETRY_EMPTY && !streamWriter?.hasAnswerText()) {
      const firstReasoning = String(result.reasoning || "");
      const droppingReasoning = Boolean(reasoningEffort || variant);
      log(
        "WARN",
        `request ${requestId} empty upstream response (textChars=${text.length} reasoningChars=${firstReasoning.length} events=${summarizeEventCounts(result.events)} parser=${parserSnapshot(envelopeParser)} preview=${responsePreview(text)}); retrying once with a protocol reminder${droppingReasoning ? " and default reasoning" : ""}`,
      );
      const retryPrompt = `REMINDER: Native tools are disabled. Your previous response was empty or incomplete. Output no reasoning and no prose. Start your response with "{" and output exactly one complete JSON object now. Do not call native tools. Do not execute anything. Do not emit XML, DSML, <｜DSML｜ ...>, <tool_call>, or any other tool-call markup. Return either {"type":"final","text":"..."} or {"type":"tool_call","name":"...","arguments":{...}}.\n\n${prompt}`;
      // session.prompt records the first user message in history. Start the
      // retry in a fresh session so the model does not see the empty attempt.
      await deleteSession(service, sessionId);
      if (envelopeParser) envelopeParser.reset();
      streamWriter?.resetTextPreview();
      if (streamWriter?.isStarted()) {
        // Reasoning from the first attempt is already on the wire. Keep the
        // client's reasoning sequence contiguous by dropping retry reasoning;
        // answer text remains unaffected.
        reasoningSuppressed = true;
      }
      // A reasoning-only completion means the model spent the turn thinking and
      // never emitted the envelope. Retrying the same high-effort variant tends
      // to repeat that; the base model answers directly. Keep the selected
      // model, drop only the reasoning controls for this fallback attempt.
      reasoningEffort = null;
      variant = undefined;
      const retryGenerationOptions = reasoningSuppressed
        ? { ...generationOptions, onReasoningDelta: undefined }
        : generationOptions;
      sessionId = await createSession(service, model, variant, projectDirectory);
      const generation = await generateWithRotation(
        service,
        sessionId,
        retryPrompt,
        abortController.signal,
        reasoningEffort,
        model,
        variant,
        projectDirectory,
        retryGenerationOptions,
      );
      result = generation.result;
      sessionId = generation.sessionId;
      emptyRetried = true;
      text = String(result.text || "");
      checkResultSize();
      parsed = text.trim()
        ? parseModelOutput(text, availableToolNames)
        : { type: "empty", text: "" };
    }

    const usage = toOpenAIUsage(result.tokens);
    const envelope = envelopeParser ? envelopeParser.finish() : null;
    if (envelope?.conflict) {
      log(
        "WARN",
        `request ${requestId} incremental parser saw conflicting response types; final parser remains authoritative`,
      );
    }
    if (parsed.type === "final" && !streamWriter) {
      // Streaming applies stops inside createStreamWriter, after any held XML
      // suffix has been fed through the incremental stop filter. Cutting here
      // would make a stop sequence that spans the held '<' impossible to see.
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
    const reasoningChars = String(result.reasoning || "").length;
    const eventCounts = summarizeEventCounts(result.events);
    log(
      "INFO",
      `request ${requestId} response type=${parsed.type} chars=${(parsed.text || "").length} reasoningChars=${reasoningChars} events=${eventCounts}${emptyRetried ? " emptyRetries=1" : ""} tools=${parsed.type === "tool_call" ? parsed.name : parsed.type === "tool_calls" ? parsed.calls.map((call) => call.name).join(",") : ""}${recoveredXml ? " via=xml" : ""} durationMs=${Date.now() - startedAt}`,
    );
    if (parsed.type === "empty") {
      log(
        "WARN",
        `request ${requestId} empty upstream response${emptyRetried ? " after retry" : ""} (textChars=${text.length} reasoningChars=${reasoningChars} events=${eventCounts} parser=${parserSnapshot(envelopeParser)} preview=${responsePreview(text)})`,
      );
    }
    if (DEBUG) {
      log("DEBUG", `request ${requestId} response preview=${JSON.stringify(text.slice(0, 500))}`);
    }

    if (parsed.type === "empty") {
      const message = emptyRetried
        ? "The OpenCode backend returned no text after the bridge retried once automatically. Retry the request, or try another free model."
        : streamWriter?.hasAnswerText()
          ? "The OpenCode backend returned no text after partial output was streamed. Retry the request, or try another free model."
          : "The OpenCode backend returned no text. Retry the request, or try another free model.";
      const error = openaiError(message, "empty_response", "server_error");
      if (streamWriter?.isStarted()) {
        await streamWriter.fail(error.error);
        return;
      }
      return sendJson(response, 502, error);
    }

    const finalReasoning = reasoningSuppressed ? "" : result.reasoning || "";
    if (streamWriter) {
      await streamWriter.finish(parsed, usage, finalReasoning);
    } else {
      writeCompletion(response, requestId, modelId, parsed, usage, finalReasoning);
    }
  } catch (error) {
    const aborted = abortController.signal.aborted;
    const message = clientClosed
      ? "client disconnected"
      : aborted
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

    // The socket is gone; there is no one to receive an OpenAI error payload.
    if (clientClosed) return;

    let status = 502;
    let payload = openaiError(
      `${message}. Ensure the OpenCode background service is running: opencode service status`,
      "opencode_error",
      "server_error",
    );
    let extraHeaders = {};

    if (error.data && isContextOverflowError(error.data)) {
      status = 400;
      payload = openaiError(
        contextOverflowMessage(error.data),
        "context_length_exceeded",
        "invalid_request_error",
      );
    } else if (error.data && isRateLimitError(error.data)) {
      status = 429;
      extraHeaders = { "retry-after": "15" };
      payload = openaiError(
        `${formatServerError(error.data)} The free-tier quota is enforced by the local OpenCode server. The bridge requests a fresh WARP/Psiphon egress address automatically; retry after a short delay.`,
        "rate_limit_exceeded",
        "rate_limit_error",
      );
    } else if (error.code === "response_too_large" || error.code === "event_frame_too_large") {
      status = 502;
      payload = openaiError(
        message,
        error.code,
        "server_error",
      );
    }

    // Once reasoning has been emitted the status line and headers are gone.
    // Terminate the SSE stream with an error frame instead of corrupt JSON.
    if (streamWriter?.isStarted() || response.headersSent) {
      if (streamWriter?.isStarted()) await streamWriter.fail(payload.error);
      else if (!response.writableEnded) response.end();
      return;
    }
    return sendJson(response, status, payload, extraHeaders);
  } finally {
    clearTimeout(timeout);
    response.off("close", onClientClose);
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
  const memory = process.memoryUsage();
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
    sessions: ownedSessions.size,
    uptimeSeconds: Math.floor(process.uptime()),
    memory: {
      rssBytes: memory.rss,
      heapUsedBytes: memory.heapUsed,
    },
    limits: {
      maxResponseChars: MAX_RESPONSE_CHARS,
      maxEventFrameChars: MAX_EVENT_FRAME_CHARS,
      maxBodyBytes: MAX_BODY_BYTES,
      maxBodyDepth: MAX_BODY_DEPTH,
    },
    authRequired: Boolean(API_KEY),
    rateLimit: {
      egressProxy: EGRESS_PROXY || null,
      rotateOn429: ROTATE_ON_429,
    },
  });
}

function methodNotAllowed(response, allowed) {
  return sendJson(
    response,
    405,
    openaiError(
      `Method not allowed. Use ${allowed}.`,
      "method_not_allowed",
      "invalid_request_error",
    ),
    { allow: allowed },
  );
}

const server = http.createServer(async (request, response) => {
  setCors(response);
  // A client reset can emit 'error' on the response after writeHead. Without a
  // listener Node treats it as an uncaught exception and exits the bridge.
  response.on("error", (error) => {
    log("WARN", `response error: ${error.message}`);
  });
  if (request.method === "OPTIONS") {
    response.writeHead(204);
    response.end();
    return;
  }

  if (!requireApiKey(request, response)) return;

  let url;
  try {
    url = new URL(request.url || "/", `http://${request.headers.host || "localhost"}`);
  } catch {
    return sendJson(
      response,
      400,
      openaiError("Malformed request URL.", "invalid_url", "invalid_request_error"),
    );
  }

  try {
    if (url.pathname === "/health" || url.pathname === "/") {
      if (request.method !== "GET") return methodNotAllowed(response, "GET");
      return await handleHealth(response);
    }
    if (url.pathname === "/v1/models" || url.pathname === "/models") {
      if (request.method !== "GET") return methodNotAllowed(response, "GET");
      return await handleModels(response);
    }
    if (url.pathname === "/v1/props" || url.pathname === "/props") {
      if (request.method !== "GET") return methodNotAllowed(response, "GET");
      return await handleProps(response, url);
    }
    const modelMatch = /^\/(?:v1\/)?models\/(.+)$/.exec(url.pathname);
    if (modelMatch) {
      if (request.method !== "GET") return methodNotAllowed(response, "GET");
      let modelId;
      try {
        modelId = decodeURIComponent(modelMatch[1]);
      } catch {
        return sendJson(
          response,
          400,
          openaiError("Malformed model ID.", "invalid_model_id", "invalid_request_error"),
        );
      }
      return await handleModel(response, modelId);
    }
    if (
      url.pathname === "/v1/chat/completions" ||
      url.pathname === "/chat/completions"
    ) {
      if (request.method !== "POST") return methodNotAllowed(response, "POST");
      const body = await readBody(request);
      return await handleChat(request, response, body);
    }
    return sendJson(
      response,
      404,
      openaiError(`No route for ${request.method} ${url.pathname}`, "not_found"),
    );
  } catch (error) {
    const status =
      Number.isInteger(error.status) && error.status >= 400 && error.status <= 599
        ? error.status
        : 500;
    const code = error.code || (status === 413 ? "request_too_large" : "internal_error");
    const headers =
      status === 413 && !response.headersSent ? { connection: "close" } : {};
    log(
      status >= 500 ? "ERROR" : "WARN",
      `unhandled ${request.method} ${url.pathname}: ${error.message}`,
    );
    if (!response.headersSent) {
      sendJson(
        response,
        status,
        openaiError(error.message || String(error), code),
        headers,
      );
    } else {
      if (!response.writableEnded) response.end();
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
  // Exit so the watchdog can start a clean process instead of leaving the
  // bridge alive in an undefined state.
  process.exit(1);
});
process.on("unhandledRejection", (error) => {
  log("ERROR", `unhandledRejection: ${error?.stack || error}`);
  process.exit(1);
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

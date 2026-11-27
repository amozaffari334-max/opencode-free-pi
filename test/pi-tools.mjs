#!/usr/bin/env node
/**
 * Pi tool-calling integration test through an OpenCode Free bridge.
 *
 * Usage:
 *   npm run test:pi            # local bridge, installed provider extension
 *   npm run test:pi:remote     # public srv.us URL, generated models.json
 *
 * Optional:
 *   OPENCODE_FREE_LOCAL_URL     default http://127.0.0.1:8787
 *   OPENCODE_FREE_PI_BASE_URL   use an explicit remote base URL
 *   OPENCODE_FREE_API_KEY       default read from the agent key file
 *   OPENCODE_FREE_API_KEY_FILE
 *   OPENCODE_FREE_TEST_MODEL    default deepseek-v4.1-flash-free when present
 *   OPENCODE_FREE_PI_BIN        default `pi` on PATH
 *
 * Remote mode creates a throwaway models.json with no thinkingLevelMap and
 * points Pi at the bridge's OpenAI-compatible endpoint, proving the server
 * clamps unsupported reasoning levels by itself.
 *
 * This invokes the real Pi harness and asks it to execute read, bash, write,
 * and edit through the bridge's OpenAI-compatible endpoint. It consumes a
 * small amount of the OpenCode free-tier quota and is not part of `npm test`.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = normalizeRoot(
  process.env.OPENCODE_FREE_LOCAL_URL || "http://127.0.0.1:8787",
);
const remoteRequested = process.argv.includes("--remote");
const remoteBase = normalizeRoot(
  process.env.OPENCODE_FREE_PI_BASE_URL ||
    (remoteRequested
      ? readText(path.join(os.homedir(), ".pi", "agent", "srv.us-url"))
      : ""),
);
const targetRoot = remoteBase || root;
const providerId = remoteBase ? "opencode-remote" : "opencode-free";
const keyFile =
  process.env.OPENCODE_FREE_API_KEY_FILE ||
  path.join(os.homedir(), ".pi", "agent", "opencode-free-api-key");
const apiKey =
  String(process.env.OPENCODE_FREE_API_KEY || "").trim() || readText(keyFile);
const piBin = process.env.OPENCODE_FREE_PI_BIN || "pi";
let piEnvironment = process.env;
let piExtraArgs = [];

let passed = 0;
const failures = [];

function readText(file) {
  try {
    return fs.readFileSync(file, "utf8").trim();
  } catch {
    return "";
  }
}

function normalizeRoot(value) {
  return String(value || "")
    .trim()
    .replace(/\/+$/, "")
    .replace(/\/v1$/, "");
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

async function fetchModels() {
  const response = await fetch(`${targetRoot}/v1/models`, {
    headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {},
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    throw new Error(`GET ${targetRoot}/v1/models returned HTTP ${response.status}`);
  }
  const payload = await response.json();
  return Array.isArray(payload.data) ? payload.data : [];
}

function selectModel(models) {
  const requested = String(process.env.OPENCODE_FREE_TEST_MODEL || "").trim();
  if (requested) {
    const match = models.find((model) => model.id === requested);
    if (!match) {
      throw new Error(
        `OPENCODE_FREE_TEST_MODEL="${requested}" is not in the live catalog`,
      );
    }
    return match;
  }
  return (
    models.find((model) => model.id === "deepseek-v4.1-flash-free") ||
    models.find((model) => model.capabilities?.tools !== false) ||
    models[0]
  );
}

/**
 * Create an external Pi configuration that deliberately omits
 * thinkingLevelMap. Pi will send standard reasoning_effort values such as
 * "medium"; the bridge must clamp them to the live variants.
 */
function createRemoteAgent(models) {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "opencode-free-pi-agent-"),
  );
  const config = {
    $schema: "https://pi.dev/schemas/models.schema.json",
    providers: {
      [providerId]: {
        baseUrl: `${targetRoot}/v1`,
        api: "openai-completions",
        apiKey,
        models: models.map((entry) => ({
          id: entry.id,
          name: entry.name || entry.id,
          reasoning: true,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: entry.context_window,
          maxTokens: entry.max_output_tokens,
        })),
      },
    },
  };
  fs.writeFileSync(
    path.join(directory, "models.json"),
    JSON.stringify(config, null, 2) + "\n",
    { mode: 0o600 },
  );
  return directory;
}

function parseEvents(stdout) {
  const events = [];
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      events.push(JSON.parse(trimmed));
    } catch {
      // Pi may print non-JSON diagnostics before the JSONL stream.
    }
  }
  return events;
}

function runPi({ modelId, cwd, tools, prompt }) {
  const args = [
    ...piExtraArgs,
    "--no-mcp",
    "--no-skills",
    "--no-context-files",
    "--no-session",
    "--provider",
    providerId,
    "--model",
    modelId,
    "--mode",
    "json",
    "--tools",
    tools,
    "-p",
    prompt,
  ];
  const result = spawnSync(piBin, args, {
    cwd,
    encoding: "utf8",
    timeout: 300_000,
    maxBuffer: 64 * 1024 * 1024,
    env: piEnvironment,
  });
  const events = parseEvents(result.stdout || "");
  const toolEnds = events.filter((event) => event.type === "tool_execution_end");
  const errorMessages = events
    .filter((event) => event.type === "message_end")
    .map((event) => event.message?.errorMessage)
    .filter(Boolean);
  return {
    status: result.status,
    signal: result.signal,
    stderr: String(result.stderr || "").trim(),
    events,
    toolEnds,
    errorMessages,
  };
}

function toolOutput(toolEnd) {
  const result = toolEnd?.result;
  if (!result) return "";
  if (Array.isArray(result.content)) {
    return result.content
      .map((part) => (typeof part?.text === "string" ? part.text : ""))
      .join("")
      .trim();
  }
  if (typeof result.structuredContent === "string") {
    return result.structuredContent.trim();
  }
  return "";
}

function parseScale(text) {
  const match = /^([\d.]+)([KMG]?)$/i.exec(String(text || "").trim());
  if (!match) return null;
  const multipliers = { "": 1, K: 1_000, M: 1_000_000, G: 1_000_000_000 };
  return Number(match[1]) * multipliers[match[2].toUpperCase()];
}

function closeEnough(actual, expected) {
  return (
    Number.isFinite(actual) &&
    Number.isFinite(expected) &&
    expected > 0 &&
    Math.abs(actual - expected) / expected <= 0.06
  );
}

function piCatalogRows() {
  const result = spawnSync(piBin, [...piExtraArgs, "--list-models", providerId], {
    encoding: "utf8",
    timeout: 60_000,
    maxBuffer: 16 * 1024 * 1024,
    env: piEnvironment,
  });
  if (result.error || result.status !== 0) {
    return { rows: [], error: String(result.stderr || result.error || "").trim() };
  }
  const rows = [];
  for (const line of String(result.stdout || "").split("\n")) {
    const parts = line.trim().split(/\s+/);
    if (parts.length >= 4 && parts[0] === providerId) {
      rows.push({
        id: parts[1],
        context: parseScale(parts[2]),
        maxOutput: parseScale(parts[3]),
      });
    }
  }
  return { rows, error: "" };
}

function verifyPiCatalog(models) {
  const { rows, error } = piCatalogRows();
  check(
    "Pi loads the live model catalog",
    rows.length > 0 && !error,
    error || `${rows.length} row(s)`,
  );
  const liveIds = new Set(models.map((model) => model.id));
  const piIds = new Set(rows.map((row) => row.id));
  const missing = [...liveIds].filter((id) => !piIds.has(id));
  const extra = [...piIds].filter((id) => !liveIds.has(id));
  check(
    "Pi lists every model from /v1/models",
    missing.length === 0 && extra.length === 0,
    `missing=${missing.join(",") || "none"} extra=${extra.join(",") || "none"}`,
  );

  const byId = new Map(models.map((model) => [model.id, model]));
  const mismatches = [];
  for (const row of rows) {
    const live = byId.get(row.id);
    if (!live) continue;
    if (
      !closeEnough(row.context, live.context_window) ||
      !closeEnough(row.maxOutput, live.max_output_tokens)
    ) {
      mismatches.push(
        `${row.id} Pi=${row.context}/${row.maxOutput} API=${live.context_window}/${live.max_output_tokens}`,
      );
    }
  }
  check(
    "Pi context and output limits match /v1/models",
    mismatches.length === 0,
    mismatches.join("; ") || `${rows.length} model(s) within display rounding`,
  );
}

function verifyRun(name, run, expectedOutput, expectedTool, expectedFinal = expectedOutput) {
  check(
    `${name}: Pi exits cleanly`,
    run.status === 0 && !run.signal,
    run.stderr || `exit=${run.status ?? run.signal ?? "unknown"}`,
  );
  check(
    `${name}: no Pi protocol errors`,
    run.errorMessages.length === 0,
    run.errorMessages.join("; "),
  );
  const ends = run.toolEnds.filter(
    (event) => !expectedTool || event.toolName === expectedTool,
  );
  check(
    `${name}: ${expectedTool} executes`,
    ends.length > 0,
    `tool_execution_end events=${run.toolEnds.length}`,
  );
  check(
    `${name}: ${expectedTool} reports success`,
    ends.length > 0 && ends.every((event) => event.isError !== true),
    ends.map((event) => event.isError).join(", "),
  );
  const toolCallTurn = run.events
    .filter((event) => event.type === "message_end")
    .map((event) => event.message)
    .find(
      (message) =>
        message?.role === "assistant" &&
        Array.isArray(message.content) &&
        message.content.some((part) => part?.type === "toolCall"),
    );
  check(
    `${name}: bridge returned OpenAI tool_calls`,
    toolCallTurn?.api === "openai-completions" &&
      toolCallTurn?.rawStopReason === "tool_calls",
    `api=${toolCallTurn?.api} finish=${toolCallTurn?.rawStopReason}`,
  );
  if (expectedOutput !== null) {
    const outputs = ends.map(toolOutput);
    check(
      `${name}: ${expectedTool} returns expected output`,
      outputs.some((output) => output.includes(expectedOutput)),
      outputs.join(" | ").slice(0, 200),
    );
    const final = run.events
      .filter((event) => event.type === "message_end")
      .map((event) => event.message)
      .filter((message) => message?.role === "assistant")
      .at(-1);
    const finalText = Array.isArray(final?.content)
      ? final.content
          .map((part) => (typeof part?.text === "string" ? part.text : ""))
          .join("")
      : "";
    check(
      `${name}: assistant sees the tool result`,
      finalText.includes(expectedFinal),
      finalText.slice(0, 200),
    );
  }
}

if (!targetRoot) {
  console.error("error: set OPENCODE_FREE_LOCAL_URL or start the bridge first");
  process.exit(2);
}
if (remoteRequested && !remoteBase) {
  console.error(
    "error: --remote requires OPENCODE_FREE_PI_BASE_URL or ~/.pi/agent/srv.us-url",
  );
  process.exit(2);
}
if (!apiKey) {
  console.error(`error: no API key in OPENCODE_FREE_API_KEY or ${keyFile}`);
  process.exit(2);
}

const probe = spawnSync(piBin, ["--version"], { encoding: "utf8" });
if (probe.error || probe.status !== 0) {
  console.error(
    `error: cannot run "${piBin}"; install Pi or set OPENCODE_FREE_PI_BIN`,
  );
  process.exit(2);
}
const piVersion = String(probe.stdout || "").trim().split("\n")[0];

const models = await fetchModels();
if (models.length === 0) {
  console.error("error: the bridge returned an empty model catalog");
  process.exit(2);
}
const model = selectModel(models);
if (!model) {
  console.error("error: could not select a model from the live catalog");
  process.exit(2);
}

let remoteAgentDirectory = "";
if (remoteBase) {
  remoteAgentDirectory = createRemoteAgent(models);
  piEnvironment = {
    ...process.env,
    PI_CODING_AGENT_DIR: remoteAgentDirectory,
  };
  piExtraArgs = ["--no-extensions"];
}

const workingDirectory = fs.mkdtempSync(
  path.join(os.tmpdir(), "opencode-free-pi-tools-"),
);
const contextFile = path.join(workingDirectory, "context.txt");
const writeFile = path.join(workingDirectory, "pi-tool.txt");
fs.writeFileSync(contextFile, "PI_TOOL_READ_OK\n");

console.log(
  `Pi ${piVersion}; provider ${providerId}; endpoint ${targetRoot}/v1; model ${model.id}`,
);
console.log(
  `cwd ${workingDirectory}${remoteAgentDirectory ? `; agent ${remoteAgentDirectory} (no thinkingLevelMap)` : ""}`,
);
console.log("");

try {
  verifyPiCatalog(models);
  console.log("");

  const read = runPi({
    modelId: model.id,
    cwd: workingDirectory,
    tools: "read",
    prompt:
      "Use the read tool to read context.txt in the current directory. Reply with its exact contents and nothing else.",
  });
  verifyRun("read", read, "PI_TOOL_READ_OK", "read");

  const bash = runPi({
    modelId: model.id,
    cwd: workingDirectory,
    tools: "bash",
    prompt:
      "Use the bash tool to run exactly: printf 'PI_TOOL_BASH_OK\\n' . Then reply with the command output and nothing else.",
  });
  verifyRun("bash", bash, "PI_TOOL_BASH_OK", "bash");

  const write = runPi({
    modelId: model.id,
    cwd: workingDirectory,
    tools: "write",
    prompt:
      "Use the write tool to create pi-tool.txt containing exactly PI_TOOL_WRITE_OK followed by a newline. Then reply DONE.",
  });
  verifyRun("write", write, "Successfully wrote", "write", "DONE");
  check(
    "write: file exists with exact content",
    fs.existsSync(writeFile) &&
      fs.readFileSync(writeFile, "utf8") === "PI_TOOL_WRITE_OK\n",
    fs.existsSync(writeFile)
      ? JSON.stringify(fs.readFileSync(writeFile, "utf8"))
      : "file missing",
  );

  const edit = runPi({
    modelId: model.id,
    cwd: workingDirectory,
    tools: "edit",
    prompt:
      "Use the edit tool to replace PI_TOOL_WRITE_OK with PI_TOOL_EDIT_OK in pi-tool.txt. Then reply DONE.",
  });
  verifyRun("edit", edit, "Successfully replaced", "edit", "DONE");
  check(
    "edit: file contains the replacement",
    fs.existsSync(writeFile) &&
      fs.readFileSync(writeFile, "utf8") === "PI_TOOL_EDIT_OK\n",
    fs.existsSync(writeFile)
      ? JSON.stringify(fs.readFileSync(writeFile, "utf8"))
      : "file missing",
  );
} finally {
  fs.rmSync(workingDirectory, { recursive: true, force: true });
  if (remoteAgentDirectory) {
    fs.rmSync(remoteAgentDirectory, { recursive: true, force: true });
  }
}

console.log("");
console.log(`Result: ${passed} passed, ${failures.length} failed`);
if (failures.length > 0) {
  console.log(`Failed checks: ${failures.join("; ")}`);
  process.exitCode = 1;
}

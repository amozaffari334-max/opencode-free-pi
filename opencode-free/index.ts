// @ts-nocheck
/**
 * Pi provider extension: OpenCode Zen free models through a local bridge.
 *
 * Pi remains the harness. Every model request goes to the local bridge, which
 * routes inference through the trusted local OpenCode server. Tool calls come
 * back to Pi and are executed by Pi's tool runner.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import {
  BRIDGE_HOST,
  BRIDGE_PORT,
  BRIDGE_VERSION,
  THINKING_LEVELS,
  apiKeyFile,
  availableThinkingLevels,
  discoverModels,
  readService,
  resolveApiKey,
} from "./lib.mjs";

const PROVIDER_ID = "opencode-free";
const PROVIDER_NAME = "OpenCode Zen Free (local bridge)";
const AGENT_DIR =
  process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
const LOG_FILE =
  process.env.OPENCODE_FREE_LOG ||
  path.join(AGENT_DIR, "opencode-free-bridge.log");
const WATCHDOG_LOG =
  process.env.OPENCODE_FREE_WATCHDOG_LOG ||
  path.join(AGENT_DIR, "opencode-free-watchdog.log");
const PID_FILE = path.join(AGENT_DIR, "opencode-free-bridge.pid");
const WATCHDOG_PID_FILE = path.join(AGENT_DIR, "opencode-free-watchdog.pid");

let extensionDir = path.join(AGENT_DIR, "extensions", "opencode-free");
try {
  extensionDir = path.dirname(fileURLToPath(import.meta.url));
} catch {
  // Fall back to the standard global extension location.
}
const WATCHDOG_SCRIPT = path.join(extensionDir, "bridge-watchdog.sh");

let discoveryNote = "";
let discoveryError = "";
let registeredModels = [];

/**
 * Every registered free model must declare a thinkingLevelMap. Models without
 * reasoning variants explicitly mark all levels unsupported.
 */
function withThinkingMetadata(model) {
  return {
    ...model,
    thinkingLevelMap:
      model.thinkingLevelMap ?? {
        off: null,
        minimal: null,
        low: null,
        medium: null,
        high: null,
        xhigh: null,
        max: null,
      },
  };
}

/**
 * Fetch the complete free-model catalog from the local OpenCode server.
 *
 * No model IDs are hard-coded. A failed refresh keeps the last successful list
 * (if any) and records the real error for the status commands.
 */
async function loadLiveModels() {
  try {
    const models = await discoverModels();
    registeredModels = models.map(withThinkingMetadata);
    discoveryNote = `live catalog (${registeredModels.length} free model(s))`;
    discoveryError = "";
    return true;
  } catch (error) {
    discoveryNote =
      registeredModels.length > 0
        ? "live catalog unavailable; keeping last successful list"
        : "live catalog unavailable";
    discoveryError = error instanceof Error ? error.message : String(error);
    return false;
  }
}

function registerProvider(pi) {
  pi.registerProvider(PROVIDER_ID, {
    name: PROVIDER_NAME,
    baseUrl: `${bridgeUrl()}/v1`,
    apiKey: resolveApiKey(AGENT_DIR).key || "local-bridge",
    api: "openai-completions",
    models: registeredModels,
  });
}

/**
 * Pi's built-in llama.cpp provider hard-codes a two-state thinking map
 * (`off`/`medium`) for every reasoning model. That is correct for a real
 * llama.cpp server, whose template exposes one enable_thinking toggle, but it
 * hides OpenCode's actual levels behind the bridge.
 *
 * When LLAMA_BASE_URL points at this bridge, register the same provider ID
 * again with the live thinkingLevelMap. The health check keeps real llama.cpp
 * servers untouched. The override is re-applied at session start because Pi's
 * built-in registration can win after the extension factory queues its own.
 */
let llamaBridgeOverride = false;

function llamaBaseUrl() {
  const raw = String(process.env.LLAMA_BASE_URL || "").trim();
  if (!raw) return null;
  return raw.replace(/\/+$/, "").replace(/\/v1$/, "");
}

function llamaApiKey() {
  return String(
    process.env.LLAMA_API_KEY || resolveApiKey(AGENT_DIR).key || "",
  ).trim();
}

async function registerLlamaBridgeProvider(pi) {
  const base = llamaBaseUrl();
  if (!base || registeredModels.length === 0) return false;

  const key = llamaApiKey();
  try {
    const response = await fetch(`${base}/health`, {
      headers: key ? { authorization: `Bearer ${key}` } : {},
      signal: AbortSignal.timeout(1500),
    });
    if (!response.ok) return false;
    const health = await response.json();
    if (health?.bridge !== "opencode-free") return false;
  } catch {
    // The bridge may still be starting; session_start retries.
    return false;
  }

  pi.registerProvider("llama.cpp", {
    name: "llama.cpp (OpenCode Free bridge)",
    baseUrl: `${base}/v1`,
    apiKey: key || "local-bridge",
    api: "openai-completions",
    models: registeredModels,
    async refreshModels() {
      const models = await discoverModels();
      if (models.length > 0) registeredModels = models.map(withThinkingMetadata);
      return registeredModels;
    },
  });
  llamaBridgeOverride = true;
  return true;
}

function bridgeUrl() {
  return `http://${BRIDGE_HOST}:${BRIDGE_PORT}`;
}

let bridgeHealthError = "";

function bridgeAuthorizationHeaders() {
  const { key } = resolveApiKey(AGENT_DIR);
  return key ? { authorization: `Bearer ${key}` } : {};
}

async function bridgeHealth() {
  bridgeHealthError = "";
  try {
    const response = await fetch(`${bridgeUrl()}/health`, {
      headers: bridgeAuthorizationHeaders(),
      signal: AbortSignal.timeout(1500),
    });
    if (response.status === 401) {
      bridgeHealthError =
        `Bridge rejected the configured API key. Set OPENCODE_FREE_API_KEY or ` +
        `${apiKeyFile(AGENT_DIR)} consistently, then run /opencode-free restart.`;
      return null;
    }
    if (!response.ok) {
      bridgeHealthError = `Bridge health check failed (HTTP ${response.status}).`;
      return null;
    }
    const health = await response.json();
    if (health?.bridge !== "opencode-free") {
      bridgeHealthError = "The health endpoint returned an unexpected response.";
      return null;
    }
    return health;
  } catch {
    return null;
  }
}

function logTail(file, lines = 12) {
  try {
    const content = fs.readFileSync(file, "utf8").trimEnd().split("\n");
    return content.slice(-lines).join("\n");
  } catch {
    return "";
  }
}

function bridgeLogTail(lines = 12) {
  return logTail(LOG_FILE, lines);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readPid(file) {
  try {
    const pid = Number(fs.readFileSync(file, "utf8").trim());
    return Number.isFinite(pid) && pid > 1 ? pid : 0;
  } catch {
    return 0;
  }
}

function processCommand(pid) {
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ");
  } catch {
    // /proc is Linux-only.
    return null;
  }
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function isBridgePid(pid) {
  const cmdline = processCommand(pid);
  if (cmdline === null) return processAlive(pid);
  return cmdline.includes("bridge.mjs") && cmdline.includes("opencode-free");
}

function isWatchdogPid(pid) {
  const cmdline = processCommand(pid);
  if (cmdline === null) return processAlive(pid);
  return cmdline.includes("bridge-watchdog.sh");
}

function runningPid(file, predicate) {
  const pid = readPid(file);
  return pid && predicate(pid) ? pid : 0;
}

function signalPid(pid, signal) {
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
}

async function waitForExit(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!processAlive(pid)) return true;
    await sleep(100);
  }
  return !processAlive(pid);
}

async function stopSupervisor() {
  const watchdog = runningPid(WATCHDOG_PID_FILE, isWatchdogPid);
  const bridge = runningPid(PID_FILE, isBridgePid);
  if (watchdog) signalPid(watchdog, "SIGTERM");
  if (bridge) signalPid(bridge, "SIGTERM");
  if (watchdog && !(await waitForExit(watchdog, 3500))) {
    signalPid(watchdog, "SIGKILL");
    await waitForExit(watchdog, 500);
  }
  if (bridge && !(await waitForExit(bridge, 1000))) {
    signalPid(bridge, "SIGKILL");
    await waitForExit(bridge, 500);
  }
  if (!runningPid(WATCHDOG_PID_FILE, isWatchdogPid)) {
    fs.rmSync(WATCHDOG_PID_FILE, { force: true });
  }
  if (!runningPid(PID_FILE, isBridgePid)) {
    fs.rmSync(PID_FILE, { force: true });
  }
}

async function ensureBridge(ctx) {
  let health = await bridgeHealth();
  if (health) {
    if (!health.opencode) {
      ctx.ui.notify(
        "OpenCode Free bridge is running, but the OpenCode server is not reachable. Run: opencode service start",
        "warning",
      );
    }
    if (resolveApiKey(AGENT_DIR).key && !health.authRequired) {
      ctx.ui.notify(
        "The running bridge has the API key gate disabled. Run /opencode-free restart to require the configured key.",
        "warning",
      );
    }
    return;
  }

  if (bridgeHealthError) {
    ctx.ui.notify(bridgeHealthError, "error");
    return;
  }

  const bridgePath = path.join(extensionDir, "bridge.mjs");
  if (!fs.existsSync(bridgePath)) {
    ctx.ui.notify(`OpenCode Free bridge not found at ${bridgePath}`, "error");
    return;
  }
  const useWatchdog = fs.existsSync(WATCHDOG_SCRIPT);

  // Never race the supervisor while it restarts a crashed bridge. Starting a
  // second bridge directly would create an unsupervised process that outlives
  // the watchdog's own child.
  if (useWatchdog && runningPid(WATCHDOG_PID_FILE, isWatchdogPid)) {
    for (let attempt = 0; attempt < 50; attempt++) {
      await sleep(200);
      health = await bridgeHealth();
      if (health) {
        if (!health.opencode) {
          ctx.ui.notify(
            "OpenCode Free bridge started, but the OpenCode server is not reachable. Run: opencode service start",
            "warning",
          );
        }
        return;
      }
    }
    await stopSupervisor();
  }

  const spawnLog = useWatchdog ? WATCHDOG_LOG : LOG_FILE;
  let output: number | undefined;
  try {
    fs.mkdirSync(path.dirname(spawnLog), { recursive: true });
    output = fs.openSync(spawnLog, "a");
    const child = useWatchdog
      ? spawn("bash", [WATCHDOG_SCRIPT], {
          detached: true,
          stdio: ["ignore", output, output],
          env: {
            ...process.env,
            OPENCODE_FREE_PORT: String(BRIDGE_PORT),
            OPENCODE_FREE_BRIDGE_ENTRY: bridgePath,
            OPENCODE_FREE_WATCHDOG_LOG: WATCHDOG_LOG,
          },
        })
      : spawn(process.execPath, [bridgePath], {
          detached: true,
          stdio: ["ignore", output, output],
          env: {
            ...process.env,
            OPENCODE_FREE_PORT: String(BRIDGE_PORT),
          },
        });
    child.unref();
  } catch (error) {
    ctx.ui.notify(`Failed to start OpenCode Free bridge: ${error.message}`, "error");
    return;
  } finally {
    if (output !== undefined) {
      try {
        fs.closeSync(output);
      } catch {
        // Ignore close failures.
      }
    }
  }

  for (let attempt = 0; attempt < 50; attempt++) {
    await sleep(200);
    health = await bridgeHealth();
    if (health) {
      if (!health.opencode) {
        ctx.ui.notify(
          "OpenCode Free bridge started, but the OpenCode server is not reachable. Run: opencode service start",
          "warning",
        );
      }
      return;
    }
  }

  const tail = bridgeLogTail();
  const watchdogTail = useWatchdog ? logTail(WATCHDOG_LOG, 8) : "";
  const logs = [
    tail ? `Bridge log (${LOG_FILE}):\n${tail}` : "",
    watchdogTail ? `Watchdog log (${WATCHDOG_LOG}):\n${watchdogTail}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
  ctx.ui.notify(
    `OpenCode Free bridge did not become healthy. See ${LOG_FILE}${logs ? `\n\n${logs}` : ""}`,
    "error",
  );
}

async function statusText() {
  const health = await bridgeHealth();
  const keyInfo = resolveApiKey(AGENT_DIR);
  const lines = [];
  const watchdog = runningPid(WATCHDOG_PID_FILE, isWatchdogPid);
  lines.push(`Provider: ${PROVIDER_ID}`);
  lines.push(`Bridge: ${bridgeUrl()} ${health ? "UP" : "DOWN"}`);
  lines.push(`Watchdog: ${watchdog ? `UP (pid ${watchdog})` : "DOWN"}`);
  if (health) {
    lines.push(`Bridge version: ${health.version}`);
    lines.push(`Bind: ${health.bind || "unknown"}`);
    const gate = health.authRequired
      ? `required (${keyInfo.source || "configured"})`
      : "disabled";
    lines.push(`API key gate: ${gate}`);
    lines.push(`OpenCode server: ${health.serviceUrl || "unknown"} ${health.opencode ? "reachable" : "UNREACHABLE"}`);
  } else if (bridgeHealthError) {
    lines.push(`Bridge error: ${bridgeHealthError}`);
  }
  lines.push(`Models registered: ${registeredModels.length}`);
  if (llamaBaseUrl()) {
    lines.push(
      `llama.cpp override: ${llamaBridgeOverride ? "active (live thinking levels)" : "inactive (not a bridge URL or bridge unavailable)"}`,
    );
  }
  for (const model of registeredModels) {
    lines.push(`  - ${model.id} (context ${model.contextWindow}, max ${model.maxTokens})`);
  }
  if (discoveryNote) lines.push(`Discovery: ${discoveryNote}`);
  if (discoveryError) lines.push(`Discovery error: ${discoveryError}`);
  try {
    const service = readService();
    lines.push(`Service file: ${service.url}`);
  } catch (error) {
    lines.push(`Service file: ${error.message}`);
  }
  const tail = bridgeLogTail(8);
  if (tail) lines.push(`Recent bridge log:\n${tail}`);
  return lines.join("\n");
}

export default async function (pi: ExtensionAPI) {
  await loadLiveModels();
  registerProvider(pi);
  await registerLlamaBridgeProvider(pi);

  pi.on("session_start", async (_event, ctx) => {
    await ensureBridge(ctx);

    const refreshed = await loadLiveModels();
    if (refreshed) {
      registerProvider(pi);
      await registerLlamaBridgeProvider(pi);
      if (registeredModels.length === 0) {
        ctx.ui.notify("The live OpenCode catalog returned no free models.", "warning");
      }
    } else {
      ctx.ui.notify(`Live OpenCode model discovery failed: ${discoveryError}`, "warning");
    }
  });

  pi.registerCommand("opencode-free", {
    description: "Show, refresh, restart, or stop the OpenCode Free local bridge",
    handler: async (args, ctx) => {
      const action = String(args || "").trim().toLowerCase();
      if (action === "refresh") {
        const refreshed = await loadLiveModels();
        if (refreshed) {
          registerProvider(pi);
          await registerLlamaBridgeProvider(pi);
        }
        ctx.ui.notify(
          refreshed ? await statusText() : `Live model discovery failed: ${discoveryError}`,
          refreshed ? "info" : "error",
        );
        return;
      }
      if (action === "restart") {
        ctx.ui.notify("Restarting OpenCode Free bridge...", "info");
        await stopSupervisor();
        await sleep(600);
        await ensureBridge(ctx);
        const refreshed = await loadLiveModels();
        if (refreshed) {
          registerProvider(pi);
          await registerLlamaBridgeProvider(pi);
        }
        ctx.ui.notify(await statusText(), "info");
        return;
      }
      if (action === "stop") {
        await stopSupervisor();
        ctx.ui.notify("OpenCode Free bridge and watchdog stopped.", "info");
        return;
      }
      ctx.ui.notify(await statusText(), "info");
    },
  });

  pi.registerCommand("opencode-free-models", {
    description: "List the live free models registered from the OpenCode catalog",
    handler: async (_args, ctx) => {
      const lines = registeredModels.map((model) => {
        const levels = availableThinkingLevels(model).join(",") || "off";
        return `${model.id}  —  ${model.name}  (context ${model.contextWindow}, max ${model.maxTokens}; thinking: ${levels})`;
      });
      const body =
        registeredModels.length > 0
          ? `${registeredModels.length} live free model(s):\n${lines.join("\n")}`
          : `No live free models registered.${discoveryError ? `\nDiscovery error: ${discoveryError}` : ""}`;
      ctx.ui.notify(
        `${body}\n\nBridge: ${bridgeUrl()} (v${BRIDGE_VERSION})`,
        registeredModels.length > 0 ? "info" : "warning",
      );
    },
  });

  pi.registerCommand("set-thinking", {
    description: "Set the thinking level (off|minimal|low|medium|high|xhigh|max)",
    getArgumentCompletions: (argumentPrefix) => {
      const prefix = String(argumentPrefix || "").toLowerCase();
      return THINKING_LEVELS.filter((level) => level.startsWith(prefix)).map((level) => ({
        value: level,
        label: level,
        description: `Set thinking level to ${level}`,
      }));
    },
    handler: async (args, ctx) => {
      const level = String(args || "").trim().toLowerCase();
      const available = ctx.model
        ? availableThinkingLevels(ctx.model)
        : THINKING_LEVELS;
      if (!level) {
        ctx.ui.notify(
          `Current thinking level: ${pi.getThinkingLevel()}\nAvailable for ${ctx.model?.id || "this model"}: ${available.join(", ")}\nUsage: /set-thinking <${THINKING_LEVELS.join("|")}>`,
          "info",
        );
        return;
      }
      if (!THINKING_LEVELS.includes(level)) {
        ctx.ui.notify(
          `Unknown thinking level "${level}". Use one of: ${THINKING_LEVELS.join(", ")}.`,
          "error",
        );
        return;
      }
      // Pi clamps to the model's thinkingLevelMap. Read the effective value
      // back so this command reports exactly what --thinking / :level would use.
      pi.setThinkingLevel(level);
      const effective = pi.getThinkingLevel();
      if (effective !== level) {
        ctx.ui.notify(
          `Thinking level ${level} is not available for ${ctx.model?.id || "this model"}. Using ${effective}.`,
          "warning",
        );
        return;
      }
      ctx.ui.notify(`Thinking level set to ${effective}.`, "info");
    },
  });
}

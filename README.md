# OpenCode Free for Pi

**Run OpenCode Zen free models inside [Pi Coding Agent](https://pi.dev) — live catalog, full thinking levels, zero runtime dependencies.**

[![Node.js](https://img.shields.io/badge/node-%3E%3D22-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Pi](https://img.shields.io/badge/Pi-1.6.0%2B-blue)](https://pi.dev)
[![OpenCode](https://img.shields.io/badge/OpenCode-2.3.2%2B-111111)](https://opencode.ai)
[![Runtime dependencies](https://img.shields.io/badge/runtime%20deps-0-brightgreen)](#features)
[![Model discovery](https://img.shields.io/badge/model%20discovery-live-blueviolet)](#live-model-discovery)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)

Pi stays the harness. It owns the conversation, system prompt, tools, and UI. A
tiny loopback bridge uses the already-running OpenCode server for inference only.
No separate API keys, no new accounts, no npm packages, no hard-coded model list.

---

## Table of contents

- [Why this exists](#why-this-exists)
- [Install and run](#install-and-run)
- [What you get](#what-you-get)
- [Architecture](#architecture)
- [How a request works](#how-a-request-works)
- [Live model discovery](#live-model-discovery)
- [Thinking levels](#thinking-levels)
- [Free-tier limits](#free-tier-limits)
- [Tools](#tools)
- [Commands](#commands)
- [Configuration](#configuration)
- [Remote access](#remote-access)
- [Troubleshooting](#troubleshooting)
- [Security](#security)
- [Limitations](#limitations)
- [Verified tests](#verified-tests)
- [Project layout](#project-layout)
- [Contributing](#contributing)
- [License](#license)

---

## Why this exists

OpenCode Zen exposes a rotating catalog of free models through the local
OpenCode server. Pi speaks the OpenAI Chat Completions API. This project bridges
the two without giving up Pi's harness model:

- Pi sends its full transcript and tool schemas on every turn.
- The bridge turns that into one prompt, creates a throwaway OpenCode session,
  calls `session.prompt`, reads the session events, and deletes the session.
- The model answers with a single JSON envelope (`final`, `tool_call`, or
  `tool_calls`), preceded by optional reasoning.
- The bridge converts that envelope into an OpenAI `message` or `tool_calls`
  response and forwards reasoning as `reasoning_content`.
- **Pi executes the tool** and sends the result back as a `tool` message.
- The bridge includes that result in the next prompt.

OpenCode never executes a tool for Pi. Bridge inference is text-only.

## What you get

- **Live-only model catalog.** The Pi model list is fetched from the local
  OpenCode server at extension load and refreshed on every session start. There
  is no fallback list and no hard-coded model ID. Fixed-thinking aliases are
  generated from the same live variants, not from a static table.
- **Thinking levels come from OpenCode.** Pi's per-model levels are built from
  the variants the live catalog advertises. There are no family rules and no
  invented efforts. Clients without a thinking picker can use a generated
  `<model>-<level>` alias instead.
- **All Pi tools stay in Pi.** `read`, `write`, `edit`, `bash`, `grep`, `find`,
  and `ls` are executed by Pi's tool runner.
- **Zero runtime dependencies.** Node.js built-ins plus `fetch()` only.
- **Loopback by default.** The bridge binds to `127.0.0.1` unless you opt into a
  different host. An optional bearer token protects every endpoint when you
  publish it through an srv.us SSH tunnel, a Codespaces public port, or another
  reverse proxy.
- **OpenAI-compatible.** Streaming and non-streaming Chat Completions, tool
  calls, usage accounting, and proper `429` mapping.
- **Reasoning passthrough.** Thinking content from free models is returned as
  OpenAI `reasoning_content` in non-streaming messages and streaming deltas,
  ahead of the parsed answer. Models that do not emit reasoning behave exactly
  as before.
- **Stateless inference.** One fresh OpenCode session per Pi request, deleted
  afterward.
- **Live recovery.** `/opencode-free refresh` re-fetches the catalog and
  re-registers models without restarting Pi. A background watchdog restarts the
  bridge after a crash, an uncaught exception, or `SIGKILL`, with exponential
  backoff for crash loops. Both `start-remote.sh` and Pi's extension start or
  adopt the watchdog instead of launching an unsupervised bridge.
- **Injection-resistant prompts.** Every dynamic prompt section — system and
  developer messages, tool schemas, conversation turns, and tool results — is
  entity-escaped so untrusted text cannot close a section or inject protocol
  instructions.

## Architecture

```mermaid
flowchart LR
  U[User] --> P[Pi Coding Agent]
  P -->|OpenAI Chat Completions| B[opencode-free bridge]
  B -->|POST /api/session| O[Local OpenCode server]
  O --> M[OpenCode Zen free model]
  M --> O
  O --> B
  B -->|message or tool_calls| P
  P -->|executes tool| T[read · write · edit · bash · grep · find · ls]
  T --> P
  P --> U
```

| Layer | Responsibility |
|---|---|
| Pi | Conversation state, system prompt, tool schemas, tool execution, UI |
| Bridge | OpenAI-compatible HTTP/SSE translation, live model lookup, reasoning passthrough, JSON envelope parsing |
| OpenCode | Authenticated inference through the built-in `build` agent |
| Free model | Produces the next JSON envelope |

## Install and run

### 1. Check the basics

You need Node.js 22 or newer, Pi 1.6.0 or newer, and OpenCode 2.3.2 or newer.
OpenCode's background service must be running.

```bash
node --version
pi --version
opencode --version
opencode service status
```

If the service is not running, start it:

```bash
opencode service start
```

### 2. Install the provider

```bash
git clone https://github.com/amozaffari334-max/opencode-free-pi.git
cd opencode-free-pi
./opencode-free/install.sh
```

The installer copies the extension into `~/.pi/agent/extensions/opencode-free`
and checks its syntax. It does not install npm packages and does not need an API
key.

### 3. Confirm the models are visible

```bash
pi --list-models | grep opencode-free
```

You should see the free models your OpenCode server is serving right now. The
list is live, so it can change when OpenCode updates its catalog.

### 4. Start Pi

Pick any model ID from the list:

```bash
pi --provider opencode-free --model <model-id-from-the-list>
```

Or run a single prompt:

```bash
pi -p --provider opencode-free --model <model-id-from-the-list> \
  "Reply with exactly OK"
```

That is all the setup. The extension starts the local bridge automatically when
Pi starts, and the bridge follows OpenCode restarts and port changes by reading
`~/.local/state/opencode/service.json` on every request.

### Optional: choose a thinking level

```bash
# CLI flag
pi -p --provider opencode-free --model <model-id> --thinking high \
  "Explain the trade-offs of optimistic locking."

# Pi's model suffix
pi -p --provider opencode-free --model <model-id>:max \
  "What is 2+2? Reply with just the number."

# Fixed-thinking alias for clients without a picker
pi -p --provider opencode-free --model <model-id>-high \
  "What is 2+2? Reply with just the number."

# Inside an interactive Pi session
/set-thinking high
/set-thinking off
```

Pi only offers levels the selected model actually advertises. If you ask for a
level the model does not have, Pi uses the nearest supported level.
`/set-thinking` shows the effective level. Inside Pi, the extension also adds the
`/opencode-free*` commands listed below.

## How a request works

1. Pi resolves the model and thinking level, then sends an OpenAI Chat
   Completions request to `http://127.0.0.1:8787/v1`.
2. The bridge reads the OpenCode service descriptor and fetches the live model
   catalog.
3. The bridge validates the requested model, resolves the thinking level to an
   exact variant from the live catalog, and creates an inference-only session
   with the built-in `build` agent in a dedicated OpenCode project. That
   project's config keeps native tools declared but sets `tool_choice: "none"`
   for every live free model.
4. The bridge builds a single protocol prompt containing Pi's system prompt,
   tool schemas, and conversation.
5. OpenCode calls the free model and streams its events. Native tool calls are
   disabled, so the model answers with the bridge JSON protocol instead of a
   native tool call.
6. The bridge reads the session-scoped events from OpenCode's global
   `/api/event` feed and matches every frame to its own session ID. Reasoning
   deltas are forwarded immediately as `reasoning_content`. For a `final`
   envelope, decoded `text` is also forwarded incrementally as `content`
   deltas; tool-call envelopes stay fully buffered.
7. The bridge parses the complete JSON envelope as the authoritative answer:
   - `{"type":"final","text":"..."}` becomes an assistant message.
   - `{"type":"tool_call",...}` or `{"type":"tool_calls",...}` becomes OpenAI
     tool calls. Their names and arguments are never emitted as content.
8. Pi executes the tool and sends a `tool` message back.
9. The bridge creates the next inference request with the tool result.
10. The session is deleted when the request finishes, including error, timeout,
   and 429-rotation paths. The bridge generates each session ID, records it in a
   private ledger before creating the session, and tags the session with
   ownership metadata. A crash can skip request cleanup, so bridge startup
   verifies and deletes only IDs from that ledger. It never scans the session
   catalog by title, directory, or project. Inference requests are gated until
   that sweep finishes.

### Why one session per request

Pi sends its full transcript on every turn. Reusing one OpenCode session would
append that transcript to the previous one, duplicating history and coupling
concurrent requests. The bridge therefore creates a fresh session for each
OpenAI request and removes it in `finally`. A 429 rotation stops the limited
session, creates a new one behind the rotated egress address, and deletes both.
Once the inference project is warm, session create/delete costs single-digit to
low-tens of milliseconds, well below model latency. The first request also
initializes the project, so it can take longer.

### Context management and compaction

OpenCode's own compactor is designed for long-lived OpenCode sessions. The
bridge keeps each request to one flattened prompt (Pi's system prompt, tool
schemas, and conversation), so OpenCode cannot checkpoint Pi's cross-request
transcript. Pi 1.6.1 also compacts its local history, but it cannot split one
prompt that is already oversized when the bridge receives it.

The bridge therefore adds a request-side compaction pass:

1. It estimates the complete prompt, including system instructions, tools, and
   the response protocol, using a conservative 3.5 characters per token.
2. At **95% of the selected model's context window**, it chooses the live free
   model with the largest context window (up to 1M tokens; the active model
   wins a tie) and summarizes the oldest complete turns.
3. The summary replaces those turns. System/developer instructions and recent
   turns stay in order, and the reconstructed prompt is sent to the originally
   requested model.
4. If the summary input is larger than the summarizer's window, it is split at
   paragraph or line boundaries and summarized in chunks, then the partial
   summaries are summarized again. Nothing is truncated or silently dropped.
   If the provider still reports overflow, the chunk budget is halved and the
   pass retries.
5. If no older complete turn can be removed (for example, one huge user
   message), or compaction cannot finish, the original prompt is attempted. A
   real provider overflow is returned to the client as HTTP `400` with code
   `context_length_exceeded` instead of a misleading generic `502`.

This is a simulated compaction at the bridge boundary, not a reused OpenCode
session. It does not duplicate history or couple concurrent requests.

## Live model discovery

The extension is intentionally **stateless with respect to model IDs**:

- At extension load, it calls `GET /api/model` on the local OpenCode server.
- On every `session_start`, it refreshes the catalog and re-registers the
  provider.
- `/opencode-free refresh` performs the same refresh on demand.
- `/opencode-free restart` refreshes after restarting the bridge.

A model is included when `providerID === "opencode"` and either its ID contains
`free` or every cost field (`input`, `output`, `cache.read`, `cache.write`) is
zero. That includes zero-cost models such as `big-pickle`. The bridge repeats
this check on every inference request, so a direct client cannot route a paid
model through the free bridge.

There is **no static fallback list**. If discovery fails at startup, the
provider registers zero models; the session-start notification and
`/opencode-free` surface the real error. If a later refresh fails, it keeps the
last successful list and reports the error. This prevents stale model IDs from
silently appearing after the catalog changes. Start OpenCode and run
`/opencode-free refresh` to recover.

The bridge separately writes the current free-model IDs into its dedicated
inference project's `opencode.json` so each model gets `tool_choice: "none"`.
That file is regenerated from the live catalog and is never used as a source for
Pi's model picker.

Example output (your catalog may differ):

```text
opencode-free  seaglass-alpha-free          1.0M     131.1K   yes       no
opencode-free  tidepool-alpha-free          1.0M     131.1K   yes       no
opencode-free  hy4-flash-free               1.0M     65.5K    yes       no
opencode-free  iceman-free                  262.1K   131.1K   no        no
opencode-free  flint-40b-free               262.1K   65.5K    yes       no
opencode-free  deepseek-v4.1-flash-free     200K     32K      yes       no
opencode-free  nemotron-3.5-super-vl-free   1.0M     131.1K   yes       no
opencode-free  beam-free                    1.0M     131.1K   yes       no
opencode-free  mimo-v2.6-flash-free         200K     32K      no        no
opencode-free  nemotron-3.5-lightning-free  262.1K   262.1K   no        no
opencode-free  big-pickle                   200K     32K      no        no
```

Context window and output limit come from `limit.context` and `limit.output`.
Image, audio, and video input are not advertised because the bridge is
text-only.

## Thinking levels

Thinking levels come from the live OpenCode catalog. For each model, the
extension reads `variants[].id` and `settings.reasoningEffort` and exposes
exactly the levels OpenCode advertises. Models without variants stay `off`-only.

OpenCode selects reasoning through `Model.Ref.variant`. The bridge creates each
inference session with that exact variant, so the thinking picker and the
session agree. Reasoning text produced by the variant is returned to the client
as `reasoning_content`; the answer remains the parsed JSON envelope.

Every live variant is also exposed as a fixed-thinking alias:
`<model-id>-<effort>`. For example, a model with `low`, `high`, and `max`
variants appears as `deepseek-v4.1-flash-free-low`,
`deepseek-v4.1-flash-free-high`, and `deepseek-v4.1-flash-free-max`. Selecting
an alias routes to the base model and forces that exact effort; a conflicting
`reasoning_effort` is ignored with a warning. Aliases are recomputed from the
live catalog on every list/retrieve/request, never hard-coded, and an alias
never shadows a real model ID. The alias itself advertises `reasoning: false`
so a client does not layer another thinking picker on top of it.

Use Pi's normal controls:

```bash
# CLI flag
pi -p --provider opencode-free --model <model-id> --thinking high \
  "Reply with exactly OK and nothing else"

# Model suffix
pi -p --provider opencode-free --model <model-id>:max \
  "What is 2+2? Reply with just the number."

# Inside an interactive session
/set-thinking high
/set-thinking off
```

Examples from a live catalog (your catalog may differ):

| Model | OpenCode variants | Pi levels |
|---|---|---|
| `tidepool-alpha-free` | `minimal`, `low`, `medium`, `high`, `xhigh`, `max` | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` |
| `deepseek-v4.1-flash-free` | `low`, `high`, `max` | `off`, `low`, `high`, `max` |
| `hy4-flash-free` | `none`, `high` | `off`, `high` |
| `flint-40b-free` | `low`, `medium`, `high`, `xhigh`, `max` | `off`, `low`, `medium`, `high`, `xhigh`, `max` |
| `iceman-free` | none | `off` |

`off` omits reasoning controls unless the model has an explicit `none`/`off`
variant. Unsupported levels are marked `null` in Pi's `thinkingLevelMap`, so the
local extension clamps them to the nearest available level before sending a
request.

### Pi's built-in `llama.cpp` provider

Pi 1.6.1 hard-codes `off`/`medium` for every reasoning model discovered through
its built-in `llama.cpp` provider. That is the reported "only medium" behavior:
DeepSeek advertises `low`, `high`, and `max` in OpenCode, but the built-in
provider offers only `medium` and the bridge clamps it to `high`.

When this project's extension is installed and `LLAMA_BASE_URL` points at the
bridge, the extension detects the bridge through `/health` and re-registers
`llama.cpp` with the live per-model map. DeepSeek then shows
`off`/`low`/`high`/`max`, and the selected level reaches OpenCode as the exact
variant. A real llama.cpp server is never overridden because it does not answer
with `"bridge":"opencode-free"`.

The Termux env-only path still uses Pi's built-in provider, so its picker shows
only `off`/`medium`. That is an upstream Pi limitation, not a catalog limit; the
bridge still maps `medium` to the nearest live variant. Other machines can get
the full levels by installing the same extension files; no `models.json` is
needed.

Direct OpenAI-compatible clients do not need to know a model's variant map. If
a standard `reasoning_effort` value is not advertised, the bridge clamps it the
same way Pi does: the next higher level wins, then the next lower level. For
example, `medium` on DeepSeek (`low`, `high`, `max`) becomes `high`; `minimal`
becomes `low`; `xhigh` becomes `max`. If the model advertises no variants, the
request is honored with reasoning controls omitted. This is what lets an
external Pi `models.json` connect to the public URL without a
`thinkingLevelMap`.

Unknown level names still return `400 unsupported_thinking_level` so typos are
reported. If OpenCode rejects a variant that the catalog advertised, the bridge
logs a warning and retries once without reasoning controls.

## Free-tier limits

OpenCode meters free-tier usage by the source IP address, not by account or
model. When that address runs out, every free model returns
`Free usage limit reached`, and the bridge maps it to OpenAI
`429 rate_limit_exceeded`. Switching models does not reset the limit.

Wait for the reset or change the egress IP used by the local OpenCode server. If
you already run a rotating proxy or VPN, rotate it and retry; the bridge keeps
talking to the same local OpenCode server and does not need a restart.

For automatic WARP/Psiphon rotation on Linux, see the companion project
[opencode-unlimited](https://github.com/aminmozaffari23-cmyk/opencode-unlimited).
It rotates the address underneath a running OpenCode server, so this provider
follows automatically. The Codespaces bootstrap installs it with the WARP proxy
backend and keeps its source, Psiphon fallback, and the optional Riseup
userspace helper in the persistent checkout directory.

When the bridge sees a free-tier `429`, it asks OpenCode Unlimited for a fresh
egress address, then retries the request once in a new OpenCode session. The
`/health` response reports the configured proxy and whether this fast path is
enabled. OpenCode Unlimited's supervisor also watches OpenCode's log, so
rotation still happens if the bridge is not the caller. Rotations are
serialized behind a shared promise and a short cooldown so a burst of `429`s
does not rotate several times at once.

## Tools

Pi executes every tool. The bridge only decides which tool Pi should call and
returns the result to the model.

The following built-in Pi tools were exercised end to end:

| Tool | Verified behavior |
|---|---|
| `read` | Read a real `package.json` and returned its `name` field |
| `write` | Created a file with exact content |
| `edit` | Replaced text in the file |
| `bash` | Ran `cat` and returned the final contents |
| `grep` | Found matching lines across files |
| `find` | Found `.txt` files recursively |
| `ls` | Listed a directory |

Pi's default tool set is `read`, `bash`, `edit`, and `write`. `grep`, `find`,
and `ls` are available with `--tools read,grep,find,ls`. The bridge supports
single and multiple tool calls in one response; Pi executes them and sends the
results back.

`npm run test:pi` reproduces the `read`, `bash`, `write`, and `edit` checks
against the running bridge. It drives the real Pi harness, verifies each
`tool_execution_end` succeeded, and checks the file contents written and edited
by Pi. It also compares Pi's loaded model catalog and context/output limits with
`/v1/models`.

### Tool-call protocol

The model must return exactly one JSON object:

```json
{"type":"final","text":"..."}
```

```json
{"type":"tool_call","name":"read","arguments":{"path":"package.json"}}
```

```json
{"type":"tool_calls","calls":[{"name":"ls","arguments":{"path":"."}},{"name":"find","arguments":{"pattern":"**/*.txt"}}]}
```

The parser tolerates markdown fences, bare tool-call objects, raw newlines
inside JSON strings, trailing commas, and common tool aliases (`shell` → `bash`,
`read_file` → `read`, etc.). If the model returns plain text instead of JSON,
the bridge returns it as a final answer rather than losing the response.

Some models intermittently emit native markup instead of the JSON protocol.
The bridge recognizes DeepSeek-style DSML, Anthropic-style `<invoke>`, and
generic `<tool_call>` blocks and converts them to standard OpenAI `tool_calls`:

```xml
<｜DSML｜ calls>
<｜DSML｜ invoke name="bash">
<｜DSML｜ parameter name="arguments" string="false">{"command":"pwd"}</｜DSML｜ parameter>
</｜DSML｜ invoke>
</｜DSML｜ calls>
```

DeepSeek may also separate and double the namespace pipes. The bridge accepts
one or two ASCII or full-width pipes on each side, including the form observed
in real Nod sessions:

```xml
<| | DSML | | invoke name="nod_browser">
<| | DSML | | parameter name="action" string="true">share_screenshot</| | DSML | | parameter>
<| | DSML | | parameter name="name" string="true">duck-ai</| | DSML | | parameter>
</| | DSML | | invoke>
```

Here the invoke attribute identifies `nod_browser`, while the `name` parameter
is preserved as the tool argument `"duck-ai"`. A redundant `name` parameter
whose value exactly repeats the invoke's tool name is still treated as metadata.

The same recovery applies to streamed and non-streamed responses, including
native markup incorrectly wrapped in a JSON `final.text` value or an XML/HTML
markdown fence. Multiple calls are supported, raw line breaks inside argument
JSON are repaired, and only names that Pi actually offered are accepted.
Whole-response native calls are executable; calls embedded in surrounding prose
are never mined. Unknown or incomplete vendor markup is suppressed and retried
rather than displayed as assistant text. Potential XML suffixes stay buffered
until the complete response is classified, so split tags cannot leak through
SSE content frames. Recovered calls are logged with `via=xml`.

The system prompt explicitly forbids XML/DSML output. Recovery is a compatibility
and safety net, not the normal response path.

## Commands

| Command | Purpose |
|---|---|
| `/opencode-free` | Show bridge/OpenCode status, live model count, and recent log |
| `/opencode-free refresh` | Re-fetch the live catalog and re-register models |
| `/opencode-free restart` | Restart the bridge and refresh the catalog |
| `/opencode-free stop` | Stop the bridge |
| `/opencode-free-models` | List live models with context, output limit, and thinking levels |
| `/set-thinking <level>` | Set the session thinking level: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` |

`/set-thinking` validates the level, lets Pi clamp it to the current model, and
reports the effective level. With no argument it prints the current level, the
levels available for the current model, and usage.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `OPENCODE_FREE_PORT` | `8787` | Bridge port |
| `OPENCODE_FREE_HOST` | `127.0.0.1` | Address the bridge binds to. Keep loopback unless a firewall or tunnel protects the port |
| `OPENCODE_FREE_API_KEY` | unset | Optional bearer token. When set, every endpoint requires it |
| `OPENCODE_FREE_API_KEY_FILE` | `~/.pi/agent/opencode-free-api-key` | Key file used when `OPENCODE_FREE_API_KEY` is unset |
| `OPENCODE_FREE_SSH_KEY` | `~/.ssh/id_ed25519` | SSH key used by the srv.us tunnel |
| `OPENCODE_FREE_PERSIST_DIR` | `<checkout>/.opencode-free` | Rebuild-safe secrets, configs, and OpenCode Unlimited assets |
| `OPENCODE_FREE_EGRESS_PROXY` | `http://127.0.0.1:8080` when OUC is running | HTTP proxy exported to OpenCode and inherited by its inference requests |
| `OPENCODE_FREE_ROTATE_ON_429` | `1` | Rotate WARP/Psiphon egress and retry once on a free-tier `429` (`0` disables) |
| `OPENCODE_FREE_OUC_BIN` | `ouc` | OpenCode Unlimited command used for rotation |
| `OPENCODE_FREE_SRVUS_REMOTE_PORT` | `1` | Remote tunnel index passed to `ssh srv.us -R` |
| `OPENCODE_FREE_TIMEOUT_MS` | `180000` | Generation timeout |
| `OPENCODE_FREE_MAX_BODY_BYTES` | `26214400` | Maximum accepted request body (25 MiB); larger bodies return `413` |
| `OPENCODE_FREE_MAX_BODY_DEPTH` | `256` | Maximum JSON nesting depth; deeper bodies return `400` |
| `OPENCODE_FREE_MAX_RESPONSE_CHARS` | `8388608` | Maximum answer/reasoning text per inference (8 MiB); larger responses end with `response_too_large` |
| `OPENCODE_FREE_MAX_EVENT_FRAME_CHARS` | 2× response cap + 64 KiB | Maximum single upstream event frame |
| `OPENCODE_FREE_SRVUS_RECONNECT_SECONDS` | `5` | Delay before the tunnel supervisor reconnects a dead SSH child |
| `OPENCODE_FREE_RETRY_EMPTY` | `1` | Retry an empty model response once (`0` disables) |
| `OPENCODE_FREE_PROMPT_EVENTS` | `1` | Read `session.prompt` events for reasoning and live streaming (`0` forces legacy `session.generate`, which has no reasoning) |
| `OPENCODE_FREE_DEBUG` | unset | Log reasoning/variant resolution and response previews; errors always go to stderr |
| `OPENCODE_FREE_LOG` | `~/.pi/agent/opencode-free-bridge.log` | Bridge log file |
| `OPENCODE_FREE_WATCHDOG_LOG` | `~/.pi/agent/opencode-free-watchdog.log` | Bridge supervisor log file |
| `OPENCODE_FREE_WATCHDOG_BACKOFF` | `1` | Initial restart delay in seconds after a bridge exit |
| `OPENCODE_FREE_WATCHDOG_MAX_BACKOFF` | `30` | Maximum restart delay for a crash loop |
| `OPENCODE_FREE_WATCHDOG_STABLE_SECONDS` | `30` | Uptime that resets the restart delay |
| `OPENCODE_FREE_PROJECT_DIR` | `~/.pi/agent/opencode-free-project` | Dedicated OpenCode project that holds the `tool_choice: "none"` config |
| `OPENCODE_SERVICE_FILE` | `~/.local/state/opencode/service.json` | Service descriptor |
| `PI_CODING_AGENT_DIR` | `~/.pi/agent` | Pi agent directory |

The bridge binds to loopback by default. When `OPENCODE_FREE_API_KEY` or the key
file is present, every endpoint, including `/health`, requires
`Authorization: Bearer <key>` or `x-api-key: <key>`. The Pi extension reads the
same key and sends it automatically. Without a key, authentication stays
disabled, so do not publish the port.

`OPENCODE_FREE_HOST=0.0.0.0` binds all interfaces for a tunnel or a firewalled
host. Codespaces port forwarding does not require it; it can reach the default
loopback listener. The bridge reads the OpenCode password from `service.json`
and uses HTTP Basic auth upstream. Prompts and tool results are never written to
the log. `OPENCODE_FREE_DEBUG=1` only adds reasoning/variant details and response
previews.

## Remote access

The bridge already speaks OpenAI Chat Completions. You can expose it through an
SSH tunnel and call it from any OpenAI-compatible client while the Codespace is
running. The examples use [srv.us](https://srv.us/), which needs no account,
provides HTTPS, and gives a stable URL derived from your SSH key. Keep the API
key gate enabled before exposing the bridge.

### 1. Create the API key

```bash
mkdir -p ~/.pi/agent
openssl rand -hex 32 > ~/.pi/agent/opencode-free-api-key
chmod 600 ~/.pi/agent/opencode-free-api-key
```

The bridge and the Pi extension read the same file. Restart the bridge from
inside Pi so both sides pick it up:

```text
/opencode-free restart
```

You can also set `OPENCODE_FREE_API_KEY` instead of using the file. The
environment variable wins. If you set it in a shell, start Pi from that shell so
the extension and the bridge it spawns receive the same value.

Verify locally:

```bash
KEY=$(cat ~/.pi/agent/opencode-free-api-key)
curl -s http://127.0.0.1:8787/health \
  -H "Authorization: Bearer $KEY"
```

Without the header, `/health` now returns `401`.

### 2. Start an srv.us tunnel

srv.us requires an SSH key. Generate one if this machine has none:

```bash
test -f ~/.ssh/id_ed25519 || ssh-keygen -t ed25519 -N '' -C 'srv.us tunnel'
```

Run the tunnel in the foreground first to see the public URL:

```bash
ssh srv.us -R 1:localhost:8787
```

It prints a line such as:

```text
1: https://wttganlzjjbabyj4koun3o66py.srv.us/
```

The URL stays the same for the same SSH key. Use that host with the `/v1`
prefix:

```text
https://wttganlzjjbabyj4koun3o66py.srv.us/v1
```

The bridge keeps listening on `127.0.0.1:8787`. The tunnel connects outbound,
so `OPENCODE_FREE_HOST` does not need to change.

#### Start everything automatically

No devcontainer rebuild is required. The existing `postStartCommand` calls
`opencode-free/start-remote.sh`, and that script now runs the idempotent
`opencode-free/bootstrap.sh` first. The installed `~/.bashrc` and `~/.zshrc`
hooks call the same path, so an interactive shell can also recover the whole
stack.

`bootstrap.sh`:

- installs missing base tools (curl, git, tar, OpenSSH) when apt is available
- installs a portable Node.js 22.19+ build under `~/.local/node` when the
  image's Node is missing or too old
- restores the saved API key, SSH key, public URL, Pi settings, and OpenCode
  config
- installs OpenCode 2, Pi, and OpenCode Unlimited only when they are missing;
  an existing OpenCode 1 client is replaced because the bridge needs the v2
  `service` API
- refreshes the shell hooks so later starts need no manual command

`start-remote.sh` then:

- starts WARP/Psiphon before OpenCode, then restarts OpenCode once if it was
  started before the rotating proxy existed
- starts the OpenCode service if it is not already running
- installs or updates the Pi extension only when a file changed
- creates the API key and the srv.us SSH key if they are missing
- starts the bridge only when it is not healthy
- waits for the live model catalog to be populated before reporting readiness,
  so the first Pi run or `/model` picker never sees a cold empty list
- starts a reconnecting srv.us tunnel supervisor in the background
- writes the public URL to `~/.pi/agent/srv.us-url`

Run the complete startup manually at any time:

```bash
npm start
```

Check the result:

```bash
cat ~/.pi/agent/srv.us-url
tail -20 ~/.pi/agent/srv.us-tunnel.log
tail -20 ~/.pi/agent/opencode-free-startup.log
```

#### Self-contained Codespace zip

Build a zip that installs everything from scratch:

```bash
npm run package:codespace
```

The archive is written to
`dist/opencode-free-pi-<version>-codespace.zip`. It includes the source, tests,
the no-lifecycle `.devcontainer/empty-test` config, the OpenCode Unlimited
installer (including the Riseup userspace helper source), and the Psiphon
fallback binary. It deliberately excludes live keys, logs, PID files, sessions,
and caches, so a fresh copy generates its own API key and srv.us URL.

Use it in any empty Codespace:

```bash
unzip -q opencode-free-pi-<version>-codespace.zip -d ~/opencode-free-pi
cd ~/opencode-free-pi
bash start.sh
```

`start.sh` installs missing tools and starts the stack. The first run can take
several minutes. The shell hooks are installed during that run, so later
interactive shells and normal Codespace starts recover automatically. See
[CODESPACE-QUICKSTART.md](CODESPACE-QUICKSTART.md) for the short version.

#### What survives stop, start, and rebuild

A normal Codespace stop/start reuses the container, so installed binaries and
`$HOME` are already present. The startup scripts still run on every start and
recover anything that was removed.

Codespaces also preserves `/workspaces`, including the checkout, its git
history, and the gitignored `.opencode-free/` directory. If the container is
rebuilt, `$HOME` is recreated, but the scripts restore these files from
`.opencode-free/`:

- `secrets/opencode-free-api-key` — the same bearer token keeps working
- `secrets/id_ed25519{,.pub}` — the same srv.us URL after a rebuild
- `secrets/srv.us-url` — the last assigned public URL, for reference
- `config/pi/` — Pi `auth.json`, `settings.json`, and `models-store.json`
- `config/opencode/opencode.json` — the OpenCode client config
- `start-opencode-unlimited.sh` and `ouc-src/` — the rotation stack, including
  the optional Riseup userspace helper source
- `ouc-bin/psiphon-tunnel-core` — the Psiphon fallback binary

Installed binaries and caches are not copied back. OpenCode, Pi, OpenCode
Unlimited, WARP, and Psiphon are downloaded or installed again when missing.
The persistence directory is created with mode `0700`; secret files use
`0600`. It is already in `.gitignore`; never commit it.

The bridge and tunnel both run detached under `nohup`, so the startup command
returns immediately. PID files live next to their logs in `~/.pi/agent/`.

#### Manual background tunnel

If you are not using the startup script, the equivalent command is:

```bash
mkdir -p ~/.pi/agent
nohup ssh -T \
  -o ExitOnForwardFailure=yes \
  -o ConnectTimeout=15 \
  -o ServerAliveInterval=30 \
  -o ServerAliveCountMax=3 \
  srv.us -R 1:localhost:8787 \
  >> ~/.pi/agent/srv.us-tunnel.log 2>&1 &
echo $! > ~/.pi/agent/srv.us-tunnel.pid
```

Read the assigned URL from the log:

```bash
cat ~/.pi/agent/srv.us-tunnel.log
```

Do not add `-N`. srv.us prints the assigned URL and does not register the
tunnel with that flag. Stop the tunnel with:

```bash
kill "$(cat ~/.pi/agent/srv.us-tunnel.pid)"
```

#### If you prefer a Codespaces public port

Make port `8787` public in the Codespaces **Ports** tab, or:

```bash
gh codespace ports visibility 8787:public -c "$CODESPACE_NAME"
```

If that reports `tunnel port ... 404 Not Found`, Codespaces has not registered
the listener yet. Register it with a temporary forward, then set visibility:

```bash
# Terminal 1: register the remote port (uses local port 8799)
gh codespace ports forward 8787:8799 -c "$CODESPACE_NAME"

# Terminal 2: make the now-registered port public
gh codespace ports visibility 8787:public -c "$CODESPACE_NAME"
```

The public URL is:

```text
https://${CODESPACE_NAME}-8787.${GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN}/v1
```

Set the port back to `private` when you no longer need it:

```bash
gh codespace ports visibility 8787:private -c "$CODESPACE_NAME"
```

### 3. Call it from outside

```bash
export OPENCODE_FREE_URL="https://wttganlzjjbabyj4koun3o66py.srv.us/v1"
export OPENCODE_FREE_KEY="<the key from the file>"

curl -s "$OPENCODE_FREE_URL/models" \
  -H "Authorization: Bearer $OPENCODE_FREE_KEY"
```

Chat completion:

```bash
curl -s "$OPENCODE_FREE_URL/chat/completions" \
  -H "Authorization: Bearer $OPENCODE_FREE_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "deepseek-v4.1-flash-free",
    "messages": [{"role": "user", "content": "Reply with exactly: OK"}],
    "stream": false
  }'
```

Any OpenAI-compatible client can use the same base URL, bearer token, and a
model ID from `/models`.

Pi itself can use the public URL with no `models.json` by using its built-in
`llama.cpp` provider as a generic discoverable OpenAI-compatible client. The
bridge implements the catalog contract that provider expects: `/models` router
metadata and a `/props` response. On the client, set only the base URL and key:

```bash
export LLAMA_BASE_URL="https://wttganlzjjbabyj4koun3o66py.srv.us"
export LLAMA_API_KEY="<the key from the file>"
pi
```

The URL may include `/v1`; Pi normalizes it. In the TUI, wait for
`Refreshing model catalogs…` to finish, then run `/model` and every live model
appears as `<model-id> [llama.cpp]`. Selecting one works normally, including
tool calls and thinking. Pi sends llama.cpp's on/off
`chat_template_kwargs.enable_thinking` toggle; the bridge maps it to the
nearest live OpenCode reasoning variant. This is the zero-touch setup used by
the Termux guide.

`pi --list-models` does not trigger the initial network refresh in Pi 1.6.1, so
use the interactive `/model` picker (or RPC `get_available_models`) when the
catalog has not been populated yet.

For a step-by-step Android/Termux setup with no model files, see the
[Termux guide](https://paste.rs/8ngb4).

### OpenAI compatibility

The bridge implements the parts of the OpenAI Chat Completions schema that
client libraries and gateways commonly rely on:

- `GET /v1/models` and `GET /v1/models/{model}`. Models returned by retrieve use
  the same metadata as the list. The list includes live base models and their
  generated fixed-thinking aliases; an alias carries an `alias` object with its
  base model and forced level.
- llama.cpp router discovery fields on every model (`status.value`,
  `architecture`, `meta`, and `reasoning`) plus `GET /props` and `GET /v1/props`.
  This is what lets Pi's built-in llama.cpp provider discover the bridge with
  only `LLAMA_BASE_URL` and `LLAMA_API_KEY`.
- Context and output limits under the common aliases `context_window`,
  `context_length`, `max_context_length`, `max_model_len`,
  `max_input_tokens`, `max_tokens`, `max_output_tokens`,
  `max_completion_tokens`, and `top_provider`.
- Streaming SSE with a final `data: [DONE]`, plus usage in the last chunk when
  `stream_options.include_usage` is `true`. Reasoning arrives first as
  `delta.reasoning_content`; final answer text streams as `delta.content` as it
  is decoded. Tool calls are emitted only after the complete envelope parses.
- OpenAI usage accounting with inclusive `prompt_tokens` and
  `completion_tokens`, prompt cache reads in
  `prompt_tokens_details.cached_tokens`, and hidden thinking in
  `completion_tokens_details.reasoning_tokens`. `completion_tokens` already
  includes the reasoning subset, as the OpenAI schema requires.
- `reasoning_content` on assistant messages and streaming deltas when the
  selected free model emits reasoning. This is the same field OpenAI-compatible
  clients use for chain-of-thought displays. Models without reasoning simply
  omit it.
- Tool definitions, including `tool_choice: "none"` to suppress them. Tool calls
  are returned in the standard `tool_calls` shape.
- `response_format` with `text`, `json_object`, and `json_schema` modes. The
  model is instructed to put the JSON document in the `text` field of the final
  envelope.
- `stop` as a string or array of strings, applied to final text.
- `max_tokens`, `max_completion_tokens`, and `n` are validated. Only `n=1` is
  supported and other values return `400 unsupported_parameter`.
- Rate limits return `429` with `Retry-After: 15` and OpenAI error code
  `rate_limit_exceeded`.
- Provider context overflow returns `400` with code `context_length_exceeded`
  after the bridge-side compaction attempt. During the startup session sweep,
  chat requests return `503 bridge_starting` with `Retry-After: 1`.

Unsupported OpenAI features such as images, audio, logprobs, and parallel
choices are rejected or ignored rather than silently misbehaving. The model
catalog is live: if an ID is not currently served by the local OpenCode server,
retrieve and chat return `404 model_not_found`.

Minimal Python client example:

```python
from pathlib import Path
from openai import OpenAI

client = OpenAI(
    base_url="https://wttganlzjjbabyj4koun3o66py.srv.us/v1",
    api_key=Path("~/.pi/agent/opencode-free-api-key").expanduser().read_text().strip(),
)

models = client.models.list()
print([model.id for model in models.data])

stream = client.chat.completions.create(
    model=models.data[0].id,
    messages=[{"role": "user", "content": "Reply with exactly: SDK-OK"}],
    stream=True,
)
for chunk in stream:
    print(chunk.choices[0].delta.content or "", end="")
```

Run the remote smoke test to verify authentication, routing, streaming, model
retrieval, protocol features, and tunnel stability:

```bash
npm run test:remote
```

The test reads the public URL from `~/.pi/agent/srv.us-url`. To target a
different endpoint, set `OPENCODE_FREE_PUBLIC_URL`. It sends a few chat
completions, so it consumes a small amount of the free-tier quota. It checks
local and public `/health`, `/v1/models`, and `/v1/chat/completions` with
missing, wrong, and valid bearer tokens, including streaming and 40 repeated
health requests.

Run the Pi tool-calling test against the local bridge:

```bash
npm run test:pi
```

It requires the installed `opencode-free` provider, a running bridge, and
OpenCode. The test asks Pi to execute `read`, `bash`, `write`, and `edit`,
asserts that every tool completed without an error, and verifies the final file
contents. It also confirms Pi's live model list and context/output limits match
`/v1/models`. It consumes a small amount of quota and is not part of `npm test`.
Set `OPENCODE_FREE_TEST_MODEL` to test a specific model; otherwise it uses
`deepseek-v4.1-flash-free` when the live catalog offers it.

Run the same test against the public URL with an external Pi configuration:

```bash
npm run test:pi:remote
```

Remote mode creates a throwaway `models.json` with **no** `thinkingLevelMap`,
points Pi at `~/.pi/agent/srv.us-url`, and verifies the bridge clamps Pi's
default `medium` reasoning effort automatically. Set `OPENCODE_FREE_PI_BASE_URL`
to override the URL.

### Remote-access notes

- srv.us terminates TLS for the tunnel. It can see request headers and bodies,
  including the bearer token, so treat it as a third-party trust boundary. It
  states that it does not record traffic. For stricter privacy, use a private
  Codespaces port with an SSH local forward instead.
- Keep the API key gate enabled before exposing the bridge. A public URL without
  a key lets anyone use the free quota.
- Rotate the key by replacing the file and restarting the bridge. Remove the old
  key from every client.
- The srv.us URL is stable for the same SSH key. The tunnel process must stay
  running. `start-remote.sh` supervises it and reconnects every few seconds;
  after a Codespace restart, the `postStartCommand` hook starts it again. The
  URL does not change unless the SSH key changes.
- `bridge-watchdog.sh` supervises the bridge. If the process exits for any
  reason, including `kill -9`, it is restarted after a short delay. Crash loops
  back off exponentially up to the configured maximum. A port already in use is
  never preempted, so the watchdog waits instead of starting a duplicate.
  Watchdog activity is appended to `OPENCODE_FREE_WATCHDOG_LOG`.
- All remote clients share the Codespace's egress IP and therefore the same
  OpenCode free-tier quota.
- For a private tunnel without public exposure, forward the page port to your
  machine instead:

  ```bash
  gh codespace ssh -c upgraded-goldfish-r76gp6vqj9wpfxwp5 -- \
    -L 8787:127.0.0.1:8787
  ```

  Then use `http://127.0.0.1:8787/v1` locally. Keep the Codespaces port private.
  The bridge's API key gate still applies if a key is configured.
- For a host outside Codespaces, set `OPENCODE_FREE_HOST=0.0.0.0` only behind a
  firewall or reverse proxy, and always set the API key.

## Troubleshooting

**No models appear**

The catalog is live-only. Confirm OpenCode is running and the service descriptor
exists:

```bash
opencode service status
ls -l ~/.local/state/opencode/service.json
```

Then refresh inside Pi:

```text
/opencode-free refresh
```

If discovery fails, `/opencode-free` shows the real error.

**Pi's llama.cpp provider shows no models**

Set `LLAMA_BASE_URL` and `LLAMA_API_KEY` in the shell that starts Pi, then open
`/model` and wait for `Refreshing model catalogs…` to finish. Pi 1.6.1 does not
run that network refresh for `--list-models` or print mode, so a fresh agent
directory can look empty until the interactive picker or RPC
`get_available_models` triggers it. Confirm the bridge answers:

```bash
curl -s "$LLAMA_BASE_URL/models" \
  -H "Authorization: Bearer $LLAMA_API_KEY" | head -c 200
```

Every entry must contain `status.value`. `LLAMA_BASE_URL` may include `/v1`;
Pi strips the suffix. If the bridge is older than 2.6.0, the metadata is missing
and Pi rejects the catalog.

**`Free usage limit reached`**

OpenCode meters free-tier usage by source IP, not by account or model. The
bridge maps the wall to an OpenAI `429 rate_limit_exceeded`. Wait for the reset
or change the egress IP. Switching free models does not reset the limit. If you
use a rotating proxy or VPN, rotate it and retry; the bridge keeps talking to the
same local OpenCode server and does not need a restart.

**Empty response / `502 empty_response`**

The bridge prevents this by keeping native tools declared for the free-tier
gate while forcing `tool_choice: "none"` in its dedicated OpenCode project. If
OpenCode still returns no text, the bridge retries once automatically. If it
keeps happening, check that the bridge log shows an `inference project ready`
line or a `project=` line on the session, try another live free model, and
confirm the project directory is writable (see `OPENCODE_FREE_PROJECT_DIR`).

**`401 Unauthorized`**

The bridge has an API key configured but the request is missing it or using a
different value. The Pi extension reads the key from
`OPENCODE_FREE_API_KEY` or `~/.pi/agent/opencode-free-api-key`; the bridge reads
the same sources at startup. Align them, then run `/opencode-free restart`.
Remember that `/health` is protected too.

**srv.us returns `503 No tunnel available`**

The SSH tunnel is not connected or did not register. Check the process and log:

```bash
ps -ef | grep 'srv.us -R 1:localhost:8787' | grep -v grep
tail -20 ~/.pi/agent/srv.us-tunnel.log
```

Restart the tunnel. Do not add `-N`; srv.us does not register the forward with
that flag.

**Codespaces public URL returns `404` or `502`**

The Codespace may be stopped, the port may not be public yet, or Codespaces has
not registered the forwarded port. Check the Ports tab and:

```bash
gh codespace ports -c "$CODESPACE_NAME" --json sourcePort,visibility,browseUrl
```

**Automatic startup did not run**

A rebuild is not required. Run the full startup once to install the current
scripts and shell hook:

```bash
npm start
```

After that, the `postStartCommand` and `~/.bashrc` hook do the same work on
every start. If the hook is missing, `bootstrap.sh` adds it. Check the startup
and tunnel logs:

```bash
tail -30 ~/.pi/agent/opencode-free-startup.log
tail -30 ~/.pi/agent/srv.us-tunnel.log
ps -ef | grep -E 'bridge.mjs|srvus-tunnel.sh' | grep -v grep
```

**Service descriptor not found**

Start the server with `opencode service start` and confirm
`~/.local/state/opencode/service.json` exists.

**Port 8787 already in use**

Choose another port consistently:

```bash
export OPENCODE_FREE_PORT=8788
./opencode-free/install.sh
pi --list-models | grep opencode-free
```

Restart Pi after changing the port so the extension registers the new base URL.

**Bridge log**

```bash
tail -50 ~/.pi/agent/opencode-free-bridge.log
```

Set `OPENCODE_FREE_DEBUG=1` before starting Pi for reasoning/variant details.

## Security

- The bridge binds to `127.0.0.1` by default. `OPENCODE_FREE_HOST` can change
  the bind address, but only do that behind a firewall, SSH tunnel, or reverse
  proxy.
- When `OPENCODE_FREE_API_KEY` or the key file is set, every endpoint, including
  `/health`, requires a bearer token. Without a key, the bridge is unauthenticated
  and must stay loopback-only.
- It reads the OpenCode service password from the local service descriptor and
  uses HTTP Basic auth upstream. The OpenCode password is never exposed to
  clients.
- The Pi-facing API key is sent to the local bridge only; the bridge does not
  forward it to OpenCode.
- Prompts, tool arguments, and tool results are not logged. Debug mode adds
  response previews and reasoning/variant details, not full transcripts.
- XML/DSML recovery authorizes only a whole-response invocation of a tool that
  the client declared. A complete call embedded in prose is suppressed rather
  than executed, and unavailable or truncated vendor markup is never returned
  as assistant content.
- System/developer messages, tool definitions, conversation turns, tool
  results, and response-format schemas are escaped before they are inserted
  into the bridge prompt. Text such as `</pi_conversation>` or
  `<pi_response_protocol>` is data, not a new instruction section. Compaction
  excerpts are escaped inside the summarizer wrapper, and the generated
  summary is escaped again when it is reinserted as a system message.
- OpenCode sessions are ephemeral and deleted after each request.
- No third-party runtime dependencies means no supply-chain surface beyond Pi,
  OpenCode, and Node.js.

## Limitations

- Reasoning and ordinary final-answer text stream live through SSE. A
  `tool_call`/`tool_calls` envelope remains fully buffered until the JSON is
  complete, because partial tool arguments must never be mistaken for answer
  text. Plain-text (non-envelope) responses are also buffered. Within a final
  answer, a suffix beginning with `<` and an optional leading XML/HTML fence are
  held until authoritative parsing rules out native tool markup; harmless HTML
  or comparison text is then released unchanged.
- Streaming is a preview of the authoritative parsed answer. If a malformed
  response mixes already-streamed prose with a tool call, the bridge ends the
  stream with a `malformed_response` error instead of appending tool data.
  Stop sequences are evaluated across held-markup boundaries before bytes are
  emitted.
- OpenCode sessions are stateless here: one fresh session per Pi request, deleted
  afterward. Pi owns all conversation state.
- The built-in `build` agent is required. OpenCode's free-tier gate rejects
  custom agents, including an inference-only agent.
- Free-model availability and quotas are controlled by OpenCode and can change.
  The free-tier gate is per source IP, not per account or model. The live-only
  catalog intentionally shows exactly what the local server currently serves.
- Tool-call reliability depends on the selected model. The JSON envelope and one
  retry keep small free models usable, but they are not a substitute for a model
  with native tool calling.
- The bridge is text-only. Image/audio/video input is not advertised.
- Only one choice per request is supported. `n` values other than `1` return
  `400 unsupported_parameter`.
- `max_tokens` and `max_completion_tokens` are validated and reported by the
  model catalog, but the bridge does not currently truncate the model's
  generation at that count; the model returns a complete answer.

## Verified tests

For 2.11.6, `npm run check` and `npm run test:all` pass on Node.js 24.21.0:
96/96 regular tests, 15/15 chaos tests, and 8/8 soak-classifier tests. The DSML
regression was also exercised through a live Nod → bridge → OpenCode → Chromium
flow: `deepseek-v4.1-flash-free` visited `duck.ai`, called `nod_browser`, and
returned a PNG attachment without exposing tool markup as assistant content.

Tool-call tests were run on 2026-11-21. Thinking-level, XML/DSML recovery,
zero-touch discovery, fixed-thinking aliases, startup gating, 95% compaction,
overflow mapping, and reasoning passthrough with live SSE were repeated on
2026-11-27 against bridge 2.9.0 and Pi 1.6.1. The same run verified the live
`llama.cpp` thinking-level override and the ledger-based session sweep. OpenAI
SDK and persistence tests were run on 2026-11-27 against bridge 2.4.0.

### Live catalog and health

```bash
$ KEY=$(cat ~/.pi/agent/opencode-free-api-key)
$ curl -s http://127.0.0.1:8787/health \
    -H "Authorization: Bearer $KEY"
{"ok":true,"bridge":"opencode-free","version":"2.11.6","opencode":true,"serviceUrl":"http://127.0.0.1:49374","bind":"127.0.0.1:8787","startup":{"complete":true,"state":"ready"},"sessions":0,"uptimeSeconds":42,"memory":{"rssBytes":67420160,"heapUsedBytes":14523392},"limits":{"maxResponseChars":8388608,"maxEventFrameChars":16842752,"maxBodyBytes":26214400,"maxBodyDepth":256},"authRequired":true,"rateLimit":{"egressProxy":"http://127.0.0.1:8080","rotateOn429":true}}

$ curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8787/health
401

$ pi --list-models | grep opencode-free | wc -l
11
```

### OpenAI SDKs

Both official SDKs passed through the public srv.us tunnel against bridge
2.4.0: `openai` 3.60.0 for Python (10 checks) and `openai` 7.65.0 for Node.js
(7 checks). The checks covered `models.list`, `models.retrieve`, non-streaming
chat, streaming with usage, standard `tool_calls`, JSON mode, and
`AuthenticationError` on a wrong key. `npm run test:remote` passed 32/32.
The current `npm test` suite passes 96/96, including mock-OpenCode integration
tests that prove a free-tier `429` triggers one `ouc hop`, a fresh session, and
a successful retry, then returns `429` with `Retry-After` during the rotation
cooldown. `npm run test:chaos` adds 15/15 resilience scenarios:
slow-reader backpressure, a ~100K-token compaction, fuzzed requests, prompt
injection, truncated envelopes,
response-size caps, `SIGKILL` recovery, upstream hang/drop, tunnel-child
reconnect, 429 cooldown, OpenCode shutdown, and client disconnects. The full
scenario matrix, recovery timings, memory measurements, and fixes are in
[CHAOS-REPORT.md](CHAOS-REPORT.md). New 2.9.0
tests prove reasoning is exposed as `reasoning_content`, streaming reasoning
arrives before content, frames from a foreign session are never forwarded, and
a free-tier failure delivered as a prompt event rotates and retries. New 2.10.0
tests prove `completion_tokens_details.reasoning_tokens` on non-streaming and
metered streaming responses, inclusive completion totals, and that a plain
stream never receives an unsolicited usage frame. New tests prove incremental
`final.text` streaming across split escapes, surrogate pairs, and nested JSON;
that tool-call text and arguments never enter `delta.content`; that malformed
final-to-tool-call switches fail without leaking arguments; that prompt
sections resist tag injection; and that the watchdog adopts an existing bridge,
restarts a `SIGKILL`ed process, defers to an occupied port, and backs off during
a crash loop. CI runs the same check, test, and chaos commands on Node.js 22. Live
2.10.0 checks through the public srv.us tunnel verified the same payloads, and
Pi 1.6.1 recorded the API's exact `input`, `output`, `cacheRead`, `reasoning`,
and `totalTokens` counts without local estimation. Another
integration test proves `reasoning_effort: "medium"` is clamped to the live
`high` variant instead of returning `400`. The newer tests cover ledger-based
session ownership, the startup request gate, generated thinking-level aliases,
95% summarization with the largest live model, and overflow-to-`400` mapping.
The zero-touch test proves Pi's llama.cpp catalog fields, `/props`
authentication, thinking-toggle translation, and streaming plus non-streaming
DSML recovery.

### Startup and persistence

`bootstrap.sh --restore-only` was run with a temporary `HOME` and restored the
same API key, SSH key, srv.us URL, Pi settings, and OpenCode config from
`.opencode-free/`. The SSH key was then used by a reconnecting tunnel and the
public URL remained unchanged.

The self-contained startup path is tested in a separate empty Codespace created
from `.devcontainer/empty-test/devcontainer.json`, which has no lifecycle
commands. After uploading the zip, `bash start.sh` installed OpenCode, Pi, and
the rotation stack, generated fresh keys, and started the bridge and tunnel.
The Codespace was stopped and started again, and the shell hook recovered the
stack without a rebuild or manual install.

### Thinking levels

```bash
$ pi -p --provider opencode-free --model deepseek-v4.1-flash-free --thinking high \
    "Reply with exactly HIGH-OK and nothing else."
HIGH-OK

$ pi -p --provider opencode-free --model deepseek-v4.1-flash-free:max \
    "Reply with exactly MAX-OK and nothing else."
MAX-OK

$ pi -p --provider opencode-free --model deepseek-v4.1-flash-free --thinking minimal \
    "Reply with exactly MIN-OK and nothing else."
MIN-OK

$ pi -p --provider opencode-free --model deepseek-v4.1-flash-free --thinking off \
    "Reply with exactly OFF-OK and nothing else."
OFF-OK

$ pi -p --provider opencode-free --model hy4-flash-free:max \
    "Reply with exactly HY-OK and nothing else."
HY-OK
```

Bridge log with `OPENCODE_FREE_DEBUG=1`:

```text
[INFO] request ... thinking=high reasoning_effort=high variant=high
[INFO] request ... thinking=max reasoning_effort=max variant=max
[INFO] request ... thinking=low reasoning_effort=low variant=low
[INFO] request ... thinking=default reasoning_effort=off variant=default
[INFO] request ... thinking=high reasoning_effort=high variant=high
```

`minimal` on DeepSeek clamped to `low`, `max` on Hy4 clamped to `high`, and
`off` omitted reasoning controls. The same model reported these levels to Pi:

```text
deepseek-v4.1-flash-free: off, low, high, max
hy4-flash-free: off, high
```

### Clamped thinking level (direct API)

```bash
$ curl -s -o /tmp/clamped.json -w '%{http_code}\n' \
    http://127.0.0.1:8787/v1/chat/completions \
    -H 'content-type: application/json' \
    -d '{"model":"deepseek-v4.1-flash-free","messages":[{"role":"user","content":"Reply with exactly CLAMPED-OK"}],"reasoning_effort":"medium","stream":false}'
200

$ python3 -c 'import json; print(json.load(open("/tmp/clamped.json"))["choices"][0]["message"]["content"])'
CLAMPED-OK
```

Bridge log:

```text
[WARN] request ... reasoning level "medium" is not available for deepseek-v4.1-flash-free; clamping to "high"
[INFO] request ... thinking=medium reasoning_effort=high variant=high
```

The same path was exercised with Pi 1.6.1 through the public srv.us URL and a
generated `models.json` containing no `thinkingLevelMap`. Pi's default
`reasoning_effort` is `medium`, and all four tools (`read`, `bash`, `write`,
`edit`) completed successfully. The run passed 33/33 checks with
`npm run test:pi:remote`. Unknown level names still return
`400 unsupported_thinking_level`.

### Zero-touch discovery (no `models.json`)

A clean Pi agent directory was configured with only:

```bash
export LLAMA_BASE_URL=https://wttganlzjjbabyj4koun3o66py.srv.us
export LLAMA_API_KEY=<bridge key>
```

Through Pi 1.6.1 RPC, `get_available_models` returned all 11 live models with
`provider: "llama.cpp"`. `set_model` selected
`deepseek-v4.1-flash-free`, and a prompt asking Pi to run
`printf PI_ZERO_TOUCH` produced:

```text
message_end assistant toolCall bash {"command":"printf PI_ZERO_TOUCH"}
tool_execution_end bash output "PI_ZERO_TOUCH"
message_end assistant text "PI_ZERO_TOUCH"
agent_settled aborted=false
```

No provider extension, `models.json`, or manual model entries were installed.
In the interactive TUI, `/model` triggered `Refreshing model catalogs…` and
listed all 11 as `[llama.cpp]`; selecting one started a normal Pi session.

### All built-in tools

```bash
$ pi -p --provider opencode-free --model deepseek-v4.1-flash-free \
    "Use write, read, edit, and bash to turn alpha into beta in /tmp/pi-tools-final2/demo.txt."
beta

$ pi -p --tools read,grep,find,ls --provider opencode-free \
    --model deepseek-v4.1-flash-free \
    "Use ls, find, and grep on /tmp/pi-tools-final2."
Contents of /tmp/pi-tools-final2:
- demo.txt
- notes.md
- subdir/ (directory)

.txt files found:
- demo.txt
- subdir/other.txt

Matches for "needle":
- subdir/other.txt:1: another needle
- notes.md:1: needle in a haystack
```

Bridge log:

```text
response type=tool_call tools=write
response type=tool_call tools=read
response type=tool_call tools=edit
response type=tool_call tools=bash
response type=tool_calls tools=ls,find,grep
```

Cross-model check: the same bash round-trip also returned `FINAL-TOOL` on
`hy4-flash-free`, `big-pickle`, and `tidepool-alpha-free`.

### `/set-thinking`

Verified through Pi 1.6.0's RPC mode so the effective session state is visible:

```text
/set-thinking high
  notify: Thinking level set to high.
  get_state: thinkingLevel=high

/set-thinking medium
  notify: Thinking level medium is not available for deepseek-v4.1-flash-free. Using high.
  get_state: thinkingLevel=high

/set-thinking minimal
  notify: Thinking level minimal is not available for deepseek-v4.1-flash-free. Using low.
  get_state: thinkingLevel=low
```

`get_available_thinking_levels` returned `["off","low","high","max"]` for
DeepSeek. These are the same levels used by `--thinking` and the `:level`
suffix, so both controls agree.

The final bridge was restarted without debug logging:

```bash
$ tr '\0' '\n' < /proc/<bridge-pid>/environ | grep OPENCODE_FREE_DEBUG || echo "not set"
not set
```

## Project layout

```text
.
├── README.md
├── LICENSE
├── package.json
├── CHANGELOG.md
├── CONTRIBUTING.md
├── SECURITY.md
├── .editorconfig
├── .gitignore
├── start.sh         One-command entry point for a fresh or zipped Codespace
├── CODESPACE-QUICKSTART.md  Zip, stop/start, and zero-touch Pi instructions
├── .devcontainer/
│   ├── devcontainer.json Codespaces lifecycle hooks (postCreate + postStart)
│   └── empty-test/       No-lifecycle config for testing the zip from scratch
├── opencode-free/
│   ├── index.ts     Pi extension: live provider registration, bridge lifecycle, commands
│   ├── bridge.mjs   Loopback OpenAI-compatible HTTP/SSE server
│   ├── lib.mjs      Live discovery, thinking maps, prompt builder, JSON parser
│   ├── install.sh   Installs the extension into ~/.pi/agent/extensions/opencode-free
│   ├── bootstrap.sh     Idempotent tool install, Node fallback, and state restore
│   ├── startup-lib.sh   Shared persistence, proxy, and shell-hook helpers
│   ├── start-remote.sh  Bootstrap + OUC + bridge + srv.us startup
│   ├── package-codespace.sh  Builds the self-contained zip
│   └── srvus-tunnel.sh  Reconnecting srv.us tunnel supervisor
└── test/
    ├── lib.test.mjs       Unit tests for model filtering, thinking, JSON, and XML/DSML parsing
    ├── bridge.test.mjs    Mock-OpenCode integration tests for routing, retries, and compaction
    ├── streaming.test.mjs SSE timing, backpressure, stop, and no-markup-leak regressions
    ├── startup.test.mjs   Version, bootstrap, watchdog, packaging, and CI invariants
    ├── watchdog.test.mjs  Supervisor adoption, conflict, restart, and backoff tests
    ├── zero-touch.test.mjs Mock llama.cpp discovery, `/props`, and XML tool-call recovery
    ├── chaos/             Quota-free resilience scenarios (backpressure, fuzz, kill -9)
    └── remote-smoke.mjs   Live tunnel/auth/routing smoke test (not part of `npm test`)
```

The bridge uses only Node.js built-ins (`node:http`, `node:fs`, `node:crypto`,
`fetch`). The extension uses only the official `pi.registerProvider()`,
`pi.on()`, `pi.registerCommand()`, `pi.getThinkingLevel()`,
`pi.setThinkingLevel()`, and `ctx.ui.notify()` APIs.

## Contributing

Contributions are welcome. Please keep the project dependency-free and preserve
the live-only catalog rule:

1. Never add a hard-coded model list or stale fallback. Aliases must be derived
   from the live variants on every request, never stored in a table.
2. Keep tool execution in Pi. The bridge is inference-only.
3. Run the syntax check and unit tests before opening a pull request:

```bash
npm run check
npm test
npm run test:chaos
```

4. Test against a running OpenCode server and a live free model.
5. Update `CHANGELOG.md` for user-visible changes.

See [CONTRIBUTING.md](CONTRIBUTING.md) for details.

## License

MIT © OpenCode Free for Pi contributors. See [LICENSE](LICENSE).

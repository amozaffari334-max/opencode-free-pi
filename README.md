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
- [Features](#features)
- [Architecture](#architecture)
- [Requirements](#requirements)
- [Quick start](#quick-start)
- [How a request works](#how-a-request-works)
- [Live model discovery](#live-model-discovery)
- [Thinking levels](#thinking-levels)
- [Tools](#tools)
- [Commands](#commands)
- [Configuration](#configuration)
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
  calls `session.generate`, and deletes the session.
- The model answers with a single JSON envelope (`final`, `tool_call`, or
  `tool_calls`).
- The bridge converts that envelope into an OpenAI `message` or `tool_calls`
  response.
- **Pi executes the tool** and sends the result back as a `tool` message.
- The bridge includes that result in the next prompt.

OpenCode never executes a tool for Pi. `session.generate` is inference-only.

## Features

- **Live-only model catalog.** The Pi model list is fetched from the local
  OpenCode server at extension load and refreshed on every session start. There
  is no fallback list, no alias table, and no hard-coded model ID.
- **Full thinking-level support.** Pi levels map to OpenCode variants and
  `reasoning_effort`, including DeepSeek and Muse Spark family rules.
- **All Pi tools stay in Pi.** `read`, `write`, `edit`, `bash`, `grep`, `find`,
  and `ls` are executed by Pi's tool runner.
- **Zero runtime dependencies.** Node.js built-ins plus `fetch()` only.
- **Loopback only.** The bridge binds to `127.0.0.1` and uses the OpenCode
  service password internally.
- **OpenAI-compatible.** Streaming and non-streaming Chat Completions, tool
  calls, usage accounting, and proper `429` mapping.
- **Stateless inference.** One fresh OpenCode session per Pi request, deleted
  afterward.
- **Live recovery.** `/opencode-free refresh` re-fetches the catalog and
  re-registers models without restarting Pi.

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
| Bridge | OpenAI-compatible HTTP/SSE translation, live model lookup, JSON envelope parsing |
| OpenCode | Authenticated inference through the built-in `build` agent |
| Free model | Produces the next JSON envelope |

## Requirements

- Node.js 22 or newer
- Pi Coding Agent 1.6.0 or newer
- OpenCode 2.3.2 or newer with the background service running
- No real API key, no new account, no npm packages

Check the prerequisites:

```bash
node --version
pi --version
opencode --version
opencode service status
```

If the service is not running:

```bash
opencode service start
```

The bridge reads `~/.local/state/opencode/service.json` on every request, so it
follows OpenCode restarts and port changes automatically.

## Quick start

```bash
git clone https://github.com/amozaffari334-max/my-codespace-repo.git
cd my-codespace-repo
./opencode-free/install.sh
```

List the live free models:

```bash
pi --list-models | grep opencode-free
```

Start an interactive session with any ID from that list:

```bash
pi --provider opencode-free --model <model-id-from-the-list>
```

One-shot prompt:

```bash
pi -p --provider opencode-free --model <model-id-from-the-list> \
  "Reply with exactly OK"
```

With a thinking level:

```bash
pi -p --provider opencode-free --model <model-id-from-the-list> --thinking high \
  "Explain the trade-offs of optimistic locking."
```

Or use Pi's model suffix syntax:

```bash
pi -p --provider opencode-free --model <model-id-from-the-list>:max \
  "What is 2+2? Reply with just the number."
```

Inside Pi, the extension adds `/set-thinking` and the `/opencode-free*`
commands listed below.

## How a request works

1. Pi resolves the model and thinking level, then sends an OpenAI Chat
   Completions request to `http://127.0.0.1:8787/v1`.
2. The bridge reads the OpenCode service descriptor and fetches the live model
   catalog.
3. The bridge validates the requested model, resolves the thinking level to an
   OpenCode variant, and creates an inference-only session with the built-in
   `build` agent.
4. The bridge builds a single protocol prompt containing Pi's system prompt,
   tool schemas, and conversation.
5. OpenCode calls the free model and returns text.
6. The bridge parses the JSON envelope:
   - `{"type":"final","text":"..."}` becomes an assistant message.
   - `{"type":"tool_call",...}` or `{"type":"tool_calls",...}` becomes OpenAI
     tool calls.
7. Pi executes the tool and sends a `tool` message back.
8. The bridge creates the next inference request with the tool result.
9. The session is deleted when the request finishes.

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

Example output (your catalog may differ):

```text
opencode-free  beam-free                    1.0M     131.1K   yes       no
opencode-free  big-pickle                   200K     32K      no        no
opencode-free  deepseek-v4.1-flash-free     200K     32K      yes       no
opencode-free  flint-40b-free               262.1K   65.5K    yes       no
opencode-free  hy4-flash-free               1.0M     65.5K    yes       no
opencode-free  iceman-free                  262.1K   131.1K   no        no
opencode-free  longcat-2.5-free             1M       262.1K   no        no
opencode-free  mimo-v2.6-flash-free         200K     32K      no        no
opencode-free  nemotron-3.5-lightning-free  262.1K   262.1K   no        no
opencode-free  nemotron-3.5-super-vl-free   1.0M     131.1K   yes       no
opencode-free  tidepool-alpha-free          1.0M     131.1K   yes       no
```

Context window and output limit come from `limit.context` and `limit.output`.
Image, audio, and video input are not advertised because the bridge is
text-only.

## Thinking levels

Every registered model declares a `thinkingLevelMap`. Models with OpenCode
reasoning variants report `reasoning: true`; models without variants declare
every level as `null` and stay `off`-only.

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

OpenCode's live API selects reasoning through `Model.Ref.variant`; each variant
carries `settings.reasoningEffort`. The bridge sets both the variant at session
creation and `reasoning_effort` on `session.generate`.

| Model family | `off` | `minimal` | `low` | `medium` | `high` | `xhigh` | `max` |
|---|---|---|---|---|---|---|---|
| DeepSeek free | omit | `low` | `low` | `high` | `high` | `max` | `max` |
| Muse Spark free | omit | `minimal` | `low` | `medium` | `high` | `xhigh` | omit |
| Other variant models | omit or `none` | nearest | nearest | nearest | nearest | exact only | exact only |

Levels the model cannot express are explicitly `null`, so Pi clamps them instead
of sending them. `off` is always available: it omits reasoning controls unless
the model has an explicit `none`/`off` variant. If OpenCode rejects
`reasoning_effort` or a variant, the bridge logs a warning and retries exactly
once without reasoning controls. That keeps models with partial variant support
usable.

The model catalog is live; the family mapping is code logic, not a model list.
If OpenCode adds a model with a new family, its variants still drive the
per-model thinking map.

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

The parser tolerates markdown fences, bare tool-call objects, and common tool
aliases (`shell` → `bash`, `read_file` → `read`, etc.). If the model returns
plain text instead of JSON, the bridge returns it as a final answer rather than
losing the response.

## Commands

| Command | Purpose |
|---|---|
| `/opencode-free` | Show bridge/OpenCode status, live model count, and recent log |
| `/opencode-free refresh` | Re-fetch the live catalog and re-register models |
| `/opencode-free restart` | Restart the bridge and refresh the catalog |
| `/opencode-free stop` | Stop the bridge |
| `/opencode-free-models` | List live models with context, output limit, and thinking levels |
| `/set-thinking <level>` | Set the session thinking level: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` |

`/set-thinking` validates the level and reports the result through Pi's UI. With
no argument it prints the current level and usage.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `OPENCODE_FREE_PORT` | `8787` | Bridge port |
| `OPENCODE_FREE_TIMEOUT_MS` | `180000` | Generation timeout |
| `OPENCODE_FREE_RETRY_EMPTY` | `1` | Retry an empty model response once (`0` disables) |
| `OPENCODE_FREE_DEBUG` | unset | Log reasoning/variant resolution and response previews; errors always go to stderr |
| `OPENCODE_FREE_LOG` | `~/.pi/agent/opencode-free-bridge.log` | Log file |
| `OPENCODE_SERVICE_FILE` | `~/.local/state/opencode/service.json` | Service descriptor |
| `PI_CODING_AGENT_DIR` | `~/.pi/agent` | Pi agent directory |

The bridge binds to loopback only. It has no authentication of its own; it reads
the OpenCode password from `service.json` and uses HTTP Basic auth upstream. Pi
requires an API key string for the provider, so the extension supplies the dummy
value `local-bridge`; it is never sent upstream. Prompts and tool results are
never written to the log. `OPENCODE_FREE_DEBUG=1` only adds reasoning/variant
details and response previews.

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

**`Free usage limit reached`**

OpenCode enforces the free-tier quota. The bridge maps it to an OpenAI
`429 rate_limit_exceeded`. Wait for the reset or select another free model. In
practice the quota appears to be per model.

**Empty response / `502 empty_response`**

The model tried a native tool instead of the JSON protocol. The bridge retries
once automatically. If it keeps happening, try another live free model and check
the bridge log.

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

- The bridge always binds to `127.0.0.1`; the host is not configurable.
- It reads the OpenCode service password from the local service descriptor and
  uses HTTP Basic auth upstream.
- The Pi-facing API key is a dummy value and is never forwarded.
- Prompts, tool arguments, and tool results are not logged. Debug mode adds
  response previews and reasoning/variant details, not full transcripts.
- OpenCode sessions are ephemeral and deleted after each request.
- No third-party runtime dependencies means no supply-chain surface beyond Pi,
  OpenCode, and Node.js.

## Limitations

- The bridge buffers the complete OpenCode response before emitting OpenAI SSE
  chunks. Pi sees a normal stream, but time-to-first-token equals full generation
  time.
- OpenCode sessions are stateless here: one fresh session per Pi request, deleted
  afterward. Pi owns all conversation state.
- The built-in `build` agent is required. OpenCode's free-tier gate rejects
  custom agents, including an inference-only agent.
- Free-model availability and quotas are controlled by OpenCode and can change.
  The live-only catalog intentionally shows exactly what the local server
  currently serves.
- Tool-call reliability depends on the selected model. The JSON envelope and one
  retry keep small free models usable, but they are not a substitute for a model
  with native tool calling.
- The bridge is text-only. Image/audio/video input is not advertised.

## Verified tests

Run on 2026-11-21 against OpenCode 2.3.2 and Pi 1.6.0.

### Live catalog and health

```bash
$ curl -s http://127.0.0.1:8787/health
{"ok":true,"bridge":"opencode-free","version":"2.0.0","opencode":true,"serviceUrl":"http://127.0.0.1:49374",...}

$ pi --list-models | grep opencode-free | wc -l
11
```

### Thinking levels

```bash
$ pi -p --provider opencode-free --model deepseek-v4.1-flash-free --thinking high \
    "Reply with exactly OK and nothing else"
OK

$ pi -p --provider opencode-free --model deepseek-v4.1-flash-free:max \
    "What is 2+2? Reply with just the number."
4
```

Bridge log with `OPENCODE_FREE_DEBUG=1`:

```text
[INFO] request ... thinking=high reasoning_effort=high variant=high
[DEBUG] request ... reasoning_effort: 'high' variant: 'high'
[INFO] request ... thinking=max reasoning_effort=max variant=max
[DEBUG] request ... reasoning_effort: 'max' variant: 'max'
```

### Rejected-variant fallback

```bash
$ curl -s http://127.0.0.1:8787/v1/chat/completions \
    -H 'content-type: application/json' \
    -d '{"model":"deepseek-v4.1-flash-free:bogus","messages":[{"role":"user","content":"Reply with exactly FALLBACK-OK and nothing else."}],"stream":false}'
{"choices":[{"message":{"content":"FALLBACK-OK"},"finish_reason":"stop"}]}
```

```text
[WARN] request ... OpenCode rejected reasoning_effort "bogus"
       (ServiceUnavailableError: Variant unavailable for opencode/deepseek-v4.1-flash-free: bogus);
       retrying once without reasoning_effort
[DEBUG] request ... retry reasoning_effort: '(omitted)'
[INFO] request ... response type=final chars=11
```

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

### Interactive `/set-thinking`

Interactive `/set-thinking high` and `/set-thinking off` were verified in Pi
1.6.0. The bridge log for those turns:

```text
thinking=high reasoning_effort=high variant=high
thinking=default reasoning_effort=off variant=default
```

Debug logging was removed after verification:

```bash
$ tr '\0' '\n' < /proc/<bridge-pid>/environ | grep OPENCODE_FREE_DEBUG || echo "not set"
not set

$ tail -14 ~/.pi/agent/opencode-free-bridge.log | grep -c '\[DEBUG\]'
0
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
├── opencode-free/
│   ├── index.ts     Pi extension: live provider registration, bridge lifecycle, commands
│   ├── bridge.mjs   Loopback OpenAI-compatible HTTP/SSE server
│   ├── lib.mjs      Live discovery, thinking maps, prompt builder, JSON parser
│   └── install.sh   Installs the extension into ~/.pi/agent/extensions/opencode-free
└── test/
    └── lib.test.mjs Dependency-free unit tests for model filtering, thinking, and parsing
```

The bridge uses only Node.js built-ins (`node:http`, `node:fs`, `node:crypto`,
`fetch`). The extension uses only the official `pi.registerProvider()`,
`pi.on()`, `pi.registerCommand()`, `pi.getThinkingLevel()`,
`pi.setThinkingLevel()`, and `ctx.ui.notify()` APIs.

## Contributing

Contributions are welcome. Please keep the project dependency-free and preserve
the live-only catalog rule:

1. Never add a hard-coded model list, alias table, or stale fallback.
2. Keep tool execution in Pi. The bridge is inference-only.
3. Run the syntax check and unit tests before opening a pull request:

```bash
npm run check
npm test
```

4. Test against a running OpenCode server and a live free model.
5. Update `CHANGELOG.md` for user-visible changes.

See [CONTRIBUTING.md](CONTRIBUTING.md) for details.

## License

MIT © OpenCode Free for Pi contributors. See [LICENSE](LICENSE).

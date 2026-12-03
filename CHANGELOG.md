# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.11.6] - 2026-12-02

### Fixed

- Native DSML recovery now accepts DeepSeek's spaced, doubled ASCII/full-width
  pipe namespace (for example `<| | DSML | | invoke ...>`) and preserves a
  tool argument named `name` when the invoke already identifies the tool.
- Streaming now holds potential XML/DSML suffixes, including optional XML/HTML
  fences, until the complete response is classified. Valid native calls become
  OpenAI-compatible `tool_calls`, while malformed, unknown, or prose-embedded
  markup is suppressed instead of appearing as assistant content or being
  mined from prose.
- Stop sequences that cross a held `<` boundary are now applied before content
  reaches the client. Harmless angle-bracket text is still returned unchanged.
- The bridge-reported version, package version, and lockfile version are back in
  sync. A regression test now prevents future version drift.

### Tests

- Added parser and streamed bridge regressions for Nod's `nod_browser`
  `share_screenshot` call, including `name: "duck-ai"`, ASCII/full-width
  doubled namespaces, raw native DSML, fenced markup, and DSML wrapped inside a
  final-text envelope.
- Validated the live Nod → OpenCode bridge → Chromium path against `duck.ai`;
  Nod returned a PNG attachment without displaying DSML markup.

## [2.11.5] - 2026-11-28

### Added

- The unprivileged OUC installer now carries and, when Go is available,
  builds the bundled Riseup userspace proxy under
  `~/.local/share/opencode-unlimited/helpers/riseup-proxy/bin`. It needs no
  root and no `/dev/net/tun`, so `OUC_BACKEND_MODE=auto` or `riseup` can use
  the third rung on hosts where Psiphon is exhausted.
- The launcher and user supervisor default `OUC_RISEUP_MODE` to `proxy` on
  these no-root hosts. Psiphon remains the pinned backend unless the operator
  chooses the ladder.
- `setup-ouc-user.sh` accepts `OUC_RISEUP_PROXY_SKIP_BUILD=1` for fast
  installs, and the Codespace packager/persistence layer now carries the helper
  source and any prebuilt pair.

### Verified

- A fresh disposable Codespace passed the 90-test Node suite and the 9 bridge
  tests, then ran `setup-ouc-user.sh` as uid 1000. It built the Riseup helper,
  started Psiphon proxy mode, and completed an `ouc hop --backend riseup` to a
  Riseup exit with no root and no TUN.

## [2.11.4] - 2026-11-28

### Fixed

- The unprivileged OUC installer now applies its Psiphon patches to OUC
  2.7.x. OUC 2.7 already carries the caller's `wait` budget in
  `write_config()`, so the combined 2.6.x rotation patch is skipped there. A
  separate `ouc-psiphon-pinned.patch` fixes the 2.7.x failed-fallback restore,
  which still rewound a Psiphon-pinned deployment to a WARP route that does
  not exist. The server-list patch now inserts after `argv`, so it applies to
  both the 2.6.x and 2.7.x `Psiphon.start()` layouts.
- Verified by installing OUC 2.7.1 from source with
  `setup-ouc-user.sh --install-only` and by running the 9/9 bridge tests plus
  the full 90-test Node suite.

## [2.11.3] - 2026-11-28

### Added

- An unprivileged OUC deployment path for hosts without passwordless sudo,
  `/dev/net/tun`, global IPv6, or a systemd user session. It installs OUC in
  portable proxy mode with Psiphon pinned, applies the Psiphon rotation and
  server-list patches, seeds the signed server list and extracts its embedded
  entries, and verifies that proxy egress differs from direct egress.
- `bootstrap.sh` and `start-remote.sh` now use that path automatically when
  passwordless sudo is unavailable, so a fresh non-root host gets rate-limit
  rotation without a manual root install.
- `OUC_PROXY_HTTP_PORT` is honored consistently by the bridge, the readiness
  probe, and the exported proxy environment.

### Fixed

- A complete leading protocol envelope is now accepted even when the model
  appends echoed prompt text after it. Previously the parser treated the whole
  response as a malformed envelope and retried a valid tool call, adding
  minutes of latency and sometimes ending in an empty-response error when the
  retry also failed.
- The one bounded empty-response retry now drops the requested high-effort
  reasoning variant and asks for a direct JSON answer. Reasoning-only
  completions were the dominant failure with `thinking=max`; retrying the same
  high-effort variant often produced another reasoning-only turn.
- The 429 rotation now allows OUC's bounded multi-region Psiphon ladder up to
  90 seconds instead of 45, so a slow first region followed by a second
  candidate can finish before the bridge gives up.
- OUC's Psiphon start now applies the caller's `wait` budget to the tunnel
  core's own `EstablishTunnelTimeoutSeconds`, and a failed rotation in a
  Psiphon-pinned deployment stays on Psiphon instead of rewinding to a WARP
  backend that does not exist on the host.
- The unprivileged installer now extracts the signed server list's embedded
  entries and OUC passes them to Psiphon with `-serverList`. Current tunnel
  cores ignore the legacy `RemoteServerListDownloadFilename`, so the previous
  pre-seeded file was never imported and a cold start still depended on
  Psiphon's own download.
- The unprivileged supervisor pins a fresh state file to Psiphon before its
  first tick, so it does not spend startup repairing an unavailable WARP
  tunnel.
- Existing unprivileged installs are refreshed in place on the next startup
  when their controller or launcher predates the current patches.

### Tests

- Added parser coverage for a complete leading envelope followed by trailing
  text, including a truncated-envelope guard and a trailing-object guard.
- Added a mock-backed chaos test proving the retry session is created without
  the high-effort variant and that the bridge logs the reasoning fallback.
- Added shell/Python syntax checks for the unprivileged OUC installer,
  launcher, supervisor, watchdog, and start helper.

## [2.11.2] - 2026-11-27

### Fixed

- Empty or truncated answers that arrive after reasoning has already started
  the SSE response are now retried once in a fresh session. The retry suppresses
  the replacement attempt's reasoning, so the client never receives duplicate
  `reasoning_content`, and `empty_response` only claims that a retry happened
  when one actually ran.
- Empty upstream responses now log text and reasoning lengths, upstream event
  counts, incremental-parser state, and a quoted response preview (including
  `""`). Reasoning-only and silent-empty failures are diagnosable without
  enabling debug logging.

### Tests

- Added a mock-backed chaos regression that returns reasoning-only empty
  responses, verifies one bounded fresh-session retry without duplicate
  reasoning, checks a clean `502 empty_response` when the retry is also empty,
  and confirms the session ledger and upstream sessions are cleaned up.

## [2.11.1] - 2026-11-27

### Added

- A resilience/chaos suite (`test/chaos/`) with 13 scenarios covering SSE
  backpressure, ~100K-token compaction, malformed requests, prompt injection,
  truncated envelopes, response-size caps, `SIGKILL` recovery, upstream
  hang/network drop, tunnel-child reconnect, 429 rotation cooldown, OpenCode
  shutdown, and client disconnects. Every scenario uses a local mock OpenCode
  server, so it consumes no free-tier quota. CI now runs `npm run test:chaos`
  after the main suite.
- `/health` now reports the live session count, uptime, RSS/heap usage, and the
  active request/frame/body limits so operators can verify the safety caps.
- `OPENCODE_FREE_SRVUS_RECONNECT_SECONDS` controls the srv.us reconnect delay
  for both production tuning and deterministic tests.

### Fixed

- SSE writers now honor `response.write()` backpressure. A slow reader pauses
  the upstream event reader after each event instead of letting the bridge
  buffer the entire answer in memory.
- Request parsing returns correct status codes: 400 for invalid JSON, malformed
  URLs, or non-object bodies; 413 for oversized bodies; 405 with an `Allow`
  header for wrong methods; 404 for unknown routes. Deeply nested JSON is
  rejected before prompt serialization.
- Response and event-frame sizes are bounded (8 MiB of answer text by default)
  and oversized upstream responses end with a clean `response_too_large` error
  instead of growing without limit.
- A response that starts with the bridge protocol but is not valid JSON is
  treated as empty rather than leaked as answer text. The bounded empty-response
  retry now covers these truncated envelopes, and balanced objects nested inside
  a malformed envelope are never mined for tool arguments or answer text.
- JSON repair and incremental envelope accumulation no longer concatenate one
  character at a time. Parsing a 4 MiB answer dropped from ~900 ms and ~411 MiB
  of RSS to ~70 ms and ~14 MiB, keeping slow and large streams memory-stable.
- The bridge survives malformed HTTP requests and client resets without hitting
  the fatal `uncaughtException`/`unhandledRejection` exits.
- The srv.us supervisor force-kills a wedged SSH child during shutdown so a
  stuck tunnel cannot block restart.

## [2.11.0] - 2026-11-27

### Added

- True incremental final-answer streaming. The bridge decodes the model's JSON
  envelope as `session.text.delta` events arrive and forwards the `final.text`
  field as OpenAI `delta.content` chunks. JSON escapes, nested objects, and
  surrogate pairs split across chunks are reconstructed before emission.
  `tool_call` and `tool_calls` envelopes remain fully buffered until their
  arguments are complete, so tool arguments are never exposed as answer text.
- Stop sequences are enforced during incremental streaming, including a stop
  string split across two upstream deltas.
- A bridge watchdog (`opencode-free/bridge-watchdog.sh`). It adopts an existing
  bridge when possible, restarts a crashed or `SIGKILL`ed process within
  seconds, refuses to start a duplicate when the port is occupied, and applies
  exponential backoff to startup crash loops.
- GitHub Actions CI (`.github/workflows/test.yml`) runs `npm run check` and
  `npm test` on Node.js 22 for pushes and pull requests to `main`, with npm
  caching and a committed lockfile.

### Security

- Dynamic prompt sections are entity-escaped before interpolation into
  `<pi_system_prompt>`, `<pi_tools>`, `<pi_conversation>`, and
  `<pi_response_format>`. Untrusted system/developer messages, tool schemas,
  conversation text, tool results, and response schemas can no longer close a
  wrapper or inject a fake protocol section. Escaping `&` first also prevents
  pre-encoded entities from being decoded twice. Compaction excerpts are
  escaped inside the summarizer wrapper, and the returned summary is escaped
  again when it is reinserted as a system message.

### Changed

- `start-remote.sh` and Pi's extension launch the watchdog instead of starting
  `bridge.mjs` directly. The extension waits for an already-running watchdog
  instead of racing it with a second unsupervised bridge. `install.sh` installs
  the watchdog and stops the old supervisor before replacing bridge files.
- Malformed model output that mixes already-streamed final text with a tool call
  now ends with a `malformed_response` stream error rather than appending tool
  data.
- Bridge version `2.11.0`.

## [2.10.0] - 2026-11-27

### Added

- Standard `usage.completion_tokens_details.reasoning_tokens` on non-streaming
  responses and on the final streamed usage chunk. OpenCode reports visible
  output and reasoning separately; `completion_tokens` remains their inclusive
  total, while the new details field exposes the reasoning subset. A provider
  that reports no reasoning now returns `reasoning_tokens: 0` instead of
  omitting the breakdown.

### Fixed

- Streaming usage is emitted only when the caller sets
  `stream_options.include_usage: true`, matching OpenAI's contract and the
  bridge's documented behavior. Previously every stream ended with an
  unsolicited usage frame.
- Bridge version `2.10.0`.

## [2.9.0] - 2026-11-27

### Added

- Reasoning passthrough. When the selected free model emits thinking content,
  non-streaming responses expose it as `message.reasoning_content` and streaming
  responses emit `delta.reasoning_content` chunks before the answer. The bridge
  reads `session.prompt` through OpenCode's global `/api/event` feed because
  `session.generate` discards reasoning entirely.
- Live reasoning streaming. Reasoning deltas are forwarded as they arrive.
  Answer text remains buffered until the complete JSON envelope can be parsed,
  so a partial tool call is never emitted as plain content.
- Durable reasoning reconciliation. If a batched delta is missed, the bridge
  fills only the missing tail from OpenCode's `reasoning.ended` text instead of
  duplicating the stream.
- `OPENCODE_FREE_PROMPT_EVENTS` (`1` by default). Set to `0` to force the legacy
  `session.generate` path, which returns text and usage but no reasoning.

### Fixed

- Provider failures on the prompt path arrive as `session.step.failed` and
  `session.execution.failed` events, not HTTP errors. They are now mapped to the
  same `429`, context-overflow, and `502` responses as the legacy path, and a
  free-tier `429` still rotates egress and retries once in a fresh session.
- A streaming response is never retried after reasoning has reached the client,
  because that would duplicate output on the wire.
- A client disconnect aborts the upstream generation instead of leaving it
  running until the bridge timeout.
- Event-feed frames from other OpenCode sessions are ignored before any field is
  read, cached, logged, or forwarded.

### Changed

- The inference project disables OpenCode auto-compaction. The bridge already
  compacts at 95% estimated context usage, and OpenCode's compactor could make
  extra model calls and rewrite session history during a single request.
- Prompt sessions leave permissions at OpenCode's defaults. The free-tier gate
  rejected sessions with a deny-all ruleset using the same misleading
  "Free usage limit reached" error. Native tools remain suppressed by
  `tool_choice: "none"` in the project config, and a native tool attempt is
  detected as a protocol failure.
- Event-subscription failure before prompting falls back to `session.generate`,
  preserving compatibility with older servers and mock tests.
- Empty-response retries use a fresh session because `session.prompt` records
  the first attempt in history.
- Bridge version `2.9.0`.

## [2.8.1] - 2026-11-27

### Fixed

- Every bridge request through OpenCode's free tier failed with `429 Free usage
  limit reached` while manual OpenCode sessions worked. The bridge generated
  random UUID session IDs, but the free-tier gateway reads the creation time
  from OpenCode's canonical `ses_` ID format and rejects IDs outside its
  acceptance window. Bridge-created sessions now use the same timestamped ID
  format as OpenCode itself, preserving the pre-creation ledger write.

### Changed

- Bridge version `2.8.1`.

## [2.8.0] - 2026-11-27

### Added

- Fixed-thinking model aliases generated from every live OpenCode variant. For
  example, `deepseek-v4.1-flash-free-high` routes to the base model and forces
  `reasoning_effort: "high"`. Aliases appear in `/v1/models`, retrieve through
  `/v1/models/{id}`, never shadow a real catalog ID, and are recomputed on every
  request instead of being hard-coded.
- Bridge-side simulated compaction at 95% estimated context usage. The oldest
  complete turns are summarized by the live free model with the largest context
  window, then replaced by the summary and sent as a reconstructed prompt.
  Oversized summary input is split at natural boundaries and recursively
  summarized; provider overflow during summarization halves the chunk budget and
  retries. No old message is truncated or silently dropped.
- Startup request gate and durable session-ownership ledger. Session IDs are
  generated and persisted before creation, tagged with bridge metadata, and
  swept on startup only after fetching and verifying that metadata. Inference
  requests return `503 bridge_starting` until the sweep finishes.

### Fixed

- Provider context overflow now returns HTTP `400` with code
  `context_length_exceeded` instead of a misleading HTTP `502` that told users
  to restart the OpenCode service.
- Startup cleanup no longer selects sessions by the title
  `Pi bridge inference`. A real user session cannot be deleted even if its title,
  directory, or project happens to match an inference session.
- A failed generation after a 429 egress rotation now deletes the replacement
  session. Previously the outer cleanup still targeted the pre-rotation ID, so
  the replacement stayed in the ledger until the next bridge restart.

### Changed

- Bridge version `2.8.0`.
- Documented the alias routing and bridge-side compaction behavior, and replaced
  the warning that long Pi conversations could not be compacted.

## [2.7.1] - 2026-11-27

### Added

- Live `llama.cpp` provider override when `LLAMA_BASE_URL` points at this
  bridge. Pi's built-in provider hard-codes `off`/`medium`; the extension now
  re-registers it with the per-model map from the live OpenCode catalog. A
  health check keeps real llama.cpp servers untouched.
- Startup sweep for inference sessions left behind by a crashed or killed
  bridge. The sweep deletes only sessions titled `Pi bridge inference` and runs
  after the new process owns the bridge port.

### Fixed

- The reported "only medium" thinking-level display for DeepSeek under Pi's
  built-in `llama.cpp` provider. With the extension installed, DeepSeek shows
  `off`/`low`/`high`/`max` and sends the exact variant.
- Leftover OpenCode sessions after an interrupted bridge request. Four stale
  sessions from an earlier audit were removed by the first sweep.

### Changed

- Bridge version `2.7.1`.
- Documented the one-session-per-request lifecycle and OpenCode's 85% automatic
  compaction threshold, including why it cannot compact Pi's cross-request
  transcript through the bridge.

## [2.7.0] - 2026-11-27

### Added

- Fully self-contained Codespace startup. `opencode-free/start-remote.sh` now
  runs the idempotent bootstrap first, so the existing `postStartCommand` and
  `~/.bashrc` hook install missing base tools, Node.js, OpenCode, Pi, and the
  rotation stack without a devcontainer rebuild.
- Portable Node.js installer for images without Node 22.19+. It downloads the
  official Linux x64/arm64 build into `~/.local/node`, puts it first on `PATH`,
  and persists the path through the shell hook. No sudo or rebuild is needed.
- `start.sh` as the one-command entry point for a fresh or zipped checkout.
- `opencode-free/package-codespace.sh` builds a self-contained zip with the
  project source, `.devcontainer` configs, OpenCode Unlimited installer, and
  Psiphon fallback binary. Live keys, logs, sessions, and caches are excluded;
  first start generates fresh credentials.
- `CODESPACE-QUICKSTART.md` and a no-lifecycle
  `.devcontainer/empty-test/devcontainer.json` for verifying the zip in an
  empty Codespace.
- `npm start` and `npm run package:codespace` scripts.

### Changed

- The shell hook now adds `~/.local/node/bin` and the full startup path is
  idempotent across stop/start. A normal stop/start no longer needs any manual
  command, even if OpenCode, Pi, or the rotation stack were removed.
- Bridge version `2.7.0`.

### Fixed

- The bootstrap used OpenCode's v1 installer (`opencode.ai/install`), which
  installs a client without the `service` API. A fresh or zipped Codespace
  therefore started OpenCode 1 and the bridge could not list any models. The
  bootstrap now installs OpenCode 2 from `opencode.ai/v2/install` and replaces
  an existing OpenCode 1 binary. Verified in an empty Codespace, including the
  stop/start and zero-touch Pi paths.
- OpenCode serves the model catalog asynchronously after the service starts.
  The bridge now retries a cold catalog, and `start-remote.sh` warms
  `/v1/models` before reporting readiness. A first Pi run no longer sees a
  transient empty model list after a Codespace start.

## [2.6.0] - 2026-11-27

### Added

- Native XML/DSML tool-call recovery. If a free model ignores the JSON
  protocol and emits DeepSeek-style `<｜DSML｜ calls>` / `<｜DSML｜ invoke>`
  markup, Anthropic-style `<function_calls><invoke>`, or generic
  `<tool_call>` blocks, the bridge now converts the call into standard OpenAI
  `tool_calls`. Works for streaming and non-streaming responses, multiple
  calls, named parameters, `string="false"` attributes, CDATA, XML entities,
  quoted attributes, and JSON arguments with raw line breaks. Unknown tool
  names are left as text.
- Explicit prompt hardening that forbids XML, DSML, and vendor-native
  tool-call syntax, including in the empty-response retry prompt.
- Zero-touch model discovery for Pi's built-in `llama.cpp` provider. The
  bridge's `/models` response now includes llama.cpp router metadata
  (`status.value`, `architecture`, `meta`, `reasoning`), and a new `/props`
  endpoint reports `models_autoload` plus an `enable_thinking` chat template
  for reasoning models. Setting only `LLAMA_BASE_URL` and `LLAMA_API_KEY`
  makes Pi discover every live model without a `models.json`.
- `chat_template_kwargs.enable_thinking`, plain `enable_thinking`,
  `thinking.type`, and `reasoning.effort` are translated into the nearest live
  OpenCode variant, so Pi's two-state llama.cpp thinking toggle works with
  bridge models that expose any standard subset of levels.
- `test/zero-touch.test.mjs` covers llama.cpp discovery metadata, `/props`
  authentication, `chat_template_kwargs` clamping, and streaming plus
  non-streaming DSML recovery against a mock OpenCode service.

### Changed

- `/v1/models` and `/v1/models/{id}` expose the same additional metadata, which
  OpenAI clients ignore.
- JSON repair now tolerates raw newlines and trailing commas inside model
  output, improving recovery when a tool argument contains a multi-line shell
  command.
- Bridge version `2.6.0`.

## [2.5.0] - 2026-11-27

### Added

- `npm run test:pi:remote` runs the full Pi tool-calling suite against the
  public srv.us URL with a generated `models.json` that deliberately omits
  `thinkingLevelMap`, proving external OpenAI-compatible clients work without
  per-model reasoning metadata.
- Mock-OpenCode integration coverage for clamped reasoning: a standard
  `reasoning_effort` that the live catalog does not advertise is translated to
  the nearest variant instead of returning `400`.

### Changed

- The bridge now clamps unsupported standard thinking levels the same way Pi
  does: the next higher advertised level wins, then the next lower level. For
  example, `medium` on a model with `low`, `high`, and `max` becomes `high`;
  `minimal` becomes `low`; and `xhigh` becomes `max`. If a model advertises no
  variants, the request is honored with reasoning controls omitted.
- Unknown level names still return `400 unsupported_thinking_level`, and
  clamped requests are logged with the requested and translated level.
- Bridge version `2.5.0`.

## [2.4.0] - 2026-11-27

### Added

- Automatic Codespaces startup through `.devcontainer/devcontainer.json`. Its
  `postStartCommand` runs `opencode-free/start-remote.sh`, which starts the
  OpenCode service if needed, installs or refreshes the provider, starts the
  bridge, and launches a reconnecting srv.us tunnel in the background.
- `postCreateCommand` bootstrap (`opencode-free/bootstrap.sh`) that reinstalls
  OpenCode and Pi when missing and restores OpenCode Unlimited (WARP/Psiphon)
  after a container rebuild.
- Rebuild-safe persistence in the gitignored `.opencode-free/` directory. The
  API key, srv.us SSH key, public URL, Pi settings/auth, OpenCode config, and
  the OUC installer/Psiphon fallback survive a container rebuild.
- `opencode-free/startup-lib.sh` with shared persistence, proxy, and shell-hook
  helpers.
- `opencode-free/srvus-tunnel.sh` supervisor with keepalives and automatic
  reconnects. The public URL is written to `~/.pi/agent/srv.us-url`.
- `npm run start-remote` for idempotent manual startup.
- `npm run test:remote` and `test/remote-smoke.mjs` for live authentication,
  routing, streaming, catalog, and tunnel-stability checks.
- OpenAI `/v1/models/{model}` retrieval and expanded model metadata aliases
  (`context_length`, `max_model_len`, `max_input_tokens`, `max_output_tokens`,
  `max_completion_tokens`, `top_provider`) so gateways and harnesses can load
  context/output limits.
- `response_format` JSON mode, `stop` sequence handling, and positive-integer
  validation for `n`, `max_tokens`, and `max_completion_tokens`.
- Bridge-triggered WARP/Psiphon rotation on a free-tier `429`, with a single
  automatic retry on a fresh egress address.
- `test/bridge.test.mjs` integration coverage for the rotation/retry path using
  a mock OpenCode server and a fake `ouc` command. The same test mutates the
  mock catalog and confirms `/v1/models` and `/v1/models/{id}` follow OpenCode
  without restarting the bridge.
- `npm run test:pi` end-to-end coverage that drives the real Pi harness through
  the bridge and verifies its `read`, `bash`, `write`, and `edit` tools execute
  successfully. It also compares Pi's loaded model catalog and context/output
  limits with `/v1/models`.
- `/health` reports the configured rotation proxy and whether bridge-triggered
  rotation is enabled.

### Changed

- Codespaces startup now brings up WARP/Psiphon before OpenCode, exports the
  rotating egress proxy to the service, and restarts OpenCode once if it was
  started before the proxy existed.
- The shell startup fallback now also installs the OpenCode/Pi PATH entry and
  the OpenCode Unlimited hook.
- Bridge version `2.4.0`.

### Fixed

- A container rebuild no longer changes the srv.us URL or invalidates the API
  key because the SSH/API keys are restored from the persistent checkout
  directory.


## [2.3.0] - 2026-11-27

### Added

- Optional bearer-token authentication. Set `OPENCODE_FREE_API_KEY` or create
  `~/.pi/agent/opencode-free-api-key` and every endpoint, including `/health`,
  requires `Authorization: Bearer <key>` or `x-api-key: <key>`.
- `OPENCODE_FREE_HOST` to change the bind address. The default remains
  `127.0.0.1`.
- Remote-access documentation for Codespaces public ports, SSH tunnels, and
  OpenAI-compatible clients.

### Changed

- The Pi extension reads the same API key as the bridge and reports whether the
  running bridge has authentication enabled.
- The bridge warns at startup when it binds to a non-loopback address without an
  API key.
- `/health` reports the bind address and whether authentication is required.
- Bridge version `2.3.0`.

## [2.2.0] - 2026-11-23

### Fixed

- Empty `502 empty_response` failures when a free model tried to call an
  OpenCode native tool. Inference sessions now run in a dedicated OpenCode
  project whose config keeps the native tools available for the free-tier gate
  but sets `tool_choice: "none"` for every live free model. The model therefore
  returns the bridge's JSON protocol as text instead of an unreadable native
  tool call.
- A user's global per-model `body` overlay can no longer re-enable native tool
  calls inside the bridge project; the generated model entries take precedence.

### Changed

- The bridge prepares its inference project from the live free-model catalog on
  each request and only rewrites the config when the catalog changes.
- Bridge version `2.2.0`.

## [2.1.0] - 2026-11-22

### Changed

- Thinking levels now come directly from the live OpenCode variants. The
  DeepSeek/Muse family heuristics and nearest-variant fallback were removed.
- Unsupported levels are marked `null` in `thinkingLevelMap`, so Pi clamps them
  exactly as it does for native providers.
- `/set-thinking` reports the effective level after Pi clamps it and shows the
  levels available for the current model.
- Direct API requests for an unavailable thinking level now return HTTP 400 with
  the available variants instead of guessing.
- The README installation and setup instructions were simplified.

### Fixed

- `--thinking`, `:level`, and `/set-thinking` now agree on the same per-model
  levels.

## [2.0.0] - 2026-11-21

### Changed

- Model registration is now fully live. The Pi provider fetches the free-model
  catalog from the local OpenCode server at extension load and refreshes it on
  every session start. The static fallback list and compatibility alias table
  were removed.
- `/opencode-free refresh` re-fetches the catalog and re-registers the provider
  without restarting Pi. `/opencode-free restart` also refreshes after
  restarting the bridge.
- Catalog fetches now time out after five seconds so Pi startup cannot hang on a
  stalled local OpenCode server.
- The bridge re-validates every requested model against the live catalog and
  rejects non-free or unknown IDs.
- The bridge always binds to `127.0.0.1`; the bind address is no longer
  configurable.
- Direct Chat Completions requests default to non-streaming, matching the
  OpenAI API. Pi continues to request SSE explicitly.
- The provider and bridge report version `2.0.0`.

### Added

- Per-model `thinkingLevelMap` derived from the live OpenCode variants, with
  explicit `null` entries for unsupported levels.
- `/set-thinking` command with argument completions for `off`, `minimal`,
  `low`, `medium`, `high`, `xhigh`, and `max`.
- DeepSeek and Muse Spark family effort mapping, plus nearest-variant selection
  for generic reasoning models.
- One-shot retry without reasoning controls when OpenCode rejects a variant or
  `reasoning_effort`.
- Dependency-free unit tests using the Node.js built-in test runner.
- Professional project documentation, license, contribution guide, security
  policy, editor configuration, and package metadata.

### Verified

- Live catalog registration of all 11 free models served on 2026-11-21.
- `--thinking high` and `:max` requests reach OpenCode with the expected
  `reasoning_effort` and variant.
- Rejected-variant fallback succeeds without reasoning controls.
- Pi tools `read`, `write`, `edit`, `bash`, `grep`, `find`, and `ls` execute
  end to end, including multiple tool calls in one response.
- Interactive `/set-thinking high` and `/set-thinking off` work in Pi 1.6.0.

## [1.1.0] - 2026-11-21

### Added

- Thinking-level support: Pi levels map to OpenCode variants and
  `reasoning_effort`.
- Debug logging for reasoning and variant resolution.

### Fixed

- Empty-response retry with a protocol reminder.
- Free-tier quota errors map to OpenAI `429 rate_limit_exceeded`.

## [1.0.0] - 2026-11-21

### Added

- Initial Pi provider extension and loopback OpenAI-compatible bridge.
- Live free-model discovery from the local OpenCode server.
- `read`, `write`, `edit`, and `bash` tool-call translation with Pi executing
  every tool.
- `/opencode-free`, `/opencode-free-models`, and `/opencode-free stop` commands.
- Zero runtime dependencies.

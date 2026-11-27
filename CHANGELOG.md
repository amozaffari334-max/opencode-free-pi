# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Automatic Codespaces startup through `.devcontainer/devcontainer.json`. Its
  `postStartCommand` runs `opencode-free/start-remote.sh`, which starts the
  OpenCode service if needed, installs or refreshes the provider, starts the
  bridge, and launches a reconnecting srv.us tunnel in the background.
- `opencode-free/srvus-tunnel.sh` supervisor with keepalives and automatic
  reconnects. The public URL is written to `~/.pi/agent/srv.us-url`.
- `npm run start-remote` for idempotent manual startup.
- `npm run test:remote` and `test/remote-smoke.mjs` for live authentication,
  routing, streaming, catalog, and tunnel-stability checks.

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

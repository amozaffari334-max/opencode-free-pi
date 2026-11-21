# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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

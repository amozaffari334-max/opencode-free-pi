# Chaos Report — opencode-free 2.11.2

**Date:** 2026-11-27
**Scope:** `opencode-free/bridge.mjs`, `opencode-free/lib.mjs`,
`opencode-free/srvus-tunnel.sh`, and the watchdog/tunnel supervisors.
**Verdict:** PASS. 88/88 existing tests and 14/14 chaos test cases (17 failure modes) pass. Every
discovered failure mode now ends in a bounded error, a clean stream terminator,
or an automatic supervisor recovery. No test consumed live free-tier quota.

---

## 1. Method and safety envelope

The suite runs entirely against a programmable local `MockOpenCode` server and
throwaway `HOME` / `PI_CODING_AGENT_DIR` directories. The live
`~/.pi/agent` state, the public srv.us endpoint, and the real free-tier quota
are never touched.

Hard safety rules used for every scenario:

| Rule | Enforcement |
|---|---|
| No request bursts or high concurrency | `node --test --test-concurrency=1`; each scenario sends one request at a time |
| Upstream 429s are mocked | `OPENCODE_FREE_ROTATE_ON_429=1` with a fake `ouc` binary |
| Tunnel recovery is deterministic | A fake `ssh` child prints a stable URL; the real public endpoint is not disturbed |
| Process isolation | Each scenario gets a new temp directory, bridge port, mock port, PID files, and session ledger |
| No quota burn | Only loopback HTTP; no request leaves the machine |

Reproduce with:

```bash
npm run check
npm test
npm run test:chaos
```

Observed run: **102 tests, 0 failures** (`88` existing + `14` chaos),
Node.js `v24.22.2` locally. GitHub Actions run **46049893779** on Node.js 22
also passed the full check, main suite, and chaos suite.

---

## 2. Failure modes at a glance

| # | Scenario | Result | Key measurement |
|---|---|---|---|
| 1 | Slow SSE consumer / upstream backpressure | PASS | 4,194,304 chars delivered in 26,626 frames; upstream paused after 1,027/1,028 events; RSS 63.8 → 171.4 MiB |
| 2 | ~100K-token prompt, 95% compaction | PASS | 350,051-char history compacted; prompt 12,512 chars (~3,575 tokens, 4%); RSS 64.5 → 86.0 MiB |
| 3 | Invalid JSON, binary body, bad params | PASS | `400`; no upstream session created |
| 4 | Oversized request body | PASS | `413 request_too_large`; bridge stays healthy |
| 5 | Wrong HTTP methods / unknown routes | PASS | `405` + `Allow`, `404 not_found` |
| 6 | Deep JSON nesting bomb | PASS | `400 request_too_deep`; no `RangeError`/fatal exit |
| 7 | Prompt injection via fake closing tags | PASS | All injected tags escaped; 3 legitimate template openers remain; 42 escaped entities |
| 8 | Truncated final envelope | PASS | One bounded retry → `502 empty_response`; partial text not leaked |
| 9 | Truncated tool-call envelope with nested `text` | PASS | `502`; `SECRET_ARG` never leaked; bridge recovers to `200` |
| 10 | Oversized upstream answer | PASS | Cap `4,096`; `3,840` chars emitted, then `response_too_large`; session cleaned |
| 11 | `kill -9` bridge mid-stream | PASS | Replacement healthy in **232 ms**; watchdog survived; ledger `1 → 0`, dead session swept upstream |
| 12 | Upstream hang / network drop | PASS | `502` after 1,215 ms (timeout configured 1,200 ms); drop `502`; next request `200`; ledger `0` |
| 13 | srv.us SSH child killed | PASS | New child PID in **252 ms**; supervisor survived; URL file unchanged |
| 14 | Continuous mocked 429s | PASS | 3 requests, 5 prompt attempts, exactly **1** rotation; cooldown reply 9 ms; recovered `200` |
| 15 | OpenCode process killed / descriptor missing | PASS | `502 catalog_unavailable`, health still `200`; restart → `200`; missing descriptor → `503`; bridge PID unchanged |
| 16 | Client disconnects mid-stream | PASS | `interrupt` and `delete` issued; ledger `0`; no zombie session |
| 17 | Reasoning-only empty answer | PASS | One bounded fresh-session retry → `200`; retry reasoning suppressed; second empty → `502 empty_response`; ledger `0` |

The table enumerates 17 failure modes exercised by the 14 chaos test cases.
Rows 1–2 are in `resilience.test.mjs`, rows 3–11 in `monkey.test.mjs`, and
rows 12–17 in `chaos.test.mjs`.

---

## 3. Breaking points found and fixes

### 3.1 SSE backpressure was ignored

**Before:** `response.write()` return values were discarded. A reader that
paused its socket let Node buffer frame after frame while the bridge kept
draining the upstream event feed.

**After:** `createStreamWriter` owns a frame queue and treats `write() === false`
as a drain boundary. The upstream event pump calls `waitForDrain()` after every
event, so at most one upstream event is read while the client is blocked.
`finish()`/`fail()` await the queue before ending the response.
`response.close`/`error` release waiters immediately.

**Evidence:** with a 4 MiB answer, the client paused before reading. The mock
sent only 1,027 of 1,028 events before its own socket blocked; after resume the
client received all 4,194,304 chars and 26,626 frames. Peak RSS was 171.4 MiB
(116 MiB growth). The upstream pump cannot run ahead of the client by more than
one event plus the socket buffers.

### 3.2 Request errors were reported as HTTP 500

**Before:** invalid JSON, binary bodies, oversized bodies, and malformed model
IDs all escaped as generic errors. `new URL(request.url, ...)` ran outside the
handler `try`, so a malformed request target could reject the async handler and
hit the fatal `unhandledRejection` exit.

**After:** typed `requestError` values carry `status`/`code`; the server maps
them to `400 invalid_json`, `413 request_too_large` (with `Connection: close`),
`400 invalid_url`, `400 invalid_model_id`, `405 method_not_allowed` (with
`Allow`), and `404 not_found`. The URL is parsed inside a guarded block. A
response `error` listener absorbs client resets after headers are sent.

### 3.3 Deep JSON could crash prompt serialization

A 2,000-level nested array previously reached `JSON.stringify` in
`buildPrompt()`, which can throw `RangeError`. The request path now rejects
bodies deeper than `OPENCODE_FREE_MAX_BODY_DEPTH` (default `256`) with
`request_too_deep`, and `serializePromptSection()` is a second line of defense
for direct callers.

### 3.4 Truncated protocol envelopes leaked as answer text

A response such as `{"type":"final","text":"` or a truncated tool-call envelope
fell through `parseModelOutput()` and was returned as raw final text. It now
recognizes a protocol-looking prefix and returns `empty` when no complete
envelope parses. The bounded empty-response retry also covers this case, so the
first malformed upstream answer gets one fresh attempt before a clean `502`.
Nested balanced objects are no longer mined out of a malformed protocol
envelope, preventing an argument such as `{"text":"SECRET_ARG"}` from becoming
visible answer content.

### 3.5 Quadratic string building made large answers expensive

Two JSON repair helpers and the incremental envelope parser appended one
character at a time. Parsing a 4 MiB envelope measured **~900 ms and +410 MiB
RSS**. The helpers now use slice/segment building, and the parser stores chunk
arrays that are joined once at the end.

**Microbenchmark (`parseModelOutput`, 4 MiB final envelope):**

| Metric | Before | After |
|---|---|---|
| Time | ~900 ms | **~69 ms** |
| RSS delta | **+410.6 MiB** | **+13.6 MiB** |
| Heap delta | +267.3 MiB | +4.1 MiB |

### 3.6 Response caps

`OPENCODE_FREE_MAX_RESPONSE_CHARS` (default 8 MiB) bounds answer + reasoning.
Deltas that cross the cap terminate the stream with `response_too_large`; a
non-streaming response is rejected with `502` before JSON encoding. The event
reader enforces `OPENCODE_FREE_MAX_EVENT_FRAME_CHARS`, which defaults to
`2 × response cap + 64 KiB` so a legitimate durable `session.text.ended` frame
can repeat the full answer while a hostile endless frame still fails fast.

### 3.7 Tunnel supervisor recovery

The srv.us supervisor now accepts
`OPENCODE_FREE_SRVUS_RECONNECT_SECONDS` (default `5`) and force-kills a wedged
SSH child after 5 seconds during shutdown. Killing the SSH child yields a new
child and the same URL file; the supervisor itself never exits.

### 3.8 Reasoning-only empty answers skipped the retry

OpenCode's `max` reasoning variants can emit reasoning deltas and then end with
an empty final answer. Reasoning calls `streamWriter.start()`, so the old
`!streamWriter.isStarted()` retry guard skipped the fresh-session retry even
though no answer text had reached the client, while the error still claimed a
retry had occurred. Retry eligibility now depends on whether non-whitespace
answer text was emitted. If reasoning already started the stream, the retry
does not forward the replacement attempt's reasoning, so `reasoning_content`
stays contiguous. Empty failures now log `reasoningChars`, upstream event
counts, parser state, and a quoted upstream preview, and the API message only
mentions a retry that actually ran.

---

## 4. Recovery and cleanup evidence

### 4.1 Bridge `SIGKILL` mid-stream

```
first_pid=136901 replacement_pid=136917 recovery_ms=229
ledger_before=1 ledger_after=0 swept=ses_de1e2414fffeXa65J6BLJppEw3
```

The watchdog was the parent of both PIDs, stayed alive, and the replacement
completed the startup ledger sweep by calling `DELETE
/api/session/<dead-session>` on the mock upstream before serving inference.

### 4.2 Upstream hang and network drop

- Configured timeout: `1,200 ms`; observed `502` after `1,215 ms`.
- Hard socket destruction: immediate `502 catalog_unavailable`.
- With the mock restored, the next request returned `200` without a bridge
  restart.
- Ledger and upstream session list were both empty afterward.

### 4.3 OpenCode shutdown

| State | Bridge response |
|---|---|
| OpenCode process gone | `502 catalog_unavailable` |
| Bridge `/health` while OpenCode is down | `200`, `opencode: false` |
| OpenCode restarted on the same port | `200` |
| Service descriptor missing | `503 service_unavailable` |
| Descriptor restored | `200` |

The bridge PID was unchanged through every transition.

### 4.4 Session ledger

Every scenario that created a session asserted a return to
`/health.sessions === 0` and the matching upstream `DELETE`:

| Scenario | Sessions created | Deletes | Final ledger |
|---|---:|---:|---:|
| Slow stream | 1 | 1 | 0 |
| 100K compaction | 2 | 2 | 0 |
| Truncated response | 6 (2 bounded retries) | 6 | 0 |
| Response cap | 1 | 1 | 0 |
| `SIGKILL` recovery | 1 | 1 (startup sweep) | 0 |
| Client disconnect | 1 | 1 (+ interrupt) | 0 |

---

### 4.5 Live rollout verification (v2.11.1)

The hardened build was rolled onto the live service without restarting the
watchdog or the tunnel:

- The watchdog (PID `119551`) stayed alive and replaced the old bridge
  (PID `120330`) with PID `141152` after `SIGTERM`.
- Loopback and public `/health` both reported `version: 2.11.1`,
  `opencode: true`, `startup.state: ready`, and `sessions: 0`.
- The public srv.us URL was unchanged, and `/v1/models` through the tunnel
  returned `200`.
- No live inference request was sent; rollout checks used `/health` and the
  model catalog only, so the free-tier quota was not consumed.

### 4.6 Live rollout verification (v2.11.2)

The reasoning-only empty-response retry fix was rolled onto the live service
without restarting the watchdog or the tunnel:

- The watchdog (PID `119551`) stayed alive and replaced bridge PID `141152`
  with PID `152828` after `SIGTERM`.
- Loopback and public `/health` both reported `version: 2.11.2`,
  `opencode: true`, `startup.state: ready`, and `sessions: 0`.
- The public srv.us URL was unchanged, and `/v1/models` through the tunnel
  returned `200`.
- No live inference request was sent; rollout checks used `/health` and the
  model catalog only, so the free-tier quota was not consumed.


## 5. Fuzz and security results

| Input | Result |
|---|---|
| `{"model":` | `400 invalid_json`, no upstream call |
| 512-byte binary body | `400 invalid_json` |
| `null`, `[]`, `42`, `"text"` | `400 invalid_request_body` |
| `max_tokens: -1` | `400`, `param: max_tokens` |
| `n: -2` | `400`, positive-integer message |
| `n: 100` | `400 unsupported_parameter` |
| `DELETE /v1/chat/completions` | `405`, `Allow: POST` |
| `GET /v1/chat/completions` | `405` |
| `GET /v1/images/generate` | `404 not_found` |
| `GET /v1/models/%E0%A4%A` | `400 invalid_model_id` |
| 2,000-level nested JSON | `400 request_too_deep` |
| Broken raw HTTP header | Node `400`, bridge remains healthy |
| Wrong `Content-Type: text/event-stream` + invalid body | `400 invalid_json` |
| `OPENCODE_FREE_MAX_BODY_BYTES=1024` + 8 KiB body | `413 request_too_large` |
| Fake `</pi_*>` closers and `&` in system/user/tool/schema sections | Escaped (`&lt;`, `&gt;`, `&amp;`); only the 3 real template openers survive |
| Truncated `{"type":"final","text":"PARTIAL` | One retry, then `502 empty_response`; no `PARTIAL` |
| Truncated tool call with nested `{"text":"SECRET_ARG"}` | `502`; no `SECRET_ARG`, no `arguments` |
| 4 MiB answer with `LIMIT=4096` | `3,840` chars emitted, `response_too_large`, no false `stop` |

After every fuzz case, the bridge was still serving `/health` and the next valid
request returned `200`.

---

## 6. Self-healing model

```
client request
   │
   ├─ malformed / oversized / too deep ──► typed 4xx, connection closed
   ├─ upstream 429 ──► rotate once ──► fresh session ──► retry once
   │                        └─ cooldown ──► 429 + Retry-After, no spin
   ├─ upstream hang/drop ──► 502, session cleanup, next request healthy
   ├─ client disconnect ──► abort + interrupt + delete, ledger drained
   ├─ oversized answer ──► response_too_large, queue drained, ledger drained
   └─ bridge SIGKILL ──► watchdog restart (<5 s) ──► startup ledger sweep
```

The watchdog remains the single supervisor. A bridge crash never takes down
the watchdog or the tunnel supervisor; a tunnel-child crash never takes down
the bridge; and neither recovery path requires operator action.

---

## 7. Residual risks and limits

- **No high-concurrency claim.** The suite is deliberately sequential to respect
  the free-tier quota. It proves bounded behavior for one slow reader and one
  large answer, not throughput under load.
- **Real srv.us was not killed.** Tunnel recovery is proven with a deterministic
  fake SSH child. The live public endpoint and real SSH key were left untouched.
- **429 behavior is mocked.** Rotation, one retry, and the 30-second cooldown are
  proven against the real bridge code with a fake `ouc` binary, not by burning
  live quota.
- **`kill -9` was applied to an isolated mock-backed bridge**, not the live
  service. The identical watchdog path was previously verified live at 1.24 s.
- **Memory figures are RSS on Linux.** V8 retains freed pages, so peak RSS is an
  upper bound; the after-fix heap delta is the more precise signal.

---

## 8. Artifacts

| Path | Purpose |
|---|---|
| `test/chaos/helpers.mjs` | Mock OpenCode, bridge/watchdog launcher, raw HTTP/SSE clients, RSS/ledger readers |
| `test/chaos/resilience.test.mjs` | Backpressure and 95% compaction scenarios |
| `test/chaos/monkey.test.mjs` | Fuzzing, injection, truncated envelopes, reasoning-only empty retries, response caps |
| `test/chaos/chaos.test.mjs` | `kill -9`, upstream hang/drop, tunnel reconnect, 429 flood, OpenCode kill, disconnect |
| `npm run test:chaos` | Runs all chaos scenarios with concurrency 1 |
| `/tmp/opencode/chaos-final.log` | Raw output of the final local run (not committed) |

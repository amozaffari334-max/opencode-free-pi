# 2-hour soak evidence (2026-11-29)

Disposable Codespace: `ouc-soak-2h-xrpwvpq7jq9rf55r` (deleted after collection).

- OUC 2.7.3 at `412f06e`, unprivileged/proxy mode, Psiphon backend, HTTP proxy `127.0.0.1:8080`.
- `opencode-free-pi` at `a47f73b`, bridge 2.11.3.
- Two concurrent `pi -p --mode json --approve` workers, model `deepseek-v4.1-flash-free`.
- Window: `2026-11-29T17:24:49Z` to `2026-11-29T19:25:58Z` (the last in-flight request finished 69 s past the 7,200 s deadline).

## Result

| Metric | Value |
|---|---|
| Attempts | 223 |
| True successes | 45 (20.2%) |
| True failures (zero-token, error-only) | 178 (79.8%) |
| Attempts that hit a `429` | 208 |
| Rotations (OUC 5 → 76) | 71 |
| Wall detections / rotations / failures | 99 / 75 / 24 |
| Median rotation latency | 19.4 s |
| Total tokens | 2,882,331 |
| Tokens per success | 64,052 |

The run had a 40-minute zero-success blackout (18:10–18:49Z) caused by Psiphon exit-pool exhaustion. The unprivileged supervisor pins `OUC_PSIPHON_REGIONS=US,CA`; OUC's default is 11 regions. Concurrent `429`s also fail fast during the bridge's 30 s cooldown, and Pi exits `0` on error-only sessions.

## Files

- `soak-events.jsonl` — one JSON record per attempt (timestamps, worker, task, wall time, rotation counters, egress, token usage, assistant error count).
- `summary.json` / `summary.txt` — final aggregates and per-event token data.
- `soak.log` — harness log.
- `run.log` — harness stdout/stderr and exit code.
- `bridge-rotations.log` — wall detections, successful rotations, rotation failures, retries, request failures.
- `bridge-errors.log` — bridge `ERROR`/`WARN` lines.
- `supervisor.log` — OUC supervisor, including `no working Psiphon exit` failures.
- `ouc.log` — OUC proxy/bridge log.
- `ouc-status.txt` — final `ouc status`.
- `environment.txt` — host, versions, git commit, model list.

No tokens, PATs, API keys, or private keys are present in these files. The bridge API key is stored only in the process environment on the disposable host.

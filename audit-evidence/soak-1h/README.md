# 1-hour WARP-primary soak (2026-11-30)

Disposable Codespace `super-space-fortnight-7759p546gj942v4q` (basicLinux32gb,
WestUs2), deleted after the evidence was copied here.

- OUC 2.7.3 in unprivileged/proxy mode. WARP primary, Psiphon configured with
  `US,DE,NL,CA,GB,FR,JP,SG,CH,AT,SE`, Riseup userspace helper available.
- `opencode-free-pi` at `d64e4bc` for the run, bridge 2.11.3, Pi 1.7.0.
- Model `deepseek-v4.1-flash-free`, two workers, 14 rotating real website tasks,
  420 s per-request timeout, 45 s cooldown after a rate limit and 10 s after any
  other failed attempt.
- Window: **2026-11-30T03:23:47Z to 04:23:47Z** (deadline). The last in-flight
  request finished at 04:27:03Z; the bundle closed at 04:27:49Z.
- No artificial failures were injected during the timed hour. The failover
  drill ran afterwards and is in `../failover-drill/`.

## Result

| Metric | Value |
|---|---|
| Attempts | 58 |
| True successes (classifier) | 47 (81.0%) |
| True failures | 11 |
| Attempts with Pi exit 0 | 55 |
| `rc=0` partial-token false positives | 8 |
| Zero-token failures | 0 |
| Rate-limited attempts | 27 |
| Timeouts (420 s) | 3 |
| Rotations (global) | 9 |
| Median / p95 rotation latency | 2.74 s / 23.07 s |
| Attempts overlapping a rotation | 18 (13 succeeded, 5 failed) |
| Task units | 49 (47 completed, 2 unfinished) |
| Total tokens | 6,225,744 |
| Tokens per success | 132,463 |
| Backend | WARP 58/58 |

All 47 successes completed before the deadline. The 11 failures were 8 attempts
that exited 0 with a final assistant `stopReason:error` (771,314 tokens) and 3
timeouts with exit 124 (575,192 tokens).

The egress strings in `soak-events.jsonl` are `2` because the run used a
pre-fix regex that only matched IPv4. Backend names, rotation deltas, and
success classifications are unaffected; a corrected regex is in `soak.sh` at
`30736db`.

`summary.json` was regenerated on the host after pulling `30736db`, so it can
read the Pi session files for token totals. The local copy of
`soak-summary.py` cannot see those sessions and produces a lower token total;
the copied `summary.json` is authoritative for tokens.

## Files

- `soak-events.jsonl` — one JSON record per attempt.
- `summary.json` — authoritative summary, including per-attempt tokens.
- `soak.log`, `run.log` — harness timeline.
- `out-*.jsonl` — retained output for failed attempts. All 58 stderr files were
  empty and are omitted.
- `supervisor.log`, `psiphon.log`, `bridge.log`, `bridge-events.jsonl`,
  `bridge-watchdog.log` — tunnel and bridge logs.
- `environment.txt`, `ouc-status-final.txt` — host and final state.
- `analysis.json`, `analysis.txt` — task-level, rotation, and gap analysis.
- `work1/`, `work2/` — the two real websites Pi built during the hour, including
  the final sitemap, tests, and validation tool in each project.

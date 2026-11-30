# Controlled WARP -> Psiphon -> Riseup drill (2026-11-30)

Run after the timed soak, on the same disposable Codespace. None of this counts
toward the soak metrics.

- The host stayed on real WARP. A failing `warp-cli` shim was passed through
  `OUC_WARP_BIN`, and `OUC_WARP_FALLBACK_THRESHOLD=1` made the ladder escalate
  on the first failed probe.
- Both fallback tunnels were real: Psiphon via `psiphon-tunnel-core`, Riseup via
  the unprivileged `sing-box` userspace helper.
- The hops ran as root (`sudo -n env ... ouc hop`). An unprivileged `ouc hop`
  only drops a request for the root supervisor, which ignores the env overrides;
  the first drill attempt did exactly that and validated nothing. The fixed
  script is `audit-evidence/failover-drill.sh` at `b31cd6b`.

## Results

| Transition | Trigger | Result | Egress | Latency | Pi probe |
|---|---|---|---|---|---|
| WARP -> Psiphon | simulated WARP failure (threshold 1) | Psiphon DE | 172.238.111.101 | 31.66 s | 5,252 tokens, stop |
| WARP -> Riseup | simulated WARP failure + all 11 Psiphon regions marked visited | Riseup Paris, `vpn03-par.riseup.net` | 163.172.20.107 | 8.97 s | 5,228 tokens, stop |

WARP was restored after each transition (10.52 s and 5.44 s) and the final
status was WARP on `2a09:bac5:cbb8:1d37::2e9:101`.

The Riseup transition is honestly **simulated exhaustion**: every configured
region was written into `psiphon_cycle_visited` instead of cycling all 11 live
regions, which would exceed the drill budget. The tunnel and gateway were real;
the exhaustion condition was not.

Exact escalation lines in `ouc.log`:

```
2026-11-30T04:34:32 WARN  backend: escalating to Psiphon - 1 failed WARP attempts (threshold 1)
2026-11-30T04:36:25 WARN  backend: every Psiphon region has been cycled - escalating to Riseup
2026-11-30T04:36:25 WARN  backend: escalating to Riseup - 1 failed WARP attempts (threshold 1)
```

## Files

- `drill.log` — full status, egress, hop, and probe output.
- `ouc.log` — OUC backend escalation lines.
- `probe-psiphon.*`, `probe-riseup.*` — Pi JSONL and classifier output.
- `state.json.pre-drill`, `mark-exhausted.py`, `fake-warp` — drill inputs.

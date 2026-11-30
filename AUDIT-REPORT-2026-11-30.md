# Follow-up audit — the `rc=0` masking bug, a corrected 1-hour soak, and a controlled ladder drill

**Date:** 2026-11-30
**Auditor:** automated agent session
**Scope:** Pi 1.7.0's `rc=0` behaviour, the corrected soak harness, a 1-hour two-worker build through OUC's WARP-primary ladder, and a controlled WARP → Psiphon → Riseup failover drill.
**Verdict:** The `rc=0` masking bug is real, and the fix catches it. In a clean 1-hour run it removed **8 false positives**: the naive exit-code rate was **94.8%**, the true rate **81.0%**. The stack completed **47 of 49 task units** on WARP with **no zero-token failures**, and the real WARP → Psiphon → Riseup ladder auto-escalated in a controlled drill. **But the timed hour never left WARP.** The 81% is a WARP-primary result, not a Psiphon/Riseup sustained-load result; the Riseup transition was proven with a real tunnel but a **simulated** Psiphon-exhaustion trigger.

---

## 1. Executive summary

| Question | Answer |
|---|---|
| Is Pi's exit code a success signal? | **No.** 55 of 58 attempts exited `0`; only 47 actually completed. |
| What did the old harness miss? | **8 attempts (14.5% of all `rc=0` attempts)** ended in a final assistant `stopReason:error`. All 8 carried positive token usage, so both an exit-code check and a token-only check would have counted them as successes. |
| What did the classifier change? | Naive `rc=0` rate **94.8%** → true rate **81.0%**. |
| Were zero-token failures still present? | **No.** 0 in 58 attempts. The failure mode moved to partial turns that ended in an error after doing real work. |
| Did the ladder work? | **Yes in preflight and drill.** Real WARP → real Psiphon US → real Riseup Paris → WARP. In the drill, a simulated WARP failure auto-escalated to Psiphon DE, and a simulated Psiphon exhaustion auto-escalated to Riseup Paris via the `sing-box` userspace helper. |
| Was the full ladder exercised under load? | **No.** All 58 timed attempts used WARP. The hour did not produce a real WARP failure, so Psiphon and Riseup were not stressed. |
| How reliable was WARP for an hour? | **47/58 attempts (81.0%)**, **47/49 task units**, 27 rate-limited attempts, 3 timeouts, 9 rotations, median rotation **2.74 s**. |
| Was anything left unfinished? | **Yes.** Two task units were still incomplete when the deadline stopped the workers. |
| Is the fix enough for unattended use? | It prevents false success reporting. It does **not** make the free tier reliable, and this run does not establish Psiphon/Riseup reliability. |

The short version: **the measurement bug is fixed; the reliability question is only partly answered.**

---

## 2. The bug and the exact fix

### 2.1 What Pi does

Pi 1.7.0 can exit `0` after a turn that ended in an error. The JSONL stream ends with an assistant message whose `stopReason` is `"error"` and whose final message often has no content and zero usage. In the previous 2-hour soak, all 223 attempts exited `0`, including 178 zero-token error-only turns; a harness that trusted the exit code reported a 100% success rate.

In this run the shape was different but the bug was the same: **8 attempts exited `0` with a final `stopReason:error` while the attempt as a whole had already accumulated positive token usage.** Seven of the eight ended with an empty error message; one emitted a completion-style summary but still terminated with `stopReason:error` and a zero-usage final message.

### 2.2 The classifier rule

`audit-evidence/soak-classify.py` is the authority. A true success requires all four conditions:

```python
true_success = (
    pi_rc == 0
    and assistant_messages > 0
    and total_tokens > 0
    and last_stop == STOP_SUCCESS   # "stop"
)
```

Every other outcome is a failure, including:

- `pi exit != 0`
- no assistant message
- zero total tokens
- final `stopReason:error`
- any final stop reason other than `stop`

The classifier deduplicates `message_end` and `turn_end` records so one assistant turn is counted once, and it emits a small JSON object the shell harness records verbatim.

### 2.3 The harness change

The old worker loop stopped retrying after an `rc=0` result. The corrected loop retries any failed attempt, with a 45 s cooldown for rate limits and 10 s for other failures:

```bash
run_task "$worker" "$idx" "$attempt"; ok=$?
[ "$ok" -eq 0 ] && break
if grep -qiE 'free usage limit|rate.?limit|429' ...; then
  sleep 45
else
  sleep 10
fi
attempt=$((attempt+1))
```

The summary also records the raw exit code separately from the classifier verdict:

```json
"pi_exit_zero": 55,
"pi_nonzero": 3,
"rc0_masked_failures": 8,
"masked_rc0_zero_token": 0,
"true_successes": 47,
"true_failures": 11
```

### 2.4 Exact patch

The patch is [`audit-evidence/rc0-masking-fix.patch`](./audit-evidence/rc0-masking-fix.patch), a diff from `fe6d35a` to `30736db` limited to the harness and region-default files. It contains the original classifier fix (`06d5e66`), the duplicate-turn and stdout rate-limit fixes (`af54e62`), the repo-root fix (`d64e4bc`), and the final summary/egress corrections (`30736db`).

- **SHA-256:** `b74cccc04ea34bf6315cebad4d5849e28f6efa4b5d399b056d3f476ce4fb6ae6`
- **Apply:** `git apply audit-evidence/rc0-masking-fix.patch`
- **Original fix commit:** `06d5e665f4e7f233c946071e3f5ffe999e5186cc`
- **Final patch state:** `30736db` on `main`

The patch contains the classifier, the retry loop, the summary counters (including `rc0_masked_failures`), the 8 regression tests, the 11-region defaults, and the related startup assertions. It is the exact change that produced the numbers in this report. Applying only `06d5e66` would give the older, ambiguous counter name `masked_rc0_zero_token` for all `rc=0` failures; use the patch above for the final semantics.

### 2.5 Tests

| Check | Result |
|---|---|
| `npm run check` | pass |
| `npm test` | **92 pass, 0 fail** |
| `npm run test:chaos` | **15 pass, 0 fail** |
| `npm run test:soak` | **8 pass, 0 fail** |

The 8 classifier tests cover the important cases: error-only `rc=0`, a final error after a good turn, a zero-token `stop`, a `stop` without usage, a nonzero exit with usage, empty output, and duplicate turn records.

---

## 3. Method

### 3.1 Host and configuration

- **Disposable Codespace:** `super-space-fortnight-7759p546gj942v4q`, `basicLinux32gb`, WestUs2. Deleted after the evidence was copied; the host Codespace was not touched.
- **OUC:** 2.7.3, unprivileged/proxy mode, HTTP bridge `127.0.0.1:8080`.
- **Primary backend:** WARP, SOCKS5 `127.0.0.1:40000`.
- **Psiphon:** configured with `US,DE,NL,CA,GB,FR,JP,SG,CH,AT,SE` (the full 11-region set, not `US,CA`).
- **Riseup:** unprivileged `sing-box` userspace helper on `127.0.0.1:9070`.
- **Bridge:** `opencode-free-pi` at `d64e4bc`, bridge 2.11.3.
- **Pi / model:** Pi 1.7.0, `deepseek-v4.1-flash-free`, thinking off.
- **Workers:** two concurrent `pi -p --mode json --approve` workers in separate project directories; 14 rotating real website tasks; 420 s per-request timeout.

The host's `environment.txt` records `git=d64e4bc`, `ouc=2.7.3`, `pi=1.7.0`, `node=v24.22.2`, `model=deepseek-v4.1-flash-free`, `workers=2`, and the 11-region list.

### 3.2 Ladder preflight (before the timed hour)

At 03:19Z, with the real tunnels and the real WARP CLI, the ladder was walked in both directions:

| Step | Backend / egress | Latency |
|---|---|---|
| Start | WARP `2a09:bac1:76e0:830::57b:5e` | — |
| WARP rotation | WARP `2a09:bac1:7680:830::4ff:55` | 2.6 s |
| Psiphon US | `173.230.157.136` | 17.5 s |
| Riseup Paris (`vpn02-par.riseup.net`) | `51.159.198.48` | 3.79 s |
| Return to WARP | `2a09:bac5:cbbf:3228::4ff:59` | 2.44 s |

This proves the real egress transitions, including the `sing-box` userspace Riseup tunnel, before the soak. It does **not** prove sustained load on those backends.

### 3.3 Timed soak

- **Window:** start `03:23:47Z`, deadline `04:23:47Z`.
- **No artificial failures** were injected during the timed hour. The failover drill ran afterward.
- **Retry policy:** the same task is retried up to 4 attempts, with 45 s after a detected rate limit and 10 s after any other failure.
- **Success authority:** the classifier, not Pi's exit code.
- **Rotation counting:** global rotations are `max(rot_after) - min(rot_before)`, not the sum of overlapping per-attempt deltas. Both workers see the same global counter.

The run launched 58 attempts inside the hour. The deadline stopped new attempts, but two in-flight requests finished after it: the final completion was at `04:27:03Z`, and the bundle closed at `04:27:49Z`. All 47 successes landed before the deadline; the two post-deadline completions were failures.

### 3.4 Failover drill (after the timed hour)

The drill used a failing `warp-cli` shim through `OUC_WARP_BIN` and `OUC_WARP_FALLBACK_THRESHOLD=1`, while leaving the real WARP tunnel untouched. Both fallback tunnels were real. The two transitions:

1. **WARP → Psiphon:** a simulated failed WARP rotation with threshold 1; the ladder auto-escalated to Psiphon DE.
2. **Psiphon-exhausted → Riseup:** all 11 configured regions were marked visited in OUC state, then the simulated WARP failure triggered auto-escalation to Riseup Paris. The exhaustion condition is simulated; the Riseup gateway and tunnel are real.

A Pi request was issued through the HTTP bridge on each rung to prove the tunnel carried real work, not just a status change.

**A failed first drill attempt.** The first drill run at 04:31Z delegated `ouc hop` to the running supervisor because the shell was unprivileged. The supervisor ignored `OUC_WARP_BIN` and the threshold, rotated real WARP, and the probe ran on WARP while being labelled "psiphon". That attempt validated nothing. The drill was fixed in `b31cd6b` to run the hops as root (`sudo -n env ... ouc hop`), and the corrected run is the one reported below.

---

## 4. Timed-soak results

### 4.1 Overall

| Metric | Value |
|---|---:|
| Attempts | **58** |
| True successes | **47 (81.0%)** |
| True failures | **11 (19.0%)** |
| Pi exit 0 | **55** |
| Pi exit 124 (timeout) | **3** |
| `rc=0` masked failures | **8** |
| Zero-token failures | **0** |
| Rate-limited attempts | **27 (46.6%)** |
| Global rotations | **9** |
| Median / p95 rotation latency | **2.74 s / 23.07 s** |
| Attempts overlapping a rotation | **18** (13 succeeded, 5 failed) |
| Task units | **49** (47 completed, 2 unfinished) |
| Task units retried | **7** (6 recovered) |
| First-attempt task success | **41/49 (83.7%)** |
| Total tokens | **6,225,744** |
| Tokens per success | **132,463** total / **60,652** non-cached |
| Backend | **WARP 58/58** |

Windows and throughput:

| Window (UTC) | Attempts | True successes | Rate | Tokens |
|---|---:|---:|---:|---:|
| 03:20–03:29 | 11 | 11 | 100% | 525,980 |
| 03:30–03:39 | 12 | 10 | 83% | 973,982 |
| 03:40–03:49 | 6 | 5 | 83% | 808,273 |
| 03:50–03:59 | 8 | 5 | 62% | 1,083,099 |
| 04:00–04:09 | 5 | 3 | 60% | 633,714 |
| 04:10–04:19 | 10 | 10 | 100% | 1,601,570 |
| 04:20–04:29 | 6 | 3 | 50% | 599,126 |

There was no blackout. The longest gap between successes was **381 s** after the success at `03:47:03Z`; the longest gap between attempt completions was **298 s** after `04:21:04Z`. Both workers stayed busy, but a 6-minute success gap is still a real stall for an interactive user.

### 4.2 The 11 failures

| Finished (UTC) | Worker / task | Exit | Classifier reason | Tokens | Rate-limited |
|---|---|---|---:|---|---:|
| 03:36:21 | w2 t12 | 0 | final assistant error | 158,455 | yes |
| 03:37:56 | w1 t6 | 0 | final assistant error | 29,701 | no |
| 03:48:03 | w2 t14 | 124 | timeout | 352,824 | yes |
| 03:50:27 | w2 t14 | 0 | final assistant error | 11,239 | yes |
| 03:50:29 | w1 t12 | 0 | final assistant error | 179,788 | yes |
| 03:58:38 | w2 t15 | 0 | final assistant error | 11,117 | yes |
| 04:06:26 | w2 t15 | 124 | timeout | 87,167 | yes |
| 04:07:24 | w1 t18 | 0 | final assistant error | 36,802 | no |
| 04:21:04 | w1 t24 | 0 | final assistant error | 21,347 | no |
| 04:26:02 | w1 t24 | 0 | final assistant error | 322,865 | no |
| 04:27:03 | w2 t23 | 124 | timeout | 135,201 | yes |

The two unfinished task units were:

- **w1 t24** — the sitemap/footer task. Two attempts, both ended in a final assistant error; the deadline prevented a third.
- **w2 t23** — the about-page task. One attempt timed out at 420 s and the deadline prevented another retry.

Six of the seven retried task units recovered on a later attempt. The one that did not (w1 t24) consumed 344,212 tokens across two failed attempts and still did not complete.

### 4.3 Rate limits and retries

- **27/58 attempts (46.6%)** were flagged as rate-limited.
- 20 of those 27 still produced a true success; 7 failed.
- 31 attempts were not flagged; 27 succeeded and 4 failed.
- The first rate limit appeared after 4 requests and 95,430 tokens.
- Retries were useful: 7 units were retried, 6 recovered. The 10 s/45 s waits are a blunt instrument, but they prevented the fail-fast collapse seen in the old 2-hour run.

### 4.4 Rotations and session survival

- **9 global rotations** in the hour, from counter 4 to 13.
- **7 via `rotate-keys`** (5 `#1`, 2 `#3`) and **2 via `re-register`**.
- Latency: min **2.47 s**, median **2.74 s**, p95 **23.07 s**, max **23.07 s**.
- **18 attempts overlapped a rotation**; **13 succeeded (72.2%)** and **5 failed**. Because both workers share the bridge, this is an attempt-level view, not 18 independent rotation events.

The 23 s p95 is driven by the two `re-register#1` rotations; ordinary `rotate-keys` rotations were ~2.5–7.7 s. The old Psiphon run's median was ~19.8 s, so WARP rotation is materially faster and less disruptive.

### 4.5 Token cost and waste

| Bucket | Tokens | Share |
|---|---:|---:|
| Total | 6,225,744 | 100% |
| Input | 2,312,978 | 37.2% |
| Output | 537,662 | 8.6% |
| Reasoning | 362,612 | 5.8% |
| Cache read | 3,375,104 | 54.2% |
| Cache write | 0 | 0% |
| Non-cached (input + output) | 2,850,640 | 45.8% |
| Failed attempts | **1,346,506** | **21.6%** |
| — `rc=0` partial failures | **771,314** | **12.4%** |
| — timeouts | **575,192** | **9.2%** |

Cache reads dominate. **Non-cached input + output per success was 60,652 tokens**, roughly half the headline 132,463. The 8 masked partial turns alone burned 771 k tokens (12.4% of the run) without producing a classified success.

Assistant-message accounting: **378 assistant messages**, **22 assistant error messages** across **15 attempts**. The final stop reasons were `stop` 47, `error` 8, `pending` 3. A turn can contain earlier error messages and still finish with `stop`, which is why the classifier keys on the **final** reason and positive usage.

### 4.6 The false-positive trap

The naive rates for this run were:

- **Exit-code rate:** 55/58 = **94.8%**
- **Token-only rate:** 55/58 = **94.8%** (all 8 masked failures had positive usage)
- **Classifier rate:** 47/58 = **81.0%**

This is the most important result in the report. On this run, the old `rc=0` rule and a positive-token rule would have produced the **same overstatement**. Only the final-stop check caught the 8 partial failures. The bug is not limited to empty, zero-token sessions; a turn can do real work, emit a summary, and still end in an error state.

One nuance, stated plainly: the classifier counts a final error as a failure even when the turn wrote useful files. One of the eight final-error turns contained a completion-style summary. Re-running such a task can duplicate work. The alternative — counting an error-terminated turn as a clean completion — is worse for an audit because it hides the failure. The harness chooses the conservative rule knowingly.

---

## 5. Ladder verification

### 5.1 Preflight (real tunnels, real WARP)

| Hop | Egress | Latency | Evidence |
|---|---|---:|---|
| WARP start | `2a09:bac1:76e0:830::57b:5e` | — | `soak-preflight/preflight.log` |
| WARP rotate | `2a09:bac1:7680:830::4ff:55` | 2.6 s | same |
| Psiphon US | `173.230.157.136` | 17.5 s | same |
| Riseup Paris | `51.159.198.48` | 3.79 s | `vpn02-par.riseup.net`, userspace proxy |
| WARP return | `2a09:bac5:cbbf:3228::4ff:59` | 2.44 s | same |

### 5.2 Controlled drill (real tunnels, injected trigger)

| Transition | Real result | Egress | Latency | Pi probe |
|---|---|---|---:|---|
| WARP → Psiphon | Psiphon DE, auto-escalated after 1 failed WARP probe | `172.238.111.101` | 31.66 s | 5,252 tokens, `stop` |
| WARP → Riseup | Riseup Paris (`vpn03-par.riseup.net`), auto-escalated after simulated Psiphon exhaustion | `163.172.20.107` | 8.97 s | 5,228 tokens, `stop` |

Exact OUC escalation lines:

```
2026-11-30T04:34:32 WARN  backend: escalating to Psiphon - 1 failed WARP attempts (threshold 1)
2026-11-30T04:36:25 WARN  backend: every Psiphon region has been cycled - escalating to Riseup
2026-11-30T04:36:25 WARN  backend: escalating to Riseup - 1 failed WARP attempts (threshold 1)
```

WARP was restored after both transitions (10.52 s and 5.44 s), and the final status was WARP on `2a09:bac5:cbb8:1d37::2e9:101`.

### 5.3 What the ladder evidence does and does not prove

**Proved:**

- WARP is primary.
- A failed WARP probe can auto-escalate to a real Psiphon tunnel without changing the host's real WARP installation.
- An exhausted Psiphon cycle can auto-escalate to a real Riseup Paris userspace tunnel.
- Each fallback rung carried a real Pi request through the HTTP bridge.
- WARP can be restored cleanly.

**Not proved:**

- A live 11-region Psiphon exhaustion under sustained load. The drill wrote all 11 regions into `psiphon_cycle_visited`; it did not spend the time and quota to cycle them live.
- Psiphon or Riseup throughput, stability, or success rate over an hour. Neither backend carried the timed soak.
- The other nine Psiphon regions (NL, CA, GB, FR, JP, SG, CH, AT, SE) were configured but not individually visited. The preflight visited US and the drill visited DE.

---

## 6. Comparison with the previous 2-hour run

| Metric | 2-hour run (2026-11-29) | 1-hour run (2026-11-30) |
|---|---:|---:|
| Backend under load | Psiphon only (`US,CA`) | WARP only |
| Attempts | 223 | 58 |
| True successes | 45 (20.2%) | 47 (81.0%) |
| Zero-token failures | 178 | 0 |
| `rc=0` partial failures | 0 detected | 8 |
| Rate-limited attempts | 208 (93.3%) | 27 (46.6%) |
| Rotations | 71 | 9 |
| Median rotation latency | 19.82 s | 2.74 s |
| p95 rotation latency | 53.61 s | 23.07 s |
| Longest success gap | 2,909 s | 381 s |
| Total tokens | 2,882,331 | 6,225,744 |
| Tokens per success | 64,052 | 132,463 |
| Retry policy | none | 4 attempts, 45 s / 10 s backoff |

The improvement is **not** evidence that the classifier alone fixed reliability. Three things changed at once:

1. The backend moved from an exhausted two-region Psiphon pool to WARP.
2. The harness now retries failed and zero-token attempts instead of immediately advancing.
3. The classifier now rejects error-terminated turns.

The honest comparison is: **the corrected harness gives a much better WARP-primary run, and the previous Psiphon-only result remains the relevant number for that configuration.** The old evidence predates final-stop capture, so its 45 successes are the best available reanalysis, not a classifier-verified count.

---

## 7. What failed, and what this run does not prove

1. **The timed hour never exercised the fallbacks.** 58/58 attempts used WARP. The ladder is proven only by preflight and the controlled drill. This is the largest limitation of the report.
2. **The drill's Psiphon exhaustion was simulated.** The Riseup gateway was real; the "all regions visited" condition was written into state, not earned by cycling 11 live regions.
3. **Two task units were unfinished.** The deadline prevented a third attempt on the sitemap task and another retry on the about-page task. The run completed 47/49 units, not 49/49.
4. **Three 420 s timeouts and eight partial error turns.** Eleven failures cost 1.35 M tokens (21.6% of the run). The biggest single waste was a 322,865-token attempt that ended in a final error.
5. **Retry duplication is possible.** One final-error turn contained a completion-style answer. Re-running it may duplicate work; the classifier accepts that cost to avoid false success.
6. **The egress column is unusable in this bundle.** `soak-events.jsonl` records `ip=2` for every attempt because the run used a pre-fix IPv4-only regex. Backend names come from `ouc status`, and rotation deltas are unaffected. The fix is committed in `soak.sh` at `30736db`.
7. **One model, one host, one hour.** The free quota is shared per source IP and varies with other traffic. The 81% is a snapshot, not a guarantee.
8. **`summary.json` was regenerated on the host.** The local `soak-summary.py` cannot see the Pi session files, so a local rerun undercounts tokens. The copied host summary (6.23 M) is authoritative; the local token-only rerun produced 1.39 M.
9. **No live WARP outage was tested.** The drill's WARP failure was a shim. A real WARP outage could behave differently (DNS, IPv6 pinning, tunnel restart).
10. **No claim is made about the other nine Psiphon regions.** They were configured, not exercised.

---

## 8. Viability verdict

**The `rc=0` masking fix is necessary and correct.** It caught 8 failed attempts that both an exit-code check and a token-only check would have reported as successes. Any harness, dashboard, or client that treats `pi` exit `0` as completion is measuring the wrong thing.

**WARP-primary interactive use looks viable on this evidence.** Two workers completed 47 of 49 real task units in an hour, with 81% attempt success, 9 fast rotations, and no zero-token collapse. The longest success gap was 6m21s, so it is not a low-latency interactive experience, but it is usable.

**Unattended Psiphon/Riseup reliability remains unproven.** This run did not put either fallback under load. The previous Psiphon-only run's 20.2% remains the relevant result for that configuration. The controlled drill proves the escalation path, not its sustained capacity.

**Operational recommendations:**

1. Keep the classifier as the success authority. Never use `rc=0` alone.
2. Keep the retry/backoff loop; it converted 6 of 7 retried units into completions.
3. Re-run the 1-hour soak with a **forced WARP failure at the start** (or a real WARP outage) to measure Psiphon and Riseup under load. That is the missing experiment.
4. If unattended Psiphon use is required, cycle the full 11-region list and add proactive rotation before the quota wall; the previous 2-region result is not representative of the default list.
5. Alert on `final assistant message is an error`, `pi exit 124`, and a success gap above ~5 minutes. The run had both partial-error failures and a 6-minute gap.
6. Budget for waste: 21.6% of tokens went to failed attempts even on a good WARP run.
7. Rotate credentials used during the audit; see §10.

---

## 9. Reproduction and evidence

### 9.1 Reproduce the classifier

```bash
git clone https://github.com/amozaffari334-max/opencode-free-pi.git
cd opencode-free-pi
git checkout 4388aad   # includes the classifier, analyzer, and corrected drill
python3 audit-evidence/test-soak-classify.py
npm test
npm run test:chaos
```

### 9.2 Reproduce a soak

```bash
# On a fresh disposable Codespace with OUC, WARP, Psiphon, and Riseup configured:
cd /workspaces/opencode-free-pi
SOAK_ROOT="$HOME/soak" SOAK_SECONDS=3600 SOAK_WORKERS=2 \
  bash audit-evidence/soak.sh
python3 audit-evidence/soak-summary.py "$HOME/soak/soak-events.jsonl" \
  > "$HOME/soak/summary.json"
python3 audit-evidence/analyze-soak.py \
  --events "$HOME/soak/soak-events.jsonl" \
  --summary "$HOME/soak/summary.json" \
  --supervisor /var/lib/opencode-unlimited/supervisor.log
```

### 9.3 Reproduce the drill

```bash
# After the timed soak; the host stays on real WARP.
cd /workspaces/opencode-free-pi
bash audit-evidence/failover-drill.sh
```

### 9.4 Evidence index

- [`audit-evidence/soak-1h/`](./audit-evidence/soak-1h/) — raw 1-hour bundle: events, authoritative summary, output logs, bridge/supervisor logs, environment, final status, analysis, and the two generated websites in `work1/` and `work2/`.
- [`audit-evidence/soak-1h/README.md`](./audit-evidence/soak-1h/README.md) — bundle notes.
- [`audit-evidence/failover-drill/`](./audit-evidence/failover-drill/) — drill log, OUC escalation log, Pi probes, pre-drill state, fake WARP shim.
- [`audit-evidence/failover-drill/README.md`](./audit-evidence/failover-drill/README.md) — drill notes.
- [`audit-evidence/soak-preflight/`](./audit-evidence/soak-preflight/) — real WARP → Psiphon → Riseup → WARP preflight.
- [`audit-evidence/soak-2h/`](./audit-evidence/soak-2h/) — previous 2-hour Psiphon-only bundle, retained for comparison.
- [`audit-evidence/rc0-masking-fix.patch`](./audit-evidence/rc0-masking-fix.patch) — exact fix.
- [`audit-evidence/soak-classify.py`](./audit-evidence/soak-classify.py), [`soak-record.py`](./audit-evidence/soak-record.py), [`soak-summary.py`](./audit-evidence/soak-summary.py), [`soak.sh`](./audit-evidence/soak.sh) — corrected harness.
- [`audit-evidence/analyze-soak.py`](./audit-evidence/analyze-soak.py) — task-level, rotation, and gap analysis.
- [`audit-evidence/failover-drill.sh`](./audit-evidence/failover-drill.sh) — controlled drill.

---

## 10. Disclosure and cleanup

- The disposable Codespace `super-space-fortnight-7759p546gj942v4q` was deleted after the evidence bundle was copied. The long-lived host Codespace `upgraded-goldfish-r76gp6vqj9wpfxwp5` was not stopped or deleted.
- A personal access token was used earlier in the audit for upstream pushes. It was passed only through the environment and was never written to a file, commit, or log. **Revoke or rotate that token now.** The same applies to any `gho_` token used to create/delete the disposable Codespace.
- No tokens, PATs, private keys, or session secrets are present in this report, the patch, or the committed evidence. The evidence was scanned for token and key patterns before commit.
- No network tests were run from the agent's host environment; all network testing happened on the disposable Codespace and its tunnel.

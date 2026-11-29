# Audit report — `opencode-unlimited` 2.7.3 + `opencode-free-pi`

**Date:** 2026-11-29
**Auditor:** automated agent session
**Scope:** the `sing-box` infinite-retry bug, a 10–15 minute real-world website build through `pi`, a 2-hour two-worker sustained-load soak, and the `opencode-free-pi` bridge (session lifecycle, memory, mid-stream disconnects, JSON-envelope prompt-injection resistance).
**Verdict:** **Viable for interactive and short single-worker use; not reliable for unattended multi-worker runs in unprivileged Psiphon mode.** The `sing-box` hang is fixed and was verified against a live tunnel failure. The bridge survived every tested disconnect and injection path. The 2-hour soak exposed the real limit: rotation works request-by-request, but the 2-region Psiphon pool exhausts and concurrent `429`s fail fast, yielding only **45 true successes out of 223 attempts (20.2%)**.

---

## 1. Executive summary

| Area | Result |
|---|---|
| `sing-box` infinite retry | **Fixed in 2.7.3** (commit `412f06e`). Live failure detected in **39 s**; fallback to Psiphon in **10.76 s**; no retry loop. |
| 13-minute website build | Completed: **8 files**, 11 turns, 18 tool results, **345,140** total tokens. |
| `429` / IP rotations in the burn | **0 / 0**. The free-tier wall was never reached. Egress stayed `138.197.72.245`. |
| 2-hour soak (2 workers) | **223 attempts, 45 true successes (20.2%), 178 zero-token failures.** 208 attempts hit a `429`; 71 rotations; 99 wall detections → 75 successful rotations / 24 failures; median rotation **19.4 s**; 2.88 M total tokens. Rotation works request-by-request, but the 2-region Psiphon pool exhausted and concurrent `429`s failed fast. |
| Session survival | Same session (`01a22257-…`) survived both Pi runs and a harness timeout. |
| OUC tests | `t107` 32 pass (8 root-only skipped), `t108` 22 pass, `go test`/`go vet`/`gofmt`/`py_compile` pass, `t72` 3/3, offline suite **91 passed / 0 failed / 11 skipped**. |
| `opencode-free-pi` tests | **92/92** `npm test`, **15/15** chaos, in two independent environments. |
| Bridge disconnect cleanup | `interrupts=1 deletes=1 ledger=0`; SIGKILL recovery swept the ledger. |
| Bridge memory | Slow-stream peak **177.8 MiB** (baseline 64.7 MiB, 26,626 frames); heavy prompt 63.7 → 81.8 MiB. Bounded, no leak observed. |
| Prompt injection | Tool calls are now executable only from authoritative envelopes, declared tool names, and fully valid call lists. Prose/embedded examples can only yield text. |

**Bottom line:** the stack is usable for interactive sessions and short single-worker runs. It is **not** reliable for unattended multi-worker runs in unprivileged Psiphon mode: the 2-hour soak succeeded only 20.2% of the time, with a 40-minute zero-success blackout caused by exit-pool exhaustion. The bridge is **not** a sandbox for tool execution.

---

## 2. Environment and method

* No network or tunnel tests were run in the authoring environment; its internet is shared with the agent connection.
* Each phase used a **brand-new disposable GitHub Codespace**, deleted immediately afterwards.
* Phase 1: `ouc-burn-1-xrpwvpq7jgr6hp49r`.
* Phase 2: `humble-guacamole-p7wrpwq4xv9vc74r4`.
* Phase 3: `ouc-audit-phase3-4qv7wv95x9qrc7jvv`.
* Phase 4 (2-hour soak): `ouc-soak-2h-xrpwvpq7jq9rf55r`.
* Both projects were installed in unprivileged/proxy mode for the burn and soak tests.
* `pi` used `opencode-free-pi` as its provider.
* The 2-hour soak used two concurrent `pi` workers, real website tasks, and the unprivileged Psiphon proxy; it is reported in section 7.
* Long-running test results were polled roughly every 120 seconds.

**Evidence integrity:** the harness restarted several times and wiped `/tmp/opencode` twice. The raw Phase 1 and Phase 2 log bundles were lost with it. The Phase 1/2 figures below are the values recorded during those runs; the Phase 3 logs were archived before the Codespace was deleted. This is a limitation, not a hidden result.

---

## 3. Phase 1 — 13-minute real-world website build

**Setup:** unprivileged/proxy mode; `pi` with `opencode-free-pi` as provider; the agent was asked to build a basic multi-page website. The run was stopped by the harness at 13 minutes, not by a provider error.

### Results

| Metric | Value |
|---|---|
| Wall time | **782 s (13 m 02 s)** |
| Pi runs | 2 (second run continued the same OpenCode session) |
| Bridge requests / responses | **12 / 10** |
| Assistant turns | 11 |
| Tool results | 18 |
| Input tokens | 83,759 |
| Output tokens | 61,701 |
| Cache-read tokens | 199,680 |
| Total tokens | **345,140** |
| `429` / rate-limit events | **0** |
| IP rotations | **0** |
| Egress address | `138.197.72.245` (unchanged) |
| Session | `01a22257-070f-7107-a825-cd23bf236f32` — survived both runs |

Run 1 finished with `rc=0` in **359 s**. Run 2 was killed by the harness timeout at **419 s** (`rc=124`); it had already produced 3 turns and 6 tool results. The bridge recorded 2 generation timeouts, 2 client disconnects, and 1 empty retry; Pi itself reported no errors.

### Website artifacts

The agent produced 8 files:

```
index.html  about.html  services.html  contact.html  blog.html
css/style.css  js/main.js  README.md
```

### Honest reading

* The free tier held for 13 minutes and ~345 k total tokens with **no wall**. That is a good sign, not a guarantee.
* Because no `429` occurred, this run did **not** exercise the rotation path under real load. Rotation was exercised separately by the chaos `429` test and by the Phase 2 tunnel failure.
* Run 2 ended on the harness timeout, not on a Pi or bridge failure. The session survived it, which is the important lifecycle result.
* One 13-minute run cannot prove multi-hour stability. It does prove the stack can complete a normal interactive build without leaking sessions or wedging the bridge.

---

## 4. Phase 2 — the `sing-box` infinite-retry bug

### 4.1 Root cause

The old helper `exec`ed `sing-box run`. When the OpenVPN gateway became unreachable, `sing-box` kept retrying internally while its SOCKS inbound stayed open. The helper therefore looked healthy forever, `ouc` saw a listening port, and the ladder never fell back to WARP/Psiphon.

### 4.2 The fix (2.7.3)

The helper now **supervises** `sing-box`:

1. Start `sing-box` in its own process group.
2. Probe the SOCKS listener with a real `CONNECT` before declaring the tunnel ready. A bare TCP port check is not enough, because `sing-box` opens the inbound before the OpenVPN handshake completes.
3. Write `<profile>.singbox.json.ready` only after a successful probe.
4. Re-probe every 10 s. After 3 consecutive failures, kill the process group, remove the readiness marker, write `<profile>.singbox.json.failed` with the reason, and exit non-zero.
5. `ouc` consumes a **fresh** failure marker and escalates to Psiphon (or the configured ladder) instead of restarting the same dead gateway. Stale markers are ignored, and `stop_tunnel()` removes both markers.

The complete patch is in [`sing-box-fix-2.7.3.patch`](./sing-box-fix-2.7.3.patch) (629 lines, `main.go` + `ouc.py`). Upstream commit: [`412f06e`](https://github.com/aminmozaffari23-cmyk/opencode-unlimited/commit/412f06e).

### 4.3 Core supervisor (exact code)

```go
func supervise(bin, jsonPath, host string, port int, target string,
	startupTimeout, healthInterval time.Duration, healthFailures int) error {
	readyPath := jsonPath + ".ready"
	_ = os.Remove(readyPath)
	_ = os.Remove(jsonPath + ".failed")

	cmd := exec.Command(bin, "run", "-c", jsonPath)
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	cmd.Stdin = os.Stdin
	// A process group lets the supervisor take down any helper process sing-box
	// starts, not just the direct child.
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("start sing-box: %w", err)
	}

	waitCh := make(chan error, 1)
	go func() { waitCh <- cmd.Wait() }()

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGTERM, syscall.SIGINT)
	defer signal.Stop(sigCh)

	stopChild := func() {
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGTERM)
		select {
		case <-waitCh:
		case <-time.After(5 * time.Second):
			_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
			<-waitCh
		}
	}

	// Startup gate: sing-box opens the SOCKS inbound before the OpenVPN
	// handshake completes. A bare port check therefore proves nothing. Probe
	// through the listener until a real CONNECT succeeds or the budget expires.
	startupTimer := time.NewTimer(startupTimeout)
	defer startupTimer.Stop()
	probeTicker := time.NewTicker(time.Second)
	defer probeTicker.Stop()
	for {
		select {
		case err := <-waitCh:
			if err == nil {
				return errors.New("sing-box exited before the tunnel was healthy")
			}
			return fmt.Errorf("sing-box exited before the tunnel was healthy: %w", err)
		case <-sigCh:
			stopChild()
			return errors.New("terminated before the tunnel was healthy")
		case <-startupTimer.C:
			stopChild()
			return fmt.Errorf("OpenVPN tunnel did not pass a SOCKS5 health probe within %s",
				startupTimeout)
		case <-probeTicker.C:
			if err := probeSOCKS(host, port, target, 3*time.Second); err != nil {
				continue
			}
			if err := writeReadyFile(readyPath, cmd.Process.Pid); err != nil {
				stopChild()
				return fmt.Errorf("write readiness marker: %w", err)
			}
			goto healthy
		}
	}

healthy:
	failures := 0
	healthTicker := time.NewTicker(healthInterval)
	defer healthTicker.Stop()
	for {
		select {
		case err := <-waitCh:
			_ = os.Remove(readyPath)
			if err == nil {
				return nil
			}
			return fmt.Errorf("sing-box exited: %w", err)
		case <-sigCh:
			stopChild()
			_ = os.Remove(readyPath)
			return nil
		case <-healthTicker.C:
			if err := probeSOCKS(host, port, target, 3*time.Second); err != nil {
				failures++
				if failures >= healthFailures {
					stopChild()
					_ = os.Remove(readyPath)
					return fmt.Errorf("OpenVPN tunnel failed %d consecutive SOCKS5 probes: %w",
						failures, err)
				}
				continue
			}
			failures = 0
		}
	}
}
```

### 4.4 Failure-marker consumption (exact code)

```python
def consume_failure(self, max_age: float = 300.0) -> str:
    """Read and delete the helper's hard-failure marker.

    The helper runs detached, so its non-zero exit is otherwise invisible
    to the supervisor. A fresh marker means the health gate killed sing-box
    on purpose: restarting that gateway would just repeat the failure, so
    the caller escalates to the next backend. Stale markers are ignored.
    """
    path = self.proxy_failure_file()
    try:
        info = os.stat(path)
        with open(path, "r", errors="replace") as fh:
            detail = fh.read().strip()
        os.unlink(path)
    except OSError:
        return ""
    if time.time() - info.st_mtime > max_age:
        return ""
    return detail[:300] or "helper exited non-zero"
```

```python
rs = Riseup(self.cfg, self.log)
failure = rs.consume_failure()
if rs.connected():
    return
if failure:
    # The helper's health gate killed sing-box and exited non-zero.
    # A same-gateway restart would only repeat that failure; move to
    # the next rung (Psiphon when available, otherwise WARP) so the
    # user's traffic does not sit on a dead tunnel.
    psiphon = Psiphon(self.cfg, self.log)
    ps_ok, _ = psiphon.available()
    self.log(f"riseup: supervisor gave up ({failure}) — falling back", "WARN")
    res = rotate(self.cfg, self.log, self.state,
                 why="riseup-helper-failed",
                 backend=BACKEND_PSIPHON if ps_ok else "")
    if not res.get("ok"):
        self.log("riseup: fallback after the helper failure did not "
                 "take — retrying next tick", "WARN")
    return
```

### 4.5 Live verification

The `sing-box` child was frozen with `SIGSTOP` at **13:59:04Z**.

| Event | Time | Delta |
|---|---|---|
| `sing-box` frozen | 13:59:04Z | — |
| Helper detects 3 consecutive failed SOCKS5 probes | 13:59:43Z | **39 s** |
| Psiphon fallback starts | 13:59:43Z | — |
| Rotation complete, new egress `159.203.124.180` | 13:59:54Z | **10.76 s** |

The helper logged `OpenVPN tunnel failed 3 consecutive SOCKS5 probes`, wrote the failure marker, and exited. `ouc` logged `riseup: supervisor gave up (...) — falling back`, started Psiphon, and completed the rotation. There was **no helper restart and no retry loop**.

A separate direct helper test forced a startup probe failure with `--startup-timeout 3s`: it exited `rc=2`, wrote `openvpn.conf.singbox.json.failed`, and left no `sing-box` process behind.

---

## 5. Test matrix

### 5.1 `opencode-unlimited` 2.7.3

| Check | Result |
|---|---|
| `gofmt -l helpers/riseup-proxy/main.go` | clean |
| `go test ./...` | pass |
| `go vet ./...` | pass |
| `py_compile` (`ouc.py`, `t107`, `t108`, `test_runner_v2.py`) | pass |
| `t107_riseup_backend.py` | **32 passed**, 8 skipped (root-only) |
| `t108_riseup_proxy_helper.py` | **22 passed** |
| `t72` SIGTERM/lease regression, 3 consecutive runs | **3/3 pass** |
| Full offline suite (clean-room Codespace) | **91 passed, 0 failed, 11 skipped** ([log](./audit-evidence/phase3-ouc-offline.log)) |

The `t72` test had a polling race: the fixture writes `state.json` non-atomically, and the test could read an empty/partial file. It now tolerates `OSError` and `JSONDecodeError` while polling. Three consecutive runs passed.

### 5.2 `opencode-free-pi`

| Check | Local | Phase 3 Codespace |
|---|---|---|
| `npm test` | **92/92** | **92/92** |
| `npm run test:chaos` | **15/15** | **15/15** |

Chaos highlights:

* `SIGKILL` mid-stream: watchdog restored service in **517 ms**; the next startup swept the session ledger (`ledger_before=1`, `ledger_after=0`).
* Client disconnect: `interrupts=1 deletes=1 ledger=0` — the upstream work was aborted and the session deleted.
* `429` flood: 3 requests / 5 attempts / **1 rotation**; first response 208 ms, cooldown 11 ms, recovered `200`.
* Killing OpenCode: bridge returned `502`, then recovered `200` without a bridge restart; bridge PID unchanged.
* Tunnel supervisor: reconnected after killing its ssh child in 252 ms; URL stayed stable.

---

## 6. `opencode-free-pi` bridge audit

### 6.1 Session lifecycle and mid-stream disconnects

The bridge keeps an explicit session ledger (`opencode-free-sessions.json`). Session IDs are generated by the bridge before the upstream call, written to the ledger, and removed on cleanup. On `SIGKILL`, the next startup reconciles the ledger against the upstream service and deletes orphaned sessions.

Verified behaviour:

* Client disconnect aborts the upstream generation and deletes the session (`interrupts=1 deletes=1 ledger=0`).
* Watchdog `SIGKILL` recovery is under 5 s; the ledger is swept on the next start.
* A killed OpenCode service produces a clean `502`, not a stuck request; the bridge recovers when OpenCode returns.

No zombie-session leak was observed in any tested path.

### 6.2 Memory

| Scenario | Baseline | Peak | Notes |
|---|---|---|---|
| Slow stream, client backpressure | 64.7 MiB | **177.8 MiB** | 26,626 frames; upstream paused 657/1028 of the time |
| Heavy prompt | 63.7 MiB | 81.8 MiB | bounded by request limits |

The stream writer queues frames when the client is slow and resumes on `drain`/`close`/`error`. The queue drains; no unbounded growth was observed. The response is capped by `MAX_RESPONSE_CHARS` (default **8 MiB chars**), the event frame by `MAX_EVENT_FRAME_CHARS` (≥16 MiB), and the request body by `MAX_BODY_BYTES` (25 MiB). The 177.8 MiB peak is real memory, not a leak: it is the cost of holding a large slow stream. Longer or larger streams will use more until the cap.

### 6.3 Prompt-injection resistance

The model output is untrusted input. The parser now enforces:

* A tool call is executable **only** when the response itself, or a whole-response fenced envelope, is a protocol envelope.
* A JSON example embedded in prose or a non-whole fenced block may yield a `final` answer, but **never** a tool call.
* A tool name must have been declared by the caller. Invented names are rejected, even inside a syntactically valid envelope.
* A multi-call envelope is rejected if **any** call is invalid; partial lists are not partially executed.
* The system prompt declares `<pi_system_prompt>`, `<pi_tools>`, `<pi_conversation>`, and tool results as data, and escapes `&`, `<`, `>` in dynamic sections.

Regression tests cover prose tool-call injection, fenced examples, invented tool names, and partially invalid call lists. All 92 tests pass.

**Residual risk (important):** this prevents untrusted *content* from becoming a tool call. It does **not** sandbox the tools. Once the model legitimately chooses a declared tool, that tool runs with Pi's permissions. A malicious or compromised model can still call `bash` with arbitrary arguments if `bash` is declared. The bridge is not a security boundary between the model and the host; treat it as a protocol-hardening layer.

---

## 7. Phase 4 — two-hour sustained-load soak

**Setup.** Fresh Codespace `ouc-soak-2h-xrpwvpq7jq9rf55r` (basicLinux32gb, WestUs2), deleted immediately after the run. OUC 2.7.3 (`412f06e`) in unprivileged/proxy mode with the Psiphon backend and HTTP proxy `127.0.0.1:8080`; `opencode-free-pi` at `a47f73b` (bridge 2.11.3); OpenCode 2.x local server with 37 free models. Two concurrent `pi -p --mode json --approve` workers ran 14 rotating real website tasks against `deepseek-v4.1-flash-free`, with a 420 s per-request timeout and a 45 s client cooldown after a detected `429`. Window: **17:24:49Z → 19:25:58Z** (the last in-flight request finished 69 s past the 7,200 s deadline).

**Results.**

| Metric | Value |
|---|---|
| Attempts | **223** |
| True successes (session recorded >0 token usage) | **45 (20.2%)** |
| True failures (zero-token, error-only sessions) | **178 (79.8%)** |
| Attempts that hit a `429` | **208 (93.3%)** |
| Rotations during the soak (OUC 5 → 76) | **71** |
| Wall detections / successful rotations / failed rotations | **99 / 75 / 24** |
| Rotation latency | median **19.4 s**, min 4.7 s, max 69.7 s, p95 49.8 s |
| Requests that survived a rotation | **23** |
| Requests that failed despite a rotation | **113** |
| Total tokens | **2,882,331** (input 582,209; output 261,082; cache read 2,039,040) |
| Tokens per success | **64,052** |
| Median wall time, success / failure | **71 s / 46 s** |
| Distinct egress IPs / blacklisted blocks | **63 / 60** |
| Assistant error messages | **778** across 200 attempts |

**Throughput over time.** The run degraded in three phases:

| Window (UTC) | Attempts | True successes | Success rate | Tokens |
|---|---:|---:|---:|---:|
| 17:25–17:29 | 9 | 7 | 78% | 316,476 |
| 17:30–17:39 | 22 | 4 | 18% | 342,486 |
| 17:40–17:49 | 21 | 9 | 43% | 501,558 |
| 17:50–17:59 | 20 | 7 | 35% | 386,288 |
| 18:00–18:09 | 19 | 7 | 37% | 402,626 |
| 18:10–18:19 | 23 | 0 | 0% | 0 |
| 18:20–18:29 | 27 | 0 | 0% | 0 |
| 18:30–18:39 | 18 | 0 | 0% | 0 |
| 18:40–18:49 | 13 | 0 | 0% | 0 |
| 18:50–18:59 | 15 | 5 | 33% | 214,010 |
| 19:00–19:09 | 15 | 3 | 20% | 130,286 |
| 19:10–19:19 | 14 | 0 | 0% | 0 |
| 19:20–19:25 | 7 | 3 | 43% | 588,601 |

The first 45 minutes (17:25–18:09) produced **34/91 (37.4%)** successes. The next 40 minutes (18:10–18:49) produced **0/81** — a complete blackout. The stack recovered briefly on egress `155.117.235.2` (8 successes, ~132 k non-cached tokens) before another 10-minute blackout (19:10–19:19) and a final recovery.

**What worked.**

* **Rotation itself is functional.** 75 of 99 wall detections rotated successfully (75.8%), median 19.4 s. The bridge stayed up for the full two hours with no watchdog restart or session leak.
* **Single-flight recovery works.** 23 attempts that hit the wall and rotated still produced a real answer; 30 of the 45 successes were flagged as `429` at some point.
* **A fresh exit can carry real work.** `155.117.235.2` served eight consecutive successes and ~132 k non-cached tokens before the wall.

**What failed.**

1. **Concurrent `429`s fail fast.** `rotateEgress()` returns `false` during its 30 s cooldown (`if (now - lastRotationAt < 30000) return false`). Requests that arrive in that window get an immediate `429`; Pi retries four times, then exits `0` with an empty session. 113 of the 178 failures happened while a rotation did occur; the other 65 happened with no rotation at all (cooldown or tunnel outage). The harness amplified this: because Pi exited `0`, the worker loop started the next task immediately instead of waiting out the 45 s cooldown. A client that treats zero-token sessions as failures and backs off would avoid some of the 65 no-rotation failures, but not the pool exhaustion.
2. **The Psiphon exit pool exhausts.** The unprivileged supervisor narrows OUC to `OUC_PSIPHON_REGIONS=US,CA` (line 30 of `ouc-supervise-user.py`), while OUC's own default is 11 regions. After ~70 rotations, both regions returned "already exhausted" addresses. `supervisor.log` contains **19** `no working Psiphon exit right now` lines; the tunnel restarted repeatedly, and the local proxy returned `connection refused` during restarts. That is the 18:10–18:49 blackout.
3. **Pi's exit code is not a success signal.** All 223 attempts exited `rc=0`; 178 produced only error messages and zero tokens. A harness that trusts `rc=0` reports a 100% success rate — a 5× overstatement.

**Quota observations.**

* The first soak request succeeded with 11,309 total tokens (2,477 non-cached), then the next request hit the wall. That exit was already partly consumed by other OpenCode traffic.
* The fresh `155.117.235.2` exit served 8 successes and ~132 k non-cached tokens before the wall.
* Cache reads dominate the total (2.04 M of 2.88 M), so total-token counts overstate quota consumption. **Non-cached input + output** is the better proxy.
* The quota is per source IP and shared with every other OpenCode user on that exit, so it is variable and not controllable from the client.

**Honest reading.** This soak does **not** prove that the default unprivileged Psiphon configuration can sustain two workers for two hours. It proves the opposite: request-level rotation works, but the two-region pool exhausts and the bridge's fail-fast cooldown turns bursts of `429`s into failed sessions. The **20.2%** success rate is the real end-to-end result for this configuration. It is not a regression in the `sing-box` fix; it is the behaviour of a shared, finite free-exit pool under aggressive rotation.

**Limitations.**

* The harness was a **no-backoff stress client**. It treated Pi's `rc=0` as success, so 178 zero-token sessions were followed immediately by the next task instead of a cooldown/retry. The 20.2% figure is therefore a **lower bound** for a well-behaved client, not the best achievable rate.
* The test used one model (`deepseek-v4.1-flash-free`), two workers, and the unprivileged Psiphon backend only. WARP was unavailable (`warp-cli not found`), so the larger/cleaner WARP pool was not tested.
* The quota is shared per source IP and depends on other OpenCode traffic; a different time or region may produce different results.

**Recommendations.**

1. **Expand the region list.** Default `ouc-supervise-user.py` to OUC's 11-region list, or pass `OUC_PSIPHON_REGIONS` through from the environment. This is the highest-impact change.
2. **Replace the fail-fast cooldown with a wait/queue.** If a rotation is in flight, await it; if the cooldown is active, sleep the remainder and retry on the fresh egress. Cap the wait and return a clear `429` only after the cap.
3. **Rotate proactively** at ~50 k non-cached tokens per egress, before the wall.
4. **Treat zero-token/error-only sessions as failures** in clients and harnesses; do not trust `pi`'s `rc=0`.
5. **Use privileged WARP for unattended runs** if a larger/cleaner pool is available, or accept a low success rate and add a retry queue.

**Evidence.** The raw bundle is in [`audit-evidence/soak-2h/`](./audit-evidence/soak-2h/): `soak-events.jsonl`, `summary.json`, `soak.log`, bridge rotation/error logs, OUC supervisor log, and `environment.txt`. Harness: [`audit-evidence/soak.sh`](./audit-evidence/soak.sh), [`soak-record.py`](./audit-evidence/soak-record.py), [`soak-summary.py`](./audit-evidence/soak-summary.py), [`soak-collect.sh`](./audit-evidence/soak-collect.sh).

---

## 8. Viability verdict

**Viable for interactive and short single-worker use.** The stack completed a 13-minute website build with no `429`, no rotation, no lost session, and 345 k total tokens. The `sing-box` hang is fixed and was verified against a real frozen tunnel: detection in 39 s, Psiphon fallback in 10.8 s, no retry loop. In the soak, request-level rotation worked (75/99, median 19.4 s), and a fresh exit carried ~132 k non-cached tokens across eight successes.

**Not reliable for unattended multi-worker runs in unprivileged Psiphon mode.** The 2-hour soak produced **45 true successes / 223 attempts (20.2%)**, with 178 zero-token failures, 71 rotations, and a 40-minute zero-success blackout. The two causes are independent of the `sing-box` fix: the 30 s fail-fast cooldown in the bridge, and the two-region Psiphon pool that runs out of fresh exits. The free tier is also an upstream policy that can change without notice.

**Operational recommendations:**

1. Expand `OUC_PSIPHON_REGIONS` beyond `US,CA` (OUC's default is 11 regions), and re-run the soak.
2. Change the bridge's 30 s cooldown to wait/queue for the in-flight rotation instead of failing fast.
3. Treat zero-token/error-only sessions as failures; do not trust `pi`'s `rc=0`.
4. Keep the WARP/Psiphon fallback enabled; the fix makes failure visible, not impossible.
5. Monitor the bridge log for `rotation failed`, `no working Psiphon exit`, `supervisor gave up`, `response_too_large`, and repeated `429`s.
6. Treat tool execution as privileged. Do not expose the bridge to untrusted users without an OS-level sandbox.
7. Re-run the soak periodically; a 2-hour pass is a snapshot, not a guarantee.

---

## 9. Reproduction

```bash
# OUC 2.7.3
git clone https://github.com/aminmozaffari23-cmyk/opencode-unlimited.git
cd opencode-unlimited
git checkout 412f06e
(cd helpers/riseup-proxy && go test ./... && go vet ./...)
python3 tests/t107_riseup_backend.py
python3 tests/t108_riseup_proxy_helper.py
bash tests/run_tests.sh --offline

# opencode-free-pi (hardening on main)
git clone https://github.com/amozaffari334-max/opencode-free-pi.git
cd opencode-free-pi
git checkout ee1c4ab
npm test
npm run test:chaos

# 2-hour soak (on a fresh Codespace with OUC + bridge already running)
cd /workspaces/opencode-free-pi
SOAK_ROOT="$HOME/soak" SOAK_SECONDS=7200 SOAK_WORKERS=2 \
  bash audit-evidence/soak.sh
python3 audit-evidence/soak-summary.py "$HOME/soak/soak-events.jsonl"
bash audit-evidence/soak-collect.sh
```

The live failure injection used `SIGSTOP` on the `sing-box` child, followed by the helper's normal health gate. The exact patch is [`sing-box-fix-2.7.3.patch`](./sing-box-fix-2.7.3.patch). The soak harness in this report was run with a no-backoff client (it trusted `pi`'s `rc=0` on zero-token failures); a corrected client should treat those sessions as failures and wait out the rotation cooldown before retrying.

---

## 10. Disclosure and cleanup

* The upstream push used a personal access token supplied for this audit. It was passed only through the environment and was never written to a file, commit, or log. **Revoke or rotate that token now.**
* All disposable Codespaces used for this audit were deleted.
* No tokens, PATs, or private keys are present in this report, the patch, or the committed changes.

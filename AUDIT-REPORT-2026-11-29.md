# Audit report — `opencode-unlimited` 2.7.3 + `opencode-free-pi`

**Date:** 2026-11-29
**Auditor:** automated agent session
**Scope:** the `sing-box` infinite-retry bug, a 10–15 minute real-world website build through `pi`, and the `opencode-free-pi` bridge (session lifecycle, memory, mid-stream disconnects, JSON-envelope prompt-injection resistance).
**Verdict:** **Viable for interactive use, with explicit limits.** The `sing-box` hang is fixed and was verified against a live tunnel failure. The bridge survived every tested disconnect and injection path. The burn test did **not** hit a `429`, so it does not prove long-run free-tier behaviour.

---

## 1. Executive summary

| Area | Result |
|---|---|
| `sing-box` infinite retry | **Fixed in 2.7.3** (commit `412f06e`). Live failure detected in **39 s**; fallback to Psiphon in **10.76 s**; no retry loop. |
| 13-minute website build | Completed: **8 files**, 11 turns, 18 tool results, **345,140** total tokens. |
| `429` / IP rotations in the burn | **0 / 0**. The free-tier wall was never reached. Egress stayed `138.197.72.245`. |
| Session survival | Same session (`01a22257-…`) survived both Pi runs and a harness timeout. |
| OUC tests | `t107` 32 pass (8 root-only skipped), `t108` 22 pass, `go test`/`go vet`/`gofmt`/`py_compile` pass, `t72` 3/3, offline suite **91 passed / 0 failed / 11 skipped**. |
| `opencode-free-pi` tests | **92/92** `npm test`, **15/15** chaos, in two independent environments. |
| Bridge disconnect cleanup | `interrupts=1 deletes=1 ledger=0`; SIGKILL recovery swept the ledger. |
| Bridge memory | Slow-stream peak **177.8 MiB** (baseline 64.7 MiB, 26,626 frames); heavy prompt 63.7 → 81.8 MiB. Bounded, no leak observed. |
| Prompt injection | Tool calls are now executable only from authoritative envelopes, declared tool names, and fully valid call lists. Prose/embedded examples can only yield text. |

**Bottom line:** the stack is usable for interactive sessions. It is **not** proven for unattended multi-hour runs, and the bridge is **not** a sandbox for tool execution.

---

## 2. Environment and method

* No network or tunnel tests were run in the authoring environment; its internet is shared with the agent connection.
* Each phase used a **brand-new disposable GitHub Codespace**, deleted immediately afterwards.
* Phase 1: `ouc-burn-1-xrpwvpq7jgr6hp49r`.
* Phase 2: `humble-guacamole-p7wrpwq4xv9vc74r4`.
* Phase 3: `ouc-audit-phase3-4qv7wv95x9qrc7jvv`.
* Both projects were installed in unprivileged/proxy mode for the burn test.
* `pi` used `opencode-free-pi` as its provider.
* No 4-hour soak was run; the requested 10–15 minute real-world scenario was used.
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

## 7. Viability verdict

**Viable for interactive use.** The stack completed a 13-minute website build with no `429`, no rotation, no lost session, and 345 k total tokens. The `sing-box` hang is fixed and was verified against a real frozen tunnel: detection in 39 s, Psiphon fallback in 10.8 s, no retry loop.

**Not yet proven for unattended long runs.** The burn test never hit the free-tier wall, so the real-world rotation path under sustained load is still unproven. The chaos suite exercises a synthetic `429` and one rotation; that is not the same as hours of real traffic. The free tier is also an upstream policy that can change without notice.

**Operational recommendations:**

1. Keep the WARP/Psiphon fallback enabled; the fix makes failure visible, not impossible.
2. Monitor the bridge log for `supervisor gave up`, `response_too_large`, and repeated `429`s.
3. Treat tool execution as privileged. Do not expose the bridge to untrusted users without an OS-level sandbox.
4. Re-run the burn test periodically; a 13-minute pass is a snapshot, not a guarantee.

---

## 8. Reproduction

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
```

The live failure injection used `SIGSTOP` on the `sing-box` child, followed by the helper's normal health gate. The exact patch is [`sing-box-fix-2.7.3.patch`](./sing-box-fix-2.7.3.patch).

---

## 9. Disclosure and cleanup

* The upstream push used a personal access token supplied for this audit. It was passed only through the environment and was never written to a file, commit, or log. **Revoke or rotate that token now.**
* All disposable Codespaces used for this audit were deleted.
* No tokens, PATs, or private keys are present in this report, the patch, or the committed changes.

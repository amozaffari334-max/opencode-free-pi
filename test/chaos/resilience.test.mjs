import test from "node:test";
import assert from "node:assert/strict";
import {
  createHarness,
  contentOf,
  createSseReader,
  delay,
  openSse,
  waitFor,
} from "./helpers.mjs";

test(
  "slow SSE consumers apply upstream backpressure instead of unbounded buffering",
  { timeout: 45_000 },
  async (t) => {
    const text = "A".repeat(4 * 1024 * 1024);
    const deltaSize = 4096;
    const chunks = [];
    for (let offset = 0; offset < text.length; offset += deltaSize) {
      chunks.push(text.slice(offset, offset + deltaSize));
    }
    const prefix = '{"type":"final","text":"';
    const suffix = '"}';

    const harness = await createHarness(t, {
      promptHandler: async ({ mock, sessionId }) => {
        await mock.broadcastDeltas(sessionId, [prefix]);
        await mock.broadcastDeltas(sessionId, chunks);
        await mock.broadcastDeltas(sessionId, [suffix]);
        await mock.complete(sessionId, prefix + text + suffix);
      },
    });
    const { bridge, mock } = harness;
    const baseline = bridge.rss();
    let peak = baseline;

    const { response } = await openSse(bridge.port, bridge.key, {
      model: "mock-free",
      messages: [{ role: "user", content: "stream a large answer slowly" }],
      stream: true,
    });

    // Stop reading before the first byte reaches user space. The bridge must
    // stop consuming the upstream event feed once the socket buffer fills.
    response.pause();
    await waitFor(() => mock.blockedWrites > 0, {
      timeout: 10_000,
      label: "the mock upstream to observe socket backpressure",
    });
    const framesWhilePaused = mock.eventFramesSent;
    const totalFrames =
      chunks.length + 1 + 3; // prefix + text chunks + suffix + three terminal events
    assert.ok(
      framesWhilePaused < totalFrames,
      `bridge should stop reading upstream while the client is paused (sent ${framesWhilePaused}/${totalFrames})`,
    );
    assert.equal(
      mock.completedPrompts,
      0,
      "the mock must still be blocked before the client resumes",
    );

    peak = Math.max(peak, bridge.rss());
    await delay(350);
    peak = Math.max(peak, bridge.rss());
    assert.ok(
      bridge.child.exitCode === null,
      "the bridge must stay alive under a slow reader",
    );

    const reader = createSseReader(response);
    const frames = [];
    for (;;) {
      const item = await reader.next();
      if (item.done) break;
      frames.push(item.frame);
      if (frames.length % 64 === 0) peak = Math.max(peak, bridge.rss());
    }

    const received = contentOf(frames).join("");
    assert.equal(received.length, text.length);
    assert.equal(received, text);
    assert.ok(frames.length >= 100, "the answer must arrive in many frames");
    assert.ok(
      frames.some((frame) => frame.choices?.[0]?.finish_reason === "stop"),
    );
    assert.ok(
      !frames.some((frame) => frame.error),
      "the stream must finish without an error",
    );

    peak = Math.max(peak, bridge.rss());
    const growth = peak - baseline;
    assert.ok(
      growth < 160 * 1024 * 1024,
      `RSS growth must stay bounded (grew ${(growth / 1024 / 1024).toFixed(1)} MiB)`,
    );
    await waitFor(
      () => bridge.ledger().length === 0 && mock.sessionDeletes.length === 1,
      {
        timeout: 3000,
        label: "the slow stream to clean up its session",
      },
    );
    const health = await bridge.health();
    assert.equal(health.sessions, 0, "the session ledger must be drained");
    assert.equal(mock.sessionDeletes.length, 1, "the session must be deleted");
    t.diagnostic(
      `slow-stream: baseline=${(baseline / 1024 / 1024).toFixed(1)}MiB peak=${(peak / 1024 / 1024).toFixed(1)}MiB frames=${frames.length} paused_upstream_frames=${framesWhilePaused}/${totalFrames}`,
    );
  },
);

test(
  "a near-100K-token prompt compacts at the 95% threshold with bounded memory",
  { timeout: 60_000 },
  async (t) => {
    const activeContext = 100_000;
    const catalog = [
      {
        providerID: "opencode",
        modelID: "active-free",
        name: "Active Free",
        cost: [],
        limit: { context: activeContext, output: 8192 },
        variants: [],
      },
      {
        providerID: "opencode",
        modelID: "summarizer-free",
        name: "Summarizer Free",
        cost: [],
        limit: { context: 1_000_000, output: 65_536 },
        variants: [],
      },
    ];

    const harness = await createHarness(t, {
      catalog,
      promptHandler: async ({ mock, sessionId, payload }) => {
        if (String(payload.text).includes("You are the compaction model")) {
          const summary = "SUMMARY: keep the constraints and recent request.";
          await mock.broadcastDeltas(sessionId, [summary]);
          await mock.complete(sessionId, summary);
          return;
        }
        const answer = JSON.stringify({ type: "final", text: "COMPACTED_MOCK_OK" });
        await mock.broadcastDeltas(sessionId, [answer]);
        await mock.complete(sessionId, answer);
      },
    });
    const { bridge, mock } = harness;
    const baseline = bridge.rss();
    let peak = baseline;
    const sampler = setInterval(() => {
      peak = Math.max(peak, bridge.rss());
    }, 25);
    sampler.unref();

    const oldUser = "OLD_USER_MARKER " + "u".repeat(170_000);
    const oldAssistant = "OLD_ASSISTANT_MARKER " + "a".repeat(170_000);
    const recent = "RECENT_MARKER " + "r".repeat(10_000);

    const response = await fetch(
      `http://127.0.0.1:${bridge.port}/v1/chat/completions`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${bridge.key}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: "active-free",
          messages: [
            { role: "system", content: "KEEP_SYSTEM_PROMPT" },
            { role: "user", content: oldUser },
            { role: "assistant", content: oldAssistant },
            { role: "user", content: recent },
          ],
        }),
        signal: AbortSignal.timeout(45_000),
      },
    );
    const body = await response.json();
    clearInterval(sampler);
    peak = Math.max(peak, bridge.rss());

    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.choices[0].message.content, "COMPACTED_MOCK_OK");
    assert.equal(mock.promptAttempts.length, 2);
    const summaryPrompt = mock.promptAttempts[0].prompt;
    const mainPrompt = mock.promptAttempts[1].prompt;
    assert.match(summaryPrompt, /OLD_USER_MARKER/);
    assert.match(summaryPrompt, /OLD_ASSISTANT_MARKER/);
    assert.match(mainPrompt, /SUMMARY: keep the constraints/);
    assert.match(mainPrompt, /RECENT_MARKER/);
    assert.match(mainPrompt, /KEEP_SYSTEM_PROMPT/);
    assert.doesNotMatch(mainPrompt, /OLD_USER_MARKER/);
    assert.doesNotMatch(mainPrompt, /OLD_ASSISTANT_MARKER/);
    assert.ok(
      mainPrompt.length < 40_000,
      `compacted prompt stayed small (${mainPrompt.length} chars)`,
    );
    assert.match(bridge.log(), /attempting bridge-side compaction/);
    assert.match(bridge.log(), /auto-compacting 3 older message/);
    assert.match(bridge.log(), /prompt is now ~/);

    const growth = peak - baseline;
    assert.ok(
      growth < 160 * 1024 * 1024,
      `RSS growth must stay bounded (grew ${(growth / 1024 / 1024).toFixed(1)} MiB)`,
    );
    await waitFor(
      () => bridge.ledger().length === 0 && mock.sessionDeletes.length === 2,
      {
        timeout: 3000,
        label: "both compaction sessions to be deleted",
      },
    );
    const health = await bridge.health();
    assert.equal(health.sessions, 0, "the session ledger must be empty");
    assert.equal(mock.sessionDeletes.length, 2, "both sessions must be deleted");
    t.diagnostic(
      `heavy-prompt: chars=${oldUser.length + oldAssistant.length + recent.length} baseline=${(baseline / 1024 / 1024).toFixed(1)}MiB peak=${(peak / 1024 / 1024).toFixed(1)}MiB main_prompt=${mainPrompt.length}`,
    );
  },
);

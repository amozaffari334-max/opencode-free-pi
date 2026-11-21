import test from "node:test";
import assert from "node:assert/strict";

import {
  allNullThinkingLevelMap,
  buildPrompt,
  formatServerError,
  isFreeModel,
  isRateLimitError,
  isReasoningRejection,
  mapThinkingToReasoningEffort,
  mapToolName,
  modelThinkingFamily,
  modelVariants,
  normalizeThinkingLevel,
  parseModelOutput,
  thinkingLevelMapForModel,
  toPiModel,
  variantForEffort,
} from "../opencode-free/lib.mjs";

const ALL_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

function variants(...efforts) {
  return efforts.map((effort) => ({
    id: effort,
    settings: { reasoningEffort: effort },
  }));
}

test("normalizeThinkingLevel trims, lowercases, and rejects empty values", () => {
  assert.equal(normalizeThinkingLevel(" HIGH "), "high");
  assert.equal(normalizeThinkingLevel("Max"), "max");
  assert.equal(normalizeThinkingLevel(""), null);
  assert.equal(normalizeThinkingLevel("   "), null);
  assert.equal(normalizeThinkingLevel(null), null);
  assert.equal(normalizeThinkingLevel(undefined), null);
});

test("modelThinkingFamily classifies DeepSeek, Muse, and generic models", () => {
  assert.equal(modelThinkingFamily("deepseek-v4.1-flash-free"), "deepseek");
  assert.equal(modelThinkingFamily("muse-spark-1.3-contributor-free"), "muse");
  assert.equal(modelThinkingFamily("tidepool-alpha-free"), "generic");
  assert.equal(modelThinkingFamily(undefined), "generic");
});

test("DeepSeek effort mapping covers every Pi level", () => {
  const expected = {
    off: null,
    minimal: "low",
    low: "low",
    medium: "high",
    high: "high",
    xhigh: "max",
    max: "max",
  };
  for (const level of ALL_LEVELS) {
    assert.equal(mapThinkingToReasoningEffort(level, "deepseek-v4.1-flash-free"), expected[level]);
  }
});

test("Muse effort mapping passes levels through and drops max", () => {
  assert.equal(mapThinkingToReasoningEffort("off", "muse-spark-free"), null);
  assert.equal(mapThinkingToReasoningEffort("minimal", "muse-spark-free"), "minimal");
  assert.equal(mapThinkingToReasoningEffort("high", "muse-spark-free"), "high");
  assert.equal(mapThinkingToReasoningEffort("xhigh", "muse-spark-free"), "xhigh");
  assert.equal(mapThinkingToReasoningEffort("max", "muse-spark-free"), null);
});

test("generic effort mapping passes known and unknown levels through", () => {
  assert.equal(mapThinkingToReasoningEffort("medium", "tidepool-alpha-free"), "medium");
  assert.equal(mapThinkingToReasoningEffort("bogus", "tidepool-alpha-free"), "bogus");
  assert.equal(mapThinkingToReasoningEffort(null, "tidepool-alpha-free"), null);
});

test("isFreeModel accepts free IDs and zero-cost OpenCode models only", () => {
  assert.equal(
    isFreeModel({ providerID: "opencode", modelID: "deepseek-v4.1-flash-free", cost: [] }),
    true,
  );
  assert.equal(
    isFreeModel({
      providerID: "opencode",
      modelID: "big-pickle",
      cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
    }),
    true,
  );
  assert.equal(
    isFreeModel({
      providerID: "opencode",
      modelID: "paid-model",
      cost: [{ input: 1, output: 0, cache: { read: 0, write: 0 } }],
    }),
    false,
  );
  assert.equal(isFreeModel({ providerID: "other", modelID: "free-model" }), false);
  assert.equal(isFreeModel({ providerID: "opencode", modelID: "no-cost-data" }), false);
  assert.equal(isFreeModel(null), false);
});

test("modelVariants keeps only entries with an ID or reasoning effort", () => {
  assert.deepEqual(
    modelVariants({ variants: [{ id: "low" }, { settings: { reasoningEffort: "high" } }, null] }),
    [{ id: "low" }, { settings: { reasoningEffort: "high" } }],
  );
  assert.deepEqual(modelVariants({}), []);
});

test("variantForEffort prefers exact matches, then the nearest higher variant", () => {
  const model = { variants: variants("low", "high") };
  assert.equal(variantForEffort(model, "low"), "low");
  assert.equal(variantForEffort(model, "high"), "high");
  assert.equal(variantForEffort(model, "medium"), "high");
  assert.equal(variantForEffort(model, "minimal"), "low");
  assert.equal(variantForEffort(model, "bogus"), "bogus");
  assert.equal(variantForEffort({ variants: [] }, "low"), undefined);
});

test("variantForEffort matches a variant by its reasoning effort", () => {
  const model = {
    variants: [
      { id: "thinking-off", settings: { reasoningEffort: "none" } },
      { id: "thinking-hard", settings: { reasoningEffort: "high" } },
    ],
  };
  assert.equal(variantForEffort(model, "high"), "thinking-hard");
  assert.equal(variantForEffort(model, "off"), "thinking-off");
});

test("allNullThinkingLevelMap declares every level unsupported", () => {
  const map = allNullThinkingLevelMap();
  for (const level of ALL_LEVELS) assert.equal(map[level], null);
});

test("thinkingLevelMapForModel maps DeepSeek levels onto live variants", () => {
  const model = {
    modelID: "deepseek-v4.1-flash-free",
    variants: variants("none", "low", "high", "max"),
  };
  assert.deepEqual(thinkingLevelMapForModel(model), {
    off: "none",
    minimal: "low",
    low: "low",
    medium: "high",
    high: "high",
    xhigh: "max",
    max: "max",
  });
});

test("thinkingLevelMapForModel clamps extended levels when variants are absent", () => {
  const model = { modelID: "generic-free", variants: variants("low", "high") };
  assert.deepEqual(thinkingLevelMapForModel(model), {
    off: undefined,
    minimal: "low",
    low: "low",
    medium: "high",
    high: "high",
    xhigh: null,
    max: null,
  });
});

test("thinkingLevelMapForModel returns an all-null map without variants", () => {
  assert.deepEqual(thinkingLevelMapForModel({ modelID: "plain-free" }), allNullThinkingLevelMap());
});

test("toPiModel produces a text-only Pi model with live limits and thinking metadata", () => {
  const model = {
    providerID: "opencode",
    modelID: "test-free",
    name: "Test Free",
    limit: { context: 1000, output: 100 },
    variants: variants("low", "high"),
  };
  assert.deepEqual(toPiModel(model), {
    type: "chat",
    id: "test-free",
    name: "Test Free",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1000,
    maxTokens: 100,
    thinkingLevelMap: {
      off: undefined,
      minimal: "low",
      low: "low",
      medium: "high",
      high: "high",
      xhigh: null,
      max: null,
    },
  });
});

test("toPiModel falls back to safe defaults and marks non-reasoning models", () => {
  const model = toPiModel({ providerID: "opencode", modelID: "plain-free" });
  assert.equal(model.name, "plain-free");
  assert.equal(model.reasoning, false);
  assert.equal(model.contextWindow, 128000);
  assert.equal(model.maxTokens, 8192);
  assert.deepEqual(model.thinkingLevelMap, allNullThinkingLevelMap());
});

test("buildPrompt includes the system prompt, tools, conversation, and protocol", () => {
  const prompt = buildPrompt(
    [
      { role: "system", content: "You are a coding assistant." },
      { role: "user", content: "Read package.json." },
      {
        role: "assistant",
        content: "",
        tool_calls: [
          {
            id: "call_1",
            type: "function",
            function: { name: "read", arguments: '{"path":"package.json"}' },
          },
        ],
      },
      { role: "tool", tool_call_id: "call_1", name: "read", content: '{"name":"demo"}' },
    ],
    [
      {
        type: "function",
        function: {
          name: "read",
          description: "Read a file",
          parameters: { type: "object", properties: { path: { type: "string" } } },
        },
      },
    ],
  );

  assert.match(prompt, /Native tools are DISABLED/);
  assert.match(prompt, /You are a coding assistant\./);
  assert.match(prompt, /"name": "read"/);
  assert.match(prompt, /Read package\.json\./);
  assert.match(prompt, /"arguments": \{\s*"path": "package\.json"\s*\}/);
  assert.match(prompt, /"name": "read",\s*"content": "\{\\"name\\":\\"demo\\"\}"/);
  assert.match(prompt, /<pi_response_protocol>/);
});

test("buildPrompt handles bare tool definitions and content arrays", () => {
  const prompt = buildPrompt(
    [
      {
        role: "user",
        content: [
          { type: "text", text: "Inspect this" },
          { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
        ],
      },
    ],
    [{ name: "ls", description: "List files", parameters: { type: "object" } }],
  );

  assert.match(prompt, /Inspect this/);
  assert.match(prompt, /\[image omitted by bridge\]/);
  assert.match(prompt, /"name": "ls"/);
});

test("parseModelOutput accepts final answers, fences, and bare text", () => {
  assert.deepEqual(parseModelOutput('{"type":"final","text":"hello"}'), {
    type: "final",
    text: "hello",
  });
  assert.deepEqual(parseModelOutput('```json\n{"type":"final","text":"fenced"}\n```'), {
    type: "final",
    text: "fenced",
  });
  assert.deepEqual(parseModelOutput('Here is the answer: {"type":"final","text":"embedded"}'), {
    type: "final",
    text: "embedded",
  });
  assert.deepEqual(parseModelOutput("plain text"), { type: "final", text: "plain text" });
  assert.deepEqual(parseModelOutput(""), { type: "empty", text: "" });
  assert.deepEqual(parseModelOutput("   "), { type: "empty", text: "" });
});

test("parseModelOutput accepts single, multiple, and bare tool calls", () => {
  const available = new Set(["read", "bash", "ls", "find"]);

  assert.deepEqual(
    parseModelOutput(
      '{"type":"tool_call","name":"read","arguments":{"path":"package.json"}}',
      available,
    ),
    { type: "tool_call", name: "read", arguments: { path: "package.json" } },
  );

  assert.deepEqual(
    parseModelOutput(
      '{"type":"tool_calls","calls":[{"name":"ls","arguments":{"path":"."}},{"name":"find","arguments":{"pattern":"**/*.txt"}}]}',
      available,
    ),
    {
      type: "tool_calls",
      calls: [
        { name: "ls", arguments: { path: "." } },
        { name: "find", arguments: { pattern: "**/*.txt" } },
      ],
    },
  );

  assert.deepEqual(
    parseModelOutput('{"name":"bash","arguments":{"command":"pwd"}}', available),
    { type: "tool_call", name: "bash", arguments: { command: "pwd" } },
  );

  assert.deepEqual(
    parseModelOutput(
      '[{"name":"ls","arguments":{"path":"."}},{"name":"bash","arguments":{"command":"pwd"}}]',
      available,
    ),
    {
      type: "tool_calls",
      calls: [
        { name: "ls", arguments: { path: "." } },
        { name: "bash", arguments: { command: "pwd" } },
      ],
    },
  );
});

test("parseModelOutput maps common invented tool names onto Pi tools", () => {
  const available = new Set(["read", "bash", "write", "edit", "ls", "grep", "find"]);
  assert.deepEqual(
    parseModelOutput('{"type":"tool_call","name":"shell","arguments":{"command":"pwd"}}', available),
    { type: "tool_call", name: "bash", arguments: { command: "pwd" } },
  );
  assert.deepEqual(
    parseModelOutput(
      '{"type":"tool_call","name":"read_file","arguments":{"path":"a.txt"}}',
      available,
    ),
    { type: "tool_call", name: "read", arguments: { path: "a.txt" } },
  );
});

test("parseModelOutput unwraps pi_tool_call and ignores unavailable bare tools", () => {
  const available = new Set(["read"]);
  assert.deepEqual(
    parseModelOutput(
      '{"pi_tool_call":{"type":"tool_call","name":"read","arguments":{"path":"a"}}}',
      available,
    ),
    { type: "tool_call", name: "read", arguments: { path: "a" } },
  );
  assert.deepEqual(parseModelOutput('{"name":"unknown","arguments":{}}', available), {
    type: "final",
    text: '{"name":"unknown","arguments":{}}',
  });
});

test("mapToolName preserves exact and case-insensitive matches", () => {
  const available = new Set(["bash", "read"]);
  assert.equal(mapToolName("bash", available), "bash");
  assert.equal(mapToolName("BASH", available), "bash");
  assert.equal(mapToolName("shell", available), "bash");
  assert.equal(mapToolName("read_file", available), "read");
  assert.equal(mapToolName("unknown", available), "unknown");
  assert.equal(mapToolName(undefined, available), undefined);
});

test("formatServerError renders strings, objects, and tagged errors", () => {
  assert.equal(formatServerError(null), "empty response");
  assert.equal(formatServerError("boom"), "boom");
  assert.equal(
    formatServerError({ _tag: "ServiceUnavailableError", message: "Variant unavailable" }),
    "ServiceUnavailableError: Variant unavailable",
  );
});

test("isRateLimitError recognizes the OpenCode free-tier gate", () => {
  assert.equal(isRateLimitError({ message: "Free usage limit reached" }), true);
  assert.equal(isRateLimitError({ message: "rate limit exceeded" }), true);
  assert.equal(isRateLimitError({ message: "internal error" }), false);
});

test("isReasoningRejection recognizes rejected variants and efforts", () => {
  assert.equal(
    isReasoningRejection({
      status: 503,
      data: { message: "Variant unavailable for opencode/deepseek-v4.1-flash-free: bogus" },
    }),
    true,
  );
  assert.equal(
    isReasoningRejection({ status: 400, data: { message: "unsupported reasoning_effort" } }),
    true,
  );
  assert.equal(isReasoningRejection({ status: 500, data: { message: "internal error" } }), false);
  assert.equal(
    isReasoningRejection({ status: 404, data: { message: "Variant unavailable" } }),
    false,
  );
});

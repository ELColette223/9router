// End-to-end: a Claude safety refusal (stop_reason "refusal", 0 output tokens)
// inside a combo rotates to the next member; solo requests are left unchanged.
//
// Drives the REAL handleChat (src/sse/handlers/chat.js) → handleComboChat →
// handleSingleModelChat → handleChatCore → translator + streaming pipeline.
// Only the upstream HTTP call (executor.execute) and the DB/credential layer are mocked.
import { describe, it, expect, vi, beforeEach } from "vitest";

const fx = vi.hoisted(() => ({
  combos: [
    { id: "c1", name: "RefuseThenGood", models: ["anthropic/m-refuse", "anthropic/m-good"] },
    { id: "c2", name: "RefuseSilentThenGood", models: ["anthropic/m-refuse-silent", "anthropic/m-good"] },
    { id: "c3", name: "GoodThenRefuse", models: ["anthropic/m-good", "anthropic/m-refuse"] },
    { id: "c4", name: "AllRefuse", models: ["anthropic/m-refuse-silent", "anthropic/m-refuse"] },
    { id: "c5", name: "Inner", models: ["anthropic/m-refuse"] },
    { id: "c6", name: "Outer", models: ["Inner", "anthropic/m-good"] },
  ],
}));
const { executeMock } = vi.hoisted(() => ({ executeMock: vi.fn() }));

vi.mock("@/lib/localDb", () => ({
  getSettings: async () => ({ requireApiKey: false, comboStrategy: "fallback" }),
  getModelAliases: async () => ({}),
  getComboByName: async (name) => fx.combos.find((c) => c.name === name) || null,
  getProviderNodes: async () => [],
  getCombos: async () => fx.combos,
  getProviderConnections: async () => [],
  getProviderConnectionById: async () => null,
  getCustomModels: async () => [],
}));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: async () => ({}) }));
vi.mock("@/lib/db/repos/combosRepo.js", () => ({ getCombos: async () => fx.combos }));
vi.mock("@/lib/db/repos/apiKeysRepo.js", () => ({ getApiKeyByKey: async () => null }));
vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(),
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {}),
}));
vi.mock("@/sse/services/auth.js", () => ({
  getProviderCredentials: vi.fn(async () => ({ connectionId: "conn", connectionName: "mock", apiKey: "sk-test", providerSpecificData: {} })),
  markAccountUnavailable: vi.fn(async () => ({ shouldFallback: false })),
  clearAccountError: vi.fn(),
  extractApiKey: () => null,
  isValidApiKey: async () => true,
}));
vi.mock("@/sse/services/tokenRefresh.js", () => ({
  checkAndRefreshToken: async (_p, c) => c,
  updateProviderCredentials: vi.fn(),
}));
vi.mock("../../open-sse/utils/requestLogger.js", () => ({
  createRequestLogger: async () => ({
    logClientRawRequest: vi.fn(), logRawRequest: vi.fn(), logTargetRequest: vi.fn(),
    logProviderResponse: vi.fn(), logConvertedResponse: vi.fn(), logError: vi.fn(),
  }),
}));
// Only the upstream call is fake: everything between handleChat and the wire is real.
vi.mock("../../open-sse/executors/index.js", () => ({
  getExecutor: () => ({ noAuth: true, execute: executeMock }),
}));

const { handleChat } = await import("../../src/sse/handlers/chat.js");

const enc = new TextEncoder();
const EXPLANATION = "I can't help with that request.";
const frame = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
const START = (id) => frame("message_start", { message: { id, type: "message", model: "claude-x", role: "assistant", content: [], usage: { input_tokens: 127, output_tokens: 0 } } });

// The exact shape Anthropic returns for a safety refusal: no content block, 0 output tokens.
const refusalFrames = (explanation) => [
  START("msg_refusal"),
  frame("message_delta", { delta: { stop_reason: "refusal", stop_sequence: null, ...(explanation ? { stop_details: { type: "refusal", explanation } } : {}) }, usage: { input_tokens: 127, output_tokens: 0 } }),
  frame("message_stop", {}),
];
const textFrames = (text) => [
  START("msg_ok"),
  frame("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
  frame("content_block_delta", { index: 0, delta: { type: "text_delta", text } }),
  frame("content_block_stop", { index: 0 }),
  frame("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 3 } }),
  frame("message_stop", {}),
];
const UPSTREAM = {
  "m-refuse": () => refusalFrames(EXPLANATION),
  "m-refuse-silent": () => refusalFrames(""),
  "m-good": () => textFrames("ANSWER-FROM-GOOD-MODEL"),
};

beforeEach(() => {
  executeMock.mockReset();
  executeMock.mockImplementation(async ({ model }) => {
    const frames = UPSTREAM[model]();
    return {
      response: new Response(new ReadableStream({
        start(c) { for (const f of frames) c.enqueue(enc.encode(f)); c.close(); },
      }), { status: 200, headers: { "Content-Type": "text/event-stream" } }),
      url: "https://api.anthropic.com/v1/messages",
      headers: {},
      transformedBody: null,
    };
  });
});

const CLIENTS = {
  "OpenAI chat (/v1/chat/completions)": {
    path: "/v1/chat/completions",
    body: (model) => ({ model, stream: true, messages: [{ role: "user", content: "hi" }] }),
  },
  "Anthropic Messages (/v1/messages)": {
    path: "/v1/messages",
    body: (model) => ({ model, stream: true, max_tokens: 64, messages: [{ role: "user", content: "hi" }] }),
  },
  "OpenAI Responses (/v1/responses)": {
    path: "/v1/responses",
    body: (model) => ({ model, stream: true, input: "hi" }),
  },
};

async function call(client, model) {
  const res = await handleChat(new Request(`http://localhost${client.path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(client.body(model)),
  }));
  const out = await res.text();
  const tried = executeMock.mock.calls.map(([a]) => a.model);
  return { status: res.status, out, tried };
}

for (const [name, client] of Object.entries(CLIENTS)) {
  describe(`${name}: Claude refusal through the real handleChat pipeline`, () => {
    it("combo: first member refuses WITH explanation → rotates to the next member, explanation not leaked", async () => {
      const { status, out, tried } = await call(client, "RefuseThenGood");
      expect(status).toBe(200);
      expect(tried).toEqual(["m-refuse", "m-good"]);
      expect(out).toContain("ANSWER-FROM-GOOD-MODEL");
      expect(out).not.toContain(EXPLANATION);
    });

    it("combo: first member refuses WITHOUT explanation (empty) → rotates to the next member", async () => {
      const { status, out, tried } = await call(client, "RefuseSilentThenGood");
      expect(status).toBe(200);
      expect(tried).toEqual(["m-refuse-silent", "m-good"]);
      expect(out).toContain("ANSWER-FROM-GOOD-MODEL");
    });

    it("combo: a good first member is committed — the refusing member is never called", async () => {
      const { out, tried } = await call(client, "GoodThenRefuse");
      expect(tried).toEqual(["m-good"]);
      expect(out).toContain("ANSWER-FROM-GOOD-MODEL");
    });

    it("combo: every member refuses → all tried, the last refusal is returned as-is (explanation kept)", async () => {
      const { status, out, tried } = await call(client, "AllRefuse");
      expect(status).toBe(200);
      expect(tried).toEqual(["m-refuse-silent", "m-refuse"]);
      expect(out).not.toContain("ANSWER-FROM-GOOD-MODEL");
      expect(out).toContain(EXPLANATION);
    });

    it("nested combo: inner combo's only member refuses → the outer combo advances", async () => {
      const { out, tried } = await call(client, "Outer");
      expect(tried).toEqual(["m-refuse", "m-good"]);
      expect(out).toContain("ANSWER-FROM-GOOD-MODEL");
      expect(out).not.toContain(EXPLANATION);
    });

    it("solo: a refusing model is NOT rotated and the response is unchanged (explanation kept)", async () => {
      const { status, out, tried } = await call(client, "anthropic/m-refuse");
      expect(status).toBe(200);
      expect(tried).toEqual(["m-refuse"]);
      expect(out).toContain(EXPLANATION);
      expect(out).not.toContain("ANSWER-FROM-GOOD-MODEL");
    });
  });
}

describe("solo refusal keeps its finish signal per client", () => {
  it("OpenAI chat client gets finish_reason content_filter", async () => {
    const { out } = await call(CLIENTS["OpenAI chat (/v1/chat/completions)"], "anthropic/m-refuse");
    expect(out).toContain('"finish_reason":"content_filter"');
  });
  it("Anthropic client gets stop_reason refusal", async () => {
    const { out } = await call(CLIENTS["Anthropic Messages (/v1/messages)"], "anthropic/m-refuse");
    expect(out).toContain('"stop_reason":"refusal"');
  });
});

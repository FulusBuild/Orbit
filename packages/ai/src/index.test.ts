import assert from "node:assert/strict";
import test from "node:test";
import {
  createOpenAICompatibleExtractor,
  ExtractionError,
} from "./index.js";

const passageId = "00000000-0000-4000-8000-000000000001";
const candidate = {
  content: "The user prefers simple tools that are easy to maintain.",
  category: "Preferences",
  origin: "stated",
  confidence: 0.91,
  source_passage_ids: [passageId],
};

function mockResponse(payload: unknown, status = 200): typeof fetch {
  return (async () => new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  })) as typeof fetch;
}

test("extracts schema-valid candidates and returns token usage", async () => {
  const extractor = createOpenAICompatibleExtractor({
    baseUrl: "https://api.example.test/v1",
    apiKey: "secret-test-key",
    model: "test-model",
    production: true,
  }, mockResponse({
    choices: [{ message: { content: JSON.stringify({ candidates: [candidate] }) }, finish_reason: "stop" }],
    usage: { prompt_tokens: 120, completion_tokens: 35 },
  }));

  const result = await extractor.extract([{ id: passageId, text: "I prefer simple tools that are easy to maintain." }]);
  assert.deepEqual(result.candidates, [candidate]);
  assert.deepEqual(result.usage, { inputTokens: 120, outputTokens: 35 });
  assert.equal(result.provider, "openai_compatible");
});


test("rejects provider responses without token accounting", async () => {
  const extractor = createOpenAICompatibleExtractor({
    baseUrl: "https://api.example.test/v1",
    apiKey: "secret-test-key",
    model: "test-model",
    production: true,
  }, mockResponse({
    choices: [{ message: { content: JSON.stringify({ candidates: [candidate] }) }, finish_reason: "stop" }],
  }));

  await assert.rejects(
    extractor.extract([{ id: passageId, text: "I prefer simple tools." }]),
    (error: unknown) => error instanceof ExtractionError && error.code === "invalid_response",
  );
});

test("rejects provenance IDs that were not in the input", async () => {
  const extractor = createOpenAICompatibleExtractor({
    baseUrl: "https://api.example.test/v1",
    apiKey: "secret-test-key",
    model: "test-model",
    production: true,
  }, mockResponse({
    choices: [{ message: { content: JSON.stringify({ candidates: [{ ...candidate, source_passage_ids: ["00000000-0000-4000-8000-000000000002"] }] }) }, finish_reason: "stop" }],
  }));
  await assert.rejects(
    extractor.extract([{ id: passageId, text: "I prefer simple tools." }]),
    (error: unknown) => error instanceof ExtractionError && error.code === "invalid_response",
  );
});

test("rejects malformed model output without exposing provider payloads", async () => {
  const extractor = createOpenAICompatibleExtractor({
    baseUrl: "https://api.example.test/v1",
    apiKey: "secret-test-key",
    model: "test-model",
    production: true,
  }, mockResponse({ choices: [{ message: { content: "not json" }, finish_reason: "stop" }] }));
  await assert.rejects(
    extractor.extract([{ id: passageId, text: "Useful information." }]),
    (error: unknown) => error instanceof ExtractionError && error.code === "invalid_response",
  );
});

test("rejects private HTTP endpoints in production", () => {
  assert.throws(() => createOpenAICompatibleExtractor({
    baseUrl: "http://127.0.0.1:8080/v1",
    apiKey: "secret",
    model: "test-model",
    production: true,
  }), (error: unknown) => error instanceof ExtractionError && error.code === "invalid_config");
});

test("enforces per-passage and total input limits", async () => {
  const extractor = createOpenAICompatibleExtractor({
    baseUrl: "https://api.example.test/v1",
    apiKey: "secret",
    model: "test-model",
    maxInputCharacters: 10,
    production: true,
  }, mockResponse({}));
  await assert.rejects(
    extractor.extract([{ id: passageId, text: "This is too long." }]),
    (error: unknown) => error instanceof ExtractionError && error.code === "input_too_large",
  );
});

import assert from "node:assert/strict";
import test from "node:test";
import { createMemoryDedupeKey, normalizeMemoryContent } from "./index.js";

test("normalization collapses whitespace and Unicode compatibility forms", () => {
  assert.equal(normalizeMemoryContent("  ＯＲＢＩＴ\n  is   useful "), "orbit is useful");
});

test("dedupe key is stable for equivalent text", () => {
  assert.deepEqual(
    createMemoryDedupeKey("Keep  this\nimportant"),
    createMemoryDedupeKey(" keep this important "),
  );
});

test("dedupe key rejects empty content", () => {
  assert.throws(() => createMemoryDedupeKey(" \n "), /cannot be empty/);
});

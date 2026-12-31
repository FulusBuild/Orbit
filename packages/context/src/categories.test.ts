import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_MEMORY_CATEGORY, MEMORY_CATEGORIES } from "./categories.js";

test("default memory category is canonical and stable", () => {
  assert.equal(DEFAULT_MEMORY_CATEGORY, "Personal");
  assert.ok(MEMORY_CATEGORIES.includes(DEFAULT_MEMORY_CATEGORY));
});

import assert from "node:assert/strict";
import test from "node:test";
import * as context from "./index.js";

test("the canonical context entrypoint does not expose the experimental PAM adapter", () => {
  assert.equal("PAM_V1_SPEC_URI" in context, false);
  assert.equal("pamV1DocumentSchema" in context, false);
  assert.equal("buildPamV1FromPortableContext" in context, false);
  assert.equal("summarizePamConversion" in context, false);
  assert.equal(typeof context.buildPortableContextV1, "function");
  assert.equal(typeof context.serializePortableContextV1, "function");
});


import assert from "node:assert/strict";
import test from "node:test";
import { estimateTokenCostMicroUsd } from "./cost.js";

test("calculates input and output cost in integer micro-USD", () => {
  assert.equal(
    estimateTokenCostMicroUsd(1_000_000, 2_000_000, {
      inputMicroUsdPerMillionTokens: 1_500_000,
      outputMicroUsdPerMillionTokens: 4_000_000,
    }),
    9_500_000n,
  );
});

test("rounds partial micro-USD charges upward", () => {
  assert.equal(
    estimateTokenCostMicroUsd(1, 0, {
      inputMicroUsdPerMillionTokens: 1,
      outputMicroUsdPerMillionTokens: 1,
    }),
    1n,
  );
});

test("rejects negative or unsafe billing inputs", () => {
  assert.throws(() => estimateTokenCostMicroUsd(-1, 0, {
    inputMicroUsdPerMillionTokens: 10,
    outputMicroUsdPerMillionTokens: 20,
  }), RangeError);
  assert.throws(() => estimateTokenCostMicroUsd(1, 0, {
    inputMicroUsdPerMillionTokens: Number.MAX_SAFE_INTEGER + 1,
    outputMicroUsdPerMillionTokens: 20,
  }), RangeError);
});

test("supports a provider whose published usage price is genuinely zero", () => {
  assert.equal(
    estimateTokenCostMicroUsd(1_000_000, 500_000, {
      inputMicroUsdPerMillionTokens: 0,
      outputMicroUsdPerMillionTokens: 0,
    }),
    0n,
  );
});

export type TokenPricing = {
  inputMicroUsdPerMillionTokens: number;
  outputMicroUsdPerMillionTokens: number;
};

/**
 * Calculate a conservative integer micro-USD estimate from provider token
 * usage and operator-configured model rates. Always rounds up.
 */
export function estimateTokenCostMicroUsd(
  inputTokens: number,
  outputTokens: number,
  pricing: TokenPricing,
): bigint {
  for (const value of [inputTokens, outputTokens, pricing.inputMicroUsdPerMillionTokens, pricing.outputMicroUsdPerMillionTokens]) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new RangeError("Token counts and pricing rates must be non-negative safe integers");
    }
  }

  const inputRate = BigInt(pricing.inputMicroUsdPerMillionTokens);
  const outputRate = BigInt(pricing.outputMicroUsdPerMillionTokens);
  const numerator = BigInt(inputTokens) * inputRate + BigInt(outputTokens) * outputRate;
  return (numerator + 999_999n) / 1_000_000n;
}

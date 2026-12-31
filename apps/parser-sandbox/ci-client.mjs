import assert from "node:assert/strict";
import { parseFileThroughSandbox } from "./parser-sandbox-client.js";

const token = process.env.PARSER_SANDBOX_AUTH_TOKEN ?? "";
const baseUrl = "http://orbit-parser-ci:8080";
const options = { url: baseUrl, authToken: token, timeoutMs: 35_000, maxCharacters: 50_000 };

assert.ok(token.length >= 32, "Parser client token is missing.");

const parsed = await parseFileThroughSandbox(Buffer.from("A sandboxed note."), "txt", options);
assert.deepEqual(parsed, { text: "A sandboxed note." });

const unauthorized = await fetch(new URL("/v1/parse", baseUrl), {
  method: "POST",
  headers: { Authorization: "Bearer wrong-token", "Content-Type": "application/json" },
  body: JSON.stringify({ extension: "txt", fileBase64: Buffer.from("No access.").toString("base64") }),
  signal: AbortSignal.timeout(2_000),
});
assert.equal(unauthorized.status, 401, "Parser accepted an invalid bearer token.");

const unsupported = await fetch(new URL("/v1/parse", baseUrl), {
  method: "POST",
  headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
  body: JSON.stringify({ extension: "zip", fileBase64: Buffer.from("not a zip").toString("base64") }),
  signal: AbortSignal.timeout(2_000),
});
assert.equal(unsupported.status, 415, "Parser accepted an unsupported extension.");

const tooLarge = await fetch(new URL("/v1/parse", baseUrl), {
  method: "POST",
  headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
  body: JSON.stringify({ extension: "txt", fileBase64: Buffer.alloc(10 * 1024 * 1024 + 1, 0x61).toString("base64") }),
  signal: AbortSignal.timeout(10_000),
});
const tooLargeBody = await tooLarge.text();
let tooLargeErrorCode = "UNSTRUCTURED";
try {
  const payload = JSON.parse(tooLargeBody);
  if (typeof payload.error === "string" && /^[A-Z][A-Z0-9_]{0,79}$/u.test(payload.error)) {
    tooLargeErrorCode = payload.error;
  }
} catch {
  // Keep malformed or unstructured service responses out of CI diagnostics.
}
assert.equal(
  tooLarge.status,
  413,
  `Expected the oversized upload to be rejected with 413; received ${tooLarge.status} (${tooLargeErrorCode}).`,
);

const malformedDocx = await fetch(new URL("/v1/parse", baseUrl), {
  method: "POST",
  headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
  body: JSON.stringify({ extension: "docx", fileBase64: Buffer.from("not a DOCX archive").toString("base64") }),
  signal: AbortSignal.timeout(35_000),
});
assert.equal(malformedDocx.status, 422, "Parser accepted a malformed DOCX.");
const malformedBody = await malformedDocx.text();
assert.ok(!malformedBody.includes("not a DOCX archive"), "Parser echoed private source content.");
assert.ok(!malformedBody.includes("stack"), "Parser returned an internal stack trace.");

let externalReachable = false;
try {
  await fetch("https://example.com", { signal: AbortSignal.timeout(2_500) });
  externalReachable = true;
} catch {
  // An internal-only network should fail closed for public egress.
}
assert.equal(externalReachable, false, "The client on the parser-only network unexpectedly reached the public internet.");

console.log("ORBIT parser sandbox client checks passed: shared-network access, parser client, auth, input limits, sanitized errors and blocked public egress.");

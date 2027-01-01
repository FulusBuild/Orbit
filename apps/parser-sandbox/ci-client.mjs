import assert from "node:assert/strict";
import { request } from "node:http";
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

// A client disconnect during upload must release the parser's single-request slot.
// A previous request can still be finishing its filesystem cleanup when this client
// reaches the test. Retry only a bounded PARSER_BUSY response; the accepted attempt
// must be aborted by the client, then a normal parse must prove the slot recovered.
async function abortIncompleteUploadOnce() {
  return new Promise((resolve, reject) => {
    let settled = false;
    let abortBodyTimer = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      if (abortBodyTimer) clearTimeout(abortBodyTimer);
      resolve(value);
    };
    const outgoing = request(new URL("/v1/parse", baseUrl), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "Content-Length": String(1024 * 1024),
      },
    }, (response) => {
      response.resume();
      finish(response.statusCode === 429 ? "busy" : `unexpected-response-${response.statusCode}`);
    });
    outgoing.once("error", () => finish("aborted"));
    outgoing.once("socket", (socket) => {
      const sendPartialBody = () => {
        outgoing.write('{"extension":"txt","fileBase64":"');
        abortBodyTimer = setTimeout(() => outgoing.destroy(), 100);
      };
      if (socket.connecting) socket.once("connect", sendPartialBody);
      else sendPartialBody();
    });
    const deadline = setTimeout(() => {
      outgoing.destroy();
      reject(new Error("Parser did not close an intentionally aborted upload."));
    }, 5_000);
  });
}

const abortUploadDeadline = Date.now() + 10_000;
let abortedUpload = "";
let busyResponses = 0;
while (Date.now() < abortUploadDeadline) {
  abortedUpload = await abortIncompleteUploadOnce();
  if (abortedUpload === "aborted") break;
  if (abortedUpload !== "busy") {
    throw new Error(`The incomplete upload returned an unexpected parser response: ${abortedUpload}.`);
  }
  busyResponses += 1;
  await new Promise((resolve) => setTimeout(resolve, 100));
}
assert.equal(
  abortedUpload,
  "aborted",
  `The parser did not accept and then abort an incomplete upload within the bounded retry window (busy responses: ${busyResponses}).`,
);

await new Promise((resolve) => setTimeout(resolve, 100));
const recoveredAfterAbort = await parseFileThroughSandbox(
  Buffer.from("The parser remains available after an aborted upload."),
  "txt",
  options,
);
assert.deepEqual(recoveredAfterAbort, {
  text: "The parser remains available after an aborted upload.",
});

console.log("ORBIT parser sandbox client checks passed: shared-network access, parser client, auth, input limits, sanitized errors, blocked public egress, incomplete-upload cancellation and post-abort parser recovery.");

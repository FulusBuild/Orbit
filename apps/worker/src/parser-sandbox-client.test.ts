import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import test from "node:test";
import { parseFileThroughSandbox } from "./parser-sandbox-client.js";

const token = "unit-test-parser-token-that-is-long-enough";

async function withServer(
  handler: (request: IncomingMessage, response: ServerResponse) => void,
  run: (url: string) => Promise<void>,
): Promise<void> {
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("TEST_SERVER_ADDRESS_UNAVAILABLE");
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function json(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(value));
}

test("parser sandbox client sends bearer auth and validates a successful result", async () => {
  await withServer((request, response) => {
    assert.equal(request.url, "/v1/parse");
    assert.equal(request.headers.authorization, `Bearer ${token}`);
    assert.equal(request.headers["content-type"], "application/json");
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => { body += chunk; });
    request.on("end", () => {
      const payload = JSON.parse(body) as { extension: string; fileBase64: string };
      assert.equal(payload.extension, "txt");
      assert.equal(Buffer.from(payload.fileBase64, "base64").toString("utf8"), "A private note.");
      json(response, 200, { text: "A private note." });
    });
  }, async (url) => {
    const result = await parseFileThroughSandbox(Buffer.from("A private note."), "txt", {
      url, authToken: token, timeoutMs: 2_000, maxCharacters: 50_000,
    });
    assert.deepEqual(result, { text: "A private note." });
  });
});

test("parser sandbox client rejects an unsupported extension before making a request", async () => {
  await assert.rejects(
    parseFileThroughSandbox(Buffer.from("x"), "zip", {
      url: "http://127.0.0.1:1", authToken: token, timeoutMs: 1_000, maxCharacters: 50_000,
    }),
    /UNSUPPORTED_FILE_TYPE/u,
  );
});

test("parser sandbox client enforces the upload boundary before making a request", async () => {
  await assert.rejects(
    parseFileThroughSandbox(Buffer.alloc(10 * 1024 * 1024 + 1), "txt", {
      url: "http://127.0.0.1:1", authToken: token, timeoutMs: 1_000, maxCharacters: 50_000,
    }),
    /SOURCE_FILE_TOO_LARGE/u,
  );
});

test("parser sandbox client maps authentication and capacity responses to safe errors", async () => {
  for (const [status, expected] of [[401, "PARSER_SANDBOX_UNAUTHORIZED"], [429, "PARSER_SANDBOX_BUSY"], [422, "SAFE_ERROR"]] as const) {
    await withServer((_request, response) => json(response, status, { error: "SAFE_ERROR" }), async (url) => {
      await assert.rejects(
        parseFileThroughSandbox(Buffer.from("safe"), "txt", {
          url, authToken: token, timeoutMs: 2_000, maxCharacters: 50_000,
        }),
        new RegExp(expected, "u"),
      );
    });
  }
});

test("parser sandbox client rejects malformed and oversized responses", async () => {
  await withServer((_request, response) => {
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end("{not-json");
  }, async (url) => {
    await assert.rejects(
      parseFileThroughSandbox(Buffer.from("safe"), "txt", {
        url, authToken: token, timeoutMs: 2_000, maxCharacters: 50_000,
      }),
      /PARSER_SANDBOX_INVALID_RESPONSE/u,
    );
  });

  await withServer((_request, response) => {
    json(response, 200, { text: "x".repeat(50_001) });
  }, async (url) => {
    await assert.rejects(
      parseFileThroughSandbox(Buffer.from("safe"), "txt", {
        url, authToken: token, timeoutMs: 2_000, maxCharacters: 50_000,
      }),
      /PARSER_SANDBOX_INVALID_RESPONSE/u,
    );
  });
});

test("parser sandbox client applies a hard request timeout", async () => {
  await withServer((_request, _response) => {
    // Intentionally leave the response open until the client aborts.
  }, async (url) => {
    await assert.rejects(
      parseFileThroughSandbox(Buffer.from("safe"), "txt", {
        url, authToken: token, timeoutMs: 50, maxCharacters: 50_000,
      }),
      /DOCUMENT_PARSE_TIMEOUT/u,
    );
  });
});


test("parser sandbox client aborts the HTTP request when the caller cancels", async () => {
  let requestStarted: (() => void) | undefined;
  let connectionClosed: (() => void) | undefined;
  const started = new Promise<void>((resolve) => { requestStarted = resolve; });
  const closed = new Promise<void>((resolve) => { connectionClosed = resolve; });

  await withServer((_request, response) => {
    response.once("close", () => {
      if (!response.writableEnded) connectionClosed?.();
    });
    requestStarted?.();
  }, async (url) => {
    const controller = new AbortController();
    const pending = parseFileThroughSandbox(Buffer.from("private source"), "txt", {
      url, authToken: token, timeoutMs: 5_000, maxCharacters: 50_000, signal: controller.signal,
    });
    await started;
    controller.abort();
    await assert.rejects(pending, /DOCUMENT_PARSE_CANCELLED/u);
    await Promise.race([
      closed,
      new Promise((_, reject) => setTimeout(() => reject(new Error("Parser connection did not close after cancellation.")), 2_000)),
    ]);
  });
});

test("parser sandbox client rejects a pre-aborted request without contacting the service", async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    parseFileThroughSandbox(Buffer.from("private source"), "txt", {
      url: "http://127.0.0.1:1", authToken: token, timeoutMs: 1_000, maxCharacters: 50_000, signal: controller.signal,
    }),
    /DOCUMENT_PARSE_CANCELLED/u,
  );
});

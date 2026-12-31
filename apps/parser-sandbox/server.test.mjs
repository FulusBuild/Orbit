import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.PARSER_SANDBOX_AUTH_TOKEN = "parser-sandbox-unit-test-token-at-least-32-chars";
const { createParserServer, runParser } = await import("./server.mjs");

async function waitForFile(path, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const value = (await readFile(path, "utf8")).trim();
      if (/^[0-9]+$/u.test(value)) return value;
    } catch {
      // The child has not created the marker yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("Parser child did not start within the test deadline.");
}

const directory = await mkdtemp(join(tmpdir(), "orbit-parser-cancel-test-"));
try {
  const sourcePath = join(directory, "source.txt");
  const markerPath = join(directory, "child.pid");
  const parserPath = join(directory, "hold-parser.mjs");
  await writeFile(sourcePath, "test source", { mode: 0o600, flag: "wx" });
  await writeFile(parserPath, `import { writeFile } from "node:fs/promises";
await writeFile(${JSON.stringify(markerPath)}, String(process.pid), { flag: "wx" });
setInterval(() => {}, 1_000);
`, { mode: 0o700, flag: "wx" });

  const response = new EventEmitter();
  response.writableEnded = false;
  const pending = runParser(sourcePath, "txt", response, parserPath, 10_000);
  const pid = Number(await waitForFile(markerPath));
  assert.ok(Number.isInteger(pid) && pid > 0, "Parser child did not publish a valid PID marker.");

  response.emit("close");
  const result = await pending;
  assert.equal(result, null, "A disconnected parser response should not return parsed content.");

  assert.throws(
    () => process.kill(-pid, 0),
    (error) => error && typeof error === "object" && "code" in error && error.code === "ESRCH",
    "The parser child process group remained alive after the client disconnected.",
  );
} finally {
  await rm(directory, { recursive: true, force: true });
}

console.log("Parser sandbox child cancellation passed: disconnecting the client kills the isolated parser process group.");


const requestCleanupRoot = await mkdtemp(join(tmpdir(), "orbit-parser-request-cleanup-"));
const childPidMarker = join(requestCleanupRoot, "child.pid");
const holdingParserPath = join(requestCleanupRoot, "holding-parser.mjs");
await writeFile(
  holdingParserPath,
  `import { writeFile } from "node:fs/promises";
await writeFile(${JSON.stringify(childPidMarker)}, String(process.pid), { flag: "wx" });
setInterval(() => {}, 1_000);
`,
  { mode: 0o700, flag: "wx" },
);

const parserServer = createParserServer({
  tempBaseDirectory: requestCleanupRoot,
  parserPath: holdingParserPath,
  parserTimeoutMs: 10_000,
});
const abortController = new AbortController();
try {
  await new Promise((resolve, reject) => {
    parserServer.once("error", reject);
    parserServer.listen(0, "127.0.0.1", resolve);
  });
  const address = parserServer.address();
  assert.ok(address && typeof address !== "string", "Parser test server did not bind to a TCP port.");

  const pendingRequest = fetch(`http://127.0.0.1:${address.port}/v1/parse`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.PARSER_SANDBOX_AUTH_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      extension: "txt",
      fileBase64: Buffer.from("cancel during parser execution").toString("base64"),
    }),
    signal: abortController.signal,
  });

  const childPid = Number(await waitForFile(childPidMarker));
  assert.ok(Number.isInteger(childPid) && childPid > 0, "In-flight parser child did not publish its PID.");
  const requestDirectory = (await readdir(requestCleanupRoot, { withFileTypes: true }))
    .find((entry) => entry.isDirectory() && entry.name.startsWith("orbit-parser-request-"));
  assert.ok(requestDirectory, "The parser request temporary directory was not created.");
  assert.equal(
    await readFile(join(requestCleanupRoot, requestDirectory.name, "source.txt"), "utf8"),
    "cancel during parser execution",
    "The parser request temporary directory did not contain the expected source file.",
  );

  abortController.abort();
  await assert.rejects(
    pendingRequest,
    (error) => error instanceof Error && error.name === "AbortError",
    "The client request did not abort.",
  );

  const cleanupDeadline = Date.now() + 5_000;
  let requestDirectoryRemains = true;
  while (Date.now() < cleanupDeadline) {
    const entries = await readdir(requestCleanupRoot, { withFileTypes: true });
    requestDirectoryRemains = entries.some(
      (entry) => entry.isDirectory() && entry.name.startsWith("orbit-parser-request-"),
    );
    if (!requestDirectoryRemains) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(
    requestDirectoryRemains,
    false,
    "The request-scoped temporary directory remained after cancelling an in-flight parser child.",
  );
  assert.throws(
    () => process.kill(-childPid, 0),
    (error) => error && typeof error === "object" && "code" in error && error.code === "ESRCH",
    "The parser child process group remained alive after request cleanup.",
  );
} finally {
  abortController.abort();
  await new Promise((resolve) => {
    parserServer.close(() => resolve());
    parserServer.closeAllConnections?.();
  });
  await rm(requestCleanupRoot, { recursive: true, force: true });
}

console.log("Parser request cleanup passed: cancelling an in-flight child removes its request directory and terminates its process group.");

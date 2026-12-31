import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.PARSER_SANDBOX_AUTH_TOKEN = "parser-sandbox-unit-test-token-at-least-32-chars";
const { runParser } = await import("./server.mjs");

async function waitForFile(path, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      return await readFile(path, "utf8");
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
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

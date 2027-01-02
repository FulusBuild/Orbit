#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import net from "node:net";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { PgBoss } from "pg-boss";

const REQUEST_TIMEOUT_MS = 15_000;
const apiBase = process.env.AUTH_BASE_URL ?? "http://127.0.0.1:4000";
const webOrigin = process.env.WEB_ORIGIN ?? "http://localhost:3000";
const smtpHost = process.env.SMTP_HOST ?? "127.0.0.1";
const smtpPort = Number(process.env.SMTP_PORT ?? "1025");
const apiPort = Number(new URL(apiBase).port || "4000");
const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  throw new Error("DATABASE_URL is required so the test can expire a disposable test session.");
}
if (process.env.NODE_ENV !== "test") {
  throw new Error("Set NODE_ENV=test. This suite must only run against a disposable CI database.");
}

const messages = [];
let apiOutput = "";

function startSmtpSink() {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.setEncoding("utf8");
    socket.write("220 orbit-e2e.local ESMTP ready\r\n");

    let buffer = "";
    let inData = false;
    let authStage = "";
    let messageLines = [];

    socket.on("data", (chunk) => {
      buffer += chunk;
      while (true) {
        const boundary = buffer.indexOf("\r\n");
        if (boundary < 0) break;
        const line = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);

        if (inData) {
          if (line === ".") {
            inData = false;
            messages.push(messageLines.join("\r\n"));
            messageLines = [];
            socket.write("250 2.0.0 Message accepted for test capture\r\n");
          } else {
            messageLines.push(line.startsWith("..") ? line.slice(1) : line);
          }
          continue;
        }

        if (authStage) {
          if (authStage === "plain") {
            authStage = "";
            socket.write("235 2.7.0 Authentication successful\r\n");
          } else if (authStage === "username") {
            authStage = "password";
            socket.write("334 UGFzc3dvcmQ6\r\n");
          } else {
            authStage = "";
            socket.write("235 2.7.0 Authentication successful\r\n");
          }
          continue;
        }

        const command = line.trim();
        const upper = command.toUpperCase();
        if (upper.startsWith("EHLO ") || upper.startsWith("HELO ")) {
          socket.write("250-orbit-e2e.local\r\n250-AUTH PLAIN LOGIN\r\n250 SIZE 10485760\r\n");
        } else if (upper.startsWith("AUTH PLAIN ")) {
          socket.write("235 2.7.0 Authentication successful\r\n");
        } else if (upper === "AUTH PLAIN") {
          authStage = "plain";
          socket.write("334 \r\n");
        } else if (upper === "AUTH LOGIN") {
          authStage = "username";
          socket.write("334 VXNlcm5hbWU6\r\n");
        } else if (upper.startsWith("MAIL FROM:") || upper.startsWith("RCPT TO:")) {
          socket.write("250 2.1.0 Accepted\r\n");
        } else if (upper === "DATA") {
          inData = true;
          messageLines = [];
          socket.write("354 End data with <CR><LF>.<CR><LF>\r\n");
        } else if (upper === "RSET" || upper === "NOOP") {
          socket.write("250 2.0.0 OK\r\n");
        } else if (upper === "QUIT") {
          socket.write("221 2.0.0 Bye\r\n");
          socket.end();
        } else {
          socket.write("250 2.0.0 OK\r\n");
        }
      }
    });
    socket.on("error", () => {});
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(smtpPort, smtpHost, () => resolve({
      close: async () => {
        // SMTP is raw TCP: destroy every remaining client before awaiting close.
        const closed = new Promise((done) => server.close(() => done()));
        for (const socket of sockets) socket.destroy();
        await closed;
      },
    }));
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function closeHttpServer(server) {
  await new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(fallback);
      if (error && error.code !== "ERR_SERVER_NOT_RUNNING") reject(error);
      else resolve();
    };
    const fallback = setTimeout(() => {
      // Never let an idle/keep-alive mock connection hold CI open after all
      // worker and API children have been stopped.
      server.closeAllConnections?.();
      finish();
    }, 3_000);
    server.close(finish);
    server.closeAllConnections?.();
  });
}

async function startAiProviderStub(apiKey) {
  const requests = [];
  const server = createServer((request, response) => {
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
      response.writeHead(404).end();
      return;
    }
    if (request.headers.authorization !== `Bearer ${apiKey}`) {
      response.writeHead(401).end();
      return;
    }

    const chunks = [];
    let bytes = 0;
    request.on("data", (chunk) => {
      bytes += chunk.length;
      if (bytes > 1_000_000) {
        response.writeHead(413).end();
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      let payload;
      let userPayload;
      try {
        payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        userPayload = JSON.parse(payload.messages?.find((message) => message.role === "user")?.content ?? "");
      } catch {
        response.writeHead(400).end();
        return;
      }
      const sourcePassages = Array.isArray(userPayload.source_passages) ? userPayload.source_passages : [];
      const passageIds = sourcePassages
        .map((passage) => passage?.source_passage_id)
        .filter((value) => typeof value === "string");
      const sourceText = sourcePassages
        .map((passage) => typeof passage?.text === "string" ? passage.text : "")
        .join("\n");
      if (passageIds.length === 0) {
        response.writeHead(400).end();
        return;
      }
      const providerRequest = { response, passageIds, sourceText, responded: false, clientAborted: false };
      response.once("close", () => {
        if (!response.writableEnded) providerRequest.clientAborted = true;
      });
      requests.push(providerRequest);
    });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "0.0.0.0", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("AI_STUB_ADDRESS_UNAVAILABLE");

  function countPassageRequests(marker) {
    return requests.filter((item) => item.sourceText.includes(marker)).length;
  }

  async function waitForAbort(providerRequest, timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (providerRequest.clientAborted) return;
      await delay(50);
    }
    throw new Error("Timed out waiting for the worker to abort a cancelled provider request.");
  }

  async function waitForPassage(marker, afterIndex = 0, timeoutMs = 20_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const index = requests.findIndex((item, position) =>
        position >= afterIndex && item.sourceText.includes(marker),
      );
      if (index >= 0) return { index, request: requests[index] };
      await delay(50);
    }
    throw new Error(`Timed out waiting for local AI stub request ${marker}.`);
  }

  function respond(request, memoryContent) {
    if (!request || request.responded || request.response.destroyed || request.response.writableEnded) {
      throw new Error("AI_STUB_RESPONSE_NOT_PENDING");
    }
    request.responded = true;
    const result = {
      candidates: [{
        content: memoryContent,
        category: "Preferences",
        origin: "stated",
        confidence: 0.99,
        source_passage_ids: [request.passageIds[0]],
      }],
    };
    const body = Buffer.from(JSON.stringify({
      choices: [{ message: { content: JSON.stringify(result) }, finish_reason: "stop" }],
      usage: { prompt_tokens: 25, completion_tokens: 18 },
    }));
    request.response.writeHead(200, {
      "Content-Type": "application/json",
      "Content-Length": body.length,
      "Cache-Control": "no-store",
    });
    request.response.end(body);
  }

  function respondStatus(request, status) {
    if (!request || request.responded || request.response.destroyed || request.response.writableEnded) {
      throw new Error("AI_STUB_RESPONSE_NOT_PENDING");
    }
    if (!Number.isInteger(status) || status < 400 || status > 599) {
      throw new Error("AI_STUB_STATUS_INVALID");
    }
    request.responded = true;
    request.response.writeHead(status, {
      "Content-Length": "0",
      "Cache-Control": "no-store",
    });
    request.response.end();
  }

  async function close() {
    for (const item of requests) {
      if (!item.responded && !item.response.destroyed && !item.response.writableEnded) {
        item.responded = true;
        item.response.writeHead(503).end();
      }
    }
    await closeHttpServer(server);
  }

  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1/`,
    waitForPassage,
    countPassageRequests,
    waitForAbort,
    respond,
    respondStatus,
    close,
  };
}

async function startParserSandboxStub(authToken) {
  const requests = [];
  const server = createServer((request, response) => {
    if (request.method === "GET" && request.url === "/healthz") {
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ status: "ok" }));
      return;
    }
    if (request.method !== "POST" || request.url !== "/v1/parse") {
      request.resume();
      response.writeHead(404).end();
      return;
    }
    if (request.headers.authorization !== `Bearer ${authToken}`) {
      request.resume();
      response.writeHead(401).end();
      return;
    }

    const chunks = [];
    let totalBytes = 0;
    request.on("data", (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > 15 * 1024 * 1024) {
        response.writeHead(413).end();
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      let payload;
      try {
        payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (typeof payload.extension !== "string" || typeof payload.fileBase64 !== "string") {
          throw new Error("PARSER_STUB_REQUEST_INVALID");
        }
      } catch {
        response.writeHead(400).end();
        return;
      }
      const requestRecord = {
        response,
        extension: payload.extension,
        sourceText: Buffer.from(payload.fileBase64, "base64").toString("utf8"),
        clientAborted: false,
        responded: false,
      };
      response.once("close", () => {
        if (!response.writableEnded) requestRecord.clientAborted = true;
      });
      requests.push(requestRecord);
    });
    request.on("aborted", () => {});
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("PARSER_STUB_ADDRESS_UNAVAILABLE");

  async function waitForText(marker, timeoutMs = 20_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const match = requests.find((item) => item.sourceText.includes(marker));
      if (match) return match;
      await delay(50);
    }
    throw new Error("Timed out waiting for the worker to submit the uploaded file to the parser sandbox.");
  }

  async function waitForAbort(parserRequest, timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (parserRequest.clientAborted) return;
      await delay(50);
    }
    throw new Error("Timed out waiting for the worker to abort its parser sandbox request.");
  }

  async function close() {
    for (const item of requests) {
      if (!item.responded && !item.response.destroyed && !item.response.writableEnded) {
        item.responded = true;
        item.response.writeHead(503).end();
      }
    }
    await closeHttpServer(server);
  }

  return {
    url: `http://127.0.0.1:${address.port}`,
    waitForText,
    waitForAbort,
    close,
  };
}

async function waitForMessage(predicate, description, timeoutMs = 12_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const match = messages.find(predicate);
    if (match) return match;
    await delay(50);
  }
  throw new Error(`Timed out waiting for the ${description} email. Captured ${messages.length} message(s).`);
}

function tokenFromMessage(message, label) {
  const normalized = message
    .replace(/=\r?\n/g, "")
    .replace(/=([0-9A-F]{2})/gi, (_match, hex) => String.fromCharCode(Number.parseInt(hex, 16)))
    .replaceAll("&amp;", "&");
  const match = normalized.match(/[?&]token=([^&\s<>"']+)/);
  if (!match) {
    const diagnostic = normalized
      .slice(-2_000)
      .replace(/orbit-e2e-[^@\s<>]+@example\.test/gi, "[TEST_EMAIL]")
      .replace(/[A-Za-z0-9_-]{20,}/g, "[LONG_VALUE]");
    throw new Error(`The ${label} email did not contain a readable token URL. Sanitized message tail: ${diagnostic}`);
  }
  return decodeURIComponent(match[1]);
}

function setCookieHeader(response) {
  const cookies = typeof response.headers.getSetCookie === "function"
    ? response.headers.getSetCookie()
    : [];
  if (!cookies.length) return "";
  return cookies
    .map((value) => value.split(";", 1)[0])
    .filter((value) => value.includes("=") && value.split("=", 2)[1] !== "")
    .join("; ");
}

async function apiRequest(path, options = {}) {
  const headers = {
    ...(options.origin === false ? {} : { Origin: options.origin ?? webOrigin }),
    ...(options.ip ? { "x-forwarded-for": options.ip } : {}),
    ...(options.cookie ? { Cookie: options.cookie } : {}),
    ...(options.body !== undefined ? { "Content-Type": "application/json" } : {}),
    ...(options.headers ?? {}),
  };
  const response = await fetch(`${apiBase}${path}`, {
    method: options.method ?? (options.body === undefined ? "GET" : "POST"),
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    redirect: "manual",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    // Some Better Auth redirect responses are intentionally not JSON.
  }
  return { response, status: response.status, ok: response.ok, json, text, cookie: setCookieHeader(response) };
}

async function uploadFileRequest(filename, bytes, cookie, idempotencyKey, origin = webOrigin) {
  const form = new FormData();
  form.append("file", new Blob([bytes]), filename);
  const response = await fetch(`${apiBase}/v1/imports/file`, {
    method: "POST",
    headers: {
      Origin: origin,
      Cookie: cookie,
      "X-ORBIT-AI-Consent": "true",
      "Idempotency-Key": idempotencyKey,
    },
    body: form,
    redirect: "manual",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    // Preserve the raw response for an informative assertion.
  }
  return { status: response.status, ok: response.ok, json, text };
}

function runPsql(query) {
  return execFileSync("psql", [
    databaseUrl,
    "-v", "ON_ERROR_STOP=1",
    "-t", "-A",
    "-c", query,
  ], { encoding: "utf8", timeout: REQUEST_TIMEOUT_MS }).trim();
}

function sqlLiteral(value) {
  return `'${value.replaceAll("'", "''")}'`;
}

async function waitForWorker(worker, getOutput, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (worker.exitCode !== null) {
      throw new Error(`ORBIT worker exited before becoming ready. Output:\n${getOutput().slice(-5000)}`);
    }
    if (getOutput().includes("ORBIT worker started.")) return;
    await delay(100);
  }
  throw new Error(`ORBIT worker did not become ready. Output:\n${getOutput().slice(-5000)}`);
}

async function waitForSourcePurges(worker, getOutput, userId, expectedCount, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (worker.exitCode !== null) {
      throw new Error(`ORBIT worker exited during source-purge recovery. Output:\n${getOutput().slice(-5000)}`);
    }
    const completed = Number(runPsql(
      `SELECT count(*) FROM orbit.file_purges WHERE user_id = ${sqlLiteral(userId)} AND status = 'completed'`,
    ));
    if (completed >= expectedCount) return;
    await delay(150);
  }
  throw new Error(`Source purges did not complete after worker restart simulation. Expected ${expectedCount}. Output:\n${getOutput().slice(-5000)}`);
}

async function waitForProcessingAttempt(attemptId, predicate, description, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const value = runPsql(
      `SELECT status || '|' || attempt_count::text || '|' || coalesce(error_code, '')
       FROM orbit.processing_attempts WHERE id = ${sqlLiteral(attemptId)}::uuid`,
    );
    const [status, attemptCount, errorCode] = value.split("|");
    last = { status, attemptCount: Number(attemptCount), errorCode };
    if (predicate(last)) return last;
    await delay(50);
  }
  throw new Error(`Timed out waiting for ${description}. Last attempt state: ${JSON.stringify(last)}.`);
}

function dockerCall(args, timeoutMs = 20_000) {
  return execFileSync("docker", args, {
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 128 * 1024,
  }).trim();
}

function hostGatewayUrl(value) {
  const url = new URL(value);
  if (url.hostname === "127.0.0.1" || url.hostname === "localhost") {
    url.hostname = "host.docker.internal";
  }
  return url.toString();
}

function startRealSandboxWorker(options) {
  if (!process.env.WORKER_DATABASE_URL || !process.env.QUEUE_DATABASE_URL) {
    throw new Error("Real parser worker E2E requires WORKER_DATABASE_URL and QUEUE_DATABASE_URL.");
  }

  const providerTargetUrl = hostGatewayUrl(options.aiBaseUrl);
  const aiRelayPort = 18_765;
  const aiBaseUrl = `http://127.0.0.1:${aiRelayPort}/v1/`;
  const aiRelaySource = `import { createServer, request } from "node:http";
const target = new URL(${JSON.stringify(providerTargetUrl)});
const server = createServer((incoming, outgoing) => {
  const upstream = request(new URL(incoming.url ?? "/", target), {
    method: incoming.method,
    headers: { ...incoming.headers, host: target.host },
  }, (response) => {
    outgoing.writeHead(response.statusCode ?? 502, response.headers);
    response.pipe(outgoing);
  });
  upstream.on("error", () => {
    if (!outgoing.headersSent) outgoing.writeHead(502);
    outgoing.end();
  });
  incoming.pipe(upstream);
});
server.listen(${aiRelayPort}, "127.0.0.1");
`;
  const values = {
    NODE_ENV: "test",
    WORKER_DATABASE_URL: hostGatewayUrl(process.env.WORKER_DATABASE_URL),
    QUEUE_DATABASE_URL: hostGatewayUrl(process.env.QUEUE_DATABASE_URL),
    ORBIT_STORAGE_DIR: "/tmp/orbit-e2e-storage",
    PARSER_SANDBOX_URL: `http://${options.parserContainer}:8080`,
    PARSER_SANDBOX_AUTH_TOKEN: options.parserToken,
    PARSER_SANDBOX_TIMEOUT_MS: String(options.parserTimeoutMs ?? 1000),
    AI_PROCESSING_ENABLED: "true",
    AI_API_BASE_URL: aiBaseUrl,
    AI_API_KEY: options.aiApiKey,
    AI_MODEL: "orbit-e2e-local-model",
    AI_INPUT_COST_MICROUSD_PER_MILLION_TOKENS: process.env.AI_INPUT_COST_MICROUSD_PER_MILLION_TOKENS ?? "1",
    AI_OUTPUT_COST_MICROUSD_PER_MILLION_TOKENS: process.env.AI_OUTPUT_COST_MICROUSD_PER_MILLION_TOKENS ?? "1",
    AI_GLOBAL_MAX_DAILY_COST_MICROUSD: process.env.AI_GLOBAL_MAX_DAILY_COST_MICROUSD ?? "1000000",
    AI_MAX_IMPORT_CHARACTERS: "50000",
    AI_MAX_INPUT_CHARACTERS: "50000",
    AI_MAX_OUTPUT_TOKENS: "2000",
    AI_TIMEOUT_MS: "45000",
    WORKER_CONCURRENCY: "1",
  };

  const createArgs = [
    "create",
    "--rm",
    "--name", options.containerName,
    "--network", "bridge",
    "--add-host", "host.docker.internal:host-gateway",
    "--mount", `type=bind,source=${process.cwd()},target=/repo,readonly`,
    "--mount", `type=bind,source=${options.storageRoot},target=/tmp/orbit-e2e-storage`,
    "--workdir", "/repo",
  ];
  for (const [key, value] of Object.entries(values)) {
    if (typeof value === "string" && value.length > 0) createArgs.push("--env", `${key}=${value}`);
  }
  const encodedRelay = Buffer.from(aiRelaySource, "utf8").toString("base64");
  createArgs.push(
    "node:22-bookworm-slim",
    "sh",
    "-c",
    `node --input-type=module -e "import('data:text/javascript;base64,${encodedRelay}')" & exec node apps/worker/dist/worker.js`,
  );

  dockerCall(createArgs, 30_000);
  dockerCall(["network", "connect", options.parserNetwork, options.containerName], 15_000);

  const child = spawn("docker", ["start", "--attach", options.containerName], {
    cwd: process.cwd(),
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const nativeKill = child.kill.bind(child);
  child.kill = (signal = "SIGTERM") => {
    const args = signal === "SIGSTOP"
      ? ["pause", options.containerName]
      : signal === "SIGCONT"
        ? ["unpause", options.containerName]
        : signal === "SIGKILL"
          ? ["kill", options.containerName]
          : ["stop", "--time=5", options.containerName];
    try {
      dockerCall(args, signal === "SIGTERM" ? 10_000 : 5_000);
      return true;
    } catch {
      return nativeKill(signal);
    }
  };
  return child;
}

async function cancelPendingExtractionRetry(attemptId) {
  const boss = new PgBoss({
    connectionString: process.env.QUEUE_DATABASE_URL,
    schema: "pgboss",
    migrate: false,
    supervise: false,
    schedule: false,
  });
  await boss.start();
  try {
    const deadline = Date.now() + 10_000;
    let jobIds = [];
    while (Date.now() < deadline) {
      const rows = runPsql(
        `SELECT id::text || '|' || state
         FROM pgboss.job
         WHERE name = 'orbit-extract-memories'
           AND data->>'attemptId' = ${sqlLiteral(attemptId)}
`,
      );
      jobIds = rows.split(/\r?\n/u).filter(Boolean).map((row) => {
        const [id, state] = row.split("|");
        return { id, state };
      });
      if (jobIds.length > 0 && jobIds.every((job) => ["retry", "created", "cancelled", "failed", "completed"].includes(job.state))) {
        break;
      }
      await delay(50);
    }
    const pending = jobIds.filter((job) => ["retry", "created"].includes(job.state)).map((job) => job.id);
    if (pending.length > 0) {
      await boss.cancel("orbit-extract-memories", pending);
    }
    const stillPending = Number(runPsql(
      `SELECT count(*) FROM pgboss.job
       WHERE name = 'orbit-extract-memories'
         AND data->>'attemptId' = ${sqlLiteral(attemptId)}
         AND state IN ('created','retry')`,
    ));
    assert.equal(stillPending, 0, "A parser-failure extraction retry remained scheduled after its E2E assertion.");
  } finally {
    await boss.stop();
  }
}

async function waitForParserContainer(containerName, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const output = dockerCall([
        "exec", containerName, "node", "--input-type=module", "-e",
        "const response = await fetch('http://127.0.0.1:8080/healthz', { signal: AbortSignal.timeout(1000) }); if (!response.ok) process.exitCode = 1; else process.stdout.write('HTTP_' + response.status);",
      ], 3_000);
      if (output === "HTTP_200") return;
    } catch {
      // Retry until the service resumes and starts accepting requests.
    }
    await delay(100);
  }
  throw new Error("The actual parser sandbox container did not recover to a healthy state.");
}

function startParserChildWatcher(containerName, markerPath) {
  const parserScript = Buffer.from("parser-child.js", "utf8").toString("base64");
  const requestPrefix = Buffer.from("orbit-parser-request-", "utf8").toString("base64");
  const source = `import { readdir, readFile, writeFile } from "node:fs/promises";
const parserName = Buffer.from("${parserScript}", "base64").toString("utf8");
const requestName = Buffer.from("${requestPrefix}", "base64").toString("utf8");
const marker = ${JSON.stringify(markerPath)};
const deadline = Date.now() + 20_000;
while (Date.now() < deadline) {
  for (const pid of await readdir("/proc")) {
    if (!/^[0-9]+$/u.test(pid)) continue;
    try {
      const command = await readFile("/proc/" + pid + "/cmdline", "utf8");
      if (command.includes(parserName) && command.includes(requestName)) {
        const childPid = Number(pid);
        try {
          process.kill(-childPid, "SIGSTOP");
        } catch {
          process.kill(childPid, "SIGSTOP");
        }
        const stopDeadline = Date.now() + 1_000;
        while (Date.now() < stopDeadline) {
          try {
            const status = await readFile("/proc/" + pid + "/status", "utf8");
            if (/^State:\\s+[Tt]/mu.test(status)) {
              await writeFile(marker, pid, { mode: 0o600, flag: "wx" });
              process.exit(0);
            }
          } catch {
            // The child may exit between discovery and suspension.
          }
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      }
    } catch {
      // Processes may exit while /proc is being inspected.
    }
  }
  await new Promise((resolve) => setTimeout(resolve, 5));
}
process.exit(2);
`;
  dockerCall(["exec", "-d", containerName, "node", "--input-type=module", "-e", source], 5_000);
}

async function waitForParserChildMarker(containerName, markerPath, timeoutMs = 20_000) {
  const probe = `import { readFile } from "node:fs/promises";
try {
  const pid = (await readFile(${JSON.stringify(markerPath)}, "utf8")).trim();
  if (/^[0-9]+$/u.test(pid)) process.stdout.write(pid);
  else process.exitCode = 1;
} catch {
  process.exitCode = 1;
}
`;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const pid = dockerCall(["exec", containerName, "node", "--input-type=module", "-e", probe], 3_000);
      if (/^[0-9]+$/u.test(pid)) return Number(pid);
    } catch {
      // The watcher is still waiting for the parser child to appear.
    }
    await delay(20);
  }
  throw new Error("The real parser sandbox did not start its isolated parser child.");
}

async function waitForParserIdle(containerName, timeoutMs = 20_000) {
  const parserScript = Buffer.from("parser-child.js", "utf8").toString("base64");
  const requestPrefix = Buffer.from("orbit-parser-request-", "utf8").toString("base64");
  const probe = `import { readdir, readFile } from "node:fs/promises";
const parserName = Buffer.from("${parserScript}", "base64").toString("utf8");
const requestName = Buffer.from("${requestPrefix}", "base64").toString("utf8");
let childActive = false;
for (const pid of await readdir("/proc")) {
  if (!/^[0-9]+$/u.test(pid)) continue;
  try {
    const command = await readFile("/proc/" + pid + "/cmdline", "utf8");
    if (command.includes(parserName) && command.includes(requestName)) {
      childActive = true;
      break;
    }
  } catch {
    // Processes may exit while /proc is being inspected.
  }
}
const entries = await readdir("/tmp");
const requestActive = entries.some((name) => name.startsWith(requestName));
process.stdout.write(childActive || requestActive ? "BUSY" : "IDLE");
`;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const state = dockerCall(["exec", containerName, "node", "--input-type=module", "-e", probe], 3_000);
      if (state === "IDLE") return;
    } catch {
      // Retry while the server is restarting or cleaning up a cancelled request.
    }
    await delay(50);
  }
  throw new Error("The real parser sandbox did not clean up its request directory and parser child.");
}

function buildSlowConversationFixture(marker) {
  // The watcher suspends the actual parser child after it starts; keep each
  // uploaded conversation below CI's deliberately small 1 KiB file limit.
  return Buffer.from(JSON.stringify({
    messages: [{ role: "user", content: marker }],
    ignored: Array.from({ length: 40 }, (_, index) => index),
  }), "utf8");
}

async function stopChild(child) {
  if (!child || child.exitCode !== null) return;
  child.kill("SIGTERM");
  await new Promise((resolve) => {
    const timeout = setTimeout(() => {
      child.kill("SIGKILL");
      resolve();
    }, 8000);
    child.once("exit", () => {
      clearTimeout(timeout);
      resolve();
    });
  });
}

async function cleanupStep(name, operation, timeoutMs = 10_000) {
  let timer;
  try {
    await Promise.race([
      Promise.resolve().then(operation),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`cleanup timed out after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
    console.log(`ORBIT E2E cleanup passed: ${name}`);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error(`ORBIT E2E cleanup failed: ${name}: ${detail}`);
    process.exitCode = 1;
  } finally {
    clearTimeout(timer);
  }
}

async function waitForApi(child) {
  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`ORBIT API exited before becoming healthy. Output:\n${apiOutput.slice(-5000)}`);
    }
    try {
      const response = await fetch(`${apiBase}/healthz`, { signal: AbortSignal.timeout(2_000) });
      if (response.ok) return;
    } catch {
      // Keep polling during API startup.
    }
    await delay(200);
  }
  throw new Error(`ORBIT API did not become healthy. Output:\n${apiOutput.slice(-5000)}`);
}

const smtp = await startSmtpSink();
const aiProviderKey = "orbit-e2e-local-provider-secret";
const aiProvider = await startAiProviderStub(aiProviderKey);
const parserSandboxToken = "orbit-e2e-parser-sandbox-token-that-is-long-enough";
const parserSandbox = await startParserSandboxStub(parserSandboxToken);
const aiProviderEnv = {
  AI_API_BASE_URL: aiProvider.baseUrl,
  AI_API_KEY: aiProviderKey,
  AI_MODEL: "orbit-e2e-local-model",
};
const parserSandboxEnv = {
  PARSER_SANDBOX_URL: parserSandbox.url,
  PARSER_SANDBOX_AUTH_TOKEN: parserSandboxToken,
  PARSER_SANDBOX_TIMEOUT_MS: "45000",
};
const storageRoot = await mkdtemp(join(tmpdir(), "orbit-e2e-storage-"));
let worker = null;
let worker2 = null;
let workerOutput = "";
let worker2Output = "";
let realParserWorker = null;
let realParserWorkerOutput = "";
let workerPaused = false;
const api = spawn(process.execPath, ["apps/api/dist/server.js"], {
  cwd: process.cwd(),
  env: {
    ...process.env,
    NODE_ENV: "test",
    API_HOST: "127.0.0.1",
    API_PORT: String(apiPort),
    ORBIT_STORAGE_DIR: storageRoot,
    ...aiProviderEnv,
  },
  stdio: ["ignore", "pipe", "pipe"],
});

api.stdout.setEncoding("utf8").on("data", (chunk) => { apiOutput += chunk; });
api.stderr.setEncoding("utf8").on("data", (chunk) => { apiOutput += chunk; });

try {
  await waitForApi(api);

  const id = randomUUID().replaceAll("-", "");
  const email = `orbit-e2e-${id}@example.test`;
  const oldPassword = "Orbit-E2E-Password-1!";
  const newPassword = "Orbit-E2E-Password-2!";

  // Signup sends a real verification email through the local SMTP sink.
  const signup = await apiRequest("/api/auth/sign-up/email", {
    body: { name: "ORBIT E2E", email, password: oldPassword },
    ip: "198.51.100.10",
  });
  assert.ok(signup.ok, `Signup failed with HTTP ${signup.status}: ${signup.text.slice(0, 500)}`);

  const verificationMessage = await waitForMessage(
    (message) => message.toLowerCase().includes(email) && message.includes("Verify your ORBIT email"),
    "email-verification",
  );
  const verificationToken = tokenFromMessage(verificationMessage, "verification");

  // An unverified account must not obtain an authenticated session.
  const unverifiedLogin = await apiRequest("/api/auth/sign-in/email", {
    body: { email, password: oldPassword },
    ip: "198.51.100.11",
  });
  assert.ok(!unverifiedLogin.ok, "An unverified email unexpectedly signed in.");

  const verified = await apiRequest(
    `/api/auth/verify-email?token=${encodeURIComponent(verificationToken)}`,
    { method: "GET", ip: "198.51.100.12" },
  );
  assert.ok(
    verified.ok || [301, 302, 303, 307, 308].includes(verified.status),
    `Email verification failed with HTTP ${verified.status}: ${verified.text.slice(0, 500)}`,
  );

  const login = await apiRequest("/api/auth/sign-in/email", {
    body: { email, password: oldPassword },
    ip: "198.51.100.13",
  });
  assert.ok(login.ok && login.cookie, `Verified user could not sign in or no session cookie was issued (HTTP ${login.status}).`);
  const activeCookie = login.cookie;

  const me = await apiRequest("/v1/me", { cookie: activeCookie });
  assert.equal(me.status, 200, "The signed-in session was not accepted by the ORBIT API.");

  const logout = await apiRequest("/api/auth/sign-out", {
    body: {},
    cookie: activeCookie,
    ip: "198.51.100.13",
  });
  assert.ok(logout.ok, `Sign-out failed with HTTP ${logout.status}.`);
  const afterLogout = await apiRequest("/v1/me", { cookie: activeCookie });
  assert.equal(afterLogout.status, 401, "The signed-out session remained usable.");

  // Start a fresh session, then expire it in the disposable database.
  const sessionLogin = await apiRequest("/api/auth/sign-in/email", {
    body: { email, password: oldPassword },
    ip: "198.51.100.14",
  });
  assert.ok(sessionLogin.ok && sessionLogin.cookie, "Could not create a session for the expiry test.");
  const escapedEmail = email.replaceAll("'", "''");
  execFileSync("psql", [
    databaseUrl,
    "-v", "ON_ERROR_STOP=1",
    "-c",
    `UPDATE authn.session SET "expiresAt" = now() - interval '1 second' WHERE "userId" = (SELECT id FROM authn."user" WHERE email = '${escapedEmail}')`,
  ], { stdio: "pipe", timeout: REQUEST_TIMEOUT_MS });
  const afterExpiry = await apiRequest("/v1/me", { cookie: sessionLogin.cookie });
  assert.equal(afterExpiry.status, 401, "An expired database session remained usable.");

  // Password recovery must deliver a reset link, replace the password and revoke old sessions.
  const recoveryLogin = await apiRequest("/api/auth/sign-in/email", {
    body: { email, password: oldPassword },
    ip: "198.51.100.15",
  });
  assert.ok(recoveryLogin.ok && recoveryLogin.cookie, "Could not create the pre-reset session.");

  const beforeResetMessages = messages.length;
  const recoveryRequest = await apiRequest("/api/auth/request-password-reset", {
    body: { email, redirectTo: `${webOrigin}/reset-password` },
    ip: "198.51.100.15",
  });
  assert.ok(recoveryRequest.ok, `Password-reset request failed with HTTP ${recoveryRequest.status}.`);

  const resetMessage = await waitForMessage(
    (message) => messages.indexOf(message) >= beforeResetMessages &&
      message.toLowerCase().includes(email) &&
      message.includes("Reset your ORBIT password"),
    "password-reset",
  );
  const resetToken = tokenFromMessage(resetMessage, "password-reset");
  const reset = await apiRequest("/api/auth/reset-password", {
    body: { newPassword, token: resetToken },
    ip: "198.51.100.15",
  });
  assert.ok(reset.ok, `Password reset failed with HTTP ${reset.status}: ${reset.text.slice(0, 500)}`);

  const revokedSession = await apiRequest("/v1/me", { cookie: recoveryLogin.cookie });
  assert.equal(revokedSession.status, 401, "Password reset did not revoke the prior session.");

  const newLogin = await apiRequest("/api/auth/sign-in/email", {
    body: { email, password: newPassword },
    ip: "198.51.100.16",
  });
  assert.ok(newLogin.ok && newLogin.cookie, "The new password could not sign in.");
  const newMe = await apiRequest("/v1/me", { cookie: newLogin.cookie });
  assert.equal(newMe.status, 200, "The new password session was not accepted.");

  // Verify user-written memory routes, same-user duplicate suppression and origin checks.
  const firstMemoryContent = `ORBIT E2E personal memory ${id}`;
  const firstMemory = await apiRequest("/v1/memories", {
    body: { content: firstMemoryContent, category: "Preferences" },
    cookie: newLogin.cookie,
  });
  assert.equal(firstMemory.status, 201, `Manual memory creation failed with HTTP ${firstMemory.status}.`);
  const firstMemoryId = firstMemory.json?.memory?.id;
  assert.ok(typeof firstMemoryId === "string", "Created memory response did not contain an ID.");
  assert.equal(firstMemory.json?.memory?.origin, "user_written", "Manual memories must be marked user_written.");
  assert.equal(firstMemory.json?.memory?.status, "confirmed", "Manual memories must start confirmed.");

  const firstMemorySearch = await apiRequest(
    `/v1/memories?q=${encodeURIComponent(firstMemoryContent)}`,
    { cookie: newLogin.cookie },
  );
  assert.equal(firstMemorySearch.status, 200, "Memory search failed.");
  assert.ok(
    firstMemorySearch.json?.memories?.some((memory) => memory.id === firstMemoryId),
    "The owner could not find their newly created memory.",
  );

  const preferenceCategoryFilter = await apiRequest(
    "/v1/memories?category=Preferences",
    { cookie: newLogin.cookie },
  );
  assert.equal(preferenceCategoryFilter.status, 200, "Memory category filtering failed.");
  assert.ok(
    preferenceCategoryFilter.json?.memories?.some((memory) => memory.id === firstMemoryId),
    "The Preferences category filter omitted its matching memory.",
  );
  const goalsCategoryFilter = await apiRequest(
    "/v1/memories?category=Goals",
    { cookie: newLogin.cookie },
  );
  assert.equal(goalsCategoryFilter.status, 200, "A second valid category filter failed.");
  assert.ok(
    !goalsCategoryFilter.json?.memories?.some((memory) => memory.id === firstMemoryId),
    "The Goals category filter returned a memory from Preferences.",
  );
  const invalidCategoryFilter = await apiRequest(
    "/v1/memories?category=NotARealCategory",
    { cookie: newLogin.cookie },
  );
  assert.equal(invalidCategoryFilter.status, 400, "The memory API accepted an invalid category filter.");

  const duplicateMemory = await apiRequest("/v1/memories", {
    body: { content: firstMemoryContent, category: "Preferences" },
    cookie: newLogin.cookie,
  });
  assert.equal(duplicateMemory.status, 409, "An exact duplicate memory was not rejected.");
  assert.equal(duplicateMemory.json?.duplicate, true, "Duplicate response did not identify the existing memory.");

  // Near-duplicates are surfaced as review hints, never merged automatically.
  const relatedPhrase = `ORBIT E2E near match ${id}`;
  const relatedSavedContent = `${relatedPhrase}: my daily notes should be short, clear, simple, and easy to find.`;
  const relatedSaved = await apiRequest("/v1/memories", {
    body: { content: relatedSavedContent, category: "Knowledge" },
    cookie: newLogin.cookie,
  });
  assert.equal(relatedSaved.status, 201, "Could not create the saved memory for the near-duplicate test.");
  const relatedSavedId = relatedSaved.json?.memory?.id;
  assert.ok(typeof relatedSavedId === "string", "Saved near-duplicate fixture did not return a memory ID.");

  const relatedCandidateContent = `${relatedPhrase}: my daily notes should stay clear, simple, short, and easy to find.`;
  const relatedCandidateId = runPsql(
    `WITH created AS (
       INSERT INTO orbit.memories
         (user_id, content, category, origin, status, confidence, dedupe_key)
       VALUES (
         ${sqlLiteral(newMe.json.user.id)}::uuid,
         ${sqlLiteral(relatedCandidateContent)},
         'Knowledge',
         'stated',
         'candidate',
         0.8,
         decode(md5(${sqlLiteral("near-" + id)}), 'hex')
       )
       RETURNING id
     )
     SELECT id FROM created`,
  );
  const relatedSearch = await apiRequest(
    `/v1/memories?q=${encodeURIComponent(relatedPhrase)}`,
    { cookie: newLogin.cookie },
  );
  assert.equal(relatedSearch.status, 200, "Near-duplicate memory search failed.");
  const relatedCandidate = relatedSearch.json?.memories?.find((memory) => memory.id === relatedCandidateId);
  assert.ok(relatedCandidate, "The candidate near-duplicate was missing from its owner's memory list.");
  assert.ok(
    relatedCandidate.similar_memories?.some((memory) => memory.id === relatedSavedId && memory.status === "confirmed"),
    "ORBIT did not surface the similar confirmed memory as a review hint.",
  );
  assert.equal(relatedCandidate.status, "candidate", "Showing a near-duplicate hint must not auto-confirm or merge the candidate.");

  const hostileOriginWrite = await apiRequest("/v1/memories", {
    body: { content: `ORBIT E2E hostile-origin marker ${id}` },
    cookie: newLogin.cookie,
    origin: "https://attacker.example",
  });
  assert.equal(hostileOriginWrite.status, 403, "Memory writes accepted an untrusted origin.");

  const hostileMemoryPatch = await apiRequest(`/v1/memories/${firstMemoryId}`, {
    method: "PATCH",
    body: { content: `${firstMemoryContent} attacker mutation` },
    cookie: newLogin.cookie,
    origin: "https://attacker.example",
  });
  assert.equal(hostileMemoryPatch.status, 403, "Memory updates accepted an untrusted origin.");

  const hostileMemoryDelete = await apiRequest(`/v1/memories/${firstMemoryId}`, {
    method: "DELETE",
    cookie: newLogin.cookie,
    origin: "https://attacker.example",
  });
  assert.equal(hostileMemoryDelete.status, 403, "Memory deletion accepted an untrusted origin.");

  const originBulkCandidateId = runPsql(
    `WITH created AS (
       INSERT INTO orbit.memories
         (user_id, content, category, origin, status, confidence, dedupe_key)
       VALUES (
         ${sqlLiteral(newMe.json.user.id)}::uuid,
         ${sqlLiteral(`ORBIT E2E hostile bulk candidate ${id}`)},
         'Projects',
         'stated',
         'candidate',
         0.8,
         decode(md5(${sqlLiteral("bulk-" + id)}), 'hex')
       )
       RETURNING id
     )
     SELECT id FROM created`,
  );
  const hostileMemoryBulk = await apiRequest("/v1/memories/bulk", {
    body: { ids: [originBulkCandidateId], action: "reject" },
    cookie: newLogin.cookie,
    origin: "https://attacker.example",
  });
  assert.equal(hostileMemoryBulk.status, 403, "Bulk memory decisions accepted an untrusted origin.");
  const originBulkCandidateStatus = runPsql(
    `SELECT status FROM orbit.memories WHERE id = ${sqlLiteral(originBulkCandidateId)}::uuid`,
  );
  assert.equal(originBulkCandidateStatus, "candidate", "A blocked bulk request changed memory state.");

  const verifiedAtBeforeEdit = runPsql(
    "SELECT COALESCE(last_verified_at::text, '') FROM orbit.memories WHERE id = " + sqlLiteral(firstMemoryId) + "::uuid",
  );
  const updatedMemoryContent = firstMemoryContent + " after review";
  const updatedMemory = await apiRequest("/v1/memories/" + firstMemoryId, {
    method: "PATCH",
    body: { content: updatedMemoryContent, category: "Goals" },
    cookie: newLogin.cookie,
  });
  assert.equal(updatedMemory.status, 200, "The owner could not update their memory.");
  assert.equal(updatedMemory.json?.memory?.content, updatedMemoryContent, "Updated memory content was not saved.");
  const editedMemoryProvenance = runPsql(
    "SELECT origin || ':' || (user_edited_at IS NOT NULL)::text FROM orbit.memories WHERE id = " + sqlLiteral(firstMemoryId) + "::uuid",
  );
  assert.equal(editedMemoryProvenance, "user_written:true", "Editing a memory did not record user curation separately from its original origin.");
  const verifiedAtAfterEdit = runPsql(
    "SELECT COALESCE(last_verified_at::text, '') FROM orbit.memories WHERE id = " + sqlLiteral(firstMemoryId) + "::uuid",
  );
  assert.equal(verifiedAtAfterEdit, verifiedAtBeforeEdit, "Editing content/category incorrectly changed the fact-verification timestamp.");

  const explicitlyConfirmed = await apiRequest("/v1/memories/" + originBulkCandidateId, {
    method: "PATCH",
    body: { status: "confirmed" },
    cookie: newLogin.cookie,
  });
  assert.equal(explicitlyConfirmed.status, 200, "The owner could not explicitly confirm an extracted candidate.");
  const explicitVerification = runPsql(
    "SELECT status || ':' || (last_verified_at IS NOT NULL)::text FROM orbit.memories WHERE id = " + sqlLiteral(originBulkCandidateId) + "::uuid",
  );
  assert.equal(explicitVerification, "confirmed:true", "Explicit confirmation did not record a verification timestamp.");

  // A second verified account must not be able to search, edit or delete the first user's memory.
  const secondEmail = `orbit-e2e-second-${id}@example.test`;
  const secondSignup = await apiRequest("/api/auth/sign-up/email", {
    body: { name: "ORBIT E2E Second User", email: secondEmail, password: oldPassword },
    ip: "198.51.100.30",
  });
  assert.ok(secondSignup.ok, `Second-user signup failed with HTTP ${secondSignup.status}.`);

  const secondVerificationMessage = await waitForMessage(
    (message) => message.toLowerCase().includes(secondEmail) && message.includes("Verify your ORBIT email"),
    "second-user email-verification",
  );
  const secondVerificationToken = tokenFromMessage(secondVerificationMessage, "second-user verification");
  const secondVerified = await apiRequest(
    `/api/auth/verify-email?token=${encodeURIComponent(secondVerificationToken)}`,
    { method: "GET", ip: "198.51.100.31" },
  );
  assert.ok(
    secondVerified.ok || [301, 302, 303, 307, 308].includes(secondVerified.status),
    `Second-user verification failed with HTTP ${secondVerified.status}.`,
  );

  const secondLogin = await apiRequest("/api/auth/sign-in/email", {
    body: { email: secondEmail, password: oldPassword },
    ip: "198.51.100.31",
  });
  assert.ok(secondLogin.ok && secondLogin.cookie, "Second verified user could not sign in.");
  const secondMe = await apiRequest("/v1/me", { cookie: secondLogin.cookie });
  assert.equal(secondMe.status, 200, "Second user's session was not accepted.");

  // Manual conflict records are owner-scoped and never merge or choose a winner.
  const conflictMemoryContent = `ORBIT E2E competing fact ${id}: archived notes belong in yearly folders.`;
  const conflictMemory = await apiRequest("/v1/memories", {
    body: { content: conflictMemoryContent, category: "Decisions" },
    cookie: newLogin.cookie,
  });
  assert.equal(conflictMemory.status, 201, "Could not create a second memory for manual conflict review.");
  const conflictMemoryId = conflictMemory.json?.memory?.id;
  assert.ok(typeof conflictMemoryId === "string", "Second conflict memory did not return an ID.");

  const hostileConflictCreate = await apiRequest("/v1/memory-conflicts", {
    body: { memoryIds: [conflictMemoryId, firstMemoryId], kind: "conflict" },
    cookie: newLogin.cookie,
    origin: "https://attacker.example",
  });
  assert.equal(hostileConflictCreate.status, 403, "A cross-origin request created a memory conflict.");

  const createdConflict = await apiRequest("/v1/memory-conflicts", {
    body: { memoryIds: [conflictMemoryId, firstMemoryId], kind: "conflict" },
    cookie: newLogin.cookie,
  });
  assert.equal(createdConflict.status, 201, "The owner could not record a memory conflict.");
  assert.equal(createdConflict.json?.conflict?.kind, "conflict", "The conflict kind was not preserved.");

  const ownerConflictList = await apiRequest("/v1/memory-conflicts", { cookie: newLogin.cookie });
  assert.equal(ownerConflictList.status, 200, "The owner could not view their unresolved conflicts.");
  assert.ok(
    ownerConflictList.json?.conflicts?.some((item) =>
      item.memory_a_content && item.memory_b_content &&
      [item.memory_a, item.memory_b].includes(firstMemoryId) &&
      [item.memory_a, item.memory_b].includes(conflictMemoryId)
    ),
    "The owner could not see both memories in their manual conflict record.",
  );

  const crossUserConflictList = await apiRequest("/v1/memory-conflicts", { cookie: secondLogin.cookie });
  assert.equal(crossUserConflictList.status, 200, "Second user's conflict list failed.");
  assert.equal(crossUserConflictList.json?.conflicts?.length, 0, "A second user could see another user's conflict record.");
  const crossUserConflictCreate = await apiRequest("/v1/memory-conflicts", {
    body: { memoryIds: [firstMemoryId, conflictMemoryId], kind: "duplicate" },
    cookie: secondLogin.cookie,
  });
  assert.equal(crossUserConflictCreate.status, 404, "A second user could create a relationship between another user's memories.");
  const crossUserConflictResolve = await apiRequest("/v1/memory-conflicts/resolve", {
    method: "POST",
    body: { memoryIds: [firstMemoryId, conflictMemoryId] },
    cookie: secondLogin.cookie,
  });
  assert.equal(crossUserConflictResolve.status, 404, "A second user could resolve another user's conflict.");

  const hostileConflictResolve = await apiRequest("/v1/memory-conflicts/resolve", {
    method: "POST",
    body: { memoryIds: [firstMemoryId, conflictMemoryId] },
    cookie: newLogin.cookie,
    origin: "https://attacker.example",
  });
  assert.equal(hostileConflictResolve.status, 403, "An untrusted origin could resolve a memory conflict.");

  const reviewedConflict = await apiRequest("/v1/memory-conflicts/resolve", {
    method: "POST",
    body: { memoryIds: [firstMemoryId, conflictMemoryId] },
    cookie: newLogin.cookie,
  });
  assert.equal(reviewedConflict.status, 200, "The owner could not mark a reviewed conflict.");
  const conflictsAfterReview = await apiRequest("/v1/memory-conflicts", { cookie: newLogin.cookie });
  assert.equal(
    conflictsAfterReview.json?.conflicts?.some((item) =>
      [item.memory_a, item.memory_b].includes(firstMemoryId) &&
      [item.memory_a, item.memory_b].includes(conflictMemoryId)
    ),
    false,
    "A reviewed conflict remained in the unresolved list.",
  );

  const reopenedAsDuplicate = await apiRequest("/v1/memory-conflicts", {
    body: { memoryIds: [firstMemoryId, conflictMemoryId], kind: "duplicate" },
    cookie: newLogin.cookie,
  });
  assert.equal(reopenedAsDuplicate.status, 201, "The owner could not reopen a reviewed pair as a possible duplicate.");
  assert.equal(reopenedAsDuplicate.json?.conflict?.kind, "duplicate", "Reopened memory relationship lost its new kind.");
  const duplicateConflictReview = await apiRequest("/v1/memory-conflicts", { cookie: newLogin.cookie });
  assert.ok(
    duplicateConflictReview.json?.conflicts?.some((item) => item.kind === "duplicate" &&
      [item.memory_a, item.memory_b].includes(firstMemoryId) &&
      [item.memory_a, item.memory_b].includes(conflictMemoryId)),
    "Updating a relationship did not reopen it for the owner's review.",
  );
  const duplicateConflictResolved = await apiRequest("/v1/memory-conflicts/resolve", {
    method: "POST",
    body: { memoryIds: [firstMemoryId, conflictMemoryId] },
    cookie: newLogin.cookie,
  });
  assert.equal(duplicateConflictResolved.status, 200, "The owner could not clear the reopened duplicate review.");

  const secondUserSearch = await apiRequest(
    `/v1/memories?q=${encodeURIComponent(updatedMemoryContent)}`,
    { cookie: secondLogin.cookie },
  );
  assert.equal(secondUserSearch.status, 200, "Second user's memory search failed.");
  assert.ok(
    !secondUserSearch.json?.memories?.some((memory) => memory.id === firstMemoryId),
    "A second user could read another user's memory.",
  );

  const crossUserPatch = await apiRequest(`/v1/memories/${firstMemoryId}`, {
    method: "PATCH",
    body: { content: "Cross-user edit attempt" },
    cookie: secondLogin.cookie,
  });
  assert.equal(crossUserPatch.status, 404, "A second user could edit another user's memory.");

  const crossUserDelete = await apiRequest(`/v1/memories/${firstMemoryId}`, {
    method: "DELETE",
    cookie: secondLogin.cookie,
  });
  assert.equal(crossUserDelete.status, 404, "A second user could delete another user's memory.");

  // Identical content is allowed for another owner: dedupe is tenant-scoped.
  const secondUsersMemory = await apiRequest("/v1/memories", {
    body: { content: updatedMemoryContent, category: "Preferences" },
    cookie: secondLogin.cookie,
  });
  assert.equal(secondUsersMemory.status, 201, "Memory deduplication incorrectly crossed user boundaries.");
  const secondUsersMemoryId = secondUsersMemory.json?.memory?.id;
  assert.ok(secondUsersMemoryId && secondUsersMemoryId !== firstMemoryId, "Tenant-scoped duplicate memory did not receive its own ID.");

  const ownerDelete = await apiRequest(`/v1/memories/${firstMemoryId}`, {
    method: "DELETE",
    cookie: newLogin.cookie,
  });
  assert.equal(ownerDelete.status, 204, "The owner could not delete their own memory.");

  // A person may intentionally write the same information again. Tombstones
  // suppress automatic extraction, not an explicit new user-written memory.
  const manualRecreate = await apiRequest("/v1/memories", {
    body: { content: updatedMemoryContent, category: "Goals" },
    cookie: newLogin.cookie,
  });
  assert.equal(manualRecreate.status, 201, "The owner could not intentionally recreate a deleted user-written memory.");
  const manualRecreateId = manualRecreate.json?.memory?.id;
  assert.ok(manualRecreateId && manualRecreateId !== firstMemoryId, "Recreated user-written memory did not receive a new ID.");

  const ownerSearchAfterDelete = await apiRequest(
    `/v1/memories?q=${encodeURIComponent(updatedMemoryContent)}`,
    { cookie: newLogin.cookie },
  );
  assert.equal(ownerSearchAfterDelete.status, 200, "Memory search after recreation failed.");
  assert.ok(
    ownerSearchAfterDelete.json?.memories?.some((memory) => memory.id === manualRecreateId),
    "An intentionally recreated memory was not visible to its owner.",
  );

  const secondUserStillHasMemory = await apiRequest(
    `/v1/memories?q=${encodeURIComponent(updatedMemoryContent)}`,
    { cookie: secondLogin.cookie },
  );
  assert.ok(
    secondUserStillHasMemory.json?.memories?.some((memory) => memory.id === secondUsersMemoryId),
    "Deleting one user's memory affected another user's identical memory.",
  );

  // Prove a filesystem failure does not create a database source row.
  const secondUserId = secondMe.json?.user?.id;
  assert.ok(typeof secondUserId === "string", "Second user's ID was missing from /v1/me.");
  const storageBlocker = join(storageRoot, secondUserId);
  await writeFile(storageBlocker, "This file deliberately blocks the user storage directory.");
  const failedStorageUpload = await uploadFileRequest(
    "blocked.txt",
    Buffer.from("This upload must fail before database persistence."),
    secondLogin.cookie,
    `orbit-storage-failure-${id}`,
  );
  assert.equal(failedStorageUpload.status, 500, "A failed private storage write did not return a server error.");
  const failedStorageSourceCount = Number(runPsql(
    `SELECT count(*) FROM orbit.sources WHERE user_id = ${sqlLiteral(secondUserId)}`,
  ));
  assert.equal(failedStorageSourceCount, 0, "A failed storage write left a database source row.");
  await rm(storageBlocker, { force: true });

  // Invalid file types/signatures/text and the exact configured size boundary
  // must be rejected or accepted before any import is persisted.
  const invalidExtension = await uploadFileRequest(
    "archive.zip", Buffer.from("not a supported file"), newLogin.cookie, `orbit-upload-type-${id}`,
  );
  assert.equal(invalidExtension.status, 415, "The upload route accepted an unsupported file extension.");

  const invalidPdf = await uploadFileRequest(
    "not-a-pdf.pdf", Buffer.from("plain text, not a PDF"), newLogin.cookie, `orbit-upload-pdf-${id}`,
  );
  assert.equal(invalidPdf.status, 415, "The upload route accepted a PDF with invalid signature bytes.");

  const invalidUtf8 = await uploadFileRequest(
    "invalid.txt", Buffer.from([0xc3, 0x28]), newLogin.cookie, `orbit-upload-utf8-${id}`,
  );
  assert.equal(invalidUtf8.status, 415, "The upload route accepted invalid UTF-8.");

  const overLimit = await uploadFileRequest(
    "too-large.txt", Buffer.alloc(1025, 0x20), newLogin.cookie, `orbit-upload-size-${id}`,
  );
  assert.equal(overLimit.status, 413, "The upload route accepted a file larger than the configured limit.");

  const exactlyAtLimit = Buffer.alloc(1024, 0x20);
  exactlyAtLimit.write("ORBIT upload E2E file", 0, "utf8");
  const uploadKey = `orbit-upload-${id}`;
  const hostileOriginUpload = await uploadFileRequest(
    "hostile.txt",
    Buffer.from("This upload should be blocked by the origin check."),
    newLogin.cookie,
    `orbit-hostile-upload-${id}`,
    "https://attacker.example",
  );
  assert.equal(hostileOriginUpload.status, 403, "The upload route accepted an untrusted origin.");

  const firstUpload = await uploadFileRequest("memory.txt", exactlyAtLimit, newLogin.cookie, uploadKey);
  assert.equal(firstUpload.status, 202, `A valid file at the configured size limit was rejected: ${firstUpload.text.slice(0, 500)}`);
  const importId = firstUpload.json?.import?.id;
  assert.ok(typeof importId === "string", "A successful file upload did not return an import ID.");

  const duplicateUpload = await uploadFileRequest("memory.txt", exactlyAtLimit, newLogin.cookie, uploadKey);
  assert.equal(duplicateUpload.status, 200, "An identical upload with the same idempotency key was not recognized.");
  assert.equal(duplicateUpload.json?.import?.id, importId, "An identical retry created a second import.");

  const conflictingUpload = await uploadFileRequest(
    "memory.txt",
    Buffer.from("A different file using the same idempotency key."),
    newLogin.cookie,
    uploadKey,
  );
  assert.equal(conflictingUpload.status, 409, "A reused upload key with different file content was not rejected.");

  const sourceStorageKey = runPsql(
    `SELECT storage_key FROM orbit.sources WHERE user_id = ${sqlLiteral(newMe.json.user.id)} AND import_id = ${sqlLiteral(importId)} LIMIT 1`,
  );
  assert.ok(sourceStorageKey, "The accepted upload did not create a source storage key.");
  const storedSourcePath = join(storageRoot, ...sourceStorageKey.split("/"));
  assert.deepEqual(
    await readFile(storedSourcePath),
    exactlyAtLimit,
    "The private source file did not match the uploaded bytes.",
  );

  const deletedImport = await apiRequest(`/v1/imports/${importId}`, {
    method: "DELETE",
    cookie: newLogin.cookie,
  });
  assert.equal(deletedImport.status, 202, "The owner could not delete their imported file.");

  // Verify pasted-text imports, source provenance, idempotency and consent revocation.
  const pastedText = `ORBIT E2E pasted text ${id}. This sentence is retained as source provenance.`;
  const textImportKey = `orbit-text-import-${id}`;
  const textImport = await apiRequest("/v1/imports/text", {
    body: { title: "ORBIT E2E notes", text: pastedText, confirmAiProcessing: true },
    cookie: newLogin.cookie,
    headers: { "Idempotency-Key": textImportKey },
  });
  assert.equal(textImport.status, 202, `Pasted-text import failed: ${textImport.text.slice(0, 400)}`);
  const textImportId = textImport.json?.import?.id;
  assert.ok(typeof textImportId === "string", "Pasted-text import returned no import ID.");

  const duplicateTextImport = await apiRequest("/v1/imports/text", {
    body: { title: "ORBIT E2E notes", text: pastedText, confirmAiProcessing: true },
    cookie: newLogin.cookie,
    headers: { "Idempotency-Key": textImportKey },
  });
  assert.equal(duplicateTextImport.status, 200, "An identical pasted-text retry was not idempotent.");
  assert.equal(duplicateTextImport.json?.import?.id, textImportId, "Pasted-text retry created a second import.");

  const conflictingTextImport = await apiRequest("/v1/imports/text", {
    body: { title: "ORBIT E2E notes", text: pastedText + " changed", confirmAiProcessing: true },
    cookie: newLogin.cookie,
    headers: { "Idempotency-Key": textImportKey },
  });
  assert.equal(conflictingTextImport.status, 409, "Different pasted text reused an idempotency key.");

  const unconsentedTextImport = await apiRequest("/v1/imports/text", {
    body: { title: "No consent", text: "This should not be processed.", confirmAiProcessing: false },
    cookie: newLogin.cookie,
    headers: { "Idempotency-Key": `orbit-text-no-consent-${id}` },
  });
  assert.equal(unconsentedTextImport.status, 400, "Pasted-text import accepted missing AI-processing consent.");

  const hostileTextImport = await apiRequest("/v1/imports/text", {
    body: { title: "Hostile origin", text: "This request should be rejected.", confirmAiProcessing: true },
    cookie: newLogin.cookie,
    origin: "https://attacker.example",
    headers: { "Idempotency-Key": `orbit-text-hostile-origin-${id}` },
  });
  assert.equal(hostileTextImport.status, 403, "Pasted-text import accepted an untrusted origin.");

  const sourceAndPassage = runPsql(
    `SELECT s.id || ':' || p.id
     FROM orbit.sources s
     JOIN orbit.source_passages p ON p.source_id = s.id AND p.user_id = s.user_id
     WHERE s.user_id = ${sqlLiteral(newMe.json.user.id)}
       AND s.import_id = ${sqlLiteral(textImportId)}
     ORDER BY p.id LIMIT 1`,
  );
  const [textSourceId, textPassageId] = sourceAndPassage.split(":");
  assert.ok(textSourceId && textPassageId, "Pasted text did not produce a source passage.");
  const passageView = await apiRequest(
    `/v1/sources/${textSourceId}/passages/${textPassageId}`,
    { cookie: newLogin.cookie },
  );
  assert.equal(passageView.status, 200, "The owner could not inspect the pasted-text source passage.");
  assert.ok(passageView.json?.source?.text_excerpt?.includes(pastedText), "Source inspection did not return the original pasted text.");

  const hostileSourceDelete = await apiRequest(`/v1/sources/${textSourceId}`, {
    method: "DELETE",
    cookie: newLogin.cookie,
    origin: "https://attacker.example",
  });
  assert.equal(hostileSourceDelete.status, 403, "Source deletion accepted an untrusted origin.");

  const textImportList = await apiRequest("/v1/imports", { cookie: newLogin.cookie });
  assert.ok(
    textImportList.json?.imports?.some((item) => item.id === textImportId && item.sourceCount === 1),
    "The import history did not include the pasted-text import.",
  );

  const sourceDelete = await apiRequest(`/v1/sources/${textSourceId}`, {
    method: "DELETE",
    cookie: newLogin.cookie,
  });
  assert.equal(sourceDelete.status, 202, "The owner could not delete a pasted-text source.");
  const deletedPassageRead = await apiRequest(
    `/v1/sources/${textSourceId}/passages/${textPassageId}`,
    { cookie: newLogin.cookie },
  );
  assert.equal(deletedPassageRead.status, 404, "A deleted source passage remained accessible.");
  const remainingSourcesAfterSourceDelete = Number(runPsql(
    `SELECT count(*) FROM orbit.sources WHERE id = ${sqlLiteral(textSourceId)}`,
  ));
  assert.equal(remainingSourcesAfterSourceDelete, 0, "Source deletion left its source row behind.");

  const hostileImportDelete = await apiRequest(`/v1/imports/${textImportId}`, {
    method: "DELETE",
    cookie: newLogin.cookie,
    origin: "https://attacker.example",
  });
  assert.equal(hostileImportDelete.status, 403, "Import deletion accepted an untrusted origin.");

  const deletedTextImport = await apiRequest(`/v1/imports/${textImportId}`, {
    method: "DELETE",
    cookie: newLogin.cookie,
  });
  assert.equal(deletedTextImport.status, 202, "Pasted-text import deletion failed.");
  const deletedTextImportRead = await apiRequest(`/v1/imports/${textImportId}`, { cookie: newLogin.cookie });
  assert.equal(deletedTextImportRead.status, 404, "Deleted pasted text remained in import history.");
  const remainingTextSources = Number(runPsql(
    `SELECT count(*) FROM orbit.sources WHERE import_id = ${sqlLiteral(textImportId)}`,
  ));
  assert.equal(remainingTextSources, 0, "Deleting pasted text left source rows behind.");

  // Source deletion removes untouched candidates but must retain user
  // edits, confirmations and explicit rejection decisions (including tombstones).
  const curatedImportId = randomUUID();
  const curatedSourceId = randomUUID();
  const curatedPassageId = randomUUID();
  const editedExtractedMemoryId = randomUUID();
  const confirmedExtractedMemoryId = randomUUID();
  const unreviewedExtractedMemoryId = randomUUID();
  const rejectedExtractedMemoryId = randomUUID();
  const editedExtractedContent = "ORBIT E2E curated extracted context " + id + ": I prefer concise project notes.";
  const confirmedExtractedContent = "ORBIT E2E confirmed extracted context " + id + ": keep project records organised.";
  const unreviewedExtractedContent = "ORBIT E2E unreviewed extracted context " + id + ": a temporary note.";
  const rejectedExtractedContent = "ORBIT E2E rejected extracted context " + id + ": do not keep this suggestion.";
  const ownerIdSql = sqlLiteral(newMe.json.user.id) + "::uuid";
  runPsql(
    "INSERT INTO orbit.imports (id, user_id, idempotency_key, status) VALUES (" +
      sqlLiteral(curatedImportId) + "::uuid, " + ownerIdSql + ", " + sqlLiteral("curated-source-delete-" + id) + ", 'ready_for_review');" +
    " INSERT INTO orbit.sources (id, user_id, import_id, title, mime_type, storage_key, content_hash) VALUES (" +
      sqlLiteral(curatedSourceId) + "::uuid, " + ownerIdSql + ", " + sqlLiteral(curatedImportId) + "::uuid, 'Curated source', 'text/plain', " +
      sqlLiteral("inline-text:" + curatedSourceId) + ", decode(md5('curated-source'), 'hex')) ;" +
    " INSERT INTO orbit.source_passages (id, user_id, source_id, locator, text_excerpt, content_hash, dedupe_key) VALUES (" +
      sqlLiteral(curatedPassageId) + "::uuid, " + ownerIdSql + ", " + sqlLiteral(curatedSourceId) + "::uuid, '{}'::jsonb, 'Source text for curation lifecycle testing.', " +
      "decode(md5('curated-passage'), 'hex'), decode(md5('curated-passage-dedupe'), 'hex'));" +
    " INSERT INTO orbit.memories (id, user_id, content, category, origin, status, confidence, dedupe_key) VALUES " +
      "(" + sqlLiteral(editedExtractedMemoryId) + "::uuid, " + ownerIdSql + ", " + sqlLiteral(editedExtractedContent) + ", 'Preferences', 'stated', 'candidate', 0.99, decode(md5(" + sqlLiteral("edited-" + id) + "), 'hex'))," +
      "(" + sqlLiteral(confirmedExtractedMemoryId) + "::uuid, " + ownerIdSql + ", " + sqlLiteral(confirmedExtractedContent) + ", 'Knowledge', 'stated', 'candidate', 0.98, decode(md5(" + sqlLiteral("confirmed-" + id) + "), 'hex'))," +
      "(" + sqlLiteral(unreviewedExtractedMemoryId) + "::uuid, " + ownerIdSql + ", " + sqlLiteral(unreviewedExtractedContent) + ", 'Personal', 'inferred', 'candidate', 0.70, decode(md5(" + sqlLiteral("unreviewed-" + id) + "), 'hex'))," +
      "(" + sqlLiteral(rejectedExtractedMemoryId) + "::uuid, " + ownerIdSql + ", " + sqlLiteral(rejectedExtractedContent) + ", 'Knowledge', 'stated', 'candidate', 0.89, decode(md5(" + sqlLiteral("rejected-" + id) + "), 'hex'));" +
    " INSERT INTO orbit.memory_sources (user_id, memory_id, source_passage_id) VALUES " +
      "(" + ownerIdSql + ", " + sqlLiteral(editedExtractedMemoryId) + "::uuid, " + sqlLiteral(curatedPassageId) + "::uuid)," +
      "(" + ownerIdSql + ", " + sqlLiteral(confirmedExtractedMemoryId) + "::uuid, " + sqlLiteral(curatedPassageId) + "::uuid)," +
      "(" + ownerIdSql + ", " + sqlLiteral(unreviewedExtractedMemoryId) + "::uuid, " + sqlLiteral(curatedPassageId) + "::uuid)," +
      "(" + ownerIdSql + ", " + sqlLiteral(rejectedExtractedMemoryId) + "::uuid, " + sqlLiteral(curatedPassageId) + "::uuid);"
  );
  const editedExtracted = await apiRequest("/v1/memories/" + editedExtractedMemoryId, {
    method: "PATCH",
    body: { content: editedExtractedContent + " edited by the user", category: "Goals" },
    cookie: newLogin.cookie,
  });
  assert.equal(editedExtracted.status, 200, "Could not edit source-derived context before source deletion.");
  assert.equal(editedExtracted.json?.memory?.origin, "stated", "Editing extracted context rewrote its original source origin.");
  assert.ok(editedExtracted.json?.memory?.user_edited_at, "Editing extracted context did not record user curation.");
  assert.equal(editedExtracted.json?.memory?.last_verified_at, null, "Editing an unconfirmed candidate incorrectly marked it verified.");
  const confirmedExtracted = await apiRequest("/v1/memories/" + confirmedExtractedMemoryId, {
    method: "PATCH",
    body: { status: "confirmed" },
    cookie: newLogin.cookie,
  });
  assert.equal(confirmedExtracted.status, 200, "Could not confirm source-derived context before source deletion.");
  const rejectedExtracted = await apiRequest("/v1/memories/" + rejectedExtractedMemoryId, {
    method: "PATCH",
    body: { status: "rejected" },
    cookie: newLogin.cookie,
  });
  assert.equal(rejectedExtracted.status, 200, "Could not reject source-derived context before source deletion.");
  const rejectedTombstoneBeforeDelete = runPsql(
    "SELECT count(*) FROM orbit.memory_tombstones WHERE user_id = " + ownerIdSql +
    " AND dedupe_key = (SELECT dedupe_key FROM orbit.memories WHERE id = " + sqlLiteral(rejectedExtractedMemoryId) + "::uuid)",
  );
  assert.equal(rejectedTombstoneBeforeDelete, "1", "Rejecting source-derived context did not persist its re-extraction suppression tombstone.");
  const curatedImportDelete = await apiRequest("/v1/imports/" + curatedImportId, {
    method: "DELETE",
    cookie: newLogin.cookie,
  });
  assert.equal(curatedImportDelete.status, 202, "Could not delete the curated-context test import.");
  const curatedMemoryState = runPsql(
    "SELECT count(*) FILTER (WHERE id = " + sqlLiteral(editedExtractedMemoryId) + "::uuid)::text || ':' || " +
    "count(*) FILTER (WHERE id = " + sqlLiteral(confirmedExtractedMemoryId) + "::uuid)::text || ':' || " +
    "count(*) FILTER (WHERE id = " + sqlLiteral(unreviewedExtractedMemoryId) + "::uuid)::text || ':' || " +
    "count(*) FILTER (WHERE id = " + sqlLiteral(rejectedExtractedMemoryId) + "::uuid)::text " +
    "FROM orbit.memories WHERE id IN (" + sqlLiteral(editedExtractedMemoryId) + "::uuid, " +
      sqlLiteral(confirmedExtractedMemoryId) + "::uuid, " + sqlLiteral(unreviewedExtractedMemoryId) + "::uuid, " +
      sqlLiteral(rejectedExtractedMemoryId) + "::uuid)",
  );
  assert.equal(curatedMemoryState, "1:1:0:1", "Source deletion did not preserve edited, confirmed and rejected context while removing an unreviewed suggestion.");
  const rejectedStateAfterDelete = runPsql(
    "SELECT status || ':' || (SELECT count(*)::text FROM orbit.memory_tombstones WHERE user_id = " + ownerIdSql +
    " AND dedupe_key = m.dedupe_key) FROM orbit.memories m WHERE id = " + sqlLiteral(rejectedExtractedMemoryId) + "::uuid",
  );
  assert.equal(rejectedStateAfterDelete, "rejected:1", "Source deletion removed a rejected decision or its re-extraction suppression tombstone.");
  const curatedSourceResidue = runPsql(
    "SELECT (SELECT count(*) FROM orbit.sources WHERE id = " + sqlLiteral(curatedSourceId) + "::uuid)::text || ':' || " +
    "(SELECT count(*) FROM orbit.source_passages WHERE id = " + sqlLiteral(curatedPassageId) + "::uuid)::text || ':' || " +
    "(SELECT count(*) FROM orbit.memory_sources WHERE source_passage_id = " + sqlLiteral(curatedPassageId) + "::uuid)::text",
  );
  assert.equal(curatedSourceResidue, "0:0:0", "Source deletion retained source text, passages or stale provenance links.");

  // The single-source deletion endpoint must apply the same review-state rule:
  // preserve an explicit rejection and its tombstone, but remove a candidate.
  const rejectedSourceImportId = randomUUID();
  const rejectedSourceId = randomUUID();
  const rejectedSourcePassageId = randomUUID();
  const sourceRejectedMemoryId = randomUUID();
  const sourceCandidateMemoryId = randomUUID();
  const sourceRejectedContent = "ORBIT E2E source deletion rejected context " + id + ": this proposal was rejected.";
  const sourceCandidateContent = "ORBIT E2E source deletion candidate context " + id + ": this proposal is unreviewed.";
  runPsql(
    "INSERT INTO orbit.imports (id, user_id, idempotency_key, status) VALUES (" +
      sqlLiteral(rejectedSourceImportId) + "::uuid, " + ownerIdSql + ", " + sqlLiteral("rejected-source-delete-" + id) + ", 'ready_for_review');" +
    " INSERT INTO orbit.sources (id, user_id, import_id, title, mime_type, storage_key, content_hash) VALUES (" +
      sqlLiteral(rejectedSourceId) + "::uuid, " + ownerIdSql + ", " + sqlLiteral(rejectedSourceImportId) + "::uuid, 'Rejected source', 'text/plain', " +
      sqlLiteral("inline-text:" + rejectedSourceId) + ", decode(md5('rejected-source'), 'hex'));" +
    " INSERT INTO orbit.source_passages (id, user_id, source_id, locator, text_excerpt, content_hash, dedupe_key) VALUES (" +
      sqlLiteral(rejectedSourcePassageId) + "::uuid, " + ownerIdSql + ", " + sqlLiteral(rejectedSourceId) + "::uuid, '{}'::jsonb, 'Source text for rejected decision lifecycle testing.', " +
      "decode(md5('rejected-source-passage'), 'hex'), decode(md5('rejected-source-passage-dedupe'), 'hex'));" +
    " INSERT INTO orbit.memories (id, user_id, content, category, origin, status, confidence, dedupe_key) VALUES " +
      "(" + sqlLiteral(sourceRejectedMemoryId) + "::uuid, " + ownerIdSql + ", " + sqlLiteral(sourceRejectedContent) + ", 'Knowledge', 'stated', 'candidate', 0.88, decode(md5(" + sqlLiteral("source-rejected-" + id) + "), 'hex'))," +
      "(" + sqlLiteral(sourceCandidateMemoryId) + "::uuid, " + ownerIdSql + ", " + sqlLiteral(sourceCandidateContent) + ", 'Personal', 'inferred', 'candidate', 0.65, decode(md5(" + sqlLiteral("source-candidate-" + id) + "), 'hex'));" +
    " INSERT INTO orbit.memory_sources (user_id, memory_id, source_passage_id) VALUES " +
      "(" + ownerIdSql + ", " + sqlLiteral(sourceRejectedMemoryId) + "::uuid, " + sqlLiteral(rejectedSourcePassageId) + "::uuid)," +
      "(" + ownerIdSql + ", " + sqlLiteral(sourceCandidateMemoryId) + "::uuid, " + sqlLiteral(rejectedSourcePassageId) + "::uuid);"
  );
  const sourceRejected = await apiRequest("/v1/memories/" + sourceRejectedMemoryId, {
    method: "PATCH",
    body: { status: "rejected" },
    cookie: newLogin.cookie,
  });
  assert.equal(sourceRejected.status, 200, "Could not reject context before deleting its only source.");
  const sourceRejectedTombstone = runPsql(
    "SELECT count(*) FROM orbit.memory_tombstones WHERE user_id = " + ownerIdSql +
    " AND dedupe_key = (SELECT dedupe_key FROM orbit.memories WHERE id = " + sqlLiteral(sourceRejectedMemoryId) + "::uuid)",
  );
  assert.equal(sourceRejectedTombstone, "1", "The source-deletion rejection fixture did not create a suppression tombstone.");
  const sourceDeleteOutcome = await apiRequest("/v1/sources/" + rejectedSourceId, {
    method: "DELETE",
    cookie: newLogin.cookie,
  });
  assert.equal(sourceDeleteOutcome.status, 202, "Could not delete a source containing rejected and unreviewed context.");
  const sourceDeleteMemoryState = runPsql(
    "SELECT count(*) FILTER (WHERE id = " + sqlLiteral(sourceRejectedMemoryId) + "::uuid)::text || ':' || " +
    "count(*) FILTER (WHERE id = " + sqlLiteral(sourceCandidateMemoryId) + "::uuid)::text " +
    "FROM orbit.memories WHERE id IN (" + sqlLiteral(sourceRejectedMemoryId) + "::uuid, " +
    sqlLiteral(sourceCandidateMemoryId) + "::uuid)",
  );
  assert.equal(sourceDeleteMemoryState, "1:0", "Single-source deletion erased a rejected decision or retained an unreviewed candidate.");
  const sourceRejectedAfterDelete = runPsql(
    "SELECT status || ':' || (SELECT count(*)::text FROM orbit.memory_tombstones WHERE user_id = " + ownerIdSql +
    " AND dedupe_key = m.dedupe_key) FROM orbit.memories m WHERE id = " + sqlLiteral(sourceRejectedMemoryId) + "::uuid",
  );
  assert.equal(sourceRejectedAfterDelete, "rejected:1", "Single-source deletion removed the rejected decision or its suppression tombstone.");
  const sourceDeleteImport = await apiRequest("/v1/imports/" + rejectedSourceImportId, {
    method: "DELETE",
    cookie: newLogin.cookie,
  });
  assert.equal(sourceDeleteImport.status, 202, "Could not delete the import after its source had been removed.");

  const pendingText = `ORBIT E2E consent revocation ${id}. This import must not reach the AI provider.`;
  const pendingTextImport = await apiRequest("/v1/imports/text", {
    body: { title: "Consent revocation test", text: pendingText, confirmAiProcessing: true },
    cookie: newLogin.cookie,
    headers: { "Idempotency-Key": `orbit-consent-revoke-${id}` },
  });
  assert.equal(pendingTextImport.status, 202, "Could not create a queued import for the consent-revocation test.");
  const pendingTextImportId = pendingTextImport.json?.import?.id;
  const hostileConsentRevocation = await apiRequest("/v1/ai-processing-consent", {
    method: "DELETE",
    cookie: newLogin.cookie,
    origin: "https://attacker.example",
  });
  assert.equal(hostileConsentRevocation.status, 403, "AI-processing consent revocation accepted an untrusted origin.");

  const consentRevoked = await apiRequest("/v1/ai-processing-consent", {
    method: "DELETE",
    cookie: newLogin.cookie,
  });
  assert.equal(consentRevoked.status, 200, "AI-processing consent revocation failed.");
  assert.equal(consentRevoked.json?.revoked, true, "The existing AI-processing consent was not revoked.");
  const pendingImportState = await apiRequest(`/v1/imports/${pendingTextImportId}`, { cookie: newLogin.cookie });
  assert.equal(pendingImportState.json?.import?.status, "failed", "Consent revocation did not stop the pending import.");
  const pendingAttemptStatus = runPsql(
    `SELECT status FROM orbit.processing_attempts WHERE import_id = ${sqlLiteral(pendingTextImportId)} LIMIT 1`,
  );
  assert.equal(pendingAttemptStatus, "cancelled", "Consent revocation left the pending extraction attempt active.");

  // Simulate an abrupt worker exit after it claimed the file-purge records.
  const expectedPurgeCount = Number(runPsql(
    `SELECT count(*) FROM orbit.file_purges WHERE user_id = ${sqlLiteral(newMe.json.user.id)}`,
  ));
  assert.equal(expectedPurgeCount, 3, "The upload retry/conflict and source deletion did not each create a durable purge record.");
  const markedStale = Number(runPsql(
    `WITH stale AS (
       UPDATE orbit.file_purges
       SET status = 'running', updated_at = now() - interval '16 minutes'
       WHERE user_id = ${sqlLiteral(newMe.json.user.id)} AND status <> 'completed'
       RETURNING 1
     )
     SELECT count(*) FROM stale`,
  ));
  assert.equal(markedStale, expectedPurgeCount, "Could not prepare the stale purge state for restart recovery.");

  worker = spawn(process.execPath, ["apps/worker/dist/worker.js"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      NODE_ENV: "test",
      ORBIT_STORAGE_DIR: storageRoot,
      ...aiProviderEnv,
      ...parserSandboxEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  worker.stdout.setEncoding("utf8").on("data", (chunk) => { workerOutput += chunk; });
  worker.stderr.setEncoding("utf8").on("data", (chunk) => { workerOutput += chunk; });
  await waitForWorker(worker, () => workerOutput);
  await waitForSourcePurges(worker, () => workerOutput, newMe.json.user.id, expectedPurgeCount);

  const purgedStorageKeys = runPsql(
    `SELECT storage_key FROM orbit.file_purges WHERE user_id = ${sqlLiteral(newMe.json.user.id)} ORDER BY created_at`,
  ).split(/\r?\n/u).filter(Boolean);
  assert.equal(purgedStorageKeys.length, expectedPurgeCount, "Unexpected number of file-purge records.");
  for (const storageKey of purgedStorageKeys) {
    await assert.rejects(
      access(join(storageRoot, ...storageKey.split("/"))),
      { code: "ENOENT" },
      "A source file remained after its purge job completed.",
    );
  }

  process.stdout.write("ORBIT E2E checkpoint: authentication, memory ownership, upload validation and source-purge setup passed.\n");
  // Acceptance journey for a brand-new person: sign up, understand the hosted-AI
  // disclosure, paste information, review an AI suggestion, inspect its source,
  // confirm it, find it, export it, and remove the exported/source information.
  const firstUseEmail = `orbit-first-use-${id}@example.test`;
  const firstUsePassword = "Orbit-First-Use-Password-1!";
  const firstUseSignup = await apiRequest("/api/auth/sign-up/email", {
    body: { name: "ORBIT First Use", email: firstUseEmail, password: firstUsePassword },
    ip: "198.51.100.90",
  });
  assert.ok(firstUseSignup.ok, `First-use signup failed with HTTP ${firstUseSignup.status}.`);

  const firstUseVerificationMessage = await waitForMessage(
    (message) => message.toLowerCase().includes(firstUseEmail) && message.includes("Verify your ORBIT email"),
    "first-use email-verification",
  );
  const firstUseVerificationToken = tokenFromMessage(firstUseVerificationMessage, "first-use verification");
  const firstUseVerification = await apiRequest(
    `/api/auth/verify-email?token=${encodeURIComponent(firstUseVerificationToken)}`,
    { method: "GET", ip: "198.51.100.91" },
  );
  assert.ok(
    firstUseVerification.ok || [301, 302, 303, 307, 308].includes(firstUseVerification.status),
    "The first-use participant could not verify their email.",
  );

  const firstUseLogin = await apiRequest("/api/auth/sign-in/email", {
    body: { email: firstUseEmail, password: firstUsePassword },
    ip: "198.51.100.92",
  });
  assert.ok(firstUseLogin.ok && firstUseLogin.cookie, "The first-use participant could not sign in.");
  const firstUseMe = await apiRequest("/v1/me", { cookie: firstUseLogin.cookie });
  assert.equal(firstUseMe.status, 200, "The newly created first-use session was not accepted.");

  const firstUseDisclosure = await apiRequest("/v1/public-config");
  assert.equal(firstUseDisclosure.status, 200, "The first-use participant could not read the processing disclosure.");
  assert.equal(firstUseDisclosure.json?.aiProcessing?.enabled, true, "The CI test provider was not disclosed as available.");
  assert.ok(
    typeof firstUseDisclosure.json?.aiProcessing?.providerName === "string" &&
      typeof firstUseDisclosure.json?.aiProcessing?.privacyUrl === "string" &&
      typeof firstUseDisclosure.json?.aiProcessing?.dataTermsUrl === "string",
    "The first-use disclosure omitted the provider identity or data-handling links.",
  );

  const firstUseSourceText = `ORBIT first-use source ${id}. I prefer concise daily notes, clear summaries, and easy-to-find personal information.`;
  const firstUseImport = await apiRequest("/v1/imports/text", {
    body: {
      title: "My first notes",
      text: firstUseSourceText,
      confirmAiProcessing: true,
    },
    cookie: firstUseLogin.cookie,
    headers: { "Idempotency-Key": `orbit-first-use-import-${id}` },
  });
  assert.equal(firstUseImport.status, 202, "The first-use participant could not import their first text.");
  const firstUseImportId = firstUseImport.json?.import?.id;
  assert.ok(typeof firstUseImportId === "string", "The first-use import returned no ID.");

  const firstUseProviderRequest = await aiProvider.waitForPassage(`ORBIT first-use source ${id}`);
  const firstUseCandidateContent = `I prefer concise daily notes and clear, easy-to-find summaries. ${id}`;
  aiProvider.respond(firstUseProviderRequest.request, firstUseCandidateContent);

  const firstUseAttemptId = runPsql(
    `SELECT id FROM orbit.processing_attempts
     WHERE import_id = ${sqlLiteral(firstUseImportId)} LIMIT 1`,
  );
  assert.ok(firstUseAttemptId, "The first-use import did not create a durable processing attempt.");
  await waitForProcessingAttempt(
    firstUseAttemptId,
    (attempt) => attempt.status === "completed" && attempt.attemptCount === 1,
    "first-use memory suggestion extraction",
  );

  let firstUseImportStatus = "";
  const firstUseImportDeadline = Date.now() + 10_000;
  while (Date.now() < firstUseImportDeadline) {
    const current = await apiRequest(`/v1/imports/${firstUseImportId}`, { cookie: firstUseLogin.cookie });
    assert.equal(current.status, 200, "The first-use participant could not see import progress.");
    firstUseImportStatus = current.json?.import?.status ?? "";
    if (firstUseImportStatus === "ready_for_review" || firstUseImportStatus === "failed") break;
    await delay(50);
  }
  assert.equal(firstUseImportStatus, "ready_for_review", "The first-use import did not reach the review stage.");

  const firstUseCandidateSearch = await apiRequest(
    `/v1/memories?q=${encodeURIComponent(firstUseCandidateContent)}`,
    { cookie: firstUseLogin.cookie },
  );
  assert.equal(firstUseCandidateSearch.status, 200, "The first-use participant could not open their suggestions.");
  const firstUseCandidate = firstUseCandidateSearch.json?.memories?.find(
    (memory) => memory.content === firstUseCandidateContent,
  );
  assert.ok(firstUseCandidate, "The first-use import did not surface the expected suggestion.");
  assert.equal(firstUseCandidate.status, "candidate", "A new AI suggestion must wait for user review.");
  assert.equal(firstUseCandidate.origin, "stated", "The first-use suggestion lost its extracted origin.");
  assert.ok(Array.isArray(firstUseCandidate.sources) && firstUseCandidate.sources.length === 1,
    "The first-use suggestion did not show its original source.");

  const firstUseSource = firstUseCandidate.sources[0];
  const firstUseSourcePreview = await apiRequest(
    `/v1/sources/${firstUseSource.sourceId}/passages/${firstUseSource.passageId}`,
    { cookie: firstUseLogin.cookie },
  );
  assert.equal(firstUseSourcePreview.status, 200, "The first-use participant could not inspect the supporting source.");
  assert.ok(
    firstUseSourcePreview.json?.source?.text_excerpt?.includes(firstUseSourceText),
    "Source inspection did not show the text the participant submitted.",
  );
  assert.equal(firstUseSourcePreview.json?.source?.title, "My first notes",
    "Source inspection did not retain the participant's document title.");

  const firstUseConfirmed = await apiRequest(`/v1/memories/${firstUseCandidate.id}`, {
    method: "PATCH",
    body: { status: "confirmed" },
    cookie: firstUseLogin.cookie,
  });
  assert.equal(firstUseConfirmed.status, 200, "The first-use participant could not confirm their suggestion.");
  assert.equal(firstUseConfirmed.json?.memory?.status, "confirmed", "The review action did not save the confirmed status.");

  const firstUseRecall = await apiRequest(
    `/v1/memories?q=${encodeURIComponent("concise daily notes")}`,
    { cookie: firstUseLogin.cookie },
  );
  assert.equal(firstUseRecall.status, 200, "The first-use participant could not search their saved memory.");
  assert.ok(
    firstUseRecall.json?.memories?.some((memory) => memory.id === firstUseCandidate.id && memory.status === "confirmed"),
    "Search did not find the confirmed first-use memory.",
  );

  const firstUseSecondMemoryContent = `ORBIT first-use second context ${id}: I organise projects by clear milestones.`;
  const firstUseSecondMemory = await apiRequest("/v1/memories", {
    body: { content: firstUseSecondMemoryContent, category: "Projects" },
    cookie: firstUseLogin.cookie,
  });
  assert.equal(firstUseSecondMemory.status, 201, "The first-use participant could not create a second context item.");
  const firstUseSecondMemoryId = firstUseSecondMemory.json?.memory?.id;
  assert.ok(typeof firstUseSecondMemoryId === "string", "The second first-use context item returned no ID.");
  const firstUseRelationship = await apiRequest("/v1/memory-conflicts", {
    body: { memoryIds: [firstUseCandidate.id, firstUseSecondMemoryId], kind: "conflict" },
    cookie: firstUseLogin.cookie,
  });
  assert.equal(firstUseRelationship.status, 201, "The first-use participant could not relate two context items.");

  const firstUseExport = await apiRequest("/v1/exports", {
    body: { format: "json", memoryIds: [firstUseCandidate.id, firstUseSecondMemoryId] },
    cookie: firstUseLogin.cookie,
    headers: { "Idempotency-Key": `orbit-first-use-export-${id}` },
  });
  assert.equal(firstUseExport.status, 202, "The first-use participant could not export their confirmed memories.");
  const firstUseExportId = firstUseExport.json?.export?.id;
  assert.ok(typeof firstUseExportId === "string", "The first-use export returned no ID.");

  let firstUseExportReady = false;
  const firstUseExportDeadline = Date.now() + 30_000;
  while (Date.now() < firstUseExportDeadline) {
    if (worker.exitCode !== null) {
      throw new Error(`ORBIT worker exited during the first-use export. Output:\n${workerOutput.slice(-5000)}`);
    }
    const current = await apiRequest(`/v1/exports/${firstUseExportId}`, { cookie: firstUseLogin.cookie });
    assert.equal(current.status, 200, "The first-use participant could not inspect their export.");
    const status = current.json?.export?.status;
    if (status === "completed") {
      firstUseExportReady = true;
      break;
    }
    if (status === "failed") throw new Error("The first-use JSON export failed.");
    await delay(100);
  }
  assert.equal(firstUseExportReady, true, "The first-use export was not ready before the deadline.");

  const firstUseDownload = await apiRequest(
    `/v1/exports/${firstUseExportId}/download`,
    { cookie: firstUseLogin.cookie },
  );
  assert.equal(firstUseDownload.status, 200, "The first-use participant could not download their export.");
  const firstUseExportDocument = JSON.parse(firstUseDownload.text);
  assert.equal(firstUseExportDocument.format, "application/vnd.orbit.context+json", "The JSON export did not identify the portable context format.");
  assert.equal(firstUseExportDocument.schemaVersion, 1, "The JSON export omitted its portable schema version.");
  assert.equal(firstUseExportDocument.product, "ORBIT", "The JSON export omitted its product identity.");
  assert.ok(Number.isFinite(Date.parse(firstUseExportDocument.generatedAt)), "The portable export has no valid generation timestamp.");
  const exportedFirstMemory = firstUseExportDocument.memories?.find((memory) => memory.id === firstUseCandidate.id);
  assert.ok(exportedFirstMemory, "The first-use export did not contain the confirmed memory.");
  assert.equal(exportedFirstMemory.content, firstUseCandidateContent, "The portable export changed memory content.");
  assert.equal(exportedFirstMemory.category, "Preferences", "The portable export changed the canonical category.");
  assert.equal(exportedFirstMemory.origin, "stated", "The portable export lost original extraction provenance.");
  assert.equal(exportedFirstMemory.reviewStatus, "confirmed", "The portable export lost the memory review state.");
  assert.ok(Number.isFinite(Date.parse(exportedFirstMemory.createdAt)), "The portable memory omitted its creation timestamp.");
  assert.ok(Number.isFinite(Date.parse(exportedFirstMemory.updatedAt)), "The portable memory omitted its update timestamp.");
  assert.ok(Number.isFinite(Date.parse(exportedFirstMemory.lastVerifiedAt)), "The portable memory omitted its explicit verification timestamp.");
  assert.equal(exportedFirstMemory.userEditedAt, null, "An unedited extracted memory was incorrectly marked as user-edited.");
  assert.equal(exportedFirstMemory.sources?.length, 1, "The portable export omitted source provenance.");
  assert.equal(exportedFirstMemory.sources?.[0]?.passageId, firstUseSource.passageId, "The portable export lost the supporting passage identifier.");
  const exportedSecondMemory = firstUseExportDocument.memories?.find((memory) => memory.id === firstUseSecondMemoryId);
  assert.ok(exportedSecondMemory, "The portable export omitted the second selected memory.");
  assert.equal(exportedSecondMemory.origin, "user_written", "The portable export lost user-written origin.");
  assert.equal(exportedSecondMemory.reviewStatus, "confirmed", "The portable export lost the second memory review state.");
  assert.equal(firstUseExportDocument.memories?.length, 2, "The selected portable export included records outside the selection.");
  assert.equal(firstUseExportDocument.relationships?.length, 1, "The portable export omitted the relationship between selected memories.");
  assert.deepEqual(
    firstUseExportDocument.relationships[0],
    {
      memoryIds: [firstUseCandidate.id, firstUseSecondMemoryId].sort(),
      kind: "conflict",
      status: "open",
      resolvedAt: null,
    },
    "The portable export changed the meaning or references of a memory relationship.",
  );
  assert.ok(
    !firstUseExportDocument.memories?.some((memory) => memory.reviewStatus !== "confirmed"),
    "The first-use export contained unconfirmed context.",
  );

  const firstUseExportStorageKey = runPsql(
    `SELECT storage_key FROM orbit.exports WHERE id = ${sqlLiteral(firstUseExportId)}`,
  );
  assert.ok(firstUseExportStorageKey, "The first-use export did not use private storage.");
  const firstUseExportFilePath = join(storageRoot, ...firstUseExportStorageKey.split("/"));

  const firstUseExportDeleted = await apiRequest(`/v1/exports/${firstUseExportId}`, {
    method: "DELETE",
    cookie: firstUseLogin.cookie,
  });
  assert.equal(firstUseExportDeleted.status, 202, "The first-use participant could not delete their export.");
  let firstUseExportPurged = false;
  const firstUseExportPurgeDeadline = Date.now() + 20_000;
  while (Date.now() < firstUseExportPurgeDeadline) {
    const remainingKey = runPsql(
      `SELECT COALESCE(storage_key, '') FROM orbit.exports WHERE id = ${sqlLiteral(firstUseExportId)}`,
    );
    if (!remainingKey) {
      firstUseExportPurged = true;
      break;
    }
    await delay(100);
  }
  assert.equal(firstUseExportPurged, true, "The worker did not remove the first-use export file.");
  await assert.rejects(access(firstUseExportFilePath), { code: "ENOENT" },
    "The first-use deleted export remained in private storage.");
  assert.equal(
    (await apiRequest(`/v1/exports/${firstUseExportId}`, { cookie: firstUseLogin.cookie })).status,
    404,
    "The deleted first-use export remained visible.",
  );

  // Deleting the source removes the suggestion that depended only on it.
  const firstUseSourceDeleted = await apiRequest(`/v1/sources/${firstUseSource.sourceId}`, {
    method: "DELETE",
    cookie: firstUseLogin.cookie,
  });
  assert.equal(firstUseSourceDeleted.status, 202, "The first-use participant could not delete their original source.");
  assert.equal(
    (await apiRequest(
      `/v1/sources/${firstUseSource.sourceId}/passages/${firstUseSource.passageId}`,
      { cookie: firstUseLogin.cookie },
    )).status,
    404,
    "The deleted first-use source passage remained inspectable.",
  );
  const firstUseAfterSourceDelete = await apiRequest(
    `/v1/memories?q=${encodeURIComponent(firstUseCandidateContent)}`,
    { cookie: firstUseLogin.cookie },
  );
  assert.equal(firstUseAfterSourceDelete.status, 200, "The first-use participant could not refresh their memories after deletion.");
  const retainedFirstUseMemory = firstUseAfterSourceDelete.json?.memories?.find((memory) => memory.id === firstUseCandidate.id);
  assert.ok(retainedFirstUseMemory, "Deleting the original source erased context the user had explicitly confirmed.");
  assert.equal(retainedFirstUseMemory.status, "confirmed", "Source deletion changed the retained memory review state.");
  assert.equal(retainedFirstUseMemory.sources?.length, 0, "Source deletion left a stale source association on curated context.");
  const firstUseImportDeleted = await apiRequest(`/v1/imports/${firstUseImportId}`, {
    method: "DELETE",
    cookie: firstUseLogin.cookie,
  });
  assert.equal(firstUseImportDeleted.status, 202, "The first-use participant could not remove their import history.");
  assert.equal(
    (await apiRequest(`/v1/imports/${firstUseImportId}`, { cookie: firstUseLogin.cookie })).status,
    404,
    "The deleted first-use import remained visible.",
  );
  const firstUseAfterImportDelete = await apiRequest(
    `/v1/memories?q=${encodeURIComponent(firstUseCandidateContent)}`,
    { cookie: firstUseLogin.cookie },
  );
  assert.ok(
    firstUseAfterImportDelete.json?.memories?.some((memory) => memory.id === firstUseCandidate.id && memory.status === "confirmed"),
    "Deleting import history erased context that the user had explicitly confirmed.",
  );

  process.stdout.write("ORBIT E2E checkpoint: first-use signup, import, review, search, export and source-deletion journey passed.\n");
  // Exercise the real worker process against the actual isolated parser container.
  // The ordinary host worker is paused so it cannot consume these queue deliveries
  // through the controlled HTTP stub.
  const parserContainerName = process.env.PARSER_SANDBOX_CONTAINER ?? "orbit-parser-ci";
  const parserNetworkName = process.env.PARSER_SANDBOX_NETWORK ?? "orbit-parser-ci";
  const realParserToken = process.env.PARSER_SANDBOX_AUTH_TOKEN ?? "";
  assert.ok(realParserToken.length >= 32, "The real parser sandbox token is required for worker/container E2E.");
  worker.kill("SIGSTOP");
  workerPaused = true;

  let parserWasPaused = false;
  let parserWasStopped = false;
  try {
    realParserWorker = startRealSandboxWorker({
      containerName: `orbit-e2e-real-parser-worker-${id}`,
      parserContainer: parserContainerName,
      parserNetwork: parserNetworkName,
      parserToken: realParserToken,
      storageRoot,
      aiBaseUrl: aiProvider.baseUrl,
      aiApiKey: aiProviderKey,
    });
    realParserWorker.stdout.setEncoding("utf8").on("data", (chunk) => { realParserWorkerOutput += chunk; });
    realParserWorker.stderr.setEncoding("utf8").on("data", (chunk) => { realParserWorkerOutput += chunk; });
    await waitForWorker(realParserWorker, () => realParserWorkerOutput);

    const realParserMarker = `ORBIT E2E actual parser container success ${id}: preserve the selected family archive settings.`;
    const realParserUpload = await uploadFileRequest(
      "actual-parser-container.txt",
      Buffer.from(realParserMarker + "\n"),
      secondLogin.cookie,
      `orbit-real-parser-success-${id}`,
    );
    assert.equal(realParserUpload.status, 202, "Could not queue the real parser-container success fixture.");
    const realParserImportId = realParserUpload.json?.import?.id;
    assert.ok(typeof realParserImportId === "string", "Real parser-container import returned no import ID.");
    const realParserAttemptId = runPsql(
      `SELECT id FROM orbit.processing_attempts WHERE import_id = ${sqlLiteral(realParserImportId)} LIMIT 1`,
    );
    const realParserSourceId = runPsql(
      `SELECT id FROM orbit.sources WHERE import_id = ${sqlLiteral(realParserImportId)} LIMIT 1`,
    );
    assert.ok(realParserAttemptId && realParserSourceId, "Real parser-container import is missing its attempt or source.");

    const realParserProviderRequest = await aiProvider.waitForPassage(realParserMarker);
    const parsedPassageCount = Number(runPsql(
      `SELECT count(*) FROM orbit.source_passages WHERE source_id = ${sqlLiteral(realParserSourceId)}::uuid`,
    ));
    assert.ok(parsedPassageCount > 0, "The real parser sandbox did not persist extracted source passages.");
    const realParserCandidate = `ORBIT E2E actual parser candidate ${id}: retain the private archive settings.`;
    aiProvider.respond(realParserProviderRequest.request, realParserCandidate);
    const realParserCompleted = await waitForProcessingAttempt(
      realParserAttemptId,
      (attempt) => attempt.status === "completed" && attempt.attemptCount === 1,
      "actual parser-container extraction completion",
    );
    assert.equal(realParserCompleted.errorCode, "", "Successful real parser extraction retained an error code.");
    const realParserCandidateCount = Number(runPsql(
      `SELECT count(*) FROM orbit.memories
       WHERE user_id = ${sqlLiteral(secondMe.json.user.id)}::uuid
         AND content = ${sqlLiteral(realParserCandidate)}
         AND status = 'candidate'`,
    ));
    assert.equal(realParserCandidateCount, 1, "The real parser-container worker did not persist exactly one AI candidate.");

    // A frozen parser service leaves the TCP request unanswered. The actual
    // worker-side timeout must fail the import and abort the HTTP request.
    dockerCall(["pause", parserContainerName]);
    parserWasPaused = true;
    const timeoutMarker = `ORBIT E2E real parser timeout ${id}: no extraction should run while the parser is frozen.`;
    const timeoutUpload = await uploadFileRequest(
      "actual-parser-timeout.txt",
      Buffer.from(timeoutMarker + "\n"),
      secondLogin.cookie,
      `orbit-real-parser-timeout-${id}`,
    );
    assert.equal(timeoutUpload.status, 202, "Could not queue the parser-timeout fixture.");
    const timeoutImportId = timeoutUpload.json?.import?.id;
    assert.ok(typeof timeoutImportId === "string", "Parser-timeout import returned no ID.");
    const timeoutAttemptId = runPsql(
      `SELECT id FROM orbit.processing_attempts WHERE import_id = ${sqlLiteral(timeoutImportId)} LIMIT 1`,
    );
    const timeoutSourceId = runPsql(
      `SELECT id FROM orbit.sources WHERE import_id = ${sqlLiteral(timeoutImportId)} LIMIT 1`,
    );
    assert.ok(timeoutAttemptId && timeoutSourceId, "Parser-timeout fixture is missing its source or attempt.");
    await waitForProcessingAttempt(
      timeoutAttemptId,
      (attempt) => attempt.status === "running" && attempt.errorCode === "SOURCE_PARSING",
      "worker entering the actual parser timeout path",
    );
    const timeoutStartedAt = Date.now();
    const timedOutAttempt = await waitForProcessingAttempt(
      timeoutAttemptId,
      (attempt) => attempt.status === "failed" && attempt.attemptCount === 1,
      "worker parser HTTP timeout failure",
    );
    assert.ok(Date.now() - timeoutStartedAt >= 850, "The actual worker did not wait for its configured parser timeout.");
    assert.equal(timedOutAttempt.errorCode, "DOCUMENT_PARSE_FAILED");
    const timeoutPassageCount = Number(runPsql(
      `SELECT count(*) FROM orbit.source_passages WHERE source_id = ${sqlLiteral(timeoutSourceId)}::uuid`,
    ));
    assert.equal(timeoutPassageCount, 0, "The timed-out parser request persisted source passages.");
    assert.equal(aiProvider.countPassageRequests(timeoutMarker), 0, "The timed-out parser request reached the hosted AI provider.");
    const timeoutImportState = await apiRequest(`/v1/imports/${timeoutImportId}`, { cookie: secondLogin.cookie });
    assert.equal(timeoutImportState.json?.import?.status, "failed", "The parser-timeout import was not marked failed.");
    await cancelPendingExtractionRetry(timeoutAttemptId);
    dockerCall(["unpause", parserContainerName]);
    parserWasPaused = false;
    await waitForParserContainer(parserContainerName);

    // A stopped real parser service must produce a bounded unavailable failure,
    // not a local-parser fallback or a false successful import.
    dockerCall(["stop", "--time=5", parserContainerName]);
    parserWasStopped = true;
    const unavailableMarker = `ORBIT E2E real parser unavailable ${id}: this source must remain unprocessed.`;
    const unavailableUpload = await uploadFileRequest(
      "actual-parser-unavailable.txt",
      Buffer.from(unavailableMarker + "\n"),
      secondLogin.cookie,
      `orbit-real-parser-unavailable-${id}`,
    );
    assert.equal(unavailableUpload.status, 202, "Could not queue the parser-unavailable fixture.");
    const unavailableImportId = unavailableUpload.json?.import?.id;
    assert.ok(typeof unavailableImportId === "string", "Parser-unavailable import returned no ID.");
    const unavailableAttemptId = runPsql(
      `SELECT id FROM orbit.processing_attempts WHERE import_id = ${sqlLiteral(unavailableImportId)} LIMIT 1`,
    );
    const unavailableSourceId = runPsql(
      `SELECT id FROM orbit.sources WHERE import_id = ${sqlLiteral(unavailableImportId)} LIMIT 1`,
    );
    assert.ok(unavailableAttemptId && unavailableSourceId, "Parser-unavailable fixture is missing its source or attempt.");
    // A refused TCP connection can fail so quickly that the transient
    // SOURCE_PARSING state is not observable from the polling loop. Assert the
    // durable terminal state and its side effects instead.
    const unavailableAttempt = await waitForProcessingAttempt(
      unavailableAttemptId,
      (attempt) => attempt.status === "failed" && attempt.attemptCount === 1,
      "worker parser-unavailable failure",
    );
    assert.equal(unavailableAttempt.errorCode, "DOCUMENT_PARSE_FAILED");
    const unavailablePassageCount = Number(runPsql(
      `SELECT count(*) FROM orbit.source_passages WHERE source_id = ${sqlLiteral(unavailableSourceId)}::uuid`,
    ));
    assert.equal(unavailablePassageCount, 0, "The unavailable parser persisted source passages.");
    assert.equal(aiProvider.countPassageRequests(unavailableMarker), 0, "The unavailable parser request reached the hosted AI provider.");
    const unavailableImportState = await apiRequest(`/v1/imports/${unavailableImportId}`, { cookie: secondLogin.cookie });
    assert.equal(unavailableImportState.json?.import?.status, "failed", "The parser-unavailable import was not marked failed.");
    await cancelPendingExtractionRetry(unavailableAttemptId);
    dockerCall(["start", parserContainerName]);
    parserWasStopped = false;
    await waitForParserContainer(parserContainerName);

    // The same worker and parser service recover after the bounded failure paths.
    const recoveryMarker = `ORBIT E2E real parser recovered ${id}: restore the saved archive preference.`;
    const recoveryUpload = await uploadFileRequest(
      "actual-parser-recovery.txt",
      Buffer.from(recoveryMarker + "\n"),
      secondLogin.cookie,
      `orbit-real-parser-recovery-${id}`,
    );
    assert.equal(recoveryUpload.status, 202, "Could not queue the parser-recovery fixture.");
    const recoveryImportId = recoveryUpload.json?.import?.id;
    assert.ok(typeof recoveryImportId === "string", "Parser-recovery import returned no ID.");
    const recoveryAttemptId = runPsql(
      `SELECT id FROM orbit.processing_attempts WHERE import_id = ${sqlLiteral(recoveryImportId)} LIMIT 1`,
    );
    const recoveryProviderRequest = await aiProvider.waitForPassage(recoveryMarker);
    const recoveryCandidate = `ORBIT E2E parser recovered candidate ${id}: preserve the archive setting.`;
    aiProvider.respond(recoveryProviderRequest.request, recoveryCandidate);
    await waitForProcessingAttempt(
      recoveryAttemptId,
      (attempt) => attempt.status === "completed" && attempt.attemptCount === 1,
      "successful parser extraction after service recovery",
    );

    // Abrupt worker death while a real parser child is active must close the
    // HTTP request, terminate the isolated child and leave a recoverable claim.
    const restartMarker = `ORBIT E2E parser worker restart ${id}: restore the archive setting after worker recovery.`;
    const restartMarkerPath = `/tmp/orbit-e2e-parser-child-restart-${id}.marker`;
    dockerCall(["exec", parserContainerName, "rm", "-f", restartMarkerPath]);
    startParserChildWatcher(parserContainerName, restartMarkerPath);
    const restartUpload = await uploadFileRequest(
      "actual-parser-worker-restart.json",
      buildSlowConversationFixture(restartMarker),
      secondLogin.cookie,
      `orbit-real-parser-worker-restart-${id}`,
    );
    assert.equal(restartUpload.status, 202, "Could not queue the real-parser worker-restart fixture.");
    const restartImportId = restartUpload.json?.import?.id;
    assert.ok(typeof restartImportId === "string", "Worker-restart import returned no ID.");
    const restartAttemptId = runPsql(
      `SELECT id FROM orbit.processing_attempts WHERE import_id = ${sqlLiteral(restartImportId)} LIMIT 1`,
    );
    assert.ok(restartAttemptId, "Worker-restart import did not create a processing attempt.");
    await waitForProcessingAttempt(
      restartAttemptId,
      (attempt) => attempt.status === "running" && attempt.errorCode === "SOURCE_PARSING",
      "worker entering the real parser before an abrupt restart",
    );
    const parserChildPid = await waitForParserChildMarker(parserContainerName, restartMarkerPath);
    assert.ok(parserChildPid > 0, "Parser child watcher returned an invalid process ID.");
    runPsql(
      `UPDATE orbit.processing_attempts
       SET updated_at = now() - interval '16 minutes'
       WHERE id = ${sqlLiteral(restartAttemptId)} AND status = 'running' AND claim_token IS NOT NULL`,
    );
    realParserWorker.kill("SIGKILL");
    await new Promise((resolve, reject) => {
      if (realParserWorker.exitCode !== null || realParserWorker.signalCode !== null) {
        resolve();
        return;
      }
      const timeout = setTimeout(() => reject(new Error("The killed real-parser worker container did not exit.")), 10_000);
      realParserWorker.once("close", () => {
        clearTimeout(timeout);
        resolve();
      });
    });
    assert.ok(
      realParserWorker.exitCode !== null || realParserWorker.signalCode !== null,
      "The real-parser worker container remained alive after SIGKILL.",
    );
    realParserWorker = null;
    realParserWorkerOutput = "";

    await waitForParserIdle(parserContainerName);

    realParserWorker = startRealSandboxWorker({
      containerName: `orbit-e2e-real-parser-worker-restarted-${id}`,
      parserContainer: parserContainerName,
      parserNetwork: parserNetworkName,
      parserToken: realParserToken,
      storageRoot,
      aiBaseUrl: aiProvider.baseUrl,
      aiApiKey: aiProviderKey,
      parserTimeoutMs: 10_000,
    });
    realParserWorker.stdout.setEncoding("utf8").on("data", (chunk) => { realParserWorkerOutput += chunk; });
    realParserWorker.stderr.setEncoding("utf8").on("data", (chunk) => { realParserWorkerOutput += chunk; });
    await waitForWorker(realParserWorker, () => realParserWorkerOutput);

    const restartedProviderRequest = await aiProvider.waitForPassage(restartMarker);
    const restartedCandidate = `ORBIT E2E recovered worker candidate ${id}: retain the archive setting.`;
    aiProvider.respond(restartedProviderRequest.request, restartedCandidate);
    const restartedAttempt = await waitForProcessingAttempt(
      restartAttemptId,
      (attempt) => attempt.status === "completed" && attempt.attemptCount === 2,
      "durable parser attempt recovery after the worker process died",
    );
    assert.equal(restartedAttempt.errorCode, "", "Recovered parser extraction retained an error code.");
    const restartedCandidateCount = Number(runPsql(
      `SELECT count(*) FROM orbit.memories
       WHERE user_id = ${sqlLiteral(secondMe.json.user.id)}::uuid
         AND content = ${sqlLiteral(restartedCandidate)}
         AND status = 'candidate'`,
    ));
    assert.equal(restartedCandidateCount, 1, "The replacement worker did not persist exactly one recovered candidate.");

    // Delete a source while its actual parser child is active. The worker's
    // database monitor must abort the private HTTP request and the parser
    // service must remove the child and request-scoped temporary directory.
    const sourceDeleteMarker = `ORBIT E2E actual parser source deletion ${id}: never process this after deletion.`;
    const sourceDeleteMarkerPath = `/tmp/orbit-e2e-parser-child-delete-${id}.marker`;
    dockerCall(["exec", parserContainerName, "rm", "-f", sourceDeleteMarkerPath]);
    startParserChildWatcher(parserContainerName, sourceDeleteMarkerPath);
    const sourceDeleteUpload = await uploadFileRequest(
      "actual-parser-source-delete.json",
      buildSlowConversationFixture(sourceDeleteMarker),
      secondLogin.cookie,
      `orbit-real-parser-source-delete-${id}`,
    );
    assert.equal(sourceDeleteUpload.status, 202, "Could not queue the actual-parser source-deletion fixture.");
    const sourceDeleteImportId = sourceDeleteUpload.json?.import?.id;
    assert.ok(typeof sourceDeleteImportId === "string", "Source-deletion import returned no ID.");
    const sourceDeleteAttemptId = runPsql(
      `SELECT id FROM orbit.processing_attempts WHERE import_id = ${sqlLiteral(sourceDeleteImportId)} LIMIT 1`,
    );
    const sourceDeleteSourceId = runPsql(
      `SELECT id FROM orbit.sources WHERE import_id = ${sqlLiteral(sourceDeleteImportId)} LIMIT 1`,
    );
    assert.ok(sourceDeleteAttemptId && sourceDeleteSourceId, "Actual-parser source-deletion fixture is missing its attempt or source.");
    await waitForProcessingAttempt(
      sourceDeleteAttemptId,
      (attempt) => attempt.status === "running" && attempt.errorCode === "SOURCE_PARSING",
      "worker entering actual parsing before source deletion",
    );
    await waitForParserChildMarker(parserContainerName, sourceDeleteMarkerPath);
    const sourceDeletedDuringParse = await apiRequest(`/v1/sources/${sourceDeleteSourceId}`, {
      method: "DELETE",
      cookie: secondLogin.cookie,
    });
    assert.equal(sourceDeletedDuringParse.status, 202, "Could not delete a source while its real parser child was active.");
    const sourceDeleteCancelled = await waitForProcessingAttempt(
      sourceDeleteAttemptId,
      (attempt) => attempt.status === "cancelled" && attempt.attemptCount === 1,
      "worker cancellation after deleting a source during real parsing",
    );
    assert.equal(sourceDeleteCancelled.errorCode, "SOURCE_DELETED");
    await delay(750);
    await waitForParserIdle(parserContainerName);
    assert.equal(
      Number(runPsql(`SELECT count(*) FROM orbit.source_passages WHERE source_id = ${sqlLiteral(sourceDeleteSourceId)}::uuid`)),
      0,
      "The real parser persisted passages after its source was deleted.",
    );
    assert.equal(
      aiProvider.countPassageRequests(sourceDeleteMarker),
      0,
      "The worker sent source text to the hosted AI provider after deleting the source during real parsing.",
    );

    // Consent revocation during a real parser child must trigger the same
    // cancellation boundary even though the source itself remains present.
    const consentDeleteMarker = `ORBIT E2E actual parser consent revocation ${id}: do not parse after consent is withdrawn.`;
    const consentDeleteMarkerPath = `/tmp/orbit-e2e-parser-child-consent-${id}.marker`;
    dockerCall(["exec", parserContainerName, "rm", "-f", consentDeleteMarkerPath]);
    startParserChildWatcher(parserContainerName, consentDeleteMarkerPath);
    const consentDeleteUpload = await uploadFileRequest(
      "actual-parser-consent-revoke.json",
      buildSlowConversationFixture(consentDeleteMarker),
      secondLogin.cookie,
      `orbit-real-parser-consent-revoke-${id}`,
    );
    assert.equal(consentDeleteUpload.status, 202, "Could not queue the actual-parser consent-revocation fixture.");
    const consentDeleteImportId = consentDeleteUpload.json?.import?.id;
    assert.ok(typeof consentDeleteImportId === "string", "Consent-revocation import returned no ID.");
    const consentDeleteAttemptId = runPsql(
      `SELECT id FROM orbit.processing_attempts WHERE import_id = ${sqlLiteral(consentDeleteImportId)} LIMIT 1`,
    );
    const consentDeleteSourceId = runPsql(
      `SELECT id FROM orbit.sources WHERE import_id = ${sqlLiteral(consentDeleteImportId)} LIMIT 1`,
    );
    assert.ok(consentDeleteAttemptId && consentDeleteSourceId, "Actual-parser consent-revocation fixture is missing its attempt or source.");
    await waitForProcessingAttempt(
      consentDeleteAttemptId,
      (attempt) => attempt.status === "running" && attempt.errorCode === "SOURCE_PARSING",
      "worker entering actual parsing before consent revocation",
    );
    await waitForParserChildMarker(parserContainerName, consentDeleteMarkerPath);
    const consentRevokedDuringParse = await apiRequest("/v1/ai-processing-consent", {
      method: "DELETE",
      cookie: secondLogin.cookie,
    });
    assert.equal(consentRevokedDuringParse.status, 200, "Could not revoke consent while the real parser child was active.");
    assert.equal(consentRevokedDuringParse.json?.revoked, true, "Active consent was not revoked during real parsing.");
    const consentDeleteCancelled = await waitForProcessingAttempt(
      consentDeleteAttemptId,
      (attempt) => attempt.status === "cancelled" && attempt.attemptCount === 1,
      "worker cancellation after consent revocation during real parsing",
    );
    assert.equal(consentDeleteCancelled.errorCode, "AI_CONSENT_REVOKED");
    await delay(750);
    await waitForParserIdle(parserContainerName);
    assert.equal(
      Number(runPsql(`SELECT count(*) FROM orbit.source_passages WHERE source_id = ${sqlLiteral(consentDeleteSourceId)}::uuid`)),
      0,
      "The real parser persisted passages after AI-processing consent was revoked.",
    );
    assert.equal(
      aiProvider.countPassageRequests(consentDeleteMarker),
      0,
      "The worker sent source text to the hosted AI provider after consent was revoked during real parsing.",
    );
  } finally {
    if (parserWasPaused) {
      try { dockerCall(["unpause", parserContainerName]); } catch { /* Best-effort cleanup before job failure reporting. */ }
    }
    if (parserWasStopped) {
      try { dockerCall(["start", parserContainerName]); } catch { /* Best-effort cleanup before job failure reporting. */ }
    }
    await stopChild(realParserWorker);
    realParserWorker = null;
    if (workerPaused && worker && worker.exitCode === null) {
      worker.kill("SIGCONT");
      workerPaused = false;
    }
    await waitForParserContainer(parserContainerName);
  }

  process.stdout.write("ORBIT E2E checkpoint: real parser-container success, timeout, unavailable-service and worker-restart cases passed.\n");
  // Deleting a file while the isolated parser is processing it must cancel
  // the worker's HTTP request before any passages reach the AI provider.
  const parserCancellationMarker = `ORBIT E2E in-flight parser cancellation ${id}: do not extract after deletion.`;
  const parserCancellationUpload = await uploadFileRequest(
    "parser-cancellation.txt",
    Buffer.from(parserCancellationMarker),
    secondLogin.cookie,
    `orbit-parser-cancel-${id}`,
  );
  assert.equal(parserCancellationUpload.status, 202, "Could not create the parser cancellation upload.");
  const parserCancellationImportId = parserCancellationUpload.json?.import?.id;
  assert.ok(typeof parserCancellationImportId === "string", "Parser cancellation upload returned no import ID.");
  const parserCancellationAttemptId = runPsql(
    `SELECT id FROM orbit.processing_attempts WHERE import_id = ${sqlLiteral(parserCancellationImportId)} LIMIT 1`,
  );
  const parserCancellationSourceId = runPsql(
    `SELECT id FROM orbit.sources WHERE import_id = ${sqlLiteral(parserCancellationImportId)} LIMIT 1`,
  );
  assert.ok(parserCancellationAttemptId && parserCancellationSourceId, "Parser cancellation upload is missing its source or attempt.");

  const pendingParserRequest = await parserSandbox.waitForText(parserCancellationMarker);
  assert.equal(pendingParserRequest.extension, "txt", "Worker sent the wrong file extension to the parser sandbox.");
  const deleteDuringParse = await apiRequest(`/v1/sources/${parserCancellationSourceId}`, {
    method: "DELETE",
    cookie: secondLogin.cookie,
  });
  assert.equal(deleteDuringParse.status, 202, "Could not delete a source while the parser sandbox was processing it.");
  await parserSandbox.waitForAbort(pendingParserRequest);

  const parserCancellationDeadline = Date.now() + 10_000;
  let parserCancellationState = "";
  while (Date.now() < parserCancellationDeadline) {
    parserCancellationState = runPsql(
      `SELECT status FROM orbit.processing_attempts WHERE id = ${sqlLiteral(parserCancellationAttemptId)}`,
    );
    if (parserCancellationState === "cancelled") break;
    await delay(50);
  }
  assert.equal(parserCancellationState, "cancelled", "Deleting a source did not cancel the parser-backed processing attempt.");
  const parserCancellationPassageCount = Number(runPsql(
    `SELECT count(*) FROM orbit.source_passages
     WHERE source_id = ${sqlLiteral(parserCancellationSourceId)}`,
  ));
  assert.equal(parserCancellationPassageCount, 0, "A parser result was persisted after its source was deleted.");
  assert.equal(
    aiProvider.countPassageRequests(parserCancellationMarker),
    0,
    "The worker sent source text to the hosted AI provider after source deletion during parsing.",
  );

  // Prove a worker that resumes after stale-claim recovery cannot persist its old provider response.
  const claimFenceMarker = `ORBIT E2E claim fence source ${id}: preserve private family archive preferences.`;
  const claimFenceImport = await apiRequest("/v1/imports/text", {
    body: { title: "Claim fencing race", text: claimFenceMarker, confirmAiProcessing: true },
    cookie: secondLogin.cookie,
    headers: { "Idempotency-Key": `orbit-claim-fence-${id}` },
  });
  assert.equal(claimFenceImport.status, 202, "Could not create the worker claim-fencing import.");
  const claimFenceImportId = claimFenceImport.json?.import?.id;
  assert.ok(typeof claimFenceImportId === "string", "Claim-fencing import returned no import ID.");
  const claimFenceAttemptId = runPsql(
    `SELECT id FROM orbit.processing_attempts WHERE import_id = ${sqlLiteral(claimFenceImportId)} LIMIT 1`,
  );
  assert.ok(claimFenceAttemptId, "Claim-fencing import did not create a processing attempt.");

  const firstProviderRequest = await aiProvider.waitForPassage(claimFenceMarker);
  const firstClaimState = runPsql(
    `SELECT status || ':' || coalesce(claim_token::text, '')
     FROM orbit.processing_attempts WHERE id = ${sqlLiteral(claimFenceAttemptId)}`,
  );
  assert.match(firstClaimState, /^running:[0-9a-f-]{36}$/u, "Worker one did not claim the test attempt.");

  worker.kill("SIGSTOP");
  workerPaused = true;
  const madeStale = runPsql(
    `UPDATE orbit.processing_attempts
     SET updated_at = now() - interval '16 minutes'
     WHERE id = ${sqlLiteral(claimFenceAttemptId)} AND status = 'running'`,
  );
  assert.match(madeStale, /^UPDATE 1$/u, "Could not mark the in-flight worker claim stale.");

  worker2 = spawn(process.execPath, ["apps/worker/dist/worker.js"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      NODE_ENV: "test",
      ORBIT_STORAGE_DIR: storageRoot,
      ...aiProviderEnv,
      ...parserSandboxEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  worker2.stdout.setEncoding("utf8").on("data", (chunk) => { worker2Output += chunk; });
  worker2.stderr.setEncoding("utf8").on("data", (chunk) => { worker2Output += chunk; });
  await waitForWorker(worker2, () => worker2Output);

  const secondProviderRequest = await aiProvider.waitForPassage(
    claimFenceMarker,
    firstProviderRequest.index + 1,
  );
  const secondClaimState = runPsql(
    `SELECT status || ':' || coalesce(claim_token::text, '')
     FROM orbit.processing_attempts WHERE id = ${sqlLiteral(claimFenceAttemptId)}`,
  );
  assert.match(secondClaimState, /^running:[0-9a-f-]{36}$/u, "Worker two did not reclaim the stale attempt.");
  const secondClaimToken = secondClaimState.slice("running:".length);
  assert.notEqual(
    secondClaimToken,
    firstClaimState.slice("running:".length),
    "Stale-claim recovery reused worker one's claim token.",
  );

  worker.kill("SIGCONT");
  workerPaused = false;
  const staleCandidateContent = `ORBIT E2E stale worker candidate ${id}: this preference must never be saved.`;
  aiProvider.respond(firstProviderRequest.request, staleCandidateContent);

  const staleDeadline = Date.now() + 15_000;
  let staleUsageOutcome = "";
  while (Date.now() < staleDeadline) {
    staleUsageOutcome = runPsql(
      `SELECT outcome FROM orbit.ai_usage
       WHERE processing_attempt_id = ${sqlLiteral(claimFenceAttemptId)}
       ORDER BY created_at ASC LIMIT 1`,
    );
    const currentState = runPsql(
      `SELECT status || ':' || coalesce(claim_token::text, '')
       FROM orbit.processing_attempts WHERE id = ${sqlLiteral(claimFenceAttemptId)}`,
    );
    if (staleUsageOutcome === "failed" && currentState === secondClaimState) break;
    await delay(100);
  }
  assert.equal(staleUsageOutcome, "failed", "The stale worker did not record its provider response as fenced.");
  const stateAfterStaleResponse = runPsql(
    `SELECT status || ':' || coalesce(claim_token::text, '')
     FROM orbit.processing_attempts WHERE id = ${sqlLiteral(claimFenceAttemptId)}`,
  );
  assert.equal(stateAfterStaleResponse, secondClaimState, "The stale worker overwrote worker two's active attempt claim.");
  const staleCandidateCount = Number(runPsql(
    `SELECT count(*) FROM orbit.memories WHERE user_id = ${sqlLiteral(secondMe.json.user.id)}
     AND content = ${sqlLiteral(staleCandidateContent)}`,
  ));
  assert.equal(staleCandidateCount, 0, "A stale worker persisted its obsolete AI candidate.");

  const activeCandidateContent = `ORBIT E2E active worker candidate ${id}: preserve private family archive preferences.`;
  aiProvider.respond(secondProviderRequest.request, activeCandidateContent);
  const completionDeadline = Date.now() + 15_000;
  let completedState = "";
  while (Date.now() < completionDeadline) {
    completedState = runPsql(
      `SELECT status || ':' || coalesce(claim_token::text, '')
       FROM orbit.processing_attempts WHERE id = ${sqlLiteral(claimFenceAttemptId)}`,
    );
    if (completedState === "completed:") break;
    await delay(100);
  }
  assert.equal(completedState, "completed:", "The active recovered worker did not complete the attempt.");
  const activeCandidateCount = Number(runPsql(
    `SELECT count(*) FROM orbit.memories WHERE user_id = ${sqlLiteral(secondMe.json.user.id)}
     AND content = ${sqlLiteral(activeCandidateContent)} AND status = 'candidate'`,
  ));
  assert.equal(activeCandidateCount, 1, "The recovered worker did not persist exactly one candidate.");
  await stopChild(worker2);
  worker2 = null;

  // A transient hosted-provider failure must reach pg-boss, be retried with
  // the same durable attempt, and complete without duplicating the memory.
  const retryMarker = `ORBIT E2E provider retry source ${id}: keep the selected archive preferences.`;
  const retryImport = await apiRequest("/v1/imports/text", {
    body: { title: "Provider retry", text: retryMarker, confirmAiProcessing: true },
    cookie: secondLogin.cookie,
    headers: { "Idempotency-Key": `orbit-provider-retry-${id}` },
  });
  assert.equal(retryImport.status, 202, "Could not create the provider-retry import.");
  const retryImportId = retryImport.json?.import?.id;
  assert.ok(typeof retryImportId === "string", "Provider-retry import returned no import ID.");
  const retryAttemptId = runPsql(
    `SELECT id FROM orbit.processing_attempts WHERE import_id = ${sqlLiteral(retryImportId)} LIMIT 1`,
  );
  assert.ok(retryAttemptId, "Provider-retry import did not create a processing attempt.");

  const firstRetryRequest = await aiProvider.waitForPassage(retryMarker);
  const firstRetryState = runPsql(
    `SELECT status || ':' || attempt_count::text
     FROM orbit.processing_attempts WHERE id = ${sqlLiteral(retryAttemptId)}`,
  );
  assert.equal(firstRetryState, "running:1", "Initial provider failure did not start from the first attempt.");
  const failedAt = Date.now();
  aiProvider.respondStatus(firstRetryRequest.request, 503);

  // API enqueue uses retryLimit=4, retryDelay=30 seconds and retryBackoff=true.
  // Allow a generous bound for scheduler and shared-runner load.
  const secondRetryRequest = await aiProvider.waitForPassage(
    retryMarker,
    firstRetryRequest.index + 1,
    120_000,
  );
  const retryElapsedMs = Date.now() - failedAt;
  const secondRetryState = runPsql(
    `SELECT status || ':' || attempt_count::text || ':' || coalesce(claim_token::text, '')
     FROM orbit.processing_attempts WHERE id = ${sqlLiteral(retryAttemptId)}`,
  );
  assert.match(
    secondRetryState,
    /^running:2:[0-9a-f-]{36}$/u,
    "The queue retry did not reclaim the failed attempt with a fresh claim token.",
  );
  assert.ok(retryElapsedMs >= 20_000, "The provider failure was retried before its configured backoff window elapsed.");

  const retriedCandidateContent = `ORBIT E2E retried candidate ${id}: keep the selected archive preferences.`;
  aiProvider.respond(secondRetryRequest.request, retriedCandidateContent);
  const retryCompletionDeadline = Date.now() + 20_000;
  let retriedState = "";
  while (Date.now() < retryCompletionDeadline) {
    retriedState = runPsql(
      `SELECT status || ':' || attempt_count::text || ':' || coalesce(claim_token::text, '')
       FROM orbit.processing_attempts WHERE id = ${sqlLiteral(retryAttemptId)}`,
    );
    if (retriedState === "completed:2:") break;
    await delay(100);
  }
  assert.equal(retriedState, "completed:2:", "The retried provider request did not complete the durable attempt.");

  const retryUsageOutcomes = runPsql(
    `SELECT count(*) FILTER (WHERE outcome = 'failed')::text || ':' ||
            count(*) FILTER (WHERE outcome = 'succeeded')::text
     FROM orbit.ai_usage WHERE processing_attempt_id = ${sqlLiteral(retryAttemptId)}`,
  );
  assert.equal(retryUsageOutcomes, "1:1", "Provider retry did not record one failed reservation and one successful retry.");
  const retriedCandidateCount = Number(runPsql(
    `SELECT count(*) FROM orbit.memories
     WHERE user_id = ${sqlLiteral(secondMe.json.user.id)}
       AND content = ${sqlLiteral(retriedCandidateContent)}
       AND status = 'candidate'`,
  ));
  assert.equal(retriedCandidateCount, 1, "The provider retry did not persist exactly one candidate.");

  // A hard worker-process death while the provider request is outstanding
  // must leave a durable stale claim. Startup recovery requeues the same
  // attempt with a fresh claim token and closes the abandoned usage reservation.
  assert.equal(workerPaused, false, "The primary worker must be running before crash-recovery E2E.");
  const crashMarker = `ORBIT E2E worker crash recovery ${id}: restore the approved archive preference.`;
  const crashImport = await apiRequest("/v1/imports/text", {
    body: { title: "Worker crash recovery", text: crashMarker, confirmAiProcessing: true },
    cookie: secondLogin.cookie,
    headers: { "Idempotency-Key": `orbit-worker-crash-recovery-${id}` },
  });
  assert.equal(crashImport.status, 202, "Could not create the worker-crash recovery import.");
  const crashImportId = crashImport.json?.import?.id;
  assert.ok(typeof crashImportId === "string", "Worker-crash import returned no ID.");
  const crashAttemptId = runPsql(
    `SELECT id FROM orbit.processing_attempts WHERE import_id = ${sqlLiteral(crashImportId)} LIMIT 1`,
  );
  assert.ok(crashAttemptId, "Worker-crash import did not create a processing attempt.");

  const firstCrashProviderRequest = await aiProvider.waitForPassage(crashMarker);
  const firstCrashState = runPsql(
    `SELECT status || ':' || attempt_count::text || ':' || coalesce(claim_token::text, '')
     FROM orbit.processing_attempts WHERE id = ${sqlLiteral(crashAttemptId)}`,
  );
  assert.match(firstCrashState, /^running:1:[0-9a-f-]{36}$/u, "The original worker did not claim the crash-recovery attempt.");
  const firstCrashClaimToken = firstCrashState.slice("running:1:".length);
  const firstCrashUsageState = runPsql(
    `SELECT string_agg(outcome, ',' ORDER BY created_at)
     FROM orbit.ai_usage WHERE processing_attempt_id = ${sqlLiteral(crashAttemptId)}`,
  );
  assert.equal(firstCrashUsageState, "reserved", "The original worker did not persist its provider usage reservation.");

  const staleCrashClaim = runPsql(
    `UPDATE orbit.processing_attempts
     SET updated_at = now() - interval '16 minutes'
     WHERE id = ${sqlLiteral(crashAttemptId)} AND status = 'running' AND claim_token = ${sqlLiteral(firstCrashClaimToken)}::uuid`,
  );
  assert.match(staleCrashClaim, /^UPDATE 1$/u, "Could not prepare the outstanding worker claim for crash recovery.");

  const crashedWorker = worker;
  crashedWorker.kill("SIGKILL");
  await new Promise((resolve, reject) => {
    if (crashedWorker.exitCode !== null || crashedWorker.signalCode !== null) {
      resolve();
      return;
    }
    const timeout = setTimeout(() => reject(new Error("The killed extraction worker did not exit.")), 10_000);
    crashedWorker.once("close", () => {
      clearTimeout(timeout);
      resolve();
    });
  });
  assert.equal(crashedWorker.signalCode, "SIGKILL", "The extraction worker was not terminated by SIGKILL.");
  worker = null;
  workerOutput = "";
  await aiProvider.waitForAbort(firstCrashProviderRequest.request);
  const abandonedReservation = runPsql(
    `SELECT string_agg(outcome, ',' ORDER BY created_at)
     FROM orbit.ai_usage WHERE processing_attempt_id = ${sqlLiteral(crashAttemptId)}`,
  );
  assert.equal(abandonedReservation, "reserved", "A hard-killed worker unexpectedly finalized its in-flight usage reservation.");

  worker = spawn(process.execPath, ["apps/worker/dist/worker.js"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      NODE_ENV: "test",
      ORBIT_STORAGE_DIR: storageRoot,
      ...aiProviderEnv,
      ...parserSandboxEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  worker.stdout.setEncoding("utf8").on("data", (chunk) => { workerOutput += chunk; });
  worker.stderr.setEncoding("utf8").on("data", (chunk) => { workerOutput += chunk; });
  await waitForWorker(worker, () => workerOutput);

  const recoveredCrashProviderRequest = await aiProvider.waitForPassage(
    crashMarker,
    firstCrashProviderRequest.index + 1,
    30_000,
  );
  const recoveredCrashState = runPsql(
    `SELECT status || ':' || attempt_count::text || ':' || coalesce(claim_token::text, '')
     FROM orbit.processing_attempts WHERE id = ${sqlLiteral(crashAttemptId)}`,
  );
  assert.match(recoveredCrashState, /^running:2:[0-9a-f-]{36}$/u, "Startup recovery did not reclaim the crashed attempt with a fresh claim token.");
  const recoveredCrashClaimToken = recoveredCrashState.slice("running:2:".length);
  assert.notEqual(
    recoveredCrashClaimToken,
    firstCrashClaimToken,
    "The replacement worker reused the claim token from the killed worker.",
  );
  const closedCrashReservation = runPsql(
    `SELECT string_agg(outcome, ',' ORDER BY created_at)
     FROM orbit.ai_usage WHERE processing_attempt_id = ${sqlLiteral(crashAttemptId)}`,
  );
  assert.equal(closedCrashReservation, "failed,reserved", "Recovery did not close the orphaned reservation before reserving the retry.");

  const recoveredCrashCandidate = `ORBIT E2E crash-recovered candidate ${id}: retain the approved archive preference.`;
  aiProvider.respond(recoveredCrashProviderRequest.request, recoveredCrashCandidate);
  const crashRecoveryDeadline = Date.now() + 20_000;
  let completedCrashState = "";
  while (Date.now() < crashRecoveryDeadline) {
    completedCrashState = runPsql(
      `SELECT status || ':' || attempt_count::text || ':' || coalesce(claim_token::text, '')
       FROM orbit.processing_attempts WHERE id = ${sqlLiteral(crashAttemptId)}`,
    );
    if (completedCrashState === "completed:2:") break;
    await delay(100);
  }
  assert.equal(completedCrashState, "completed:2:", "The replacement worker did not finish the recovered provider request.");
  const finalCrashUsageState = runPsql(
    `SELECT count(*) FILTER (WHERE outcome = 'failed')::text || ':' ||
            count(*) FILTER (WHERE outcome = 'succeeded')::text || ':' ||
            count(*) FILTER (WHERE outcome = 'reserved')::text
     FROM orbit.ai_usage WHERE processing_attempt_id = ${sqlLiteral(crashAttemptId)}`,
  );
  assert.equal(finalCrashUsageState, "1:1:0", "The worker crash left usage reserved or lost the successful retry accounting.");
  const recoveredCrashCandidateCount = Number(runPsql(
    `SELECT count(*) FROM orbit.memories
     WHERE user_id = ${sqlLiteral(secondMe.json.user.id)}::uuid
       AND content = ${sqlLiteral(recoveredCrashCandidate)}
       AND status = 'candidate'`,
  ));
  assert.equal(recoveredCrashCandidateCount, 1, "The recovered attempt did not persist exactly one candidate.");

  // Duplicate queue deliveries for an already-claimed attempt must not
  // create a second provider request or duplicate a candidate.
  const duplicateMarker = `ORBIT E2E duplicate queue delivery ${id}: retain the approved archive settings.`;
  const duplicateImport = await apiRequest("/v1/imports/text", {
    body: { title: "Duplicate queue delivery", text: duplicateMarker, confirmAiProcessing: true },
    cookie: secondLogin.cookie,
    headers: { "Idempotency-Key": `orbit-duplicate-delivery-${id}` },
  });
  assert.equal(duplicateImport.status, 202, "Could not create the duplicate-delivery import.");
  const duplicateImportId = duplicateImport.json?.import?.id;
  assert.ok(typeof duplicateImportId === "string", "Duplicate-delivery import returned no import ID.");
  const duplicateAttemptId = runPsql(
    `SELECT id FROM orbit.processing_attempts WHERE import_id = ${sqlLiteral(duplicateImportId)} LIMIT 1`,
  );
  assert.ok(duplicateAttemptId, "Duplicate-delivery import did not create a processing attempt.");

  const activeDuplicateRequest = await aiProvider.waitForPassage(duplicateMarker);
  const duplicateInitialState = runPsql(
    `SELECT status || ':' || attempt_count::text
     FROM orbit.processing_attempts WHERE id = ${sqlLiteral(duplicateAttemptId)}`,
  );
  assert.equal(duplicateInitialState, "running:1", "The original queue delivery did not claim the attempt once.");

  assert.ok(process.env.QUEUE_DATABASE_URL, "QUEUE_DATABASE_URL is required for duplicate-delivery E2E.");
  const duplicatePublisher = new PgBoss({
    connectionString: process.env.QUEUE_DATABASE_URL,
    schema: "pgboss",
    migrate: false,
    supervise: false,
    schedule: false,
  });
  await duplicatePublisher.start();
  try {
    const duplicateJobIds = await Promise.all([
      duplicatePublisher.send("orbit-extract-memories", {
        attemptId: duplicateAttemptId,
        userId: secondMe.json.user.id,
        importId: duplicateImportId,
      }),
      duplicatePublisher.send("orbit-extract-memories", {
        attemptId: duplicateAttemptId,
        userId: secondMe.json.user.id,
        importId: duplicateImportId,
      }),
    ]);
    assert.ok(duplicateJobIds.every((jobId) => typeof jobId === "string" && jobId.length > 0),
      "The duplicate queue deliveries were not accepted by pg-boss.");
  } finally {
    await duplicatePublisher.stop();
  }

  await delay(1_000);
  assert.equal(
    aiProvider.countPassageRequests(duplicateMarker),
    1,
    "Duplicate queue deliveries triggered more than one hosted-provider request.",
  );
  const duplicateFencedState = runPsql(
    `SELECT status || ':' || attempt_count::text
     FROM orbit.processing_attempts WHERE id = ${sqlLiteral(duplicateAttemptId)}`,
  );
  assert.equal(duplicateFencedState, "running:1", "Duplicate queue deliveries claimed an already-running attempt.");

  const duplicateCandidateContent = `ORBIT E2E single candidate after duplicate delivery ${id}: retain the approved archive settings.`;
  aiProvider.respond(activeDuplicateRequest.request, duplicateCandidateContent);
  const duplicateCompletionDeadline = Date.now() + 15_000;
  let duplicateCompletedState = "";
  while (Date.now() < duplicateCompletionDeadline) {
    duplicateCompletedState = runPsql(
      `SELECT status || ':' || attempt_count::text
       FROM orbit.processing_attempts WHERE id = ${sqlLiteral(duplicateAttemptId)}`,
    );
    if (duplicateCompletedState === "completed:1") break;
    await delay(100);
  }
  assert.equal(duplicateCompletedState, "completed:1", "The original queue delivery did not complete after duplicate delivery.");
  const duplicateCandidateCount = Number(runPsql(
    `SELECT count(*) FROM orbit.memories
     WHERE user_id = ${sqlLiteral(secondMe.json.user.id)}
       AND content = ${sqlLiteral(duplicateCandidateContent)}
       AND status = 'candidate'`,
  ));
  assert.equal(duplicateCandidateCount, 1, "Duplicate queue deliveries persisted more than one candidate.");

  // Deleting a source while a provider request is pending must abort the
  // outbound request and must not persist a candidate from its late response.
  const cancellationMarker = `ORBIT E2E in-flight source deletion ${id}: remove this source before saving suggestions.`;
  const cancellationImport = await apiRequest("/v1/imports/text", {
    body: { title: "In-flight cancellation", text: cancellationMarker, confirmAiProcessing: true },
    cookie: secondLogin.cookie,
    headers: { "Idempotency-Key": `orbit-inflight-cancel-${id}` },
  });
  assert.equal(cancellationImport.status, 202, "Could not create the in-flight cancellation import.");
  const cancellationImportId = cancellationImport.json?.import?.id;
  assert.ok(typeof cancellationImportId === "string", "Cancellation import returned no import ID.");
  const cancellationAttemptId = runPsql(
    `SELECT id FROM orbit.processing_attempts WHERE import_id = ${sqlLiteral(cancellationImportId)} LIMIT 1`,
  );
  const cancellationSourceId = runPsql(
    `SELECT id FROM orbit.sources WHERE import_id = ${sqlLiteral(cancellationImportId)} LIMIT 1`,
  );
  assert.ok(cancellationAttemptId && cancellationSourceId, "Cancellation import is missing its source or attempt.");

  const pendingProviderRequest = await aiProvider.waitForPassage(cancellationMarker);
  const deletePendingSource = await apiRequest(`/v1/sources/${cancellationSourceId}`, {
    method: "DELETE",
    cookie: secondLogin.cookie,
  });
  assert.equal(deletePendingSource.status, 202, "Could not delete the source during provider processing.");
  await aiProvider.waitForAbort(pendingProviderRequest.request);
  const cancelledCandidateContent = `ORBIT E2E cancelled provider result ${id}: this must not be saved after source deletion.`;
  assert.throws(
    () => aiProvider.respond(pendingProviderRequest.request, cancelledCandidateContent),
    /AI_STUB_RESPONSE_NOT_PENDING/u,
    "The test provider unexpectedly accepted a late response after the worker aborted its request.",
  );

  const cancellationDeadline = Date.now() + 10_000;
  let cancellationUsageOutcome = "";
  while (Date.now() < cancellationDeadline) {
    cancellationUsageOutcome = runPsql(
      `SELECT count(*) FILTER (WHERE outcome = 'failed')::text || ':' ||
              count(*) FILTER (WHERE outcome = 'reserved')::text
       FROM orbit.ai_usage WHERE processing_attempt_id = ${sqlLiteral(cancellationAttemptId)}`,
    );
    if (cancellationUsageOutcome === "1:0") break;
    await delay(50);
  }
  assert.equal(cancellationUsageOutcome, "1:0", "The cancelled provider request was not recorded as a failed reservation.");
  const cancellationAttemptState = runPsql(
    `SELECT status FROM orbit.processing_attempts WHERE id = ${sqlLiteral(cancellationAttemptId)}`,
  );
  assert.equal(cancellationAttemptState, "cancelled", "Source deletion did not keep the processing attempt cancelled.");
  const cancelledCandidateCount = Number(runPsql(
    `SELECT count(*) FROM orbit.memories
     WHERE user_id = ${sqlLiteral(secondMe.json.user.id)}
       AND content = ${sqlLiteral(cancelledCandidateContent)}
       AND status = 'candidate'`,
  ));
  assert.equal(cancelledCandidateCount, 0, "A candidate was saved after its source was deleted.");

  // Revoking AI-processing consent during a provider request must abort the
  // outbound request just like deleting its source does.
  const consentCancellationMarker = `ORBIT E2E in-flight consent revocation ${id}: stop this request before saving suggestions.`;
  const consentCancellationImport = await apiRequest("/v1/imports/text", {
    body: { title: "In-flight consent revocation", text: consentCancellationMarker, confirmAiProcessing: true },
    cookie: secondLogin.cookie,
    headers: { "Idempotency-Key": `orbit-inflight-consent-${id}` },
  });
  assert.equal(consentCancellationImport.status, 202, "Could not create the in-flight consent-revocation import.");
  const consentCancellationImportId = consentCancellationImport.json?.import?.id;
  assert.ok(typeof consentCancellationImportId === "string", "Consent-revocation import returned no import ID.");
  const consentCancellationAttemptId = runPsql(
    `SELECT id FROM orbit.processing_attempts WHERE import_id = ${sqlLiteral(consentCancellationImportId)} LIMIT 1`,
  );
  assert.ok(consentCancellationAttemptId, "Consent-revocation import did not create a processing attempt.");

  const pendingConsentRequest = await aiProvider.waitForPassage(consentCancellationMarker);
  const revokeActiveConsent = await apiRequest("/v1/ai-processing-consent", {
    method: "DELETE",
    cookie: secondLogin.cookie,
  });
  assert.equal(revokeActiveConsent.status, 200, "Could not revoke consent during an active provider request.");
  assert.equal(revokeActiveConsent.json?.revoked, true, "Active AI-processing consent was not revoked.");
  await aiProvider.waitForAbort(pendingConsentRequest.request);

  const consentCancelledCandidateContent = `ORBIT E2E cancelled consent result ${id}: this must not be saved after consent revocation.`;
  assert.throws(
    () => aiProvider.respond(pendingConsentRequest.request, consentCancelledCandidateContent),
    /AI_STUB_RESPONSE_NOT_PENDING/u,
    "The test provider unexpectedly accepted a late response after consent was revoked.",
  );

  const consentCancellationDeadline = Date.now() + 10_000;
  let consentCancellationUsageOutcome = "";
  while (Date.now() < consentCancellationDeadline) {
    consentCancellationUsageOutcome = runPsql(
      `SELECT count(*) FILTER (WHERE outcome = 'failed')::text || ':' ||
              count(*) FILTER (WHERE outcome = 'reserved')::text
       FROM orbit.ai_usage WHERE processing_attempt_id = ${sqlLiteral(consentCancellationAttemptId)}`,
    );
    if (consentCancellationUsageOutcome === "1:0") break;
    await delay(50);
  }
  assert.equal(consentCancellationUsageOutcome, "1:0", "Consent revocation did not release the active AI usage reservation.");
  const consentCancelledAttempt = runPsql(
    `SELECT status FROM orbit.processing_attempts WHERE id = ${sqlLiteral(consentCancellationAttemptId)}`,
  );
  assert.equal(consentCancelledAttempt, "cancelled", "Consent revocation did not keep the active extraction cancelled.");
  const consentCancelledCandidateCount = Number(runPsql(
    `SELECT count(*) FROM orbit.memories
     WHERE user_id = ${sqlLiteral(secondMe.json.user.id)}
       AND content = ${sqlLiteral(consentCancelledCandidateContent)}
       AND status = 'candidate'`,
  ));
  assert.equal(consentCancelledCandidateCount, 0, "A candidate was saved after AI-processing consent was revoked.");
  const consentCancelledImportState = await apiRequest(
    `/v1/imports/${consentCancellationImportId}`,
    { cookie: secondLogin.cookie },
  );
  assert.equal(consentCancelledImportState.json?.import?.status, "failed", "The import remained active after AI-processing consent was revoked.");

  process.stdout.write("ORBIT E2E checkpoint: parser cancellation, source deletion and AI-consent revocation cases passed.\n");
  // Confirmed-only export generation, request idempotency, private downloads
  // and asynchronous file deletion are exercised with the real worker.
  const exportMemoryContent = `ORBIT E2E confirmed export ${id}`;
  const exportMemory = await apiRequest("/v1/memories", {
    body: { content: exportMemoryContent, category: "Projects" },
    cookie: newLogin.cookie,
  });
  assert.equal(exportMemory.status, 201, "Could not create a confirmed memory for export.");
  const exportMemoryId = exportMemory.json?.memory?.id;
  assert.ok(typeof exportMemoryId === "string", "Export memory has no ID.");

  const hostileExportCreate = await apiRequest("/v1/exports", {
    body: { format: "markdown" },
    cookie: newLogin.cookie,
    origin: "https://attacker.example",
    headers: { "Idempotency-Key": `orbit-hostile-export-${id}` },
  });
  assert.equal(hostileExportCreate.status, 403, "Export creation accepted an untrusted origin.");

  const candidateContent = `ORBIT E2E unconfirmed candidate ${id}`;
  const candidateId = runPsql(
    `WITH created AS (
       INSERT INTO orbit.memories
         (user_id, content, category, origin, status, confidence, dedupe_key)
       VALUES (
         ${sqlLiteral(newMe.json.user.id)}::uuid,
         ${sqlLiteral(candidateContent)},
         'Projects',
         'stated',
         'candidate',
         0.8,
         decode(md5(${sqlLiteral("export-" + id)}), 'hex')
       )
       RETURNING id
     )
     SELECT id FROM created`,
  );
  assert.ok(candidateId, "Could not prepare an unconfirmed candidate for export checks.");

  const candidateExport = await apiRequest("/v1/exports", {
    body: { format: "markdown", memoryIds: [candidateId] },
    cookie: newLogin.cookie,
    headers: { "Idempotency-Key": `orbit-export-candidate-${id}` },
  });
  assert.equal(candidateExport.status, 400, "The export API accepted an unconfirmed candidate.");

  const exportKey = `orbit-export-${id}`;
  const exportCreated = await apiRequest("/v1/exports", {
    body: { format: "markdown" },
    cookie: newLogin.cookie,
    headers: { "Idempotency-Key": exportKey },
  });
  assert.equal(exportCreated.status, 202, "The Markdown export was not queued.");
  const exportId = exportCreated.json?.export?.id;
  assert.ok(typeof exportId === "string", "Export creation returned no ID.");

  const exportRetry = await apiRequest("/v1/exports", {
    body: { format: "markdown" },
    cookie: newLogin.cookie,
    headers: { "Idempotency-Key": exportKey },
  });
  assert.equal(exportRetry.status, 200, "An identical export retry was not idempotent.");
  assert.equal(exportRetry.json?.export?.id, exportId, "Export retry created a second export.");

  const exportKeyConflict = await apiRequest("/v1/exports", {
    body: { format: "json" },
    cookie: newLogin.cookie,
    headers: { "Idempotency-Key": exportKey },
  });
  assert.equal(exportKeyConflict.status, 409, "A reused export key with a different request was not rejected.");

  const otherUserExportRead = await apiRequest(`/v1/exports/${exportId}`, { cookie: secondLogin.cookie });
  assert.equal(otherUserExportRead.status, 404, "A second user could inspect another user's export.");

  let exportReady = false;
  const exportDeadline = Date.now() + 30_000;
  while (Date.now() < exportDeadline) {
    if (worker.exitCode !== null) {
      throw new Error(`ORBIT worker exited during export generation. Output:\n${workerOutput.slice(-5000)}`);
    }
    const currentExport = await apiRequest(`/v1/exports/${exportId}`, { cookie: newLogin.cookie });
    assert.equal(currentExport.status, 200, "The owner could not inspect their export.");
    const status = currentExport.json?.export?.status;
    if (status === "completed") {
      exportReady = true;
      break;
    }
    if (status === "failed") {
      throw new Error("The export worker marked a confirmed-memory export as failed.");
    }
    await delay(100);
  }
  assert.equal(exportReady, true, "The worker did not finish the export before the timeout.");

  const exportDownload = await apiRequest(`/v1/exports/${exportId}/download`, { cookie: newLogin.cookie });
  assert.equal(exportDownload.status, 200, "The owner could not download the completed export.");
  assert.ok(exportDownload.text.includes(exportMemoryContent), "The completed export omitted a confirmed memory.");
  assert.ok(!exportDownload.text.includes(candidateContent), "The completed export included an unconfirmed candidate.");

  const otherUserDownload = await apiRequest(`/v1/exports/${exportId}/download`, { cookie: secondLogin.cookie });
  assert.equal(otherUserDownload.status, 404, "A second user could download another user's export.");

  const exportStorageKey = runPsql(
    `SELECT storage_key FROM orbit.exports WHERE id = ${sqlLiteral(exportId)}`,
  );
  assert.ok(exportStorageKey, "The completed export has no private storage key.");
  const exportFilePath = join(storageRoot, ...exportStorageKey.split("/"));
  await access(exportFilePath);

  const hostileExportDelete = await apiRequest(`/v1/exports/${exportId}`, {
    method: "DELETE",
    cookie: newLogin.cookie,
    origin: "https://attacker.example",
  });
  assert.equal(hostileExportDelete.status, 403, "Export deletion accepted an untrusted origin.");

  const deletedExport = await apiRequest(`/v1/exports/${exportId}`, {
    method: "DELETE",
    cookie: newLogin.cookie,
  });
  assert.equal(deletedExport.status, 202, "The owner could not delete the completed export.");

  let exportPurged = false;
  const exportPurgeDeadline = Date.now() + 20_000;
  while (Date.now() < exportPurgeDeadline) {
    const remainingKey = runPsql(
      `SELECT COALESCE(storage_key, '') FROM orbit.exports WHERE id = ${sqlLiteral(exportId)}`,
    );
    if (!remainingKey) {
      exportPurged = true;
      break;
    }
    await delay(100);
  }
  assert.equal(exportPurged, true, "The worker did not clear the deleted export's storage key.");
  await assert.rejects(
    access(exportFilePath),
    { code: "ENOENT" },
    "The deleted export file remained in private storage.",
  );
  const deletedExportRead = await apiRequest(`/v1/exports/${exportId}`, { cookie: newLogin.cookie });
  assert.equal(deletedExportRead.status, 404, "A deleted export remained visible in export history.");
  const deletedExportDownload = await apiRequest(`/v1/exports/${exportId}/download`, { cookie: newLogin.cookie });
  assert.equal(deletedExportDownload.status, 404, "A deleted export remained downloadable.");

  process.stdout.write("ORBIT E2E checkpoint: confirmed-only export, download ownership and asynchronous export purge passed.\n");
  // Exercise password-confirmed account deletion while the real worker is online.
  const deletionEmail = `orbit-e2e-delete-${id}@example.test`;
  const deletionSignup = await apiRequest("/api/auth/sign-up/email", {
    body: { name: "ORBIT E2E Deletion", email: deletionEmail, password: oldPassword },
    ip: "198.51.100.40",
  });
  assert.ok(deletionSignup.ok, `Account-deletion test signup failed with HTTP ${deletionSignup.status}.`);

  const deletionVerificationMessage = await waitForMessage(
    (message) => message.toLowerCase().includes(deletionEmail) && message.includes("Verify your ORBIT email"),
    "account-deletion test email-verification",
  );
  const deletionVerificationToken = tokenFromMessage(deletionVerificationMessage, "account-deletion verification");
  const deletionVerified = await apiRequest(
    `/api/auth/verify-email?token=${encodeURIComponent(deletionVerificationToken)}`,
    { method: "GET", ip: "198.51.100.41" },
  );
  assert.ok(
    deletionVerified.ok || [301, 302, 303, 307, 308].includes(deletionVerified.status),
    "Account-deletion test email verification failed.",
  );

  const deletionLogin = await apiRequest("/api/auth/sign-in/email", {
    body: { email: deletionEmail, password: oldPassword },
    ip: "198.51.100.41",
  });
  assert.ok(deletionLogin.ok && deletionLogin.cookie, "Account-deletion test user could not sign in.");
  const deletionMe = await apiRequest("/v1/me", { cookie: deletionLogin.cookie });
  assert.equal(deletionMe.status, 200, "Account-deletion test session was not accepted.");
  const deletionUserId = deletionMe.json?.user?.id;
  assert.ok(typeof deletionUserId === "string", "Account-deletion test user ID was missing.");

  const deletionMemory = await apiRequest("/v1/memories", {
    body: { content: `ORBIT E2E account deletion tombstone ${id}`, category: "Personal" },
    cookie: deletionLogin.cookie,
  });
  assert.equal(deletionMemory.status, 201, "Could not create account data for deletion.");
  const deletionMemoryId = deletionMemory.json?.memory?.id;
  const deletionMemoryRemoved = await apiRequest(`/v1/memories/${deletionMemoryId}`, {
    method: "DELETE",
    cookie: deletionLogin.cookie,
  });
  assert.equal(deletionMemoryRemoved.status, 204, "Could not create a suppression tombstone before account deletion.");

  const deletionStorageKey = `${deletionUserId}/${randomUUID()}.txt`;
  const deletionStoragePath = join(storageRoot, ...deletionStorageKey.split("/"));
  await mkdir(join(storageRoot, deletionUserId), { recursive: true, mode: 0o700 });
  await writeFile(deletionStoragePath, "Private file that must be purged during account deletion.", { mode: 0o600 });

  // Many small purge keys keep the successful retry active long enough for two
  // independent workers to receive duplicate messages for the same deletion.
  const deletionRetryFixtureKeys = Array.from(
    { length: 128 },
    () => `${deletionUserId}/${randomUUID()}.txt`,
  );
  await Promise.all(deletionRetryFixtureKeys.map(async (key) => {
    const filePath = join(storageRoot, ...key.split("/"));
    await writeFile(filePath, "Account-deletion retry concurrency fixture.", { mode: 0o600 });
  }));
  const deletionPurgeValues = [
    [deletionStorageKey, "account_deleted"],
    ...deletionRetryFixtureKeys.map((key) => [key, "account_deleted"]),
  ].map(([key, reason]) =>
    `(${sqlLiteral(deletionUserId)}::uuid, ${sqlLiteral(key)}, ${sqlLiteral(reason)})`,
  ).join(", ");
  runPsql(
    `INSERT INTO orbit.file_purges (user_id, storage_key, reason) VALUES ${deletionPurgeValues}`,
  );

  const hostileAccountDelete = await apiRequest("/api/auth/delete-user", {
    body: { password: oldPassword },
    cookie: deletionLogin.cookie,
    ip: "198.51.100.42",
    origin: "https://attacker.example",
  });
  assert.ok(
    hostileAccountDelete.status === 403,
    `Account deletion accepted an untrusted origin (HTTP ${hostileAccountDelete.status}).`,
  );
  const sessionAfterHostileDelete = await apiRequest("/v1/me", { cookie: deletionLogin.cookie });
  assert.equal(sessionAfterHostileDelete.status, 200, "A rejected cross-origin delete request affected the current session.");

  // The account must be deleted safely even while its hosted-provider request
  // is still pending. Its first file-purge attempt is deliberately forced to fail
  // so we can prove identity retention, durable retry and concurrent-worker fencing.
  const deletionPendingMarker = `ORBIT E2E in-flight account deletion ${id}: this text must never become a saved candidate.`;
  const deletionPendingImport = await apiRequest("/v1/imports/text", {
    body: { title: "In-flight account deletion", text: deletionPendingMarker, confirmAiProcessing: true },
    cookie: deletionLogin.cookie,
    headers: { "Idempotency-Key": `orbit-inflight-account-delete-${id}` },
  });
  assert.equal(deletionPendingImport.status, 202, "Could not queue an import before account deletion.");
  const deletionPendingImportId = deletionPendingImport.json?.import?.id;
  assert.ok(typeof deletionPendingImportId === "string", "In-flight account-deletion import returned no ID.");
  const deletionPendingAttemptId = runPsql(
    `SELECT id FROM orbit.processing_attempts WHERE import_id = ${sqlLiteral(deletionPendingImportId)} LIMIT 1`,
  );
  assert.ok(deletionPendingAttemptId, "In-flight account-deletion import did not create a processing attempt.");
  const deletionPendingProviderRequest = await aiProvider.waitForPassage(deletionPendingMarker);

  // A directory at a file key causes the filesystem adapter's non-recursive
  // delete to fail safely. Its sentinel proves the failed attempt did not erase
  // unrelated data or cascade-delete the user's application record.
  await rm(deletionStoragePath, { force: true });
  await mkdir(deletionStoragePath, { recursive: true, mode: 0o700 });
  const deletionFailureSentinel = join(deletionStoragePath, "keep-until-retry.txt");
  await writeFile(deletionFailureSentinel, "Retain until the purge failure is repaired.", { mode: 0o600 });

  const accountDelete = await apiRequest("/api/auth/delete-user", {
    body: { password: oldPassword },
    cookie: deletionLogin.cookie,
    ip: "198.51.100.42",
  });
  assert.ok(accountDelete.ok, `Password-confirmed account deletion failed with HTTP ${accountDelete.status}: ${accountDelete.text.slice(0, 500)}`);
  process.stdout.write("ORBIT E2E checkpoint: account deletion request accepted; waiting for storage retry lifecycle.\n");
  await aiProvider.waitForAbort(deletionPendingProviderRequest.request);
  const deletedLateCandidate = `ORBIT E2E account deletion late response ${id}: must not be saved after deletion.`;
  assert.throws(
    () => aiProvider.respond(deletionPendingProviderRequest.request, deletedLateCandidate),
    /AI_STUB_RESPONSE_NOT_PENDING/u,
    "The provider accepted a late response after account deletion.",
  );
  const deletedSession = await apiRequest("/v1/me", { cookie: deletionLogin.cookie });
  assert.equal(deletedSession.status, 401, "Account deletion left the previous session usable.");

  const deletionJobId = runPsql(
    `SELECT id FROM orbit.account_deletion_jobs
     WHERE user_id = ${sqlLiteral(deletionUserId)}::uuid
     ORDER BY created_at DESC LIMIT 1`,
  );
  assert.ok(deletionJobId, "Account deletion did not retain its durable deletion job.");

  // Wait for the first worker to record a permanent-storage failure. Better Auth
  // identity deletion is immediate, but application data and the durable job
  // must remain until every private object has been removed successfully.
  const firstFailureDeadline = Date.now() + 20_000;
  let firstFailureState = "";
  while (Date.now() < firstFailureDeadline) {
    if (worker.exitCode !== null) {
      throw new Error(`ORBIT worker exited during the expected purge failure. Output:\n${workerOutput.slice(-5000)}`);
    }
    firstFailureState = runPsql(
      `SELECT status || ':' || attempt_count::text || ':' || coalesce(error_code, '') || ':' || coalesce(claim_token::text, '')
       FROM orbit.account_deletion_jobs WHERE id = ${sqlLiteral(deletionJobId)}::uuid`,
    );
    if (firstFailureState.startsWith("failed:1:ACCOUNT_PURGE_FAILED:")) break;
    await delay(100);
  }
  const accountDeletionQueueStates = runPsql(
    `SELECT COALESCE(string_agg(state::text, ',' ORDER BY created_on), '')
     FROM pgboss.job
     WHERE name = 'orbit-delete-account'
       AND data->>'deletionId' = ${sqlLiteral(deletionJobId)}`,
  );
  assert.match(
    firstFailureState,
    /^failed:1:ACCOUNT_PURGE_FAILED:$/u,
    `The first account-deletion storage failure was not durably recorded or fenced. State=${firstFailureState || "EMPTY"}; queueStates=${accountDeletionQueueStates || "EMPTY"}; workerOutput=${workerOutput.slice(-1500)}`,
  );

  const appUserAfterPurgeFailure = Number(runPsql(
    `SELECT count(*) FROM orbit.users WHERE id = ${sqlLiteral(deletionUserId)}::uuid`,
  ));
  const authUserAfterPurgeFailure = Number(runPsql(
    `SELECT count(*) FROM authn."user" WHERE id = ${sqlLiteral(deletionUserId)}`,
  ));
  assert.equal(appUserAfterPurgeFailure, 1, "A failed private-file purge deleted the application user record.");
  assert.equal(authUserAfterPurgeFailure, 0, "Password-confirmed account deletion did not revoke the authentication identity.");
  assert.equal(
    await readFile(deletionFailureSentinel, "utf8"),
    "Retain until the purge failure is repaired.",
    "A failed purge removed the directory that caused the storage error.",
  );

  // Repair the object, then submit duplicate durable deletion messages while two
  // independent workers are online. Only one worker may claim this failed job.
  await rm(deletionStoragePath, { recursive: true, force: true });
  assert.equal(worker2, null, "The second worker fixture was not stopped before account-deletion concurrency testing.");
  worker2 = spawn(process.execPath, ["apps/worker/dist/worker.js"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      NODE_ENV: "test",
      ORBIT_STORAGE_DIR: storageRoot,
      ...aiProviderEnv,
      ...parserSandboxEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  worker2.stdout.setEncoding("utf8").on("data", (chunk) => { worker2Output += chunk; });
  worker2.stderr.setEncoding("utf8").on("data", (chunk) => { worker2Output += chunk; });
  await waitForWorker(worker2, () => worker2Output);

  assert.ok(process.env.QUEUE_DATABASE_URL, "QUEUE_DATABASE_URL is required for account-deletion retry E2E.");
  const deletionRetryPublisher = new PgBoss({
    connectionString: process.env.QUEUE_DATABASE_URL,
    schema: "pgboss",
    migrate: false,
    supervise: false,
    schedule: false,
  });
  await deletionRetryPublisher.start();
  try {
    const retryJobIds = await Promise.all([
      deletionRetryPublisher.send("orbit-delete-account", { deletionId: deletionJobId, userId: deletionUserId }),
      deletionRetryPublisher.send("orbit-delete-account", { deletionId: deletionJobId, userId: deletionUserId }),
    ]);
    assert.ok(retryJobIds.every((jobId) => typeof jobId === "string" && jobId.length > 0),
      "Duplicate account-deletion retry messages were not accepted by pg-boss.");
  } finally {
    await deletionRetryPublisher.stop();
  }

  let accountDeletionCompleted = false;
  let observedConcurrentRetry = false;
  const accountDeletionDeadline = Date.now() + 45_000;
  while (Date.now() < accountDeletionDeadline) {
    if (worker.exitCode !== null) {
      throw new Error(`ORBIT worker exited during account-deletion retry. Output:\n${workerOutput.slice(-5000)}`);
    }
    if (worker2.exitCode !== null) {
      throw new Error(`ORBIT worker two exited during account-deletion retry. Output:\n${worker2Output.slice(-5000)}`);
    }
    const state = runPsql(
      `SELECT status || ':' || attempt_count::text
       FROM orbit.account_deletion_jobs WHERE id = ${sqlLiteral(deletionJobId)}::uuid`,
    );
    if (state === "running:2") observedConcurrentRetry = true;
    if (state === "completed:2") {
      accountDeletionCompleted = true;
      break;
    }
    if (state === "failed:2") {
      throw new Error("The repaired account-deletion retry failed again.");
    }
    await delay(50);
  }
  assert.equal(accountDeletionCompleted, true, "A worker did not complete account deletion after storage was repaired.");
  assert.equal(observedConcurrentRetry, true,
    "The duplicate-delivery retry did not expose a running claimed execution to the concurrent worker window.");
  process.stdout.write("ORBIT E2E checkpoint: account deletion completed after durable retry and duplicate-worker fencing.\n");

  await delay(500);
  const finalDeletionState = runPsql(
    `SELECT status || ':' || attempt_count::text || ':' || coalesce(error_code, '') || ':' || coalesce(claim_token::text, '')
     FROM orbit.account_deletion_jobs WHERE id = ${sqlLiteral(deletionJobId)}::uuid`,
  );
  assert.equal(finalDeletionState, "completed:2::",
    "Overlapping duplicate messages caused more than one retry claim or changed the completed deletion record.");
  await stopChild(worker2);
  worker2 = null;

  const remainingAccountData = runPsql(
    `SELECT
       (SELECT count(*) FROM orbit.users WHERE id = ${sqlLiteral(deletionUserId)}::uuid)::text || ':' ||
       (SELECT count(*) FROM authn."user" WHERE id = ${sqlLiteral(deletionUserId)})::text || ':' ||
       (SELECT count(*) FROM orbit.memories WHERE user_id = ${sqlLiteral(deletionUserId)}::uuid)::text || ':' ||
       (SELECT count(*) FROM orbit.memory_tombstones WHERE user_id = ${sqlLiteral(deletionUserId)}::uuid)::text || ':' ||
       (SELECT count(*) FROM orbit.file_purges WHERE user_id = ${sqlLiteral(deletionUserId)}::uuid)::text`,
  );
  assert.equal(remainingAccountData, "0:0:0:0:0", "Account deletion left active identity, memories, tombstones or purge records.");
  const deletedCandidateCount = Number(runPsql(
    `SELECT count(*) FROM orbit.memories
     WHERE user_id = ${sqlLiteral(deletionUserId)}::uuid
       AND content = ${sqlLiteral(deletedLateCandidate)}
       AND status = 'candidate'`,
  ));
  assert.equal(deletedCandidateCount, 0, "Account deletion persisted a late provider response as a memory candidate.");
  await assert.rejects(
    access(deletionStoragePath),
    { code: "ENOENT" },
    "Account deletion left a private file behind.",
  );

  // Simulate an object PUT that completed after the first account-prefix
  // purge but whose process died before the post-upload deletion-fence check.
  // The delayed, durable final purge must remove it after the five-minute
  // grace window without enumerating every permanent owner marker.
  await stopChild(worker);
  worker = null;
  await mkdir(join(storageRoot, deletionUserId), { recursive: true, mode: 0o700 });
  await writeFile(deletionStoragePath, "Late object written after the first account purge.", { mode: 0o600 });
  runPsql(
    `UPDATE orbit.account_deletion_jobs
     SET storage_fence_verified_at = NULL,
         updated_at = now() - interval '6 minutes'
     WHERE id = ${sqlLiteral(deletionJobId)}::uuid AND status = 'completed'`,
  );

  let lateFenceRecoveryOutput = "";
  worker = spawn(process.execPath, ["apps/worker/dist/worker.js"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      NODE_ENV: "test",
      ORBIT_STORAGE_DIR: storageRoot,
      ...aiProviderEnv,
      ...parserSandboxEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  worker.stdout.setEncoding("utf8").on("data", (chunk) => { workerOutput += chunk; lateFenceRecoveryOutput += chunk; });
  worker.stderr.setEncoding("utf8").on("data", (chunk) => { workerOutput += chunk; lateFenceRecoveryOutput += chunk; });
  await waitForWorker(worker, () => lateFenceRecoveryOutput);
  const finalFenceReceipt = runPsql(
    `SELECT COALESCE(storage_fence_verified_at::text, '')
     FROM orbit.account_deletion_jobs WHERE id = ${sqlLiteral(deletionJobId)}::uuid`,
  );
  assert.ok(finalFenceReceipt, "The worker did not persist the delayed final storage-fence purge receipt.");
  process.stdout.write("ORBIT E2E checkpoint: delayed final purge removed the simulated late object.\n");
  await assert.rejects(
    access(deletionStoragePath),
    { code: "ENOENT" },
    "The delayed final purge left a late object behind after the account-deletion job completed.",
  );

  // Verify that delayed final-fence recovery is bounded per startup pass.
  // 101 completed receipts must require two worker passes, not one unbounded scan.
  const sweepFixtures = Array.from({ length: 101 }, () => ({
    jobId: randomUUID(),
    userId: randomUUID(),
    objectId: randomUUID(),
  }));
  const sweepMarkerRoot = join(storageRoot, ".orbit-deleting");
  await mkdir(sweepMarkerRoot, { recursive: true, mode: 0o700 });
  for (const fixture of sweepFixtures) {
    await writeFile(
      join(sweepMarkerRoot, fixture.userId),
      new Date().toISOString(),
      { encoding: "utf8", mode: 0o600, flag: "wx" },
    );
    const ownerDirectory = join(storageRoot, fixture.userId);
    await mkdir(ownerDirectory, { recursive: true, mode: 0o700 });
    await writeFile(
      join(ownerDirectory, fixture.objectId + ".txt"),
      "Bounded delayed-purge fixture.",
      { encoding: "utf8", mode: 0o600, flag: "wx" },
    );
  }
  const sweepRows = sweepFixtures.map((fixture) =>
    `(${sqlLiteral(fixture.jobId)}::uuid, ${sqlLiteral(fixture.userId)}::uuid, 'completed', now() - interval '6 minutes')`
  ).join(", ");
  runPsql(
    "INSERT INTO orbit.account_deletion_jobs (id, user_id, status, updated_at) VALUES " + sweepRows,
  );
  process.stdout.write("ORBIT E2E checkpoint: inserted 101 eligible final-purge receipts and local object fixtures.\n");

  worker = spawn(process.execPath, ["apps/worker/dist/worker.js"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      NODE_ENV: "test",
      ORBIT_STORAGE_DIR: storageRoot,
      ...aiProviderEnv,
      ...parserSandboxEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let firstSweepOutput = "";
  worker.stdout.setEncoding("utf8").on("data", (chunk) => { workerOutput += chunk; firstSweepOutput += chunk; });
  worker.stderr.setEncoding("utf8").on("data", (chunk) => { workerOutput += chunk; firstSweepOutput += chunk; });
  await waitForWorker(worker, () => firstSweepOutput);

  const sweepJobArray = `ARRAY[${sweepFixtures.map((fixture) => sqlLiteral(fixture.jobId) + "::uuid").join(", ")}]`;
  const firstSweepCount = Number(runPsql(
    `SELECT count(*) FROM orbit.account_deletion_jobs
     WHERE id = ANY(${sweepJobArray}) AND storage_fence_verified_at IS NOT NULL`,
  ));
  assert.equal(firstSweepCount, 100, "One recovery pass must cap delayed final purges at 100 receipts.");
  process.stdout.write("ORBIT E2E checkpoint: first bounded pass acknowledged exactly 100 of 101 receipts.\n");
  const remainingSweepUserId = runPsql(
    `SELECT user_id::text FROM orbit.account_deletion_jobs
     WHERE id = ANY(${sweepJobArray}) AND storage_fence_verified_at IS NULL LIMIT 1`,
  );
  assert.ok(remainingSweepUserId, "The bounded first pass must leave one fixture for the next pass.");
  const remainingSweepFixture = sweepFixtures.find((fixture) => fixture.userId === remainingSweepUserId);
  assert.ok(remainingSweepFixture, "The remaining sweep receipt must map to its object fixture.");
  const remainingSweepPath = join(storageRoot, remainingSweepFixture.userId, remainingSweepFixture.objectId + ".txt");
  await access(remainingSweepPath);

  await stopChild(worker);
  worker = null;
  worker = spawn(process.execPath, ["apps/worker/dist/worker.js"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      NODE_ENV: "test",
      ORBIT_STORAGE_DIR: storageRoot,
      ...aiProviderEnv,
      ...parserSandboxEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let secondSweepOutput = "";
  worker.stdout.setEncoding("utf8").on("data", (chunk) => { workerOutput += chunk; secondSweepOutput += chunk; });
  worker.stderr.setEncoding("utf8").on("data", (chunk) => { workerOutput += chunk; secondSweepOutput += chunk; });
  await waitForWorker(worker, () => secondSweepOutput);
  const finalSweepCount = Number(runPsql(
    `SELECT count(*) FROM orbit.account_deletion_jobs
     WHERE id = ANY(${sweepJobArray}) AND storage_fence_verified_at IS NOT NULL`,
  ));
  assert.equal(finalSweepCount, 101, "A subsequent recovery pass must finish the bounded purge backlog.");
  process.stdout.write("ORBIT E2E checkpoint: second worker pass completed all 101 final-purge receipts.\n");
  await assert.rejects(
    access(remainingSweepPath),
    { code: "ENOENT" },
    "The second sweep pass left its late object behind.",
  );
  await stopChild(worker);
  worker = null;

  // Exercise the custom sign-in rate limit using one isolated test IP.
  const signinRateIp = "198.51.100.20";
  for (let attempt = 0; attempt < 5; attempt++) {
    const result = await apiRequest("/api/auth/sign-in/email", {
      body: { email, password: "Definitely-Wrong-Password!" },
      ip: signinRateIp,
    });
    assert.ok(!result.ok && result.status !== 429, `Sign-in rate limit triggered before attempt ${attempt + 1}.`);
  }
  const signinLimited = await apiRequest("/api/auth/sign-in/email", {
    body: { email, password: "Definitely-Wrong-Password!" },
    ip: signinRateIp,
  });
  assert.equal(signinLimited.status, 429, "The sign-in rate limit did not reject the sixth request.");

  // Exercise the custom signup rate limit with five distinct temporary addresses.
  const signupRateIp = "198.51.100.21";
  for (let attempt = 0; attempt < 5; attempt++) {
    const result = await apiRequest("/api/auth/sign-up/email", {
      body: {
        name: "ORBIT Rate Test",
        email: `orbit-rate-${id}-${attempt}@example.test`,
        password: oldPassword,
      },
      ip: signupRateIp,
    });
    assert.ok(result.ok, `Signup rate test attempt ${attempt + 1} failed with HTTP ${result.status}.`);
  }
  const signupLimited = await apiRequest("/api/auth/sign-up/email", {
    body: { name: "ORBIT Rate Test", email: `orbit-rate-${id}-blocked@example.test`, password: oldPassword },
    ip: signupRateIp,
  });
  assert.equal(signupLimited.status, 429, "The signup rate limit did not reject the sixth request.");

  // Unknown-address recovery requests should receive the same generic success while still being rate-limited.
  const recoveryRateIp = "198.51.100.22";
  const unknownEmail = `orbit-missing-${id}@example.test`;
  for (let attempt = 0; attempt < 3; attempt++) {
    const result = await apiRequest("/api/auth/request-password-reset", {
      body: { email: unknownEmail, redirectTo: `${webOrigin}/reset-password` },
      ip: recoveryRateIp,
    });
    assert.ok(result.ok, `Password recovery rate test attempt ${attempt + 1} failed with HTTP ${result.status}.`);
  }
  const recoveryLimited = await apiRequest("/api/auth/request-password-reset", {
    body: { email: unknownEmail, redirectTo: `${webOrigin}/reset-password` },
    ip: recoveryRateIp,
  });
  assert.equal(recoveryLimited.status, 429, "The password-recovery rate limit did not reject the fourth request.");

  console.log("ORBIT platform E2E passed: authentication, two-user memory ownership, pasted-text and file imports, AI consent revocation, upload idempotency/validation, source-purge restart recovery, confirmed-only exports/download/purge and password-confirmed account deletion.");
} catch (error) {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  if (apiOutput) console.error("API output (last 5 KB):\n" + apiOutput.slice(-5000));
  if (workerOutput) console.error("Worker output (last 5 KB):\n" + workerOutput.slice(-5000));
  if (worker2Output) console.error("Worker two output (last 5 KB):\n" + worker2Output.slice(-5000));
  process.exitCode = 1;
} finally {
  if (workerPaused && worker && worker.exitCode === null) worker.kill("SIGCONT");
  await cleanupStep("real parser worker", () => stopChild(realParserWorker), 20_000);
  await cleanupStep("second worker", () => stopChild(worker2), 20_000);
  await cleanupStep("primary worker", () => stopChild(worker), 20_000);
  await cleanupStep("API", () => stopChild(api), 20_000);
  await cleanupStep("parser mock", () => parserSandbox.close(), 5_000);
  await cleanupStep("AI mock", () => aiProvider.close(), 5_000);
  await cleanupStep("SMTP mock", () => smtp.close(), 5_000);
  await cleanupStep("temporary storage", () => rm(storageRoot, { recursive: true, force: true }), 5_000);
  await new Promise((resolve) => process.stdout.write(
    `ORBIT E2E cleanup finished with exit code ${process.exitCode ?? 0}.\\n`,
    resolve,
  ));
  // This is a standalone CI process. All owned children and local servers have
  // been explicitly stopped above; do not let an unrelated keep-alive handle
  // hold the successful E2E run open indefinitely.
  process.exit(process.exitCode ?? 0);
}

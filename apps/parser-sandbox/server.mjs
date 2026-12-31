import { timingSafeEqual } from "node:crypto";
import { writeSync } from "node:fs";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";

const HOST = "0.0.0.0";
const PORT = Number(process.env.PORT ?? "8080");
const AUTH_TOKEN = process.env.PARSER_SANDBOX_AUTH_TOKEN ?? "";
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_BODY_BYTES = Math.ceil(MAX_FILE_BYTES * 4 / 3) + 2_048;
const MAX_TEXT_CHARACTERS = 50_000;
const PARSER_TIMEOUT_MS = 30_000;
const ALLOWED_EXTENSIONS = new Set(["txt", "md", "json", "docx", "pdf"]);
const PARSER_PATH = fileURLToPath(new URL("./parser-child.js", import.meta.url));

if (AUTH_TOKEN.length < 32) {
  process.stderr.write("PARSER_SANDBOX_AUTH_TOKEN must contain at least 32 characters.\n");
  process.exit(1);
}
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65_535) {
  process.stderr.write("PARSER_SANDBOX_PORT_INVALID\n");
  process.exit(1);
}

function send(response, status, payload) {
  if (response.destroyed || response.writableEnded) return;
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": body.length,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(body);
}

function isBase64String(value) {
  if (value.length === 0 || value.length % 4 !== 0) return false;

  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  const dataLength = value.length - padding;
  for (let index = 0; index < dataLength; index += 1) {
    const code = value.charCodeAt(index);
    const isLetter = (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
    const isDigit = code >= 48 && code <= 57;
    if (!isLetter && !isDigit && code !== 43 && code !== 47) return false;
  }
  for (let index = dataLength; index < value.length; index += 1) {
    if (value.charCodeAt(index) !== 61) return false;
  }
  return true;
}

function decodedBase64Length(value) {
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  return (value.length / 4) * 3 - padding;
}

function authorized(request) {
  const header = request.headers.authorization ?? "";
  const prefix = "Bearer ";
  if (!header.startsWith(prefix)) return false;
  const provided = Buffer.from(header.slice(prefix.length), "utf8");
  const expected = Buffer.from(AUTH_TOKEN, "utf8");
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

function readJsonBody(request, response) {
  const declaredLength = Number(request.headers["content-length"] ?? "0");
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
    request.resume();
    send(response, 413, { error: "SOURCE_FILE_TOO_LARGE" });
    return Promise.resolve(null);
  }

  return new Promise((resolve) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    request.on("data", (value) => {
      if (settled) return;
      const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        settled = true;
        chunks.length = 0;
        send(response, 413, { error: "SOURCE_FILE_TOO_LARGE" });
        request.resume();
        resolve(null);
        return;
      }
      chunks.push(chunk);
    });

    request.once("end", () => {
      if (settled) return;
      settled = true;
      try {
        resolve(JSON.parse(Buffer.concat(chunks, total).toString("utf8")));
      } catch {
        send(response, 400, { error: "PARSER_REQUEST_INVALID" });
        resolve(null);
      }
    });

    request.once("error", () => {
      if (settled) return;
      settled = true;
      send(response, 400, { error: "PARSER_REQUEST_INVALID" });
      resolve(null);
    });

    request.once("aborted", () => {
      if (settled) return;
      settled = true;
      resolve(null);
    });
  });
}
function killProcessGroup(child) {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}

export async function runParser(sourcePath, extension, response, parserPath = PARSER_PATH, timeoutMs = PARSER_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      "--max-old-space-size=192",
      parserPath,
      sourcePath,
      extension,
    ], {
      cwd: join(sourcePath, ".."),
      env: {
        NODE_ENV: "production",
        PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
        HOME: join(sourcePath, ".."),
        TMPDIR: tmpdir(),
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      detached: true,
    });

    let stdout = "";
    let stderr = "";
    let tooMuchOutput = false;
    let timedOut = false;
    let disconnected = false;

    const cleanup = () => {
      clearTimeout(timer);
      response.off("close", onResponseClose);
    };
    const onResponseClose = () => {
      if (!response.writableEnded) {
        disconnected = true;
        killProcessGroup(child);
      }
    };
    response.once("close", onResponseClose);

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessGroup(child);
    }, timeoutMs);

    if (!child.stdout) {
      cleanup();
      killProcessGroup(child);
      reject(new Error("PARSER_PROCESS_FAILED"));
      return;
    }
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk) => {
      if (stderr.length < 512) stderr += chunk.slice(0, 512 - stderr.length);
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      if (stdout.length + chunk.length > MAX_TEXT_CHARACTERS * 4 + 2_048) {
        tooMuchOutput = true;
        killProcessGroup(child);
        return;
      }
      stdout += chunk;
    });
    child.once("error", (error) => {
      cleanup();
      const code = error && typeof error.code === "string" && /^[A-Z0-9_]+$/u.test(error.code)
        ? error.code
        : "SPAWN_ERROR";
      writeSync(2, `ORBIT parser spawn failed with ${code}.\\n`);
      reject(new Error("PARSER_PROCESS_FAILED"));
    });
    child.once("close", (code, signal) => {
      cleanup();
      if (disconnected) return resolve(null);
      if (timedOut) return reject(new Error("DOCUMENT_PARSE_TIMEOUT"));
      if (tooMuchOutput) return reject(new Error("PARSED_TEXT_LIMIT_EXCEEDED"));
      if (code !== 0) {
        const errorCode = /ERR_[A-Z0-9_]+/u.exec(stderr)?.[0];
        const parserCode = stderr.split(/\r?\n/u)
          .find((line) => /^[A-Z][A-Z0-9_]{0,79}$/u.test(line));
        const exitCode = code === null
          ? `SIGNAL_${String(signal ?? "UNKNOWN").replace(/[^A-Z0-9_]/gu, "_")}`
          : `EXIT_${code}`;
        const safeCode = errorCode ?? parserCode ?? exitCode;
        writeSync(2, `ORBIT parser child exited with ${safeCode}; stderrBytes=${Buffer.byteLength(stderr)}.\\n`);
        return reject(new Error(safeCode));
      }
      let value;
      try {
        value = JSON.parse(stdout);
      } catch {
        return reject(new Error("DOCUMENT_PARSE_INVALID_OUTPUT"));
      }
      if (
        !value || typeof value !== "object" || Array.isArray(value) ||
        typeof value.text !== "string" || value.text.trim().length === 0 ||
        value.text.length > MAX_TEXT_CHARACTERS ||
        (Object.keys(value).some((key) => key !== "text" && key !== "pageCount")) ||
        (value.pageCount !== undefined && (!Number.isInteger(value.pageCount) || value.pageCount < 1 || value.pageCount > 100))
      ) {
        return reject(new Error("DOCUMENT_PARSE_INVALID_OUTPUT"));
      }
      resolve({ text: value.text, ...(value.pageCount === undefined ? {} : { pageCount: value.pageCount }) });
    });
  });
}

export function createParserServer(options = {}) {
  const tempBaseDirectory = options.tempBaseDirectory ?? tmpdir();
  const parserPath = options.parserPath ?? PARSER_PATH;
  const parserTimeoutMs = options.parserTimeoutMs ?? PARSER_TIMEOUT_MS;
  let busy = false;
  const server = createServer(async (request, response) => {
    if (request.method === "GET" && request.url === "/healthz") {
      send(response, 200, { status: "ok" });
      return;
    }
    if (request.method !== "POST" || request.url !== "/v1/parse") {
      request.resume();
      send(response, 404, { error: "NOT_FOUND" });
      return;
    }
    if (!authorized(request)) {
      request.resume();
      send(response, 401, { error: "UNAUTHORIZED" });
      return;
    }
    if (busy) {
      request.resume();
      send(response, 429, { error: "PARSER_BUSY" });
      return;
    }
    if (!String(request.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
      request.resume();
      send(response, 415, { error: "UNSUPPORTED_CONTENT_TYPE" });
      return;
    }
  
    busy = true;
    let directory;
    let stage = "read_request";
    try {
      const body = await readJsonBody(request, response);
      if (body === null) return;
      if (
        !body || typeof body !== "object" || Array.isArray(body) ||
        typeof body.extension !== "string" ||
        typeof body.fileBase64 !== "string" ||
        Object.keys(body).some((key) => key !== "extension" && key !== "fileBase64")
      ) {
        send(response, 400, { error: "PARSER_REQUEST_INVALID" });
        return;
      }
      if (!ALLOWED_EXTENSIONS.has(body.extension)) {
        send(response, 415, { error: "UNSUPPORTED_FILE_TYPE" });
        return;
      }
      if (!isBase64String(body.fileBase64)) {
        send(response, 400, { error: "PARSER_REQUEST_INVALID" });
        return;
      }
      const decodedLength = decodedBase64Length(body.fileBase64);
      if (decodedLength > MAX_FILE_BYTES) {
        send(response, 413, { error: "SOURCE_FILE_TOO_LARGE" });
        return;
      }
      const buffer = Buffer.from(body.fileBase64, "base64");
      if (buffer.length !== decodedLength || buffer.toString("base64") !== body.fileBase64) {
        send(response, 400, { error: "PARSER_REQUEST_INVALID" });
        return;
      }
      if (buffer.length === 0) {
        send(response, 400, { error: "PARSER_REQUEST_INVALID" });
        return;
      }
  
      stage = "create_request_temp";
      directory = await mkdtemp(join(tempBaseDirectory, "orbit-parser-request-"));
      const sourcePath = join(directory, "source." + body.extension);
      stage = "write_request_file";
      await writeFile(sourcePath, buffer, { mode: 0o600, flag: "wx" });
      stage = "execute_parser_child";
      const result = await runParser(sourcePath, body.extension, response, parserPath, parserTimeoutMs);
      if (result) send(response, 200, result);
    } catch (error) {
      const code = error instanceof Error ? error.message : "DOCUMENT_PARSE_FAILED";
      const systemCode = error && typeof error === "object" && "code" in error &&
        typeof error.code === "string" && /^[A-Z0-9_]+$/u.test(error.code)
        ? error.code
        : "UNKNOWN";
      const diagnosticCode = /^[A-Z][A-Z0-9_]{0,79}$/u.test(code)
        ? code
        : systemCode;
      const errorName = error && typeof error === "object" && "name" in error &&
        typeof error.name === "string" && /^[A-Za-z]{1,32}$/u.test(error.name)
        ? error.name
        : "UNKNOWN";
      const errno = error && typeof error === "object" && "errno" in error &&
        typeof error.errno === "number" && Number.isSafeInteger(error.errno)
        ? String(error.errno)
        : "UNKNOWN";
      const syscall = error && typeof error === "object" && "syscall" in error &&
        typeof error.syscall === "string" && /^[A-Za-z0-9_]{1,48}$/u.test(error.syscall)
        ? error.syscall
        : "UNKNOWN";
      const rangeErrorCode = error instanceof RangeError
        ? error.message === "Invalid string length"
          ? "INVALID_STRING_LENGTH"
          : error.message === "Invalid typed array length"
            ? "INVALID_TYPED_ARRAY_LENGTH"
            : error.message === "Array buffer allocation failed"
              ? "ARRAY_BUFFER_ALLOCATION_FAILED"
              : error.message === "Maximum call stack size exceeded"
                ? "MAXIMUM_CALL_STACK_SIZE_EXCEEDED"
                : /^Cannot create a Buffer larger than [0-9]+ bytes$/u.test(error.message)
                  ? "BUFFER_TOO_LARGE"
                  : "RANGEERROR"
        : errorName.toUpperCase();
      const safeDiagnosticCode = diagnosticCode === "UNKNOWN" ? rangeErrorCode : diagnosticCode;
      const safeCode = `PARSER_${stage.toUpperCase()}_${safeDiagnosticCode.slice(0, 52)}`.slice(0, 80);
      process.stderr.write(
        `ORBIT parser request failed stage=${stage} name=${errorName} code=${systemCode} errno=${errno} syscall=${syscall}\\n`,
      );
      send(response, 422, { error: safeCode });
    } finally {
      if (directory) await rm(directory, { recursive: true, force: true }).catch(() => undefined);
      busy = false;
    }
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 1_000;
  return server;
}

const server = createParserServer();
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  server.listen(PORT, HOST, () => {
    process.stdout.write("ORBIT parser sandbox ready.\\n");
  });
}

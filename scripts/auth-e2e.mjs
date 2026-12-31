#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import net from "node:net";
import { randomUUID } from "node:crypto";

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
  const server = net.createServer((socket) => {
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
    server.listen(smtpPort, smtpHost, () => resolve(server));
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
  };
  const response = await fetch(`${apiBase}${path}`, {
    method: options.method ?? (options.body === undefined ? "GET" : "POST"),
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    redirect: "manual",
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

async function waitForApi(child) {
  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`ORBIT API exited before becoming healthy. Output:\n${apiOutput.slice(-5000)}`);
    }
    try {
      const response = await fetch(`${apiBase}/healthz`);
      if (response.ok) return;
    } catch {
      // Keep polling during API startup.
    }
    await delay(200);
  }
  throw new Error(`ORBIT API did not become healthy. Output:\n${apiOutput.slice(-5000)}`);
}

const smtp = await startSmtpSink();
const api = spawn(process.execPath, ["apps/api/dist/server.js"], {
  cwd: process.cwd(),
  env: {
    ...process.env,
    NODE_ENV: "test",
    API_HOST: "127.0.0.1",
    API_PORT: String(apiPort),
    AI_PROCESSING_ENABLED: "false",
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
  ], { stdio: "pipe" });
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

  const duplicateMemory = await apiRequest("/v1/memories", {
    body: { content: firstMemoryContent, category: "Preferences" },
    cookie: newLogin.cookie,
  });
  assert.equal(duplicateMemory.status, 409, "An exact duplicate memory was not rejected.");
  assert.equal(duplicateMemory.json?.duplicate, true, "Duplicate response did not identify the existing memory.");

  const hostileOriginWrite = await apiRequest("/v1/memories", {
    body: { content: `ORBIT E2E hostile-origin marker ${id}` },
    cookie: newLogin.cookie,
    origin: "https://attacker.example",
  });
  assert.equal(hostileOriginWrite.status, 403, "Memory writes accepted an untrusted origin.");

  const updatedMemoryContent = `${firstMemoryContent} after review`;
  const updatedMemory = await apiRequest(`/v1/memories/${firstMemoryId}`, {
    method: "PATCH",
    body: { content: updatedMemoryContent, category: "Goals" },
    cookie: newLogin.cookie,
  });
  assert.equal(updatedMemory.status, 200, "The owner could not update their memory.");
  assert.equal(updatedMemory.json?.memory?.content, updatedMemoryContent, "Updated memory content was not saved.");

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

  console.log("ORBIT auth E2E passed: signup, unverified-login denial, email verification, sign-in, sign-out, session expiry, password recovery, reset-session revocation and rate limits.");
} catch (error) {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  if (apiOutput) console.error("API output (last 5 KB):\n" + apiOutput.slice(-5000));
  process.exitCode = 1;
} finally {
  api.kill("SIGTERM");
  await new Promise((resolve) => {
    if (api.exitCode !== null) return resolve();
    const timeout = setTimeout(() => {
      api.kill("SIGKILL");
      resolve();
    }, 5000);
    api.once("exit", () => {
      clearTimeout(timeout);
      resolve();
    });
  });
  await new Promise((resolve) => smtp.close(() => resolve()));
}

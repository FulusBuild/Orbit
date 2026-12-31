#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

const baseUrl = process.env.PARSER_SANDBOX_URL;
const token = process.env.PARSER_SANDBOX_AUTH_TOKEN;
const containerName = process.env.PARSER_SANDBOX_CONTAINER ?? "orbit-parser-ci";
const networkName = process.env.PARSER_SANDBOX_NETWORK ?? "orbit-parser-ci";
const timeout = (ms) => AbortSignal.timeout(ms);

assert.ok(baseUrl, "PARSER_SANDBOX_URL is required.");
assert.ok(token && token.length >= 32, "PARSER_SANDBOX_AUTH_TOKEN must be at least 32 characters.");

function dockerJson(args) {
  return JSON.parse(execFileSync("docker", args, { encoding: "utf8", timeout: 10_000 }));
}

async function waitReady() {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(new URL("/healthz", baseUrl), { signal: timeout(1_500) });
      if (response.ok) return;
    } catch {
      // Retry only during container startup.
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  const inspect = (() => {
    try {
      return execFileSync("docker", [
        "inspect", "--format",
        "{{.State.Status}} exit={{.State.ExitCode}} oom={{.State.OOMKilled}}",
        containerName,
      ], { encoding: "utf8", timeout: 5_000 }).trim();
    } catch {
      return "container-inspect-unavailable";
    }
  })();
  const logs = (() => {
    try {
      return execFileSync("docker", ["logs", containerName], {
        encoding: "utf8",
        timeout: 5_000,
        maxBuffer: 64 * 1024,
      }).trim();
    } catch {
      return "container-logs-unavailable";
    }
  })();
  const localProbe = (() => {
    try {
      return execFileSync("docker", [
        "exec", containerName, "node", "--input-type=module", "-e",
        "try { const r = await fetch('http://127.0.0.1:8080/healthz', { signal: AbortSignal.timeout(1500) }); process.stdout.write('HTTP_' + r.status); } catch { process.stdout.write('LOCAL_UNREACHABLE'); }",
      ], { encoding: "utf8", timeout: 4_000 }).trim();
    } catch {
      return "local-probe-unavailable";
    }
  })();
  process.stderr.write(`Parser sandbox startup diagnostics: state=${inspect}; localProbe=${localProbe}; logs=${logs}\n`);
  throw new Error("PARSER_SANDBOX_NOT_READY");
}

async function parse(body, auth = token) {
  return fetch(new URL("/v1/parse", baseUrl), {
    method: "POST",
    headers: {
      ...(auth ? { Authorization: `Bearer ${auth}` } : {}),
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    signal: timeout(35_000),
  });
}

await waitReady();
const good = await parse({ extension: "txt", fileBase64: Buffer.from("A sandboxed note.").toString("base64") });
assert.equal(good.status, 200, "Valid input did not parse.");
assert.deepEqual(await good.json(), { text: "A sandboxed note." });

const unauthenticated = await parse(
  { extension: "txt", fileBase64: Buffer.from("No access.").toString("base64") },
  "wrong-token",
);
assert.equal(unauthenticated.status, 401, "Parser accepted an invalid bearer token.");

const unsupported = await parse({ extension: "zip", fileBase64: Buffer.from("not a zip").toString("base64") });
assert.equal(unsupported.status, 415, "Parser accepted an unsupported extension.");

const tooLarge = await parse({ extension: "txt", fileBase64: Buffer.alloc(10 * 1024 * 1024 + 1, 0x61).toString("base64") });
assert.equal(tooLarge.status, 413, "Parser accepted a document over 10 MiB.");

const malformedDocx = await parse({ extension: "docx", fileBase64: Buffer.from("not a DOCX archive").toString("base64") });
assert.equal(malformedDocx.status, 422, "Parser accepted a malformed DOCX.");
const malformedBody = await malformedDocx.text();
assert.ok(!malformedBody.includes("not a DOCX archive"), "Parser echoed private source content.");
assert.ok(!malformedBody.includes("stack"), "Parser returned an internal stack trace.");

const [container] = dockerJson(["inspect", containerName]);
assert.equal(container.Config.User, "65532:65532", "Parser container is not running as its dedicated unprivileged user.");
assert.equal(container.HostConfig.ReadonlyRootfs, true, "Parser root filesystem is not read-only.");
assert.ok(container.HostConfig.CapDrop?.includes("ALL"), "Parser container has not dropped all Linux capabilities.");
assert.ok(
  container.HostConfig.SecurityOpt?.some((item) => item === "no-new-privileges:true"),
  "Parser container does not enable no-new-privileges.",
);
assert.equal(container.HostConfig.PidsLimit, 32, "Parser container is missing its PID limit.");
assert.ok(container.HostConfig.Memory >= 384 * 1024 * 1024, "Parser container memory cgroup limit is missing.");
assert.equal(container.HostConfig.MemorySwap, container.HostConfig.Memory, "Parser container swap is not capped at its memory limit.");
assert.ok(container.HostConfig.NanoCpus >= 1_000_000_000, "Parser container CPU cgroup limit is missing.");
assert.deepEqual(container.HostConfig.CapAdd ?? [], [], "Parser container unexpectedly adds capabilities.");
assert.deepEqual(container.Mounts ?? [], [], "Parser container unexpectedly has host mounts.");
assert.ok(container.HostConfig.Tmpfs?.["/tmp"]?.includes("size=32m"), "Parser request temp filesystem is not bounded.");
assert.ok(
  container.Config.Env.some((item) => item === `PARSER_SANDBOX_AUTH_TOKEN=${token}`),
  "Parser container did not receive the expected internal auth token.",
);
assert.ok(
  !container.Config.Env.some((item) => /DATABASE_URL|AI_API_KEY|AUTH_SECRET|QUEUE_DATABASE_URL|WORKER_DATABASE_URL/u.test(item)),
  "Parser container unexpectedly received application credentials.",
);

const [network] = dockerJson(["network", "inspect", networkName]);
assert.equal(network.Internal, true, "Parser network is not configured as internal.");
assert.ok(network.Containers && Object.keys(network.Containers).length === 1, "Parser network should contain only the isolated parser service.");

const egressScript = [
  "try {",
  "  await fetch('https://example.com', { signal: AbortSignal.timeout(2500) });",
  "  process.exitCode = 2;",
  "} catch {",
  "  process.stdout.write('BLOCKED');",
  "}",
].join("\n");
const egress = execFileSync("docker", ["exec", containerName, "node", "--input-type=module", "-e", egressScript], {
  encoding: "utf8",
  timeout: 5_000,
});
assert.equal(egress, "BLOCKED", "Parser container had unexpected public network egress.");

const readonlyProbe = [
  "import { writeFile } from 'node:fs/promises';",
  "try { await writeFile('/opt/orbit/parser/should-not-write', 'x'); process.exitCode = 2; }",
  "catch { process.stdout.write('READ_ONLY'); }",
].join("\n");
const readonly = execFileSync("docker", ["exec", containerName, "node", "--input-type=module", "-e", readonlyProbe], {
  encoding: "utf8",
  timeout: 5_000,
});
assert.equal(readonly, "READ_ONLY", "Parser could write into its read-only application filesystem.");

console.log("ORBIT parser sandbox E2E passed: parsing, auth, input boundaries, no source leakage, non-root/read-only container, cgroup limits, isolated network and blocked public egress.");

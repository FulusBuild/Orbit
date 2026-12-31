#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

const containerName = process.env.PARSER_SANDBOX_CONTAINER ?? "orbit-parser-ci";
const networkName = process.env.PARSER_SANDBOX_NETWORK ?? "orbit-parser-ci";

function docker(args, options = {}) {
  return execFileSync("docker", args, {
    encoding: "utf8",
    timeout: options.timeout ?? 15_000,
    maxBuffer: options.maxBuffer ?? 64 * 1024,
  }).trim();
}

function dockerJson(args) {
  return JSON.parse(docker(args));
}

async function waitReady() {
  const deadline = Date.now() + 20_000;
  const probe = "try { const response = await fetch('http://127.0.0.1:8080/healthz', { signal: AbortSignal.timeout(1000) }); process.stdout.write('HTTP_' + response.status); } catch { process.stdout.write('NOT_READY'); }";

  while (Date.now() < deadline) {
    try {
      if (docker(["exec", containerName, "node", "--input-type=module", "-e", probe], { timeout: 3_000 }) === "HTTP_200") {
        return;
      }
    } catch {
      // Retry only while the container is starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }

  const inspect = (() => {
    try {
      return docker(["inspect", "--format", "{{.State.Status}} exit={{.State.ExitCode}} oom={{.State.OOMKilled}}", containerName]);
    } catch {
      return "container-inspect-unavailable";
    }
  })();
  const logs = (() => {
    try {
      return docker(["logs", containerName]);
    } catch {
      return "container-logs-unavailable";
    }
  })();
  process.stderr.write(`Parser sandbox startup diagnostics: state=${inspect}; logs=${logs}\\n`);
  throw new Error("PARSER_SANDBOX_NOT_READY");
}

await waitReady();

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
assert.ok(container.HostConfig.Tmpfs?.["/tmp"]?.includes("size=32m,mode=1777"), "Parser request temp filesystem is not bounded.");
assert.deepEqual(container.HostConfig.PortBindings ?? {}, {}, "Parser service port must not be published to the host.");
assert.ok(
  !container.Config.Env.some((item) => /DATABASE_URL|AI_API_KEY|AUTH_SECRET|QUEUE_DATABASE_URL|WORKER_DATABASE_URL/u.test(item)),
  "Parser container unexpectedly received application credentials.",
);

const tokenEntry = container.Config.Env.find((item) => item.startsWith("PARSER_SANDBOX_AUTH_TOKEN="));
const token = tokenEntry?.slice("PARSER_SANDBOX_AUTH_TOKEN=".length) ?? "";
assert.ok(token.length >= 32, "Parser container did not receive a sufficiently long internal token.");

const [network] = dockerJson(["network", "inspect", networkName]);
assert.equal(network.Internal, true, "Parser network is not configured as internal.");

const cgroupProbe = `import { readFile } from "node:fs/promises";
const names = ["memory.max", "memory.swap.max", "cpu.max", "pids.max", "pids.current"];
const values = {};
for (const name of names) values[name] = (await readFile("/sys/fs/cgroup/" + name, "utf8")).trim();
process.stdout.write(JSON.stringify(values));`;
const cgroup = JSON.parse(docker([
  "exec", containerName, "node", "--input-type=module", "-e", cgroupProbe,
], { timeout: 5_000 }));
assert.equal(cgroup["memory.max"], String(container.HostConfig.Memory), "The live parser cgroup memory limit differs from Docker's configured limit.");
assert.equal(cgroup["memory.swap.max"], "0", "The live parser cgroup unexpectedly permits swap beyond its memory limit.");
assert.equal(cgroup["cpu.max"], "100000 100000", "The live parser cgroup CPU quota is not one CPU.");
assert.equal(cgroup["pids.max"], String(container.HostConfig.PidsLimit), "The live parser cgroup PID limit differs from Docker's configured limit.");
assert.ok(Number(cgroup["pids.current"]) < Number(cgroup["pids.max"]), "The parser service is already at its PID limit.");

// Probe the exact child-process execution path inside the service container.
// This keeps the failure diagnostic separate from the HTTP wrapper and emits
// only exit/error metadata and parser-owned safe error codes, never document text.
const parserProbe = `import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
const directory = await mkdtemp(join(tmpdir(), "orbit-parser-probe-"));
try {
  const sourcePath = join(directory, "source.txt");
  await writeFile(sourcePath, "A sandboxed note.", { mode: 0o600, flag: "wx" });
  const result = spawnSync(process.execPath, [
    "--max-old-space-size=192",
    "/opt/orbit/parser/parser-child.js",
    sourcePath,
    "txt",
  ], {
    cwd: directory,
    encoding: "utf8",
    timeout: 10000,
    detached: true,
    env: { NODE_ENV: "production", PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin", HOME: directory, TMPDIR: tmpdir() },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const stderr = result.stderr ?? "";
  const safeDiagnostic = /ORBIT_PARSER_CHILD_SYSTEM_ERROR errno=(-?[0-9]+|UNKNOWN) syscall=([A-Za-z0-9_]+|UNKNOWN)/u.exec(stderr);
  const safeCode = stderr.split(/\\r?\\n/u).find((line) => /^[A-Z][A-Z0-9_]{0,79}$/u.test(line)) ?? "NONE";
  const nodeCode = /\\bcode:\\s*["']([A-Z0-9_]{1,48})["']/u.exec(stderr)?.[1] ?? "NONE";
  const nodeErrno = /\\berrno:\\s*(-?[0-9]+)/u.exec(stderr)?.[1] ?? "NONE";
  const nodeSyscall = /\\bsyscall:\\s*["']([A-Za-z0-9_]+)/u.exec(stderr)?.[1] ?? "NONE";
  const errorType = /\\n([A-Za-z]+Error):/u.exec(stderr)?.[1] ?? "UNKNOWN";
  const referenceErrorSymbol = /ReferenceError:\\s*([A-Za-z_$][A-Za-z0-9_$]*)\\s+is not defined/u.exec(stderr)?.[1] ?? "NONE";
  const typeErrorProperty = /TypeError:[^\\n]{0,120}reading ["']([A-Za-z0-9_$]+)["']/u.exec(stderr)?.[1] ?? "NONE";
  const safeUpperError = /\\b([A-Z][A-Z0-9_]{1,63})\\b/u.exec(stderr)?.[1] ?? "NONE";
  process.stdout.write(JSON.stringify({
    status: result.status,
    signal: result.signal,
    spawnErrorCode: result.error?.code ?? "NONE",
    spawnErrno: typeof result.error?.errno === "number" ? result.error.errno : "NONE",
    spawnSyscall: result.error?.syscall ? String(result.error.syscall).split(/\\s+/u)[0] : "NONE",
    parserErrorCode: safeCode,
    parserErrno: safeDiagnostic?.[1] ?? "NONE",
    parserSyscall: safeDiagnostic?.[2] ?? "NONE",
    nodeErrorType: errorType,
    referenceErrorSymbol,
    typeErrorProperty,
    safeUpperError,
    nodeErrorCode: nodeCode,
    nodeErrno,
    nodeSyscall,
    stderrHasNodeInternalStack: /node:internal\\//u.test(stderr),
  }));
} finally {
  await rm(directory, { recursive: true, force: true });
}`;
const parserProbeOutput = docker([
  "exec", "--user", "65532:65532", containerName,
  "node", "--input-type=module", "-e", parserProbe,
], { timeout: 20_000 });
process.stdout.write(`Parser direct-child probe: ${parserProbeOutput}\\n`);

// Run the actual worker-side HTTP client from a separate unprivileged container
// on the parser-only network. The GitHub runner itself cannot address this
// internal service, and the parser network is not shared with PostgreSQL.
let clientOutput;
try {
  clientOutput = docker([
    "run", "--rm",
    "--network", networkName,
    "--read-only",
    "--tmpfs", "/tmp:rw,noexec,nosuid,nodev,size=8m",
    "--memory=128m", "--memory-swap=128m", "--cpus=0.5", "--pids-limit=16",
    "--cap-drop=ALL", "--security-opt=no-new-privileges:true",
    "--user", "65532:65532",
    "--env", `PARSER_SANDBOX_AUTH_TOKEN=${token}`,
    "orbit-parser-sandbox-ci", "node", "ci-client.mjs",
  ], { timeout: 60_000, maxBuffer: 128 * 1024 });
} catch (error) {
  const serviceLogs = (() => {
    try { return docker(["logs", containerName], { timeout: 5_000 }); }
    catch { return "parser-service-logs-unavailable"; }
  })();
  process.stderr.write(`Parser service safe diagnostics: ${serviceLogs}\\n`);
  throw error;
}
process.stdout.write(clientOutput);

// The runtime image must not contain the application checkout, environment
// files, Docker socket or mounted secret directories.
const filesystemProbe = `import { access } from "node:fs/promises";
const paths = ["/repo", "/workspace", "/app", "/opt/orbit/parser/.env", "/run/secrets", "/var/run/docker.sock"];
const present = [];
for (const path of paths) {
  try { await access(path); present.push(path); } catch { /* absent or inaccessible */ }
}
process.stdout.write(JSON.stringify(present));`;
const unexpectedPaths = JSON.parse(docker([
  "exec", containerName, "node", "--input-type=module", "-e", filesystemProbe,
], { timeout: 5_000 }));
assert.deepEqual(unexpectedPaths, [], "Parser runtime unexpectedly contains an application, environment, secret or Docker-socket path.");

// Every request-scoped temporary directory must be removed after successful,
// malformed and client-aborted requests.
const tempCleanupProbe = `import { readdir } from "node:fs/promises";
const leftovers = (await readdir("/tmp")).filter((name) => name.startsWith("orbit-parser-request-"));
process.stdout.write(JSON.stringify(leftovers));`;
const leftoverRequestDirectories = JSON.parse(docker([
  "exec", containerName, "node", "--input-type=module", "-e", tempCleanupProbe,
], { timeout: 5_000 }));
assert.deepEqual(leftoverRequestDirectories, [], "Parser left request-scoped temporary directories behind.");

const [currentNetwork] = dockerJson(["network", "inspect", networkName]);
assert.equal(currentNetwork.Internal, true, "Parser network lost its internal-only setting.");
assert.ok(
  currentNetwork.Containers && Object.keys(currentNetwork.Containers).length === 1,
  "The parser-only network should contain only the isolated parser service after the client exits.",
);

const egressProbe = "try { await fetch('https://example.com', { signal: AbortSignal.timeout(2500) }); process.exitCode = 2; } catch { process.stdout.write('BLOCKED'); }";
const egress = docker(["exec", containerName, "node", "--input-type=module", "-e", egressProbe], { timeout: 5_000 });
assert.equal(egress, "BLOCKED", "Parser container had unexpected public network egress.");

const readonlyProbe = "import { writeFile } from 'node:fs/promises'; try { await writeFile('/opt/orbit/parser/should-not-write', 'x'); process.exitCode = 2; } catch { process.stdout.write('READ_ONLY'); }";
const readonly = docker(["exec", containerName, "node", "--input-type=module", "-e", readonlyProbe], { timeout: 5_000 });
assert.equal(readonly, "READ_ONLY", "Parser could write into its read-only application filesystem.");

const pressureContainerOptions = [
  "--network", networkName,
  "--read-only",
  "--tmpfs", "/tmp:rw,noexec,nosuid,nodev,size=8m",
  "--cap-drop=ALL",
  "--security-opt=no-new-privileges:true",
  "--user", "65532:65532",
];

const cpuPressureProbe = `import { readFile } from "node:fs/promises";
const readStats = async () => {
  const rows = (await readFile("/sys/fs/cgroup/cpu.stat", "utf8")).trim().split(String.fromCharCode(10));
  return Object.fromEntries(rows.map((line) => {
    const [key, value] = line.trim().split(" ");
    return [key, Number(value)];
  }));
};
const cpuMax = (await readFile("/sys/fs/cgroup/cpu.max", "utf8")).trim();
const before = await readStats();
const deadline = performance.now() + 2_000;
let accumulator = 1;
while (performance.now() < deadline) accumulator = Math.imul(accumulator + 1, 1664525) >>> 0;
const after = await readStats();
const result = {
  cpuMax,
  throttledBefore: before.nr_throttled,
  throttledAfter: after.nr_throttled,
  throttledDelta: after.nr_throttled - before.nr_throttled,
  accumulator,
};
process.stdout.write(JSON.stringify(result));
if (cpuMax !== "10000 100000" || result.throttledDelta < 1) process.exitCode = 3;`;
const cpuPressure = JSON.parse(docker([
  "run", "--rm", ...pressureContainerOptions,
  "--memory=384m", "--memory-swap=384m", "--cpus=0.1", "--pids-limit=32",
  "orbit-parser-sandbox-ci", "node", "--input-type=module", "-e", cpuPressureProbe,
], { timeout: 15_000 }));
assert.equal(cpuPressure.cpuMax, "10000 100000", "The constrained CPU probe did not receive the expected cgroup quota.");
assert.ok(cpuPressure.throttledDelta > 0, "CPU-bound work was not throttled by the cgroup quota.");

const pidPressureProbe = `import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
const max = (await readFile("/sys/fs/cgroup/pids.max", "utf8")).trim();
const children = [];
let blockedByLimit = false;
let failureCode = "NONE";
const launch = () => new Promise((resolve) => {
  const child = spawn(process.execPath, ["--v8-pool-size=1", "-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
    windowsHide: true,
  });
  child.once("spawn", () => resolve({ child, code: "SPAWNED" }));
  child.once("error", (error) => resolve({ child, code: error.code ?? "UNKNOWN" }));
});
try {
  for (let index = 0; index < 64; index += 1) {
    const result = await launch();
    if (result.code === "SPAWNED") {
      children.push(result.child);
      continue;
    }
    failureCode = result.code;
    blockedByLimit = failureCode === "EAGAIN";
    break;
  }
  if (!blockedByLimit) throw new Error("PID_LIMIT_NOT_ENFORCED");
} finally {
  await Promise.all(children.map((child) => new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    child.once("close", resolve);
    child.kill("SIGKILL");
  })));
}
const current = Number((await readFile("/sys/fs/cgroup/pids.current", "utf8")).trim());
const result = { max, current, spawnedChildren: children.length, blockedByLimit, failureCode };
process.stdout.write(JSON.stringify(result));
if (max !== "32" || current >= Number(max) || !blockedByLimit || children.length < 1) process.exitCode = 4;`;
const pidPressure = JSON.parse(docker([
  "run", "--rm", ...pressureContainerOptions,
  "--memory=384m", "--memory-swap=384m", "--cpus=1", "--pids-limit=32",
  "orbit-parser-sandbox-ci", "node", "--input-type=module", "-e", pidPressureProbe,
], { timeout: 20_000 }));
assert.equal(pidPressure.max, "32", "The constrained PID probe did not receive its configured cgroup limit.");
assert.equal(pidPressure.blockedByLimit, true, "PID pressure did not fail closed with EAGAIN.");
assert.ok(pidPressure.spawnedChildren > 0 && pidPressure.spawnedChildren < 64, "PID pressure probe did not reach its process limit.");
assert.ok(pidPressure.current < Number(pidPressure.max), "PID pressure probe did not release child processes.");

const memoryPressureOptions = [
  "--network", networkName,
  "--read-only",
  "--tmpfs", "/tmp:rw,noexec,nosuid,nodev,size=512m,mode=1777",
  "--cap-drop=ALL",
  "--security-opt=no-new-privileges:true",
  "--user", "65532:65532",
];
const memoryPressureProbe = `import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
const readValues = async () => {
  const rows = (await readFile("/sys/fs/cgroup/memory.events", "utf8")).trim().split(String.fromCharCode(10));
  const events = Object.fromEntries(rows.map((line) => {
    const [key, value] = line.trim().split(/\\s+/u);
    return [key, Number(value)];
  }));
  const current = Number((await readFile("/sys/fs/cgroup/memory.current", "utf8")).trim());
  return { events, current };
};
const memoryMax = Number((await readFile("/sys/fs/cgroup/memory.max", "utf8")).trim());
const before = await readValues();
const child = spawn("dd", [
  "if=/dev/zero",
  "of=/tmp/orbit-memory-pressure.bin",
  "bs=4M",
  "status=none",
], {
  stdio: ["ignore", "ignore", "ignore"],
  windowsHide: true,
});
let peakMemory = before.current;
let reachedMemoryLimit = false;
const deadline = Date.now() + 15_000;
while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
  const sample = await readValues();
  peakMemory = Math.max(peakMemory, sample.current);
  if (
    (sample.events.max ?? 0) > (before.events.max ?? 0) ||
    (sample.events.oom_kill ?? 0) > (before.events.oom_kill ?? 0)
  ) {
    reachedMemoryLimit = true;
    child.kill("SIGKILL");
    break;
  }
  await new Promise((resolve) => setTimeout(resolve, 50));
}
if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
const exit = await new Promise((resolve) => {
  if (child.exitCode !== null || child.signalCode !== null) {
    resolve({ code: child.exitCode, signal: child.signalCode });
  } else {
    child.once("close", (code, signal) => resolve({ code, signal }));
  }
});
const after = await readValues();
const result = {
  memoryMax,
  peakMemory,
  memoryEventsMaxDelta: (after.events.max ?? 0) - (before.events.max ?? 0),
  oomKillDelta: (after.events.oom_kill ?? 0) - (before.events.oom_kill ?? 0),
  reachedMemoryLimit,
  childExitCode: exit.code,
  childSignal: exit.signal,
};
process.stdout.write(JSON.stringify(result));
if (
  !reachedMemoryLimit ||
  result.memoryMax !== 256 * 1024 * 1024 ||
  (result.memoryEventsMaxDelta < 1 && result.oomKillDelta < 1)
) process.exitCode = 5;
`;
const memoryPressure = JSON.parse(docker([
  "run", "--rm", ...memoryPressureOptions,
  "--memory=256m", "--memory-swap=256m", "--cpus=0.5", "--pids-limit=16",
  "orbit-parser-sandbox-ci", "node", "--input-type=module", "-e", memoryPressureProbe,
], { timeout: 25_000 }));
assert.equal(memoryPressure.memoryMax, 256 * 1024 * 1024, "The memory-pressure probe did not receive its configured cgroup limit.");
assert.equal(memoryPressure.reachedMemoryLimit, true, "The tmpfs writer did not reach the cgroup memory boundary.");
assert.ok(
  memoryPressure.memoryEventsMaxDelta >= 1 || memoryPressure.oomKillDelta >= 1,
  "The memory cgroup did not record a memory.max boundary or OOM-kill event.",
);
assert.ok(memoryPressure.peakMemory > 0, "The memory-pressure probe did not record resident cgroup memory usage.");

const healthAfterPressure = docker([
  "exec", containerName, "node", "--input-type=module", "-e",
  "const response = await fetch('http://127.0.0.1:8080/healthz', { signal: AbortSignal.timeout(2000) }); if (!response.ok) process.exitCode = 2; else process.stdout.write('HTTP_' + response.status);",
], { timeout: 5_000 });
assert.equal(healthAfterPressure, "HTTP_200", "The actual parser service was unhealthy after isolated resource-pressure tests.");

const recoveredWorkerClient = docker([
  "run", "--rm",
  "--network", networkName,
  "--read-only",
  "--tmpfs", "/tmp:rw,noexec,nosuid,nodev,size=8m",
  "--memory=128m", "--memory-swap=128m", "--cpus=0.5", "--pids-limit=16",
  "--cap-drop=ALL", "--security-opt=no-new-privileges:true",
  "--user", "65532:65532",
  "--env", `PARSER_SANDBOX_AUTH_TOKEN=${token}`,
  "orbit-parser-sandbox-ci", "node", "ci-client.mjs",
], { timeout: 60_000, maxBuffer: 128 * 1024 });
assert.ok(recoveredWorkerClient.includes("parser sandbox client checks passed"), "The worker-side parser client did not recover after isolated resource-pressure scenarios.");

console.log("ORBIT parser resource-pressure checks passed: live cgroup values match Docker limits; constrained CPU work is throttled; PID exhaustion returns EAGAIN and child processes are cleaned up; an isolated memory-pressure container is OOM-killed; the actual parser service and worker-side client remain healthy afterwards.");


console.log("ORBIT parser sandbox E2E passed: isolated network access, parser client, input boundaries, sanitized errors, non-root/read-only service, effective cgroup limits and pressure checks, no host mounts/port publishing, blocked egress, filesystem boundary and request-temp cleanup.");

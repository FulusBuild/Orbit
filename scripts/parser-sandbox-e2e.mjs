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

console.log("ORBIT parser sandbox E2E passed: isolated network access from client container, worker parser client, input boundaries, no source leakage, non-root/read-only service, cgroup limits, no host mounts/port publishing and blocked public egress.");

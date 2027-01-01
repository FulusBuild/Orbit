import { spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const NPM = process.platform === "win32" ? "npm.cmd" : "npm";

function runStep(label, args) {
  process.stdout.write("\n==> " + label + "\n");
  const result = spawnSync(NPM, args, {
    cwd: ROOT,
    env: process.env,
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(label + " failed" + (result.status === null ? "" : " (exit " + result.status + ")") + ".");
  }
}

function pipeLines(stream, label, output) {
  const lines = createInterface({ input: stream });
  lines.on("line", (line) => output.write("[" + label + "] " + line + "\n"));
}

function main() {
  if (process.platform === "win32") {
    throw new Error("The ORBIT local setup requires Linux, macOS or WSL.");
  }

  const setupScript = process.env.CODESPACE_NAME || process.env.GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN
    ? "setup:codespaces"
    : "setup:local";
  runStep("Prepare the private development database", ["run", setupScript]);

  // Build shared workspace packages once, in dependency order, before
  // starting the three long-running processes. This avoids concurrent builds.
  runStep("Build shared context", ["run", "build:context"]);
  runStep("Build database package", ["run", "build", "--workspace", "@orbit/db"]);
  runStep("Build AI package", ["run", "build", "--workspace", "@orbit/ai"]);
  runStep("Build storage package", ["run", "build", "--workspace", "@orbit/storage"]);

  process.stdout.write("\nStarting ORBIT API, worker and web app.\n");
  process.stdout.write("Open the forwarded ORBIT web port (3000). Press Ctrl+C here to stop all services.\n");

  const services = [
    { label: "API", args: ["run", "dev", "--workspace", "@orbit/api"] },
    { label: "WORKER", args: ["run", "dev", "--workspace", "@orbit/worker"] },
    { label: "WEB", args: ["run", "dev", "--workspace", "@orbit/web", "--", "--hostname", "0.0.0.0"] },
  ];
  const children = [];
  let stopping = false;

  function terminate(signal) {
    for (const child of children) {
      if (!child.pid || child.exitCode !== null) continue;
      try {
        process.kill(-child.pid, signal);
      } catch {
        try { child.kill(signal); } catch { /* already stopped */ }
      }
    }
  }

  function stopAll(exitCode) {
    if (stopping) return;
    stopping = true;
    process.exitCode = exitCode;
    terminate("SIGTERM");
    const forceStop = setTimeout(() => terminate("SIGKILL"), 8000);
    forceStop.unref();
  }

  process.once("SIGINT", () => stopAll(0));
  process.once("SIGTERM", () => stopAll(0));

  for (const service of services) {
    const child = spawn(NPM, service.args, {
      cwd: ROOT,
      env: process.env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.push(child);
    pipeLines(child.stdout, service.label, process.stdout);
    pipeLines(child.stderr, service.label, process.stderr);
    child.once("error", (error) => {
      process.stderr.write("[" + service.label + "] Failed to start: " + error.message + "\n");
      stopAll(1);
    });
    child.once("exit", (code, signal) => {
      if (!stopping) {
        process.stderr.write("[" + service.label + "] Stopped unexpectedly (code=" + code + ", signal=" + signal + "). Stopping the other services.\n");
        stopAll(code && code > 0 ? code : 1);
      }
    });
  }
}

try {
  main();
} catch (error) {
  const message = error instanceof Error ? error.message : "Unknown development startup error";
  process.stderr.write("ORBIT startup failed: " + message + "\n");
  process.exitCode = 1;
}

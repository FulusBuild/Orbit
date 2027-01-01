import { spawnSync } from "node:child_process";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { upsertEnvFile } from "./setup-local.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export function resolveCodespacesOrigins(environment) {
  const name = String(environment.CODESPACE_NAME ?? "").trim();
  const domain = String(environment.GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN ?? "").trim().toLowerCase();

  if (!name || !domain) {
    throw new Error("This setup must run inside GitHub Codespaces; its forwarding environment variables are missing.");
  }
  if (!/^[a-z0-9-]+$/iu.test(name)) {
    throw new Error("GitHub supplied an unexpected Codespaces name; refusing to generate forwarding URLs.");
  }
  if (!/^(?:[a-z0-9-]+\.)+[a-z]{2,}$/iu.test(domain)) {
    throw new Error("GitHub supplied an unexpected Codespaces forwarding domain; refusing to generate forwarding URLs.");
  }

  const apiBaseUrl = "https://" + name + "-4000." + domain;
  const webOrigin = "https://" + name + "-3000." + domain;
  new URL(apiBaseUrl);
  new URL(webOrigin);

  return { apiBaseUrl, webOrigin, apiHost: "0.0.0.0" };
}

function writePrivate(path, content) {
  writeFileSync(path, content, { encoding: "utf8", mode: 0o600 });
  chmodSync(path, 0o600);
}

function runLocalSetup() {
  const result = spawnSync("npm", ["run", "setup:local"], {
    cwd: ROOT,
    env: process.env,
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error("The guarded local setup failed" + (result.status === null ? "" : " (exit " + result.status + ")") + ".");
  }
}

function main() {
  const origins = resolveCodespacesOrigins(process.env);

  // Reuse the same guarded setup as local development. It only provisions
  // the dedicated PostgreSQL Compose service and refuses non-local databases.
  runLocalSetup();

  const rootEnvPath = resolve(ROOT, ".env");
  const rootEnv = readFileSync(rootEnvPath, "utf8");
  writePrivate(rootEnvPath, upsertEnvFile(rootEnv, {
    AUTH_BASE_URL: origins.apiBaseUrl,
    WEB_ORIGIN: origins.webOrigin,
    API_HOST: origins.apiHost,
  }));

  const webEnvPath = resolve(ROOT, "apps/web/.env.local");
  const webEnv = readFileSync(webEnvPath, "utf8");
  writePrivate(webEnvPath, upsertEnvFile(webEnv, {
    NEXT_PUBLIC_API_URL: origins.apiBaseUrl,
  }));

  process.stdout.write("\nORBIT is configured for private GitHub Codespaces ports.\n");
  process.stdout.write("Start the app with: npm run dev:local\n");
  process.stdout.write("Open the private ORBIT web port (3000) from the Ports panel.\n");
  process.stdout.write("Hosted AI remains disabled. No AWS, SMTP or paid API is configured.\n");
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : "";
if (import.meta.url === invokedPath) {
  try {
    main();
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown Codespaces setup error";
    process.stderr.write("ORBIT Codespaces setup stopped safely: " + message + "\n");
    process.exitCode = 1;
  }
}

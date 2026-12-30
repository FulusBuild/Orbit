import { config as loadDotEnv } from "dotenv";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PgBoss } from "pg-boss";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
loadDotEnv({ path: resolve(root, ".env"), override: false });

const connectionString = process.env.QUEUE_MIGRATION_URL;
if (!connectionString) {
  throw new Error("QUEUE_MIGRATION_URL is required to provision queues.");
}

const boss = new PgBoss({
  connectionString,
  schema: "pgboss",
  migrate: false,
  supervise: false,
  schedule: false,
});

boss.on("error", () => {
  process.stderr.write("pg-boss queue provisioning failed.\n");
});

let started = false;
try {
  await boss.start();
  started = true;
  const commonOptions = {
    retryLimit: 4,
    retryDelay: 30,
    retryBackoff: true,
    expireInSeconds: 900,
    deleteAfterSeconds: 604800,
  };
  await boss.createQueue("orbit-extract-memories", commonOptions);
  await boss.createQueue("orbit-export-context", commonOptions);
  await boss.createQueue("orbit-purge-export", commonOptions);
  await boss.createQueue("orbit-purge-source", commonOptions);
  await boss.createQueue("orbit-delete-account", commonOptions);
} finally {
  if (started) await boss.stop();
}

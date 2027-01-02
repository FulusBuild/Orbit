import { config as loadDotEnv } from "dotenv";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import {
  createPrivateFileStorage,
  LocalPostgresDeletionLedger,
} from "@orbit/storage";
import { verifyDatabaseIdentity } from "./restore-target-verification.mjs";
import { reconcileDeletionIntents } from "./restore-reconcile-core.mjs";
import { purgeDatabaseUser, purgeQueueJobs } from "./restore-reconcile-database.mjs";
import {
  resolveOwnerLocalRestoreConfig,
  verifyOwnerLedgerReaderPermissions,
  verifyOwnerRestoreStorageDirectory,
} from "./restore-owner-local-configuration.mjs";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
loadDotEnv({ path: resolve(repositoryRoot, ".env"), override: false });

async function main() {
  const config = resolveOwnerLocalRestoreConfig(process.env, repositoryRoot);

  // Validate all destructive-operation targets and the separate restore volume
  // before opening the reconciliation path.
  await verifyOwnerRestoreStorageDirectory(config.storageDirectory);

  const workerPool = new Pool({
    connectionString: config.workerDatabaseUrl,
    max: 2,
    connectionTimeoutMillis: 10_000,
    application_name: "orbit-owner-restore-worker",
  });
  const queuePool = new Pool({
    connectionString: config.queueDatabaseUrl,
    max: 1,
    connectionTimeoutMillis: 10_000,
    application_name: "orbit-owner-restore-queue",
  });
  const ledgerIdentityPool = new Pool({
    connectionString: config.ledgerDatabaseUrl,
    max: 1,
    connectionTimeoutMillis: 10_000,
    application_name: "orbit-owner-restore-ledger-check",
  });
  const ledger = new LocalPostgresDeletionLedger({
    connectionString: config.ledgerDatabaseUrl,
    integrityKey: config.ledgerHmacKey,
    schema: "orbit_deletion_ledger",
    maxConnections: 2,
  });

  try {
    await verifyDatabaseIdentity(workerPool, "WORKER", config.workerIdentity);
    await verifyDatabaseIdentity(queuePool, "QUEUE", config.queueIdentity);
    await verifyDatabaseIdentity(ledgerIdentityPool, "LEDGER", config.ledgerIdentity);
    await verifyOwnerLedgerReaderPermissions(ledgerIdentityPool);
    await ledger.settlePendingAppend();

    const storage = createPrivateFileStorage({
      driver: "local",
      rootDirectory: config.storageDirectory,
    });

    await reconcileDeletionIntents({
      backupId: config.backupId,
      manifestPath: config.manifestPath,
      ledger,
      storage,
      purgeQueueJobs: (userId) => purgeQueueJobs(queuePool, userId),
      purgeDatabaseUser: (event) => purgeDatabaseUser(workerPool, event),
    });
    process.stdout.write(
      "ORBIT owner-local restore reconciliation complete. Keep traffic fenced until operator verification and promotion.\n",
    );
  } finally {
    await Promise.allSettled([
      ledger.close(),
      ledgerIdentityPool.end(),
      queuePool.end(),
      workerPool.end(),
    ]);
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : "UNKNOWN_OWNER_RESTORE_FAILURE";
  process.stderr.write("ORBIT owner-local restore reconciliation failed: " + message + "\n");
  process.exitCode = 1;
});

import { config as loadDotEnv } from "dotenv";
import { resolve } from "node:path";
import { Pool } from "pg";
import { createPrivateFileStorage, S3DeletionLedger } from "@orbit/storage";
import { verifyDatabaseIdentity, verifyRestoreBucketIdentity } from "./restore-target-verification.mjs";
import { reconcileDeletionIntents } from "./restore-reconcile-core.mjs";
import { resolveRestoreS3Mode } from "./restore-s3-configuration.mjs";
import { purgeDatabaseUser, purgeQueueJobs } from "./restore-reconcile-database.mjs";

loadDotEnv({ path: resolve(process.cwd(), ".env"), override: false });

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error("RESTORE_CONFIG_MISSING_" + name);
  return value;
}

async function main() {
  if (process.env.ORBIT_RESTORE_TARGET !== "staging" ||
      process.env.ORBIT_RESTORE_FENCED !== "true") {
    throw new Error("RESTORE_REFUSED_UNLESS_STAGING_OPERATOR_FENCE_ATTESTED");
  }
  if (process.env.ORBIT_STORAGE_DRIVER !== "s3") {
    throw new Error("RESTORE_REQUIRES_PRIVATE_S3_STORAGE");
  }

  const restoreBucket = required("ORBIT_S3_BUCKET");
  const ledgerBucket = required("ORBIT_DELETION_LEDGER_BUCKET");
  if (restoreBucket === ledgerBucket) {
    throw new Error("RESTORE_DATA_AND_LEDGER_BUCKETS_MUST_BE_DISTINCT");
  }

  const restoreS3Mode = resolveRestoreS3Mode({
    allowLocalS3: process.env.ORBIT_RESTORE_ALLOW_LOCAL_S3 === "true",
    nodeEnv: process.env.NODE_ENV,
    dataEndpoint: process.env.ORBIT_S3_ENDPOINT_URL,
    ledgerEndpoint: process.env.ORBIT_DELETION_LEDGER_ENDPOINT_URL,
    workerDatabaseUrl: process.env.ORBIT_RESTORE_WORKER_DATABASE_URL,
    queueDatabaseUrl: process.env.ORBIT_RESTORE_QUEUE_DATABASE_URL,
  });
  const config = {
    manifestPath: required("ORBIT_RESTORE_MANIFEST_PATH"),
    backupId: required("ORBIT_RESTORE_BACKUP_ID"),
    expectedDataBucket: required("ORBIT_RESTORE_EXPECTED_DATA_BUCKET"),
    expectedLedgerBucket: required("ORBIT_RESTORE_EXPECTED_LEDGER_BUCKET"),
    workerDatabaseUrl: required("ORBIT_RESTORE_WORKER_DATABASE_URL"),
    queueDatabaseUrl: required("ORBIT_RESTORE_QUEUE_DATABASE_URL"),
    workerIdentity: {
      database: required("ORBIT_RESTORE_EXPECTED_WORKER_DATABASE"),
      role: required("ORBIT_RESTORE_EXPECTED_WORKER_ROLE"),
      clusterName: required("ORBIT_RESTORE_EXPECTED_WORKER_CLUSTER_NAME"),
    },
    queueIdentity: {
      database: required("ORBIT_RESTORE_EXPECTED_QUEUE_DATABASE"),
      role: required("ORBIT_RESTORE_EXPECTED_QUEUE_ROLE"),
      clusterName: required("ORBIT_RESTORE_EXPECTED_QUEUE_CLUSTER_NAME"),
    },
    storageRegion: required("ORBIT_S3_REGION"),
    storageKmsKeyId: restoreS3Mode.localTestMode ? undefined : required("ORBIT_S3_KMS_KEY_ID"),
    ledgerRegion: required("ORBIT_DELETION_LEDGER_REGION"),
    ledgerKmsKeyId: restoreS3Mode.localTestMode ? undefined : required("ORBIT_DELETION_LEDGER_KMS_KEY_ID"),
    ledgerHmacKey: required("ORBIT_DELETION_LEDGER_HMAC_KEY"),
  };
  verifyRestoreBucketIdentity(
    restoreBucket,
    ledgerBucket,
    config.expectedDataBucket,
    config.expectedLedgerBucket,
  );
  if (config.workerIdentity.role === config.queueIdentity.role) {
    throw new Error("RESTORE_DATABASE_ROLES_MUST_BE_DISTINCT");
  }

  const workerPool = new Pool({
    connectionString: config.workerDatabaseUrl,
    max: 2,
    connectionTimeoutMillis: 10_000,
    application_name: "orbit-restore-reconcile-worker",
  });
  const queuePool = new Pool({
    connectionString: config.queueDatabaseUrl,
    max: 1,
    connectionTimeoutMillis: 10_000,
    application_name: "orbit-restore-reconcile-queue",
  });

  try {
    await verifyDatabaseIdentity(workerPool, "WORKER", config.workerIdentity);
    await verifyDatabaseIdentity(queuePool, "QUEUE", config.queueIdentity);
  } catch (error) {
    await Promise.allSettled([queuePool.end(), workerPool.end()]);
    throw error;
  }

  const storage = createPrivateFileStorage({
    driver: "s3",
    bucket: restoreBucket,
    region: config.storageRegion,
    endpoint: process.env.ORBIT_S3_ENDPOINT_URL,
    forcePathStyle: process.env.ORBIT_S3_FORCE_PATH_STYLE === "true",
    kmsKeyId: config.storageKmsKeyId,
  });
  const ledger = new S3DeletionLedger({
    bucket: ledgerBucket,
    region: config.ledgerRegion,
    endpoint: process.env.ORBIT_DELETION_LEDGER_ENDPOINT_URL,
    kmsKeyId: config.ledgerKmsKeyId,
    integrityKey: config.ledgerHmacKey,
  });

  try {
    await reconcileDeletionIntents({
      backupId: config.backupId,
      manifestPath: config.manifestPath,
      ledger,
      storage,
      purgeQueueJobs: (userId) => purgeQueueJobs(queuePool, userId),
      purgeDatabaseUser: (event) => purgeDatabaseUser(workerPool, event),
    });
    process.stdout.write("ORBIT restore reconciliation complete. Keep traffic fenced until operator verification and promotion.\\n");

  } finally {
    await queuePool.end().catch(() => undefined);
    await workerPool.end().catch(() => undefined);
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : "UNKNOWN_RESTORE_FAILURE";
  process.stderr.write("ORBIT restore reconciliation failed: " + message + "\n");
  process.exitCode = 1;
});

import { config as loadDotEnv } from "dotenv";
import { resolve } from "node:path";
import { Pool } from "pg";
import { createPrivateFileStorage, S3DeletionLedger } from "@orbit/storage";
import { verifyDatabaseIdentity, verifyRestoreBucketIdentity } from "./restore-target-verification.mjs";
import { reconcileDeletionIntents } from "./restore-reconcile-core.mjs";
import { resolveRestoreS3Mode } from "./restore-s3-configuration.mjs";

loadDotEnv({ path: resolve(process.cwd(), ".env"), override: false });

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error("RESTORE_CONFIG_MISSING_" + name);
  return value;
}

async function purgeQueueJobs(pool, userId) {
  const columns = await pool.query(
    "SELECT table_name FROM information_schema.columns " +
    "WHERE table_schema = 'pgboss' AND column_name = 'data' " +
    "AND table_name IN ('job','archive')",
  );
  const tables = new Set(columns.rows.map((row) => row.table_name));
  if (!tables.has("job")) throw new Error("RESTORE_QUEUE_SCHEMA_UNSUPPORTED");

  const active = await pool.query(
    "DELETE FROM pgboss.job WHERE data->>'userId' = $1",
    [userId],
  );
  let archived = 0;
  if (tables.has("archive")) {
    const result = await pool.query(
      "DELETE FROM pgboss.archive WHERE data->>'userId' = $1",
      [userId],
    );
    archived = result.rowCount ?? 0;
  }

  const remaining = await pool.query(
    "SELECT count(*)::int AS count FROM pgboss.job WHERE data->>'userId' = $1",
    [userId],
  );
  if (remaining.rows[0]?.count !== 0) throw new Error("RESTORE_QUEUE_JOB_REMAINS");
  return { active: active.rowCount ?? 0, archived };
}

async function purgeDatabaseUser(pool, event) {
  const client = await pool.connect();
  let transactionStarted = false;
  try {
    await client.query("BEGIN");
    transactionStarted = true;
    await client.query("SELECT set_config('orbit.user_id', $1, true)", [event.userId]);
    await client.query("SELECT set_config('orbit.account_deleting', 'true', true)");

    // The SECURITY DEFINER function deletes Better Auth identity/session rows
    // without giving the worker direct authn schema/table privileges.
    await client.query("SELECT orbit.delete_auth_user_for_ledger($1::uuid)", [event.userId]);
    await client.query("DELETE FROM orbit.users WHERE id = orbit.current_user_id()");

    const existing = await client.query(
      "SELECT id, ledger_sequence::text AS ledger_sequence, ledger_digest " +
      "FROM orbit.account_deletion_jobs WHERE user_id = $1::uuid " +
      "ORDER BY CASE WHEN ledger_sequence = $2::bigint THEN 0 " +
      "WHEN status <> 'completed' THEN 1 ELSE 2 END, created_at DESC LIMIT 1 FOR UPDATE",
      [event.userId, event.sequence],
    );

    if (existing.rowCount) {
      const job = existing.rows[0];
      if ((job.ledger_sequence === null) !== (job.ledger_digest === null)) {
        throw new Error("RESTORE_DELETION_JOB_MAPPING_INCOMPLETE");
      }
      if (job.ledger_sequence !== null &&
          (Number(job.ledger_sequence) !== event.sequence || job.ledger_digest !== event.digest)) {
        throw new Error("RESTORE_DELETION_JOB_MAPPING_MISMATCH");
      }
      await client.query(
        "UPDATE orbit.account_deletion_jobs SET status = 'completed', error_code = NULL, " +
        "claim_token = NULL, ledger_sequence = $2::bigint, ledger_digest = $3, updated_at = now() " +
        "WHERE id = $1::uuid",
        [job.id, event.sequence, event.digest],
      );
    } else {
      const inserted = await client.query(
        "INSERT INTO orbit.account_deletion_jobs " +
        "(id, user_id, status, ledger_sequence, ledger_digest) " +
        "VALUES ($1::uuid, $2::uuid, 'completed', $3::bigint, $4) " +
        "ON CONFLICT (id) DO UPDATE SET status = 'completed', error_code = NULL, " +
        "claim_token = NULL, ledger_sequence = EXCLUDED.ledger_sequence, " +
        "ledger_digest = EXCLUDED.ledger_digest, updated_at = now() " +
        "WHERE orbit.account_deletion_jobs.user_id = EXCLUDED.user_id " +
        "AND (orbit.account_deletion_jobs.ledger_sequence IS NULL OR " +
        "orbit.account_deletion_jobs.ledger_sequence = EXCLUDED.ledger_sequence) " +
        "AND (orbit.account_deletion_jobs.ledger_digest IS NULL OR " +
        "orbit.account_deletion_jobs.ledger_digest = EXCLUDED.ledger_digest) " +
        "RETURNING id",
        [event.eventId, event.userId, event.sequence, event.digest],
      );
      if (inserted.rowCount !== 1) {
        throw new Error("RESTORE_DELETION_JOB_MAPPING_CONFLICT");
      }
    }

    const remaining = await client.query(
      "SELECT count(*)::int AS count FROM orbit.users WHERE id = $1::uuid",
      [event.userId],
    );
    if (remaining.rows[0]?.count !== 0) throw new Error("RESTORE_ORBIT_USER_REMAINS");

    await client.query("COMMIT");
    transactionStarted = false;
  } catch (error) {
    if (transactionStarted) await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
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

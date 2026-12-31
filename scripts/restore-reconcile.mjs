import { config as loadDotEnv } from "dotenv";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { createPrivateFileStorage, S3DeletionLedger } from "@orbit/storage";

loadDotEnv({ path: resolve(process.cwd(), ".env"), override: false });

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error("RESTORE_CONFIG_MISSING_" + name);
  return value;
}

function uuid(value) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
    throw new Error("LEDGER_EVENT_INVALID_USER_ID");
  }
}

async function verifyDatabaseIdentity(pool, label, expected) {
  if (!expected.database || !expected.role.startsWith("orbit_restore_") ||
      !expected.clusterName.startsWith("orbit-staging-")) {
    throw new Error("RESTORE_EXPECTED_" + label + "_IDENTITY_INVALID");
  }

  const result = await pool.query(
    "SELECT current_database() AS database_name, current_user AS role_name, " +
    "current_setting('cluster_name', true) AS cluster_name",
  );
  const actual = result.rows[0];
  if (!actual ||
      actual.database_name !== expected.database ||
      actual.role_name !== expected.role ||
      actual.cluster_name !== expected.clusterName) {
    throw new Error("RESTORE_DATABASE_IDENTITY_MISMATCH_" + label);
  }
}

function lastCheckpoint(events) {
  const last = events.at(-1);
  return last
    ? { sequence: last.sequence, digest: last.digest }
    : { sequence: 0, digest: "0".repeat(64) };
}

function digestManifest(manifest) {
  const { resultDigest: _resultDigest, ...payload } = manifest;
  return createHash("sha256").update(JSON.stringify(payload), "utf8").digest("hex");
}

async function writeManifest(path, manifest) {
  const destination = resolve(path);
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
  const temporary = destination + "." + randomUUID() + ".tmp";
  await writeFile(temporary, JSON.stringify(manifest, null, 2) + "\n", {
    encoding: "utf8",
    mode: 0o600,
    flag: "wx",
  });
  await rename(temporary, destination);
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
    throw new Error("RESTORE_REFUSED_UNLESS_TARGET_STAGING_AND_TRAFFIC_FENCED");
  }
  if (process.env.ORBIT_STORAGE_DRIVER !== "s3") {
    throw new Error("RESTORE_REQUIRES_PRIVATE_S3_STORAGE");
  }

  const restoreBucket = required("ORBIT_S3_BUCKET");
  const ledgerBucket = required("ORBIT_DELETION_LEDGER_BUCKET");
  if (restoreBucket === ledgerBucket) {
    throw new Error("RESTORE_DATA_AND_LEDGER_BUCKETS_MUST_BE_DISTINCT");
  }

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
    storageKmsKeyId: required("ORBIT_S3_KMS_KEY_ID"),
    ledgerRegion: required("ORBIT_DELETION_LEDGER_REGION"),
    ledgerKmsKeyId: required("ORBIT_DELETION_LEDGER_KMS_KEY_ID"),
    ledgerHmacKey: required("ORBIT_DELETION_LEDGER_HMAC_KEY"),
  };
  if (restoreBucket !== config.expectedDataBucket ||
      ledgerBucket !== config.expectedLedgerBucket) {
    throw new Error("RESTORE_BUCKET_IDENTITY_MISMATCH");
  }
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

  const startedAt = new Date().toISOString();
  const manifest = {
    schemaVersion: 1,
    status: "running",
    backupId: config.backupId,
    startedAt,
    completedAt: null,
    ledgerHighWater: null,
    eventCount: 0,
    deletedUserCount: 0,
    queueJobsPurged: 0,
    failureCount: 0,
    resultDigest: null,
  };

  const processed = new Set();
  try {
    // A pending writer reservation, incomplete chain, missing event or invalid
    // HMAC makes listDeletionIntents fail closed. Restore is read-only on ledger.
    let stable = false;
    for (let round = 0; round < 10; round += 1) {
      const events = await ledger.listDeletionIntents();
      for (const event of events) {
        if (processed.has(event.eventId)) continue;
        uuid(event.userId);
        await storage.markUserDeleting(event.userId);
        await storage.deleteUserObjects(event.userId);
        const queueCounts = await purgeQueueJobs(queuePool, event.userId);
        await purgeDatabaseUser(workerPool, event);
        processed.add(event.eventId);
        manifest.deletedUserCount += 1;
        manifest.queueJobsPurged += queueCounts.active + queueCounts.archived;
      }

      const confirmation = await ledger.listDeletionIntents();
      const highWater = lastCheckpoint(confirmation);
      manifest.ledgerHighWater = highWater;
      manifest.eventCount = confirmation.length;
      if (confirmation.length === processed.size) {
        stable = true;
        break;
      }
    }

    if (!stable) throw new Error("RESTORE_LEDGER_HEAD_DID_NOT_STABILIZE");
    manifest.status = "reconciled";
    manifest.completedAt = new Date().toISOString();
    manifest.resultDigest = digestManifest(manifest);
    await writeManifest(config.manifestPath, manifest);
    process.stdout.write("ORBIT restore reconciliation complete. Keep traffic fenced until operator verification and promotion.\n");
  } catch (error) {
    manifest.status = "failed";
    manifest.failureCount += 1;
    manifest.completedAt = new Date().toISOString();
    manifest.resultDigest = digestManifest(manifest);
    await writeManifest(config.manifestPath, manifest).catch(() => undefined);
    throw error;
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

import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool } from "pg";
import { PgBoss } from "pg-boss";
import { createPrivateFileStorage, S3DeletionLedger } from "../packages/storage/dist/index.js";
import { S3RestClient } from "../packages/storage/dist/s3.js";
import { digestManifest } from "./restore-reconcile-core.mjs";
import { resolveRestoreS3Mode } from "./restore-s3-configuration.mjs";

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error("LOCAL_RESTORE_CONFIG_MISSING_" + name);
  return value;
}

function makeDatabaseUrl(base, database, username, password) {
  const url = new URL(base);
  url.pathname = "/" + database;
  if (username) url.username = username;
  if (password) url.password = password;
  return url.toString();
}

function quoteIdentifier(value) {
  return '"' + value.replaceAll('"', '""') + '"';
}

async function createVersionedBucket(client) {
  const created = await client.send("PUT");
  if (!created.ok) throw new Error("LOCAL_RESTORE_CREATE_BUCKET_HTTP_" + created.status);
  try {
    const versioning = Buffer.from(
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<VersioningConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/">' +
      "<Status>Enabled</Status></VersioningConfiguration>",
    );
    const response = await client.send("PUT", undefined, [["versioning", ""]], versioning, {
      "content-type": "application/xml",
    });
    if (!response.ok) throw new Error("LOCAL_RESTORE_ENABLE_VERSIONING_HTTP_" + response.status);
  } catch (error) {
    await client.send("DELETE").catch(() => undefined);
    throw error;
  }
}

function xmlValue(block, name) {
  const escaped = name.replaceAll('"', '\\"');
  const match = block.match(new RegExp("<" + escaped + "(?:\\s[^>]*)?>([\\s\\S]*?)</" + escaped + ">"));
  if (!match) return undefined;
  return match[1]
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

async function listVersions(client, prefix) {
  const response = await client.send("GET", undefined, [
    ["versions", ""],
    ["prefix", prefix],
    ["max-keys", "1000"],
    ["encoding-type", "url"],
  ]);
  if (!response.ok) throw new Error("LOCAL_RESTORE_LIST_VERSIONS_HTTP_" + response.status);
  const xml = await response.text();
  const blocks = [...xml.matchAll(/<(Version|DeleteMarker)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/g)];
  return blocks.map((match) => ({
    kind: match[1],
    key: decodeURIComponent(xmlValue(match[2], "Key") ?? ""),
    versionId: xmlValue(match[2], "VersionId"),
  }));
}

async function removeBucket(client) {
  for (let pass = 0; pass < 100; pass += 1) {
    const response = await client.send("GET", undefined, [
      ["versions", ""],
      ["max-keys", "1000"],
      ["encoding-type", "url"],
    ]);
    if (!response.ok) throw new Error("LOCAL_RESTORE_CLEANUP_LIST_HTTP_" + response.status);
    const xml = await response.text();
    const blocks = [...xml.matchAll(/<(Version|DeleteMarker)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/g)];
    if (blocks.length === 0) {
      const deleted = await client.send("DELETE");
      if (!deleted.ok) throw new Error("LOCAL_RESTORE_CLEANUP_BUCKET_HTTP_" + deleted.status);
      return;
    }
    for (const match of blocks) {
      const key = decodeURIComponent(xmlValue(match[2], "Key") ?? "");
      const versionId = xmlValue(match[2], "VersionId");
      if (!key || !versionId) throw new Error("LOCAL_RESTORE_CLEANUP_VERSION_MALFORMED");
      const deleted = await client.send("DELETE", key, [["versionId", versionId]]);
      if (!deleted.ok) throw new Error("LOCAL_RESTORE_CLEANUP_VERSION_HTTP_" + deleted.status);
    }
  }
  throw new Error("LOCAL_RESTORE_CLEANUP_PAGINATION_LIMIT");
}

async function insertAuthUser(pool, userId, email) {
  const columns = await pool.query(
    "SELECT column_name, data_type, is_nullable, column_default " +
    "FROM information_schema.columns WHERE table_schema = 'authn' AND table_name = 'user' " +
    "ORDER BY ordinal_position",
  );
  const names = [];
  const values = [];
  for (const column of columns.rows) {
    const normalized = column.column_name.toLowerCase().replaceAll("_", "");
    if (normalized === "id") {
      assert.equal(column.data_type, "uuid", "Better Auth IDs must remain UUID-compatible with the deletion ledger");
      names.push(column.column_name);
      values.push(userId);
    } else if (normalized === "name") {
      names.push(column.column_name);
      values.push("ORBIT local restore fixture");
    } else if (normalized === "email") {
      names.push(column.column_name);
      values.push(email);
    } else if (normalized === "emailverified") {
      names.push(column.column_name);
      values.push(false);
    } else if (column.column_default !== null || column.is_nullable === "YES") {
      continue;
    } else if (column.data_type.startsWith("timestamp")) {
      names.push(column.column_name);
      values.push(new Date());
    } else if (column.data_type === "boolean") {
      names.push(column.column_name);
      values.push(false);
    } else if (column.data_type === "uuid") {
      names.push(column.column_name);
      values.push(randomUUID());
    } else if (["text", "character varying", "character"].includes(column.data_type)) {
      names.push(column.column_name);
      values.push("restore-fixture");
    } else {
      throw new Error("LOCAL_RESTORE_AUTH_SCHEMA_UNSUPPORTED_REQUIRED_COLUMN_" + column.column_name);
    }
  }
  if (!names.some((name) => name.toLowerCase() === "id")) {
    throw new Error("LOCAL_RESTORE_AUTH_USER_ID_COLUMN_MISSING");
  }
  const placeholders = values.map((_value, index) => "$" + (index + 1));
  await pool.query(
    'INSERT INTO authn."user" (' + names.map(quoteIdentifier).join(", ") +
    ") VALUES (" + placeholders.join(", ") + ")",
    values,
  );
}

async function createQueueJob(connectionString, queueName, userId) {
  const boss = new PgBoss({
    connectionString,
    schema: "pgboss",
    migrate: false,
    supervise: false,
    schedule: false,
  });
  boss.on("error", () => process.stderr.write("Local restore pg-boss fixture reported an error.\n"));
  let started = false;
  try {
    await boss.start();
    started = true;
    const id = await boss.send(queueName, {
      attemptId: randomUUID(),
      userId,
      importId: randomUUID(),
      restoreFixture: true,
    });
    if (!id) throw new Error("LOCAL_RESTORE_QUEUE_FIXTURE_NOT_CREATED");
    return id;
  } finally {
    if (started) await boss.stop();
  }
}

function runRestore(env) {
  try {
    return execFileSync(process.execPath, ["scripts/restore-reconcile.mjs"], {
      cwd: process.cwd(),
      env,
      encoding: "utf8",
      timeout: 120_000,
      maxBuffer: 8 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    const stdout = error && typeof error === "object" && "stdout" in error ? String(error.stdout ?? "") : "";
    const stderr = error && typeof error === "object" && "stderr" in error ? String(error.stderr ?? "") : "";
    throw new Error("LOCAL_RESTORE_CHILD_FAILED\n" + stdout.slice(-3000) + "\n" + stderr.slice(-5000), { cause: error });
  }
}

async function verifyRestoredState({
  adminPool,
  dataClient,
  deletedUserId,
  keepUserId,
  deletedObjectKey,
  keepObjectKey,
  event,
}) {
  const deletedUser = await adminPool.query("SELECT 1 FROM orbit.users WHERE id = $1::uuid", [deletedUserId]);
  assert.equal(deletedUser.rowCount, 0, "deleted ORBIT user row must be absent");
  const deletedAuth = await adminPool.query('SELECT 1 FROM authn."user" WHERE id = $1::uuid', [deletedUserId]);
  assert.equal(deletedAuth.rowCount, 0, "deleted Better Auth identity must be absent");

  const keepUser = await adminPool.query("SELECT 1 FROM orbit.users WHERE id = $1::uuid", [keepUserId]);
  assert.equal(keepUser.rowCount, 1, "unrelated ORBIT user must remain");
  const keepAuth = await adminPool.query('SELECT 1 FROM authn."user" WHERE id = $1::uuid', [keepUserId]);
  assert.equal(keepAuth.rowCount, 1, "unrelated Better Auth identity must remain");

  const receipt = await adminPool.query(
    "SELECT status, ledger_sequence, ledger_digest FROM orbit.account_deletion_jobs WHERE id = $1::uuid",
    [event.eventId],
  );
  assert.equal(receipt.rowCount, 1, "restore must materialize the deletion receipt");
  assert.equal(receipt.rows[0].status, "completed");
  assert.equal(Number(receipt.rows[0].ledger_sequence), event.sequence);
  assert.equal(receipt.rows[0].ledger_digest, event.digest);

  const deletedQueue = await adminPool.query(
    "SELECT count(*)::int AS count FROM pgboss.job WHERE data->>'userId' = $1",
    [deletedUserId],
  );
  assert.equal(deletedQueue.rows[0].count, 0, "deleted user's active queue jobs must be absent");
  const keepQueue = await adminPool.query(
    "SELECT count(*)::int AS count FROM pgboss.job WHERE data->>'userId' = $1",
    [keepUserId],
  );
  assert.equal(keepQueue.rows[0].count, 1, "unrelated user's queue job must remain");

  assert.deepEqual(await listVersions(dataClient, deletedUserId + "/"), [],
    "all restored object versions and delete markers for deleted owner must be absent");
  const keepData = await dataClient.send("GET", keepObjectKey);
  assert.equal(keepData.status, 200, "unrelated owner's private object must remain");
  assert.ok(deletedObjectKey.startsWith(deletedUserId + "/"));
}

async function main() {
  const databaseUrl = required("DATABASE_URL");
  const database = new URL(databaseUrl);
  if (database.pathname.slice(1) !== "orbit") {
    throw new Error("LOCAL_RESTORE_SOURCE_DATABASE_MUST_BE_ORBIT");
  }
  const databaseHost = database.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!["localhost", "127.0.0.1", "::1"].includes(databaseHost)) {
    throw new Error("LOCAL_RESTORE_DATABASE_MUST_BE_LOOPBACK");
  }
  const dataEndpoint = required("ORBIT_TEST_S3_ENDPOINT");
  const ledgerEndpoint = required("ORBIT_TEST_S3_LEDGER_ENDPOINT");
  resolveRestoreS3Mode({
    allowLocalS3: true,
    nodeEnv: process.env.NODE_ENV,
    dataEndpoint,
    ledgerEndpoint,
    workerDatabaseUrl: databaseUrl,
    queueDatabaseUrl: databaseUrl,
  });
  const accessKey = required("ORBIT_TEST_S3_ACCESS_KEY_ID");
  const secretKey = required("ORBIT_TEST_S3_SECRET_ACCESS_KEY");
  if (process.env.NODE_ENV === "production") throw new Error("LOCAL_RESTORE_E2E_FORBIDDEN_IN_PRODUCTION");

  process.env.AWS_ACCESS_KEY_ID = accessKey;
  process.env.AWS_SECRET_ACCESS_KEY = secretKey;
  delete process.env.AWS_SESSION_TOKEN;

  const suffix = randomUUID().replaceAll("-", "").slice(0, 20);
  const stagingDatabase = "orbit_restore_" + suffix;
  const deletedUserId = randomUUID();
  const keepUserId = randomUUID();
  const deletedSourceId = randomUUID();
  const keepSourceId = randomUUID();
  const deletedObjectKey = deletedUserId + "/" + deletedSourceId + ".txt";
  const keepObjectKey = keepUserId + "/" + keepSourceId + ".txt";
  const dataBucket = "orbit-rst-data-" + suffix;
  const ledgerBucket = "orbit-rst-ledger-" + suffix;
  const region = "us-east-1";
  const hmacKey = randomBytes(48).toString("hex");
  const workerPassword = randomBytes(32).toString("base64url");
  const queuePassword = randomBytes(32).toString("base64url");
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "orbit-local-restore-"));
  const manifestPath = join(temporaryDirectory, "restore-manifest.json");

  const dataClient = new S3RestClient({ bucket: dataBucket, region, endpoint: dataEndpoint, forcePathStyle: true });
  const ledgerClient = new S3RestClient({ bucket: ledgerBucket, region, endpoint: ledgerEndpoint, forcePathStyle: true });
  let dataBucketCreated = false;
  let ledgerBucketCreated = false;
  let databaseCreated = false;
  let adminPool;
  let maintenancePool;
  let failure;

  try {
    await createVersionedBucket(dataClient);
    dataBucketCreated = true;
    await createVersionedBucket(ledgerClient);
    ledgerBucketCreated = true;

    const maintenanceUrl = new URL(databaseUrl);
    maintenanceUrl.pathname = "/postgres";
    maintenancePool = new Pool({ connectionString: maintenanceUrl.toString(), max: 1 });
    await maintenancePool.query(
      "CREATE DATABASE " + quoteIdentifier(stagingDatabase) + " TEMPLATE " + quoteIdentifier("orbit"),
    );
    databaseCreated = true;
    await maintenancePool.query(
      "GRANT CONNECT ON DATABASE " + quoteIdentifier(stagingDatabase) +
      " TO orbit_restore_worker, orbit_restore_queue",
    );

    for (const [role, password] of [
      ["orbit_restore_worker", workerPassword],
      ["orbit_restore_queue", queuePassword],
    ]) {
      const statement = await maintenancePool.query(
        "SELECT format('ALTER ROLE %I LOGIN PASSWORD %L', $1::text, $2::text) AS sql",
        [role, password],
      );
      await maintenancePool.query(statement.rows[0].sql);
    }

    const stagingAdminUrl = makeDatabaseUrl(databaseUrl, stagingDatabase);
    adminPool = new Pool({ connectionString: stagingAdminUrl, max: 2 });
    await adminPool.query("INSERT INTO orbit.users(id) VALUES ($1::uuid), ($2::uuid)", [deletedUserId, keepUserId]);
    await insertAuthUser(adminPool, deletedUserId, "restore-deleted-" + suffix + "@example.invalid");
    await insertAuthUser(adminPool, keepUserId, "restore-kept-" + suffix + "@example.invalid");

    const queues = await adminPool.query("SELECT name FROM pgboss.queue ORDER BY name LIMIT 1");
    const queueName = queues.rows[0]?.name;
    if (!queueName) throw new Error("LOCAL_RESTORE_NO_PROVISIONED_PGBOSS_QUEUE");
    const restoreQueueUrl = makeDatabaseUrl(databaseUrl, stagingDatabase, "orbit_restore_queue", queuePassword);
    const deletedQueueJobId = await createQueueJob(restoreQueueUrl, queueName, deletedUserId);
    const keepQueueJobId = await createQueueJob(restoreQueueUrl, queueName, keepUserId);
    assert.ok(deletedQueueJobId && keepQueueJobId);

    const storage = createPrivateFileStorage({
      driver: "s3", bucket: dataBucket, region, endpoint: dataEndpoint, forcePathStyle: true,
    });
    await storage.putSource({
      userId: deletedUserId,
      sourceId: deletedSourceId,
      extension: "txt",
      content: Buffer.from("restored private source belonging to deleted account"),
    });
    await storage.putSource({
      userId: keepUserId,
      sourceId: keepSourceId,
      extension: "txt",
      content: Buffer.from("private source belonging to unrelated account"),
    });
    const olderVersion = await dataClient.send("PUT", deletedObjectKey, [], Buffer.from("older source version"));
    assert.ok(olderVersion.ok);
    const deleteMarker = await dataClient.send("DELETE", deletedObjectKey);
    assert.ok(deleteMarker.ok);
    assert.ok((await listVersions(dataClient, deletedUserId + "/")).length >= 3);

    const ledger = new S3DeletionLedger({
      bucket: ledgerBucket, region, endpoint: ledgerEndpoint, integrityKey: hmacKey,
    });
    const event = await ledger.appendDeletionIntent(deletedUserId);
    assert.equal(event.sequence, 1);

    const restoreWorkerUrl = makeDatabaseUrl(databaseUrl, stagingDatabase, "orbit_restore_worker", workerPassword);
    const restoreEnv = {
      ...process.env,
      NODE_ENV: "test",
      AWS_ACCESS_KEY_ID: accessKey,
      AWS_SECRET_ACCESS_KEY: secretKey,
      ORBIT_RESTORE_TARGET: "staging",
      ORBIT_RESTORE_FENCED: "true",
      ORBIT_RESTORE_ALLOW_LOCAL_S3: "true",
      ORBIT_STORAGE_DRIVER: "s3",
      ORBIT_S3_BUCKET: dataBucket,
      ORBIT_S3_REGION: region,
      ORBIT_S3_ENDPOINT_URL: dataEndpoint,
      ORBIT_S3_FORCE_PATH_STYLE: "true",
      ORBIT_DELETION_LEDGER_BUCKET: ledgerBucket,
      ORBIT_DELETION_LEDGER_REGION: region,
      ORBIT_DELETION_LEDGER_ENDPOINT_URL: ledgerEndpoint,
      ORBIT_DELETION_LEDGER_HMAC_KEY: hmacKey,
      ORBIT_RESTORE_MANIFEST_PATH: manifestPath,
      ORBIT_RESTORE_BACKUP_ID: "local-restore-" + suffix,
      ORBIT_RESTORE_EXPECTED_DATA_BUCKET: dataBucket,
      ORBIT_RESTORE_EXPECTED_LEDGER_BUCKET: ledgerBucket,
      ORBIT_RESTORE_WORKER_DATABASE_URL: restoreWorkerUrl,
      ORBIT_RESTORE_QUEUE_DATABASE_URL: restoreQueueUrl,
      ORBIT_RESTORE_EXPECTED_WORKER_DATABASE: stagingDatabase,
      ORBIT_RESTORE_EXPECTED_WORKER_ROLE: "orbit_restore_worker",
      ORBIT_RESTORE_EXPECTED_WORKER_CLUSTER_NAME: required("ORBIT_RESTORE_LOCAL_CLUSTER_NAME"),
      ORBIT_RESTORE_EXPECTED_QUEUE_DATABASE: stagingDatabase,
      ORBIT_RESTORE_EXPECTED_QUEUE_ROLE: "orbit_restore_queue",
      ORBIT_RESTORE_EXPECTED_QUEUE_CLUSTER_NAME: required("ORBIT_RESTORE_LOCAL_CLUSTER_NAME"),
    };
    delete restoreEnv.ORBIT_S3_KMS_KEY_ID;
    delete restoreEnv.ORBIT_DELETION_LEDGER_KMS_KEY_ID;

    // Inject a queue purge failure after the restore command has fenced the
    // owner and purged every object version. The database/auth rows and queue
    // row must remain intact, and the failed manifest must be verifiable.
    const failureFunction = "local_restore_test_block_queue_delete";
    const failureTrigger = "local_restore_test_fail_queue_purge";
    await adminPool.query(`
      CREATE FUNCTION orbit.${failureFunction}()
      RETURNS trigger
      LANGUAGE plpgsql
      AS $function$
      BEGIN
        RAISE EXCEPTION 'LOCAL_RESTORE_TEST_INJECTED_QUEUE_PURGE_FAILURE';
      END
      $function$
    `);
    await adminPool.query(
      "CREATE TRIGGER " + quoteIdentifier(failureTrigger) +
      " BEFORE DELETE ON pgboss.job FOR EACH ROW WHEN (OLD.data->>'userId' = '" +
      deletedUserId + "') EXECUTE FUNCTION orbit." + quoteIdentifier(failureFunction) + "()",
    );

    assert.throws(
      () => runRestore(restoreEnv),
      /LOCAL_RESTORE_CHILD_FAILED/,
      "the first production restore attempt must fail closed when queue purge fails",
    );
    const failedManifest = JSON.parse(await readFile(manifestPath, "utf8"));
    assert.equal(failedManifest.status, "failed");
    assert.equal(failedManifest.failureCount, 1);
    assert.equal(failedManifest.resultDigest, digestManifest(failedManifest));

    assert.equal(
      (await adminPool.query("SELECT 1 FROM orbit.users WHERE id = $1::uuid", [deletedUserId])).rowCount,
      1,
      "database owner row must remain when queue purge fails",
    );
    assert.equal(
      (await adminPool.query('SELECT 1 FROM authn."user" WHERE id = $1::uuid', [deletedUserId])).rowCount,
      1,
      "Better Auth identity must remain when queue purge fails",
    );
    assert.equal(
      Number((await adminPool.query(
        "SELECT count(*)::int AS count FROM pgboss.job WHERE data->>'userId' = $1",
        [deletedUserId],
      )).rows[0].count),
      1,
      "queue job must remain when its deletion fails",
    );
    assert.deepEqual(
      await listVersions(dataClient, deletedUserId + "/"),
      [],
      "the already-completed object purge must remain complete after a later step fails",
    );

    await adminPool.query(
      "DROP TRIGGER " + quoteIdentifier(failureTrigger) + " ON pgboss.job",
    );
    await adminPool.query(
      "DROP FUNCTION orbit." + quoteIdentifier(failureFunction) + "()",
    );

    // Retry the actual production command after removing the injected failure.
    // The retained owner fence and already-empty object prefix must be safe.
    runRestore(restoreEnv);
    const firstManifest = JSON.parse(await readFile(manifestPath, "utf8"));
    assert.equal(firstManifest.status, "reconciled");
    assert.equal(firstManifest.eventCount, 1);
    assert.equal(firstManifest.deletedUserCount, 1);
    assert.equal(firstManifest.queueJobsPurged, 1);
    assert.equal(firstManifest.resultDigest, digestManifest(firstManifest));

    const verify = async () => verifyRestoredState({
      adminPool, dataClient, deletedUserId, keepUserId, deletedObjectKey, keepObjectKey, event,
    });
    await verify();

    // A second complete restore pass must be harmless and preserve the receipt.
    runRestore(restoreEnv);
    const secondManifest = JSON.parse(await readFile(manifestPath, "utf8"));
    assert.equal(secondManifest.status, "reconciled");
    assert.equal(secondManifest.resultDigest, digestManifest(secondManifest));
    await verify();

    process.stdout.write(JSON.stringify({
      ok: true,
      stagingDatabase,
      deletedAuthAndApplicationIdentity: true,
      completedLedgerReceipt: true,
      deletedAllObjectVersionsAndDeleteMarkers: true,
      deletedActiveQueueJob: true,
      unrelatedOwnerPreserved: true,
      partialQueuePurgeFailureRecorded: true,
      restoreRetryAfterPartialPurge: true,
      repeatedRestoreIsIdempotent: true,
      manifestDigestVerified: true,
      noAwsResourcesUsed: true,
    }, null, 2) + "\n");
  } catch (error) {
    failure = error;
  } finally {
    await adminPool?.end().catch((error) => { failure ??= error; });
    if (maintenancePool) {
      await maintenancePool.query("ALTER ROLE orbit_restore_worker NOLOGIN").catch((error) => { failure ??= error; });
      await maintenancePool.query("ALTER ROLE orbit_restore_queue NOLOGIN").catch((error) => { failure ??= error; });
      if (databaseCreated) {
        await maintenancePool.query(
          "DROP DATABASE IF EXISTS " + quoteIdentifier(stagingDatabase) + " WITH (FORCE)",
        ).catch((error) => { failure ??= error; });
      }
    }
    await maintenancePool?.end().catch((error) => { failure ??= error; });

    const cleanupResults = await Promise.allSettled([
      ...(ledgerBucketCreated ? [removeBucket(ledgerClient)] : []),
      ...(dataBucketCreated ? [removeBucket(dataClient)] : []),
    ]);
    const cleanupFailures = cleanupResults
      .filter((result) => result.status === "rejected")
      .map((result) => result.reason);
    await rm(temporaryDirectory, { recursive: true, force: true }).catch((error) => { failure ??= error; });
    if (cleanupFailures.length) {
      failure = failure
        ? new AggregateError([failure, ...cleanupFailures], "LOCAL_RESTORE_E2E_AND_CLEANUP_FAILED")
        : new AggregateError(cleanupFailures, "LOCAL_RESTORE_S3_TEMPORARY_BUCKET_CLEANUP_FAILED");
    }
  }

  if (failure) throw failure;
}

main().catch((error) => {
  process.stderr.write("ORBIT local PostgreSQL/S3 restore rehearsal failed: " +
    (error instanceof Error ? error.stack ?? error.message : "unknown error") + "\n");
  process.exitCode = 1;
});

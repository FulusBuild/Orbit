import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool } from "pg";
import { PgBoss } from "pg-boss";
import { createLocalFileStorage, LocalPostgresDeletionLedger } from "../packages/storage/dist/index.js";
import { digestManifest } from "./restore-reconcile-core.mjs";

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error("OWNER_LOCAL_RESTORE_E2E_CONFIG_MISSING_" + name);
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
      assert.equal(column.data_type, "uuid");
      names.push(column.column_name);
      values.push(userId);
    } else if (normalized === "name") {
      names.push(column.column_name);
      values.push("ORBIT owner-local restore fixture");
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
      values.push("owner-local-restore-fixture");
    } else {
      throw new Error("OWNER_LOCAL_RESTORE_AUTH_SCHEMA_UNSUPPORTED_COLUMN_" + column.column_name);
    }
  }
  if (!names.some((name) => name.toLowerCase() === "id")) {
    throw new Error("OWNER_LOCAL_RESTORE_AUTH_ID_COLUMN_MISSING");
  }
  await pool.query(
    'INSERT INTO authn."user" (' + names.map(quoteIdentifier).join(", ") + ") VALUES (" +
    values.map((_value, index) => "$" + (index + 1)).join(", ") + ")",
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
  boss.on("error", () => process.stderr.write("Owner-local restore pg-boss fixture reported an error.\n"));
  let started = false;
  try {
    await boss.start();
    started = true;
    const id = await boss.send(queueName, {
      attemptId: randomUUID(),
      userId,
      importId: randomUUID(),
      ownerLocalRestoreFixture: true,
    });
    if (!id) throw new Error("OWNER_LOCAL_RESTORE_QUEUE_FIXTURE_NOT_CREATED");
    return id;
  } finally {
    if (started) await boss.stop();
  }
}

function runOwnerLocalRestore(env) {
  try {
    const stdout = execFileSync(process.execPath, ["scripts/restore-reconcile-owner-local.mjs"], {
      cwd: process.cwd(),
      env,
      encoding: "utf8",
      timeout: 120_000,
      maxBuffer: 8 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { stdout, error: null };
  } catch (error) {
    const stdout = error && typeof error === "object" && "stdout" in error ? String(error.stdout ?? "") : "";
    const stderr = error && typeof error === "object" && "stderr" in error ? String(error.stderr ?? "") : "";
    return {
      stdout,
      error: new Error("OWNER_LOCAL_RESTORE_CHILD_FAILED\n" + stdout.slice(-3000) + "\n" + stderr.slice(-5000), { cause: error }),
    };
  }
}

async function expectFileMissing(storage, key) {
  await assert.rejects(storage.get(key));
}

async function verifyState({ adminPool, storage, userA, userB, event, sourceA, exportA, orphanKey, sourceB }) {
  assert.equal(
    (await adminPool.query("SELECT 1 FROM orbit.users WHERE id = $1::uuid", [userA])).rowCount,
    0,
    "deleted ORBIT user must be absent",
  );
  assert.equal(
    (await adminPool.query('SELECT 1 FROM authn."user" WHERE id = $1::uuid', [userA])).rowCount,
    0,
    "deleted Better Auth user must be absent",
  );
  assert.equal(
    (await adminPool.query("SELECT 1 FROM orbit.users WHERE id = $1::uuid", [userB])).rowCount,
    1,
    "unrelated ORBIT user must remain",
  );
  assert.equal(
    (await adminPool.query('SELECT 1 FROM authn."user" WHERE id = $1::uuid', [userB])).rowCount,
    1,
    "unrelated Better Auth user must remain",
  );

  const receipt = await adminPool.query(
    "SELECT status, ledger_sequence::text AS ledger_sequence, ledger_digest " +
    "FROM orbit.account_deletion_jobs WHERE id = $1::uuid",
    [event.eventId],
  );
  assert.equal(receipt.rowCount, 1, "deletion receipt must exist");
  assert.equal(receipt.rows[0].status, "completed");
  assert.equal(Number(receipt.rows[0].ledger_sequence), event.sequence);
  assert.equal(receipt.rows[0].ledger_digest, event.digest);

  const deletedQueue = await adminPool.query(
    "SELECT count(*)::int AS count FROM pgboss.job WHERE data->>'userId' = $1",
    [userA],
  );
  const keptQueue = await adminPool.query(
    "SELECT count(*)::int AS count FROM pgboss.job WHERE data->>'userId' = $1",
    [userB],
  );
  assert.equal(deletedQueue.rows[0].count, 0, "deleted owner's queue job must be removed");
  assert.equal(keptQueue.rows[0].count, 1, "unrelated owner's queue job must remain");

  await expectFileMissing(storage, sourceA);
  await expectFileMissing(storage, exportA);
  await expectFileMissing(storage, orphanKey);
  assert.equal((await storage.get(sourceB)).toString("utf8"), "source belonging to preserved owner");
}

async function main() {
  const databaseUrl = required("DATABASE_URL");
  const parsedDatabaseUrl = new URL(databaseUrl);
  const host = parsedDatabaseUrl.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (
    parsedDatabaseUrl.pathname !== "/orbit" ||
    !["localhost", "127.0.0.1", "::1"].includes(host) ||
    process.env.NODE_ENV === "production"
  ) {
    throw new Error("OWNER_LOCAL_RESTORE_E2E_REQUIRES_DISPOSABLE_LOOPBACK_DATABASE");
  }

  const writerUrl = required("ORBIT_TEST_OWNER_RESTORE_FULL_WRITER_URL");
  const ledgerReaderUrl = required("ORBIT_TEST_OWNER_RESTORE_FULL_READER_URL");
  const expectedClusterName = required("ORBIT_RESTORE_LOCAL_CLUSTER_NAME");
  if (!expectedClusterName.startsWith("orbit-staging-")) {
    throw new Error("OWNER_LOCAL_RESTORE_E2E_CLUSTER_NAME_INVALID");
  }

  const suffix = randomUUID().replaceAll("-", "").slice(0, 18);
  const stagingDatabase = "orbit_local_restore_" + suffix;
  const userA = randomUUID();
  const userB = randomUUID();
  const sourceIdA = randomUUID();
  const sourceIdB = randomUUID();
  const exportIdA = randomUUID();
  const orphanId = randomUUID();
  const workspace = await mkdtemp(join(tmpdir(), "orbit-owner-local-full-restore-"));
  const restoreStorageDirectory = join(workspace, "restored-private-files");
  const liveStorageDirectory = join(workspace, "unused-live-storage-path");
  const manifestPath = join(workspace, "restore-manifest.json");
  await mkdir(restoreStorageDirectory, { mode: 0o700 });

  const maintenanceUrl = new URL(databaseUrl);
  maintenanceUrl.pathname = "/postgres";
  const maintenancePool = new Pool({ connectionString: maintenanceUrl.toString(), max: 1 });
  let adminPool;
  let ledgerWriter;
  let stagingDatabaseCreated = false;
  let restoreRolesEnabled = false;
  let triggerInstalled = false;
  const triggerName = "owner_local_restore_fail_queue_" + suffix;
  const functionName = "owner_local_restore_fail_fn_" + suffix;
  const hmacKey = randomBytes(48).toString("base64");
  const ledgerIntegrityKey = Buffer.from(hmacKey, "base64");
  const deletedUserEmail = "owner-local-deleted-" + suffix + "@example.invalid";
  const keptUserEmail = "owner-local-kept-" + suffix + "@example.invalid";

  try {
    await maintenancePool.query(
      "CREATE DATABASE " + quoteIdentifier(stagingDatabase) + " TEMPLATE " + quoteIdentifier("orbit"),
    );
    stagingDatabaseCreated = true;
    await maintenancePool.query(
      "GRANT CONNECT ON DATABASE " + quoteIdentifier(stagingDatabase) +
      " TO orbit_restore_worker, orbit_restore_queue",
    );

    const workerPassword = randomBytes(32).toString("base64url");
    const queuePassword = randomBytes(32).toString("base64url");
    // Set the cleanup flag before either global role is enabled so a partial
    // setup failure still restores both roles to NOLOGIN in the finally block.
    restoreRolesEnabled = true;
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
    await adminPool.query(
      "INSERT INTO orbit.users(id) VALUES ($1::uuid), ($2::uuid)",
      [userA, userB],
    );
    await insertAuthUser(adminPool, userA, deletedUserEmail);
    await insertAuthUser(adminPool, userB, keptUserEmail);

    const queueResult = await adminPool.query(
      "SELECT name FROM pgboss.queue ORDER BY name LIMIT 1",
    );
    const queueName = queueResult.rows[0]?.name;
    if (!queueName) throw new Error("OWNER_LOCAL_RESTORE_E2E_NO_PGBOSS_QUEUE");
    const queueUrl = makeDatabaseUrl(databaseUrl, stagingDatabase, "orbit_restore_queue", queuePassword);
    await createQueueJob(queueUrl, queueName, userA);
    await createQueueJob(queueUrl, queueName, userB);

    const storage = createLocalFileStorage(restoreStorageDirectory);
    const sourceA = await storage.putSource({
      userId: userA,
      sourceId: sourceIdA,
      extension: "txt",
      content: Buffer.from("source belonging to deleted owner"),
    });
    const exportA = await storage.put({
      userId: userA,
      exportId: exportIdA,
      format: "json",
      content: "{\"owner\":\"deleted\"}",
    });
    const sourceB = await storage.putSource({
      userId: userB,
      sourceId: sourceIdB,
      extension: "txt",
      content: Buffer.from("source belonging to preserved owner"),
    });
    const orphanKey = userA + "/" + orphanId + ".pdf";
    await mkdir(join(restoreStorageDirectory, userA), { recursive: true, mode: 0o700 });
    await writeFile(join(restoreStorageDirectory, orphanKey), "orphan file bytes", {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
    });

    ledgerWriter = new LocalPostgresDeletionLedger({
      connectionString: writerUrl,
      integrityKey: ledgerIntegrityKey,
      schema: "orbit_deletion_ledger",
    });
    const event = await ledgerWriter.appendDeletionIntent(userA);
    await ledgerWriter.close();
    ledgerWriter = undefined;

    const workerUrl = makeDatabaseUrl(databaseUrl, stagingDatabase, "orbit_restore_worker", workerPassword);
    const restoreQueueUrl = makeDatabaseUrl(databaseUrl, stagingDatabase, "orbit_restore_queue", queuePassword);
    const restoreLedgerUrl = ledgerReaderUrl;
    const restoreEnv = {
      ...process.env,
      NODE_ENV: "test",
      ORBIT_RESTORE_TARGET: "staging",
      ORBIT_RESTORE_FENCED: "true",
      ORBIT_STORAGE_DRIVER: "local",
      ORBIT_STORAGE_DIR: liveStorageDirectory,
      ORBIT_RESTORE_STORAGE_DIR: restoreStorageDirectory,
      ORBIT_RESTORE_EXPECTED_STORAGE_DIR: restoreStorageDirectory,
      ORBIT_RESTORE_WORKER_DATABASE_URL: workerUrl,
      ORBIT_RESTORE_QUEUE_DATABASE_URL: restoreQueueUrl,
      ORBIT_RESTORE_LEDGER_DATABASE_URL: restoreLedgerUrl,
      ORBIT_RESTORE_EXPECTED_WORKER_DATABASE: stagingDatabase,
      ORBIT_RESTORE_EXPECTED_WORKER_ROLE: "orbit_restore_worker",
      ORBIT_RESTORE_EXPECTED_WORKER_CLUSTER_NAME: expectedClusterName,
      ORBIT_RESTORE_EXPECTED_QUEUE_DATABASE: stagingDatabase,
      ORBIT_RESTORE_EXPECTED_QUEUE_ROLE: "orbit_restore_queue",
      ORBIT_RESTORE_EXPECTED_QUEUE_CLUSTER_NAME: expectedClusterName,
      ORBIT_RESTORE_EXPECTED_LEDGER_DATABASE: new URL(restoreLedgerUrl).pathname.slice(1),
      ORBIT_RESTORE_EXPECTED_LEDGER_ROLE: "orbit_restore_ledger_full_test",
      ORBIT_RESTORE_EXPECTED_LEDGER_CLUSTER_NAME: expectedClusterName,
      ORBIT_RESTORE_MANIFEST_PATH: manifestPath,
      ORBIT_RESTORE_BACKUP_ID: "owner-local-full-restore-" + suffix,
      ORBIT_DELETION_LEDGER_HMAC_KEY: hmacKey,
    };

    const functionSql =
      "CREATE FUNCTION orbit." + quoteIdentifier(functionName) + "() RETURNS trigger " +
      "LANGUAGE plpgsql AS $owner_restore$ BEGIN " +
      "RAISE EXCEPTION 'OWNER_LOCAL_RESTORE_INJECTED_QUEUE_PURGE_FAILURE'; " +
      "END; $owner_restore$";
    await adminPool.query(functionSql);
    await adminPool.query(
      "CREATE TRIGGER " + quoteIdentifier(triggerName) +
      " BEFORE DELETE ON pgboss.job FOR EACH ROW WHEN (OLD.data->>'userId' = '" + userA +
      "') EXECUTE FUNCTION orbit." + quoteIdentifier(functionName) + "()",
    );
    triggerInstalled = true;

    const first = runOwnerLocalRestore(restoreEnv);
    assert.ok(first.error, "the injected queue purge failure must abort the first restore attempt");
    assert.match(first.error.message, /OWNER_LOCAL_RESTORE_CHILD_FAILED/u);
    assert.match(
      first.error.message,
      /OWNER_LOCAL_RESTORE_INJECTED_QUEUE_PURGE_FAILURE/u,
      "the restore must reach the queue purge after validating all restore identities; child output: " + first.error.message,
    );
    const failedManifest = JSON.parse(await readFile(manifestPath, "utf8"));
    assert.equal(failedManifest.status, "failed");
    assert.equal(failedManifest.failureCount, 1);
    assert.equal(failedManifest.resultDigest, digestManifest(failedManifest));

    assert.equal(
      (await adminPool.query("SELECT 1 FROM orbit.users WHERE id = $1::uuid", [userA])).rowCount,
      1,
      "application user must remain when the queue purge fails",
    );
    assert.equal(
      (await adminPool.query('SELECT 1 FROM authn."user" WHERE id = $1::uuid', [userA])).rowCount,
      1,
      "authentication user must remain when the queue purge fails",
    );
    assert.equal(
      Number((await adminPool.query(
        "SELECT count(*)::int AS count FROM pgboss.job WHERE data->>'userId' = $1",
        [userA],
      )).rows[0].count),
      1,
      "queue job must remain when the purge trigger fails",
    );
    await expectFileMissing(storage, sourceA);
    await expectFileMissing(storage, exportA);
    await expectFileMissing(storage, orphanKey);
    assert.equal((await storage.get(sourceB)).toString("utf8"), "source belonging to preserved owner");

    await adminPool.query(
      "DROP TRIGGER " + quoteIdentifier(triggerName) + " ON pgboss.job",
    );
    await adminPool.query(
      "DROP FUNCTION orbit." + quoteIdentifier(functionName) + "()",
    );
    triggerInstalled = false;

    const second = runOwnerLocalRestore(restoreEnv);
    assert.equal(second.error, null, second.error?.message);
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    assert.equal(manifest.status, "reconciled");
    assert.equal(manifest.eventCount, 1);
    assert.equal(manifest.deletedUserCount, 1);
    assert.equal(manifest.queueJobsPurged, 1);
    assert.equal(manifest.resultDigest, digestManifest(manifest));
    await verifyState({ adminPool, storage, userA, userB, event, sourceA, exportA, orphanKey, sourceB });

    await assert.rejects(storage.putSource({
      userId: userA,
      sourceId: randomUUID(),
      extension: "txt",
      content: Buffer.from("late write for deleted owner"),
    }));

    const third = runOwnerLocalRestore(restoreEnv);
    assert.equal(third.error, null, third.error?.message);
    const repeatedManifest = JSON.parse(await readFile(manifestPath, "utf8"));
    assert.equal(repeatedManifest.status, "reconciled");
    assert.equal(repeatedManifest.resultDigest, digestManifest(repeatedManifest));
    await verifyState({ adminPool, storage, userA, userB, event, sourceA, exportA, orphanKey, sourceB });

    process.stdout.write(JSON.stringify({
      ok: true,
      stagingDatabase,
      ownerLedgerDatabase: new URL(ledgerReaderUrl).pathname.slice(1),
      deletedApplicationAndAuthenticationIdentity: true,
      completedDeletionReceipt: true,
      deletedLocalSourceExportAndOrphanFiles: true,
      deletedActiveQueueJob: true,
      unrelatedOwnerPreserved: true,
      interruptedQueuePurgeFailedClosed: true,
      retryAfterPartialPurgeSucceeded: true,
      repeatedRestoreWasIdempotent: true,
      ledgerIdentityWasReadOnly: true,
      manifestDigestVerified: true,
      noAwsResourcesUsed: true,
    }, null, 2) + "\n");
  } finally {
    if (triggerInstalled && adminPool) {
      await adminPool.query("DROP TRIGGER IF EXISTS " + quoteIdentifier(triggerName) + " ON pgboss.job").catch(() => undefined);
      await adminPool.query("DROP FUNCTION IF EXISTS orbit." + quoteIdentifier(functionName) + "()").catch(() => undefined);
    }
    await adminPool?.end().catch(() => undefined);
    if (ledgerWriter) await ledgerWriter.close().catch(() => undefined);
    if (restoreRolesEnabled) {
      await maintenancePool.query("ALTER ROLE orbit_restore_worker NOLOGIN").catch(() => undefined);
      await maintenancePool.query("ALTER ROLE orbit_restore_queue NOLOGIN").catch(() => undefined);
    }
    if (stagingDatabaseCreated) {
      await maintenancePool.query(
        "DROP DATABASE IF EXISTS " + quoteIdentifier(stagingDatabase) + " WITH (FORCE)",
      ).catch(() => undefined);
    }
    await maintenancePool.end().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true }).catch(() => undefined);
  }
}

main().catch((error) => {
  process.stderr.write("ORBIT owner-local full restore rehearsal failed: " +
    (error instanceof Error ? error.stack ?? error.message : "unknown error") + "\n");
  process.exitCode = 1;
});

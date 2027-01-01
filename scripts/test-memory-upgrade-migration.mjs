import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const { Client } = pg;
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) throw new Error("DATABASE_URL is required.");
if (process.env.CI !== "true" && process.env.GITHUB_ACTIONS !== "true") {
  throw new Error("This upgrade test is restricted to CI/disposable environments.");
}

const adminUrl = new URL(databaseUrl);
if (!["localhost", "127.0.0.1", "::1"].includes(adminUrl.hostname)) {
  throw new Error("Refusing to create/drop a migration-test database on a non-local host.");
}

const testDatabaseName = "orbit_upgrade_" + randomUUID().replaceAll("-", "");
const testUrl = new URL(databaseUrl);
testUrl.pathname = "/" + testDatabaseName;
const admin = new Client({ connectionString: databaseUrl });
let testClient;
let databaseCreated = false;

function digest(value) {
  return createHash("sha256").update(value, "utf8").digest();
}

async function insertMemory(db, input) {
  await db.query(
    `INSERT INTO orbit.memories
       (id, user_id, content, category, origin, status, confidence, dedupe_key,
        created_at, updated_at, last_verified_at)
     VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8, $9::timestamptz,
             $10::timestamptz, $11::timestamptz)`,
    [
      input.id,
      input.userId,
      input.content,
      input.category,
      input.origin,
      input.status,
      input.confidence,
      digest(input.id),
      input.createdAt,
      input.updatedAt,
      input.lastVerifiedAt,
    ],
  );
}

try {
  await admin.connect();
  await admin.query(`CREATE DATABASE "${testDatabaseName}"`);
  databaseCreated = true;

  const migrationDirectory = join(root, "db", "migrations");
  const migrations = (await readdir(migrationDirectory))
    .filter((name) => /^\d{3}_.+\.sql$/.test(name) && name.slice(0, 3) <= "017")
    .sort();

  assert.equal(migrations.length, 17, "Expected migrations 001 through 017 before the upgrade migration.");

  for (const migration of migrations) {
    execFileSync("psql", [
      testUrl.toString(),
      "-v",
      "ON_ERROR_STOP=1",
      "-f",
      join(migrationDirectory, migration),
    ], { cwd: root, stdio: "inherit" });
  }

  testClient = new Client({ connectionString: testUrl.toString() });
  await testClient.connect();

  const userId = randomUUID();
  const createdAt = "2024-01-01T00:00:00.000Z";
  const editedAt = "2025-04-05T06:07:08.000Z";
  const verifiedAt = "2025-05-06T07:08:09.000Z";

  await testClient.query("INSERT INTO orbit.users (id) VALUES ($1::uuid)", [userId]);

  const fixtures = [
    {
      id: randomUUID(), userId, content: "Legacy identity memory remains unchanged.",
      category: "identity", origin: "stated", status: "candidate", confidence: 0.9,
      createdAt, updatedAt: editedAt, lastVerifiedAt: null, expectedCategory: "Personal",
      expectedEditedAt: editedAt, expectedVerifiedAt: null,
    },
    {
      id: randomUUID(), userId, content: "Legacy preference memory remains unchanged.",
      category: "preference", origin: "stated", status: "candidate", confidence: 0.8,
      createdAt, updatedAt: createdAt, lastVerifiedAt: null, expectedCategory: "Preferences",
      expectedEditedAt: null, expectedVerifiedAt: null,
    },
    {
      id: randomUUID(), userId, content: "An unknown historic category is safely filed.",
      category: "legacy_miscellaneous", origin: "inferred", status: "candidate", confidence: 0.6,
      createdAt, updatedAt: editedAt, lastVerifiedAt: null, expectedCategory: "Personal",
      expectedEditedAt: editedAt, expectedVerifiedAt: null,
    },
    {
      id: randomUUID(), userId, content: "A rejected decision remains a decision.",
      category: "relationship", origin: "stated", status: "rejected", confidence: 0.75,
      createdAt, updatedAt: editedAt, lastVerifiedAt: null, expectedCategory: "Relationships",
      expectedEditedAt: null, expectedVerifiedAt: null,
    },
    {
      id: randomUUID(), userId, content: "A user-written memory remains user-written.",
      category: "general", origin: "user_written", status: "confirmed", confidence: null,
      createdAt, updatedAt: editedAt, lastVerifiedAt: verifiedAt, expectedCategory: "Personal",
      expectedEditedAt: null, expectedVerifiedAt: verifiedAt,
    },
  ];

  const legacyCategoryCases = [
    ["personal", "Personal"], ["identity", "Personal"], ["routine", "Personal"],
    ["constraint", "Personal"], ["general", "Personal"], ["other", "Personal"],
    ["preference", "Preferences"], ["preferences", "Preferences"],
    ["goal", "Goals"], ["goals", "Goals"],
    ["knowledge", "Knowledge"], ["skill", "Knowledge"], ["experience", "Knowledge"],
    ["decision", "Decisions"], ["decisions", "Decisions"],
    ["project", "Projects"], ["projects", "Projects"],
    ["relationship", "Relationships"], ["relationships", "Relationships"],
    ["pErSoNaL", "Personal"], ["an-unrecognised-label", "Personal"],
  ];

  for (const [legacyCategory, expectedCategory] of legacyCategoryCases) {
    fixtures.push({
      id: randomUUID(), userId,
      content: "Legacy category mapping fixture: " + legacyCategory,
      category: legacyCategory, origin: "inferred", status: "candidate",
      confidence: 0.5, createdAt, updatedAt: createdAt, lastVerifiedAt: null,
      expectedCategory, expectedEditedAt: null, expectedVerifiedAt: null,
    });
  }

  for (const fixture of fixtures) await insertMemory(testClient, fixture);

  execFileSync("psql", [
    testUrl.toString(),
    "-v",
    "ON_ERROR_STOP=1",
    "-f",
    join(migrationDirectory, "018_memory_curation_and_category_contract.sql"),
  ], { cwd: root, stdio: "inherit" });

  const result = await testClient.query(
    `SELECT id::text AS id, content, category, origin, status,
            user_edited_at::text AS user_edited_at,
            last_verified_at::text AS last_verified_at
     FROM orbit.memories
     WHERE user_id = $1::uuid`,
    [userId],
  );
  const rows = new Map(result.rows.map((row) => [row.id, row]));

  for (const fixture of fixtures) {
    const row = rows.get(fixture.id);
    assert.ok(row, "The migration must not delete an existing memory.");
    assert.equal(row.content, fixture.content, "The migration must not rewrite memory content.");
    assert.equal(row.category, fixture.expectedCategory, "Legacy category mapping was incorrect.");
    assert.equal(row.origin, fixture.origin, "The migration must preserve original origin.");
    assert.equal(row.status, fixture.status, "The migration must preserve review status.");

    const expectedEdited = fixture.expectedEditedAt
      ? new Date(fixture.expectedEditedAt).toISOString()
      : null;
    const actualEdited = row.user_edited_at
      ? new Date(row.user_edited_at).toISOString()
      : null;
    assert.equal(actualEdited, expectedEdited, "Legacy edit backfill was incorrect.");

    const expectedVerified = fixture.expectedVerifiedAt
      ? new Date(fixture.expectedVerifiedAt).toISOString()
      : null;
    const actualVerified = row.last_verified_at
      ? new Date(row.last_verified_at).toISOString()
      : null;
    assert.equal(actualVerified, expectedVerified, "The migration must preserve verification timestamps.");
  }

  const defaultMemoryId = randomUUID();
  await testClient.query(
    `INSERT INTO orbit.memories
       (id, user_id, content, origin, status, dedupe_key)
     VALUES ($1::uuid, $2::uuid, 'Default category test', 'user_written',
             'confirmed', $3)`,
    [defaultMemoryId, userId, digest(defaultMemoryId)],
  );
  const defaultCategory = await testClient.query(
    "SELECT category FROM orbit.memories WHERE id = $1::uuid",
    [defaultMemoryId],
  );
  assert.equal(defaultCategory.rows[0]?.category, "Personal", "New memories must use the canonical category default.");

  await assert.rejects(
    testClient.query(
      `INSERT INTO orbit.memories
         (user_id, content, category, origin, status, dedupe_key)
       VALUES ($1::uuid, 'Invalid category test', 'NotACategory', 'user_written',
               'confirmed', $2)`,
      [userId, digest("invalid-category-fixture")],
    ),
    (error) => error && error.code === "23514",
    "The database must reject categories outside the canonical set.",
  );

  process.stdout.write("Memory upgrade migration regression passed: legacy category mapping, conservative edit backfill, origin/status/content/verification preservation, canonical default and invalid-category rejection.\\n");

  // Exercise the delayed deletion-fence upgrade against both an old and a
  // recently completed job. The old periodic marker sweep had no per-owner
  // success receipt, so neither row may be grandfathered as already purged.
  await testClient.query("CREATE SCHEMA IF NOT EXISTS authn");
  for (const migration of [
    "019_external_deletion_ledger.sql",
    "020_deletion_ledger_job_mapping.sql",
    "021_deletion_ledger_checkpoint.sql",
  ]) {
    execFileSync("psql", [
      testUrl.toString(), "-v", "ON_ERROR_STOP=1", "-f",
      join(migrationDirectory, migration),
    ], { cwd: root, stdio: "inherit" });
  }
  const legacyDeletionUserId = randomUUID();
  const legacyDeletionJobId = randomUUID();
  const legacyUpdatedAt = "2025-06-07T08:09:10.000Z";
  const recentDeletionUserId = randomUUID();
  const recentDeletionJobId = randomUUID();
  const recentUpdatedAt = new Date(Date.now() - 6 * 60_000).toISOString();
  const freshDeletionUserId = randomUUID();
  const freshDeletionJobId = randomUUID();
  const freshUpdatedAt = new Date(Date.now() - 60_000).toISOString();
  await testClient.query(
    "INSERT INTO orbit.account_deletion_jobs (id, user_id, status, created_at, updated_at) " +
    "VALUES ($1::uuid, $2::uuid, 'completed', $3::timestamptz, $3::timestamptz), " +
    "($4::uuid, $5::uuid, 'completed', $6::timestamptz, $6::timestamptz), " +
    "($7::uuid, $8::uuid, 'completed', $9::timestamptz, $9::timestamptz)",
    [
      legacyDeletionJobId, legacyDeletionUserId, legacyUpdatedAt,
      recentDeletionJobId, recentDeletionUserId, recentUpdatedAt,
      freshDeletionJobId, freshDeletionUserId, freshUpdatedAt,
    ],
  );
  execFileSync("psql", [
    testUrl.toString(), "-v", "ON_ERROR_STOP=1", "-f",
    join(migrationDirectory, "022_deletion_fence_final_purge.sql"),
  ], { cwd: root, stdio: "inherit" });
  const fenceReceipts = await testClient.query(
    "SELECT id, storage_fence_verified_at, storage_fence_last_attempt_at, updated_at FROM orbit.account_deletion_jobs " +
    "WHERE id = ANY($1::uuid[]) ORDER BY id",
    [[legacyDeletionJobId, recentDeletionJobId, freshDeletionJobId]],
  );
  assert.equal(fenceReceipts.rowCount, 3);
  for (const row of fenceReceipts.rows) {
    assert.equal(
      row.storage_fence_verified_at,
      null,
      "Migration 022 must leave completed jobs unacknowledged because earlier sweeps did not persist a receipt.",
    );
  }
  for (const row of fenceReceipts.rows) {
    assert.equal(
      row.storage_fence_last_attempt_at,
      null,
      "Migration 022 must not make any completed job appear to have a final-purge retry attempt.",
    );
  }
  const oldJob = fenceReceipts.rows.find((row) => row.id === legacyDeletionJobId);
  const recentJob = fenceReceipts.rows.find((row) => row.id === recentDeletionJobId);
  const freshJob = fenceReceipts.rows.find((row) => row.id === freshDeletionJobId);
  assert.ok(oldJob && recentJob && freshJob);
  assert.equal(
    new Date(oldJob.updated_at).toISOString(),
    new Date(legacyUpdatedAt).toISOString(),
    "Migration 022 must not rewrite a legacy deletion job's retry timestamp.",
  );
  assert.equal(
    new Date(recentJob.updated_at).toISOString(),
    new Date(recentUpdatedAt).toISOString(),
    "Migration 022 must not rewrite a recently completed job's grace-period timestamp.",
  );
  assert.equal(
    new Date(freshJob.updated_at).toISOString(),
    new Date(freshUpdatedAt).toISOString(),
    "Migration 022 must not rewrite a just-completed job's five-minute grace-period timestamp.",
  );
  const tableSecurity = await testClient.query(
    "SELECT relrowsecurity, relforcerowsecurity FROM pg_class " +
    "WHERE oid = 'orbit.account_deletion_jobs'::regclass",
  );
  assert.equal(tableSecurity.rows[0]?.relrowsecurity, true, "Migration 022 must keep RLS enabled.");
  assert.equal(tableSecurity.rows[0]?.relforcerowsecurity, true, "Migration 022 must keep forced RLS enabled.");
  const fenceIndex = await testClient.query(
    "SELECT pg_get_expr(indpred, indrelid) AS predicate, indisvalid " +
    "FROM pg_index WHERE indexrelid = 'orbit.account_deletion_jobs_fence_recheck_idx'::regclass",
  );
  assert.equal(fenceIndex.rowCount, 1, "Migration 022 must create the delayed final-purge work index.");
  assert.equal(fenceIndex.rows[0].indisvalid, true);
  assert.match(fenceIndex.rows[0].predicate, /completed/u);
  assert.match(fenceIndex.rows[0].predicate, /storage_fence_verified_at IS NULL/u);
  const fenceIndexExpressions = await testClient.query(
    "SELECT pg_get_expr(indexprs, indrelid) AS expressions " +
    "FROM pg_index WHERE indexrelid = 'orbit.account_deletion_jobs_fence_recheck_idx'::regclass",
  );
  assert.match(fenceIndexExpressions.rows[0]?.expressions ?? "", /storage_fence_last_attempt_at/u);
  assert.match(fenceIndexExpressions.rows[0]?.expressions ?? "", /updated_at/u);

  // A failed oldest purge backs off, allowing another eligible completed
  // owner to be selected before the first job becomes retryable again.
  await testClient.query(
    "UPDATE orbit.account_deletion_jobs SET storage_fence_last_attempt_at = now() " +
    "WHERE id = $1::uuid",
    [legacyDeletionJobId],
  );
  const nextEligible = await testClient.query(
    "SELECT id FROM orbit.account_deletion_jobs " +
    "WHERE status = 'completed' AND storage_fence_verified_at IS NULL " +
    "AND COALESCE(storage_fence_last_attempt_at, updated_at) <= now() - interval '5 minutes' " +
    "ORDER BY COALESCE(storage_fence_last_attempt_at, updated_at), id LIMIT 1",
  );
  assert.equal(
    nextEligible.rows[0]?.id,
    recentDeletionJobId,
    "A failed oldest final-purge job must back off so another eligible owner can be processed.",
  );
  const freshEligibility = await testClient.query(
    "SELECT id FROM orbit.account_deletion_jobs " +
    "WHERE id = $1::uuid AND status = 'completed' AND storage_fence_verified_at IS NULL " +
    "AND COALESCE(storage_fence_last_attempt_at, updated_at) <= now() - interval '5 minutes'",
    [freshDeletionJobId],
  );
  assert.equal(freshEligibility.rowCount, 0, "A newly completed deletion must remain inside its five-minute grace period.");
  await testClient.query(
    "UPDATE orbit.account_deletion_jobs SET storage_fence_last_attempt_at = now() - interval '6 minutes' " +
    "WHERE id = $1::uuid",
    [legacyDeletionJobId],
  );
  const retryEligible = await testClient.query(
    "SELECT id FROM orbit.account_deletion_jobs " +
    "WHERE id = $1::uuid AND status = 'completed' AND storage_fence_verified_at IS NULL " +
    "AND COALESCE(storage_fence_last_attempt_at, updated_at) <= now() - interval '5 minutes'",
    [legacyDeletionJobId],
  );
  assert.equal(retryEligible.rowCount, 1, "A failed final purge must become retryable after its five-minute backoff.");
  process.stdout.write("Deletion-fence migration regression passed: legacy and recent completed jobs remain eligible under forced RLS, and failed purges rotate fairly with a five-minute retry backoff.\\n");

} finally {
  if (testClient) await testClient.end().catch(() => undefined);
  if (databaseCreated) {
    await admin.query(`DROP DATABASE "${testDatabaseName}" WITH (FORCE)`).catch((error) => {
      process.stderr.write(`Failed to drop migration-test database ${testDatabaseName}: ${String(error)}\n`);
    });
  }
  await admin.end().catch(() => undefined);
}

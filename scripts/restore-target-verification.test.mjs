import assert from "node:assert/strict";
import test from "node:test";
import {
  verifyDatabaseIdentity,
  verifyRestoreBucketIdentity,
} from "./restore-target-verification.mjs";

const stagingIdentity = {
  database: "orbit_staging",
  role: "orbit_restore_worker",
  clusterName: "orbit-staging-blue",
};

function fakePool(row) {
  return {
    async query(sql) {
      assert.match(sql, /current_database\(\)/);
      assert.match(sql, /current_user/);
      assert.match(sql, /cluster_name/);
      return { rows: [row] };
    },
  };
}

test("accepts an exact staging database, restore role and cluster identity", async () => {
  await verifyDatabaseIdentity(fakePool({
    database_name: "orbit_staging",
    role_name: "orbit_restore_worker",
    cluster_name: "orbit-staging-blue",
  }), "WORKER", stagingIdentity);
});

test("rejects a database name mismatch before reconciliation", async () => {
  await assert.rejects(
    verifyDatabaseIdentity(fakePool({
      database_name: "orbit",
      role_name: "orbit_restore_worker",
      cluster_name: "orbit-staging-blue",
    }), "WORKER", stagingIdentity),
    { message: "RESTORE_DATABASE_IDENTITY_MISMATCH_WORKER" },
  );
});

test("rejects a regular worker role even when database and cluster names match", async () => {
  await assert.rejects(
    verifyDatabaseIdentity(fakePool({
      database_name: "orbit_staging",
      role_name: "orbit_worker",
      cluster_name: "orbit-staging-blue",
    }), "WORKER", stagingIdentity),
    { message: "RESTORE_DATABASE_IDENTITY_MISMATCH_WORKER" },
  );
});

test("rejects a non-staging role or cluster expectation", async () => {
  await assert.rejects(
    verifyDatabaseIdentity(fakePool({}), "QUEUE", {
      database: "orbit_staging",
      role: "orbit_queue",
      clusterName: "production-east",
    }),
    { message: "RESTORE_EXPECTED_QUEUE_IDENTITY_INVALID" },
  );
});

test("requires distinct exact staging and ledger buckets", () => {
  assert.doesNotThrow(() => verifyRestoreBucketIdentity(
    "orbit-staging-data",
    "orbit-independent-ledger",
    "orbit-staging-data",
    "orbit-independent-ledger",
  ));
});

test("rejects bucket substitution and shared bucket names", () => {
  assert.throws(
    () => verifyRestoreBucketIdentity(
      "orbit-production-data",
      "orbit-independent-ledger",
      "orbit-staging-data",
      "orbit-independent-ledger",
    ),
    { message: "RESTORE_BUCKET_IDENTITY_MISMATCH" },
  );
  assert.throws(
    () => verifyRestoreBucketIdentity(
      "orbit-staging-data",
      "orbit-staging-data",
      "orbit-staging-data",
      "orbit-staging-data",
    ),
    { message: "RESTORE_BUCKET_IDENTITY_MISMATCH" },
  );
});

export function verifyRestoreBucketIdentity(actualDataBucket, actualLedgerBucket, expectedDataBucket, expectedLedgerBucket) {
  if (!actualDataBucket || !actualLedgerBucket ||
      actualDataBucket === actualLedgerBucket ||
      actualDataBucket !== expectedDataBucket ||
      actualLedgerBucket !== expectedLedgerBucket) {
    throw new Error("RESTORE_BUCKET_IDENTITY_MISMATCH");
  }
}

export async function verifyDatabaseIdentity(pool, label, expected) {
  if (!expected.database ||
      !expected.role?.startsWith("orbit_restore_") ||
      !expected.clusterName?.startsWith("orbit-staging-")) {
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

export async function purgeQueueJobs(pool, userId) {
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

export async function purgeDatabaseUser(pool, event) {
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

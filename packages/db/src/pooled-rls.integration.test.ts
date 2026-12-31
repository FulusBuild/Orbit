import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Pool } from "pg";
import { createAppPool, createMemoryDedupeKey, withUser } from "./index.js";

const appDatabaseUrl = process.env.APP_DATABASE_URL;
const adminDatabaseUrl = process.env.DATABASE_URL;
const canRun = Boolean(appDatabaseUrl && adminDatabaseUrl);

if (process.env.CI === "true" && !canRun) {
  throw new Error("APP_DATABASE_URL and DATABASE_URL are required for pooled RLS integration tests.");
}

test(
  "transaction-local RLS context is cleared when one physical pool connection is reused across users",
  { skip: canRun ? false : "Set APP_DATABASE_URL and DATABASE_URL to run the PostgreSQL integration test." },
  async () => {
    const appPool = createAppPool(appDatabaseUrl!, { max: 1 });
    const adminPool = new Pool({ connectionString: adminDatabaseUrl, max: 1 });
    const userA = randomUUID();
    const userB = randomUUID();
    const prefix = "pooled-rls-test-" + randomUUID();
    let backendPid: number | undefined;

    async function assertContextIsClear(expectedPid: number): Promise<void> {
      const client = await appPool.connect();
      try {
        const result = await client.query<{
          backend_pid: number;
          current_user_id: string | null;
          account_deleting: string | null;
        }>(
          "SELECT pg_backend_pid()::integer AS backend_pid, " +
          "orbit.current_user_id()::text AS current_user_id, " +
          "current_setting('orbit.account_deleting', true) AS account_deleting",
        );
        assert.equal(result.rows[0].backend_pid, expectedPid);
        assert.equal(result.rows[0].current_user_id, null);
        assert.ok(
          result.rows[0].account_deleting === null || result.rows[0].account_deleting === "",
          "Account-deletion transaction context leaked through pooled connection reuse.",
        );
      } finally {
        client.release();
      }
    }

    try {
      const contentA = prefix + "-user-a";
      const resultA = await withUser(appPool, userA, async (db) => {
        const before = await db.query<{ backend_pid: number; visible_count: number }>(
          "SELECT pg_backend_pid()::integer AS backend_pid, " +
          "(SELECT count(*)::integer FROM orbit.memories) AS visible_count",
        );
        assert.equal(before.rows[0].visible_count, 0);

        await db.query(
          "INSERT INTO orbit.memories (user_id, content, origin, status, dedupe_key) " +
          "VALUES (orbit.current_user_id(), $1, 'user_written', 'confirmed', $2)",
          [contentA, createMemoryDedupeKey(contentA)],
        );

        // The root-delete trigger sets this same transaction-local flag.
        // Prove it is automatically cleared before the pooled backend is reused.
        await db.query("SELECT set_config('orbit.account_deleting', 'true', true)");

        const after = await db.query<{
          backend_pid: number;
          current_user_id: string | null;
          visible_count: number;
        }>(
          "SELECT pg_backend_pid()::integer AS backend_pid, " +
          "orbit.current_user_id()::text AS current_user_id, " +
          "(SELECT count(*)::integer FROM orbit.memories) AS visible_count",
        );
        assert.equal(after.rows[0].current_user_id, userA);
        assert.equal(after.rows[0].visible_count, 1);
        return after.rows[0];
      });

      backendPid = resultA.backend_pid;
      await assertContextIsClear(backendPid);

      const contentB = prefix + "-user-b";
      const resultB = await withUser(appPool, userB, async (db) => {
        const before = await db.query<{
          backend_pid: number;
          current_user_id: string | null;
          visible_count: number;
        }>(
          "SELECT pg_backend_pid()::integer AS backend_pid, " +
          "orbit.current_user_id()::text AS current_user_id, " +
          "(SELECT count(*)::integer FROM orbit.memories) AS visible_count",
        );
        assert.equal(before.rows[0].backend_pid, backendPid);
        assert.equal(before.rows[0].current_user_id, userB);
        assert.equal(before.rows[0].visible_count, 0);

        await db.query(
          "INSERT INTO orbit.memories (user_id, content, origin, status, dedupe_key) " +
          "VALUES (orbit.current_user_id(), $1, 'user_written', 'confirmed', $2)",
          [contentB, createMemoryDedupeKey(contentB)],
        );

        const after = await db.query<{ backend_pid: number; visible_count: number }>(
          "SELECT pg_backend_pid()::integer AS backend_pid, " +
          "(SELECT count(*)::integer FROM orbit.memories) AS visible_count",
        );
        assert.equal(after.rows[0].visible_count, 1);
        return after.rows[0];
      });

      assert.equal(resultB.backend_pid, backendPid, "max: 1 must reuse the same PostgreSQL backend");
      await assertContextIsClear(backendPid);

      const resultAAgain = await withUser(appPool, userA, async (db) => {
        const result = await db.query<{ backend_pid: number; visible_count: number }>(
          "SELECT pg_backend_pid()::integer AS backend_pid, " +
          "(SELECT count(*)::integer FROM orbit.memories) AS visible_count",
        );
        return result.rows[0];
      });
      assert.equal(resultAAgain.backend_pid, backendPid);
      assert.equal(resultAAgain.visible_count, 1);

      const isolationLevel = await withUser(
        appPool,
        userA,
        async (db) => {
          const result = await db.query<{ isolation_level: string }>(
            "SELECT current_setting('transaction_isolation') AS isolation_level",
          );
          return result.rows[0].isolation_level;
        },
        { ensureOwner: false, isolationLevel: "serializable" },
      );
      assert.equal(isolationLevel, "serializable", "withUser did not apply the requested serializable isolation level.");

      await assert.rejects(
        withUser(appPool, userA, async () => {
          throw new Error("EXPECTED_TEST_ROLLBACK");
        }),
        /EXPECTED_TEST_ROLLBACK/u,
      );
      await assertContextIsClear(backendPid);
    } finally {
      await adminPool.query(
        "DELETE FROM orbit.users WHERE id = ANY($1::uuid[])",
        [[userA, userB]],
      ).catch(() => undefined);
      await Promise.all([appPool.end(), adminPool.end()]);
    }
  },
);

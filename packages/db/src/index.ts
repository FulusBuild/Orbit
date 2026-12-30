import type { Pool, PoolClient } from "pg";

/** The only way to touch user data. userId comes from a verified session or trusted job. */
export async function withUser<T>(
  pool: Pool,
  userId: string,
  work: (db: PoolClient) => Promise<T>,
): Promise<T> {
  const db = await pool.connect();
  let broken = false;
  try {
    await db.query("BEGIN");
    await db.query("SELECT set_config('orbit.user_id', $1, true)", [userId]);
    const result = await work(db);
    await db.query("COMMIT");
    return result;
  } catch (error) {
    await db.query("ROLLBACK").catch(() => { broken = true; });
    throw error;
  } finally {
    db.release(broken);
  }
}

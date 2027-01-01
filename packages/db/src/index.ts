import { createHash } from "node:crypto";
import { Pool, type PoolClient, type PoolConfig } from "pg";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Creates the least-privilege pool used for application data, never auth tables. */
export function createAppPool(connectionString: string, overrides: Partial<PoolConfig> = {}): Pool {
  if (!connectionString) throw new Error("APP_DATABASE_URL is required");
  return new Pool({
    connectionString,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    allowExitOnIdle: false,
    ...overrides,
  });
}

/**
 * Runs application data access in one transaction with transaction-local RLS
 * context. userId must come from a verified Better Auth session or trusted job.
 */
export async function withUser<T>(
  pool: Pool,
  userId: string,
  work: (db: PoolClient) => Promise<T>,
  options: { ensureOwner?: boolean; isolationLevel?: "serializable" } = {},
): Promise<T> {
  if (!UUID_PATTERN.test(userId)) throw new TypeError("A verified UUID user ID is required");

  const db = await pool.connect();
  let transactionStarted = false;
  let discardConnection = false;

  try {
    await db.query("BEGIN");
    transactionStarted = true;
    if (options.isolationLevel === "serializable") {
      // Fixed isolation mode selected from a closed union, never user input.
      await db.query("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE");
    }
    await db.query("SELECT set_config('orbit.user_id', $1, true)", [userId]);
    if (options.ensureOwner !== false) {
      await db.query(
        "INSERT INTO orbit.users (id) VALUES ($1::uuid) ON CONFLICT (id) DO NOTHING",
        [userId],
      );
    }
    const result = await work(db);
    await db.query("COMMIT");
    transactionStarted = false;
    return result;
  } catch (error) {
    if (transactionStarted) {
      try {
        await db.query("ROLLBACK");
      } catch {
        discardConnection = true;
      }
    }
    throw error;
  } finally {
    db.release(discardConnection);
  }
}

/** Versioned normalization shared by create/edit and extraction deduplication. */
export function normalizeMemoryContent(value: string): string {
  return value.normalize("NFKC").replace(/\s+/gu, " ").trim().toLowerCase();
}

/** SHA-256 key for exact, owner-scoped memory deduplication (normalization v1). */
export function createMemoryDedupeKey(value: string): Buffer {
  const normalized = normalizeMemoryContent(value);
  if (!normalized) throw new TypeError("Memory content cannot be empty");
  return createHash("sha256").update("orbit-memory:v1\n", "utf8").update(normalized, "utf8").digest();
}

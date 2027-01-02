import { createHash, randomBytes } from "node:crypto";
import { config as loadDotEnv } from "dotenv";
import { Pool } from "pg";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
loadDotEnv({ path: resolve(repositoryRoot, ".env"), override: false });

function hashToken(token) {
  return createHash("sha256").update(token, "utf8").digest();
}

function safeMode() {
  const mode = process.argv[2] ?? "issue";
  if (!["issue", "rotate", "recover"].includes(mode)) {
    throw new Error("USAGE: npm run owner:bootstrap -- [issue|rotate|recover]");
  }
  return mode;
}

async function main() {
  if (process.env.ORBIT_DEPLOYMENT_MODE !== "owner") {
    throw new Error("OWNER_BOOTSTRAP_REQUIRES_ORBIT_DEPLOYMENT_MODE_OWNER");
  }
  const connectionString = process.env.AUTH_DATABASE_URL;
  if (!connectionString) throw new Error("OWNER_BOOTSTRAP_AUTH_DATABASE_URL_REQUIRED");

  const mode = safeMode();
  const token = randomBytes(32).toString("base64url");
  const tokenHash = hashToken(token);
  const pool = new Pool({
    connectionString,
    max: 1,
    connectionTimeoutMillis: 5_000,
    application_name: "orbit-owner-bootstrap-cli",
  });
  pool.on("error", () => {
    process.stderr.write("ORBIT owner bootstrap database connection error.\n");
  });

  const client = await pool.connect();
  let transactionOpen = false;
  try {
    await client.query("BEGIN");
    transactionOpen = true;

    const users = await client.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM authn."user"',
    );
    if (Number(users.rows[0]?.count ?? "0") !== 0) {
      throw new Error("OWNER_BOOTSTRAP_REFUSED_INSTALLATION_ALREADY_HAS_USERS");
    }

    const existing = await client.query<{
      token_hash: Buffer | null;
      claimed_at: Date | null;
      owner_user_id: string | null;
      account_created_at: Date | null;
      account_deleted_at: Date | null;
    }>(
      "SELECT token_hash, claimed_at, owner_user_id, account_created_at, account_deleted_at " +
      "FROM authn.orbit_owner_bootstrap WHERE singleton = true FOR UPDATE",
    );

    if (mode === "issue") {
      if (existing.rowCount !== 0) {
        throw new Error("OWNER_BOOTSTRAP_ALREADY_INITIALIZED_USE_ROTATE_OR_RECOVER");
      }
      await client.query(
        "INSERT INTO authn.orbit_owner_bootstrap " +
        "(singleton, token_hash, issued_at) VALUES (true, $1::bytea, now())",
        [tokenHash],
      );
    } else if (mode === "rotate") {
      const row = existing.rows[0];
      if (
        !row ||
        row.claimed_at !== null ||
        row.owner_user_id !== null ||
        row.account_created_at !== null ||
        row.account_deleted_at !== null
      ) {
        throw new Error("OWNER_BOOTSTRAP_ROTATE_REQUIRES_UNCLAIMED_TOKEN");
      }
      const updated = await client.query(
        "UPDATE authn.orbit_owner_bootstrap SET token_hash = $1::bytea, issued_at = now() " +
        "WHERE singleton = true AND claimed_at IS NULL AND owner_user_id IS NULL " +
        "AND account_created_at IS NULL AND account_deleted_at IS NULL",
        [tokenHash],
      );
      if (updated.rowCount !== 1) throw new Error("OWNER_BOOTSTRAP_ROTATE_CONFLICT");
    } else {
      const row = existing.rows[0];
      if (
        !row ||
        row.claimed_at === null ||
        row.owner_user_id === null ||
        row.account_created_at !== null ||
        row.account_deleted_at !== null
      ) {
        throw new Error("OWNER_BOOTSTRAP_RECOVERY_NOT_ALLOWED");
      }
      const updated = await client.query(
        "UPDATE authn.orbit_owner_bootstrap " +
        "SET token_hash = $1::bytea, issued_at = now(), claimed_at = NULL, owner_user_id = NULL " +
        "WHERE singleton = true AND claimed_at IS NOT NULL " +
        "AND account_created_at IS NULL AND account_deleted_at IS NULL",
        [tokenHash],
      );
      if (updated.rowCount !== 1) throw new Error("OWNER_BOOTSTRAP_RECOVERY_CONFLICT");
    }

    await client.query("COMMIT");
    transactionOpen = false;
    process.stdout.write(
      "ORBIT first-owner setup token (shown once; store it securely):\n" +
      token +
      "\n",
    );
  } catch (error) {
    if (transactionOpen) await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((error) => {
  const code = error instanceof Error ? error.message : "UNKNOWN_OWNER_BOOTSTRAP_FAILURE";
  process.stderr.write("ORBIT owner bootstrap failed: " + code + "\n");
  process.exitCode = 1;
});

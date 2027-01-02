import { createHash } from "node:crypto";
import type { Pool } from "pg";

export const OWNER_BOOTSTRAP_HEADER = "x-orbit-owner-setup-token";

const tokenPattern = /^[A-Za-z0-9_-]{43}$/u;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

/**
 * Owner setup tokens are 32 random bytes encoded as base64url.
 * Store only this SHA-256 digest; the raw token is shown once by the local CLI.
 */
export function hashOwnerBootstrapToken(token: string): Buffer | null {
  if (!tokenPattern.test(token)) return null;
  return createHash("sha256").update(token, "utf8").digest();
}

/**
 * Atomically consumes the one-time owner bootstrap claim.
 *
 * The owner identity must be created by the same HTTP request that presents
 * the token. The singleton row is locked by UPDATE; concurrent requests can
 * produce at most one successful rowCount. A later failure to insert the user
 * leaves the installation closed until an explicit local recovery command.
 */
export async function claimOwnerBootstrap(
  pool: Pool,
  userId: string,
  token: string,
): Promise<boolean> {
  if (!uuidPattern.test(userId)) return false;
  const tokenHash = hashOwnerBootstrapToken(token);
  if (!tokenHash) return false;

  const result = await pool.query(
    "UPDATE authn.orbit_owner_bootstrap " +
    "SET token_hash = NULL, claimed_at = now(), owner_user_id = $2::uuid " +
    "WHERE singleton = true AND token_hash = $1::bytea " +
    "AND claimed_at IS NULL AND owner_user_id IS NULL " +
    "AND NOT EXISTS (SELECT 1 FROM authn.\"user\") " +
    "RETURNING owner_user_id",
    [tokenHash, userId],
  );
  return result.rowCount === 1;
}

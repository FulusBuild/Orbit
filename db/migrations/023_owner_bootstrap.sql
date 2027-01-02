-- Owner-operated installations need a single-owner bootstrap that does not
-- depend on an SMTP provider. Store only a hash of a random one-time token.
-- The Better Auth user-create hook consumes this row with an atomic UPDATE.
BEGIN;

SET ROLE orbit_auth;

CREATE TABLE authn.orbit_owner_bootstrap (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  token_hash bytea,
  issued_at timestamptz,
  claimed_at timestamptz,
  owner_user_id uuid,
  account_created_at timestamptz,
  account_deleted_at timestamptz,
  CONSTRAINT orbit_owner_bootstrap_hash_length
    CHECK (token_hash IS NULL OR octet_length(token_hash) = 32),
  CONSTRAINT orbit_owner_bootstrap_state
    CHECK (
      (
        token_hash IS NOT NULL
        AND issued_at IS NOT NULL
        AND claimed_at IS NULL
        AND owner_user_id IS NULL
        AND account_created_at IS NULL
        AND account_deleted_at IS NULL
      )
      OR
      (
        token_hash IS NULL
        AND issued_at IS NOT NULL
        AND claimed_at IS NOT NULL
        AND owner_user_id IS NOT NULL
      )
    )
);

REVOKE ALL ON authn.orbit_owner_bootstrap FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON authn.orbit_owner_bootstrap TO orbit_auth;

COMMENT ON TABLE authn.orbit_owner_bootstrap IS
  'Single-use owner-operated first-account bootstrap. Stores a SHA-256 token hash only; a claimed row permanently closes account creation until an explicit local recovery action.';

RESET ROLE;
COMMIT;

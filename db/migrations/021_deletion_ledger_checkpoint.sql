BEGIN;

SET ROLE orbit_owner;
CREATE TABLE orbit.deletion_ledger_checkpoint (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  committed_sequence bigint NOT NULL DEFAULT 0 CHECK (committed_sequence >= 0),
  last_digest text NOT NULL DEFAULT repeat('0', 64)
    CHECK (last_digest ~ '^[a-f0-9]{64}$'),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (
    (committed_sequence = 0 AND last_digest = repeat('0', 64))
    OR committed_sequence > 0
  )
);
INSERT INTO orbit.deletion_ledger_checkpoint (singleton, committed_sequence, last_digest)
VALUES (true, 0, repeat('0', 64));
COMMENT ON TABLE orbit.deletion_ledger_checkpoint IS
  'Global worker-only online cursor. The job receipt and cursor advance atomically; restore reconciliation must ignore it and verify the full external ledger.';
COMMENT ON COLUMN orbit.deletion_ledger_checkpoint.committed_sequence IS
  'Highest contiguous ledger event whose durable account-deletion job mapping committed in the same transaction.';
COMMENT ON COLUMN orbit.deletion_ledger_checkpoint.last_digest IS
  'Digest anchor for committed_sequence, used to verify only the online ledger suffix.';
RESET ROLE;

REVOKE ALL ON orbit.deletion_ledger_checkpoint FROM PUBLIC, orbit_api, orbit_auth, orbit_queue;
GRANT SELECT ON orbit.deletion_ledger_checkpoint TO orbit_worker;
GRANT UPDATE (committed_sequence, last_digest, updated_at)
  ON orbit.deletion_ledger_checkpoint TO orbit_worker;

COMMIT;

BEGIN;

SET ROLE orbit_owner;
ALTER TABLE orbit.account_deletion_jobs
  ADD CONSTRAINT account_deletion_jobs_ledger_pair_ck
  CHECK ((ledger_sequence IS NULL) = (ledger_digest IS NULL));
COMMENT ON CONSTRAINT account_deletion_jobs_ledger_pair_ck
  ON orbit.account_deletion_jobs IS
  'A ledger receipt must store its verified sequence and digest together.';
RESET ROLE;

COMMIT;

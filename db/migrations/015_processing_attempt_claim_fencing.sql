BEGIN;

-- Each extraction execution owns a unique claim token. When a recovery loop
-- reclaims a stale attempt it replaces/clears the token, fencing off any
-- delayed completion or failure from the previous worker execution.
ALTER TABLE orbit.processing_attempts
  ADD COLUMN claim_token uuid;

CREATE INDEX processing_attempts_running_recovery_idx
  ON orbit.processing_attempts (updated_at, id)
  WHERE status = 'running';

COMMENT ON COLUMN orbit.processing_attempts.claim_token IS
  'Worker-only execution generation token. API roles must not update this column.';

COMMIT;

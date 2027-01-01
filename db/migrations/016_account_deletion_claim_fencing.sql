BEGIN;

ALTER TABLE orbit.account_deletion_jobs
  ADD COLUMN claim_token uuid;

CREATE INDEX account_deletion_jobs_running_recovery_idx
  ON orbit.account_deletion_jobs (updated_at, id)
  WHERE status = 'running';

COMMENT ON COLUMN orbit.account_deletion_jobs.claim_token IS
  'Worker-only execution generation token. API roles must not insert or update this column.';

REVOKE INSERT, UPDATE ON orbit.account_deletion_jobs FROM orbit_api;
GRANT INSERT (user_id, status) ON orbit.account_deletion_jobs TO orbit_api;
GRANT UPDATE (status, error_code, updated_at) ON orbit.account_deletion_jobs TO orbit_api;

COMMIT;

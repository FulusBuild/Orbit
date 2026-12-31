BEGIN;

SET ROLE orbit_owner;
ALTER TABLE orbit.account_deletion_jobs
  ADD COLUMN storage_fence_verified_at timestamptz;

-- The previous periodic marker sweep did not persist per-owner success
-- receipts. Do not assume it completed for every legacy account: leave every
-- existing completed job unacknowledged so the new worker performs one safe,
-- delayed final prefix purge and records a durable receipt.

COMMENT ON COLUMN orbit.account_deletion_jobs.storage_fence_verified_at IS
  'Timestamp of the delayed post-completion owner-prefix purge that catches an upload which crashed after PUT and before its postflight deletion-fence check.';
CREATE INDEX account_deletion_jobs_fence_recheck_idx
  ON orbit.account_deletion_jobs (updated_at, id)
  WHERE status = 'completed' AND storage_fence_verified_at IS NULL;
RESET ROLE;

COMMIT;

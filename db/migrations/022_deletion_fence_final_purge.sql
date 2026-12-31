BEGIN;

SET ROLE orbit_owner;
ALTER TABLE orbit.account_deletion_jobs
  ADD COLUMN storage_fence_verified_at timestamptz;

-- Completed jobs from versions that already ran the periodic fence recovery
-- are grandfathered. New completions receive one delayed final prefix purge.
UPDATE orbit.account_deletion_jobs
SET storage_fence_verified_at = updated_at
WHERE status = 'completed';

COMMENT ON COLUMN orbit.account_deletion_jobs.storage_fence_verified_at IS
  'Timestamp of the delayed post-completion owner-prefix purge that catches an upload which crashed after PUT and before its postflight deletion-fence check.';
CREATE INDEX account_deletion_jobs_fence_recheck_idx
  ON orbit.account_deletion_jobs (updated_at, id)
  WHERE status = 'completed' AND storage_fence_verified_at IS NULL;
RESET ROLE;

COMMIT;

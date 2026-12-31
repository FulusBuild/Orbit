BEGIN;

SET ROLE orbit_owner;
ALTER TABLE orbit.account_deletion_jobs
  ADD COLUMN storage_fence_verified_at timestamptz;

-- Completed jobs from versions that already ran the periodic fence recovery
-- are grandfathered. account_deletion_jobs forces RLS, and orbit_owner has no
-- runtime update policy. Disable RLS inside this transaction for the controlled
-- backfill; the DDL lock and transaction keep the temporary state unobservable.
ALTER TABLE orbit.account_deletion_jobs DISABLE ROW LEVEL SECURITY;
UPDATE orbit.account_deletion_jobs
SET storage_fence_verified_at = updated_at
WHERE status = 'completed';
ALTER TABLE orbit.account_deletion_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE orbit.account_deletion_jobs FORCE ROW LEVEL SECURITY;

COMMENT ON COLUMN orbit.account_deletion_jobs.storage_fence_verified_at IS
  'Timestamp of the delayed post-completion owner-prefix purge that catches an upload which crashed after PUT and before its postflight deletion-fence check.';
CREATE INDEX account_deletion_jobs_fence_recheck_idx
  ON orbit.account_deletion_jobs (updated_at, id)
  WHERE status = 'completed' AND storage_fence_verified_at IS NULL;
RESET ROLE;

COMMIT;

BEGIN;

-- Better Auth may retry or overlap a deletion request after the durable job has
-- already moved beyond pending_auth_delete. Permit the owner-scoped API to
-- refresh only a non-completed job, while the existing column grants prevent
-- it from changing worker claim metadata.
DROP POLICY owner_update ON orbit.account_deletion_jobs;
CREATE POLICY owner_update ON orbit.account_deletion_jobs
  FOR UPDATE TO orbit_api
  USING (
    user_id = orbit.current_user_id()
    AND status IN ('pending_auth_delete','queued','running','failed')
  )
  WITH CHECK (
    user_id = orbit.current_user_id()
    AND status IN ('pending_auth_delete','queued','running','failed')
  );

COMMIT;

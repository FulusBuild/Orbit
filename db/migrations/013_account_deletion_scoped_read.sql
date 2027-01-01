BEGIN;

SET ROLE orbit_owner;
CREATE POLICY owner_deletion_lifecycle_read ON orbit.account_deletion_jobs
  FOR SELECT TO orbit_api
  USING (
    user_id = orbit.current_user_id()
    AND status IN ('pending_auth_delete','queued')
  );
RESET ROLE;

-- Better Auth's beforeDelete/afterDelete callbacks perform an idempotent
-- INSERT ... ON CONFLICT and then UPDATE ... RETURNING. The API needs only
-- these three columns to manage the current user's pending job. It must not
-- receive table-wide SELECT access to service queue metadata.
GRANT SELECT (id, user_id, status) ON orbit.account_deletion_jobs TO orbit_api;

COMMIT;

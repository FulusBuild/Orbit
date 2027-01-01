BEGIN;

SET ROLE orbit_owner;
CREATE TABLE orbit.account_deletion_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'pending_auth_delete'
    CHECK (status IN ('pending_auth_delete','queued','running','failed','completed')),
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  error_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE orbit.account_deletion_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE orbit.account_deletion_jobs FORCE ROW LEVEL SECURITY;
CREATE POLICY owner_insert ON orbit.account_deletion_jobs
  FOR INSERT TO orbit_api
  WITH CHECK (user_id = orbit.current_user_id());
CREATE POLICY owner_update ON orbit.account_deletion_jobs
  FOR UPDATE TO orbit_api
  USING (user_id = orbit.current_user_id() AND status = 'pending_auth_delete')
  WITH CHECK (user_id = orbit.current_user_id());
CREATE POLICY worker_queue_read ON orbit.account_deletion_jobs
  FOR SELECT TO orbit_worker
  USING (true);
CREATE POLICY worker_queue_update ON orbit.account_deletion_jobs
  FOR UPDATE TO orbit_worker
  USING (true)
  WITH CHECK (true);
CREATE INDEX account_deletion_jobs_status_created_idx
  ON orbit.account_deletion_jobs (status, created_at);
CREATE UNIQUE INDEX account_deletion_jobs_one_active_per_user_uq
  ON orbit.account_deletion_jobs (user_id) WHERE status <> 'completed';
RESET ROLE;

GRANT INSERT, UPDATE ON orbit.account_deletion_jobs TO orbit_api;
GRANT SELECT, UPDATE ON orbit.account_deletion_jobs TO orbit_worker;
GRANT DELETE ON orbit.users TO orbit_worker;

COMMIT;

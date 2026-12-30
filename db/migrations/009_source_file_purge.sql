BEGIN;

SET ROLE orbit_owner;
CREATE TABLE orbit.file_purges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES orbit.users(id) ON DELETE CASCADE,
  storage_key text NOT NULL,
  reason text NOT NULL CHECK (reason IN ('source_deleted','import_deleted','account_deleted')),
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued','running','completed','failed')),
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  error_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE orbit.file_purges ENABLE ROW LEVEL SECURITY;
ALTER TABLE orbit.file_purges FORCE ROW LEVEL SECURITY;
CREATE POLICY owner_only ON orbit.file_purges
  TO orbit_api, orbit_worker
  USING (user_id = orbit.current_user_id())
  WITH CHECK (user_id = orbit.current_user_id());
CREATE POLICY worker_file_purge_recovery ON orbit.file_purges
  FOR SELECT TO orbit_worker
  USING (true);
RESET ROLE;

GRANT SELECT, INSERT ON orbit.file_purges TO orbit_api;
GRANT SELECT, UPDATE ON orbit.file_purges TO orbit_worker;
CREATE INDEX file_purges_status_created_idx ON orbit.file_purges (status, created_at);

COMMIT;

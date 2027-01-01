BEGIN;

ALTER TABLE orbit.exports ADD COLUMN IF NOT EXISTS error_code text;
ALTER TABLE orbit.exports ADD COLUMN IF NOT EXISTS deleted_at timestamptz;

-- The worker needs to recover export jobs after an API/queue handoff outage.
-- Export rows contain only IDs, selections, status and opaque file keys.
CREATE POLICY worker_export_recovery ON orbit.exports
  FOR SELECT TO orbit_worker
  USING (true);

GRANT SELECT ON orbit.exports TO orbit_worker;
GRANT UPDATE (status, storage_key, error_code, updated_at) ON orbit.exports TO orbit_worker;

COMMIT;

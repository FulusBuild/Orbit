BEGIN;

-- The API must record user consent before sending text to a hosted AI provider.
SET ROLE orbit_owner;
CREATE TABLE orbit.ai_processing_consents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES orbit.users(id) ON DELETE CASCADE,
  consent_version text NOT NULL,
  accepted_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  UNIQUE (user_id, consent_version)
);
ALTER TABLE orbit.ai_processing_consents ENABLE ROW LEVEL SECURITY;
ALTER TABLE orbit.ai_processing_consents FORCE ROW LEVEL SECURITY;
CREATE POLICY owner_only ON orbit.ai_processing_consents
  TO orbit_api, orbit_worker
  USING (user_id = orbit.current_user_id())
  WITH CHECK (user_id = orbit.current_user_id());
RESET ROLE;

GRANT SELECT, INSERT, UPDATE ON orbit.ai_processing_consents TO orbit_api;
GRANT SELECT ON orbit.ai_processing_consents TO orbit_worker;

-- A repeat idempotency key must represent the same submitted text.
ALTER TABLE orbit.imports ADD COLUMN IF NOT EXISTS request_hash bytea;
ALTER TABLE orbit.imports ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

-- Internal worker coordination contains IDs and metadata only, never imported text.
-- It is not exposed to end-user API queries.
SET ROLE orbit_owner;
CREATE TABLE orbit.processing_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES orbit.users(id) ON DELETE CASCADE,
  import_id uuid NOT NULL,
  stage text NOT NULL,
  extractor_version text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued','running','completed','failed')),
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  error_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (import_id, stage, extractor_version),
  FOREIGN KEY (import_id, user_id) REFERENCES orbit.imports(id, user_id) ON DELETE CASCADE
);
ALTER TABLE orbit.processing_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE orbit.processing_attempts FORCE ROW LEVEL SECURITY;
CREATE POLICY owner_only ON orbit.processing_attempts
  TO orbit_api, orbit_worker
  USING (user_id = orbit.current_user_id())
  WITH CHECK (user_id = orbit.current_user_id());
-- The worker can scan metadata-only pending tasks to recover jobs after an API
-- process exits between committing the import and enqueueing it in pg-boss.
CREATE POLICY worker_queue_access ON orbit.processing_attempts
  TO orbit_worker
  USING (true)
  WITH CHECK (true);
RESET ROLE;

GRANT SELECT, INSERT ON orbit.processing_attempts TO orbit_api;
GRANT SELECT, INSERT, UPDATE ON orbit.processing_attempts TO orbit_worker;
GRANT UPDATE (status, error_code, updated_at) ON orbit.imports TO orbit_worker;

-- Shared queue-runtime role is separate from both app data and schema migration.
DO $block$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'orbit_queue') THEN
    CREATE ROLE orbit_queue NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
END\n$block$;

-- Let the controlled pg-boss migrator create its own dedicated schema.
DO $block$
BEGIN
  EXECUTE format('GRANT CREATE ON DATABASE %I TO orbit_migrator', current_database());
END $$;

COMMIT;

BEGIN;

CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- The authentication service may perform normal auth CRUD, but cannot own or
-- change its schema. A separate deployment-only migrator creates/changes tables.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'orbit_migrator') THEN
    CREATE ROLE orbit_migrator NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
END $$;

ALTER SCHEMA authn OWNER TO orbit_owner;
REVOKE ALL ON SCHEMA authn FROM PUBLIC;
GRANT USAGE ON SCHEMA authn TO orbit_auth;
GRANT USAGE, CREATE ON SCHEMA authn TO orbit_migrator;
REVOKE CREATE ON SCHEMA authn FROM orbit_auth;
ALTER DEFAULT PRIVILEGES FOR ROLE orbit_migrator IN SCHEMA authn
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO orbit_auth;
ALTER DEFAULT PRIVILEGES FOR ROLE orbit_migrator IN SCHEMA authn
  GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO orbit_auth;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA authn TO orbit_auth;
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA authn TO orbit_auth;

-- Bring the starter schema in line with the product's canonical vocabulary.
ALTER TABLE orbit.memories DROP CONSTRAINT IF EXISTS memories_status_check;
ALTER TABLE orbit.memories DROP CONSTRAINT IF EXISTS memories_origin_check;
UPDATE orbit.memories SET status = CASE status
  WHEN 'pending_review' THEN 'candidate'
  WHEN 'archived' THEN 'rejected'
  ELSE status
END;
UPDATE orbit.memories SET origin = 'user_written' WHERE origin = 'user';
ALTER TABLE orbit.memories ALTER COLUMN status SET DEFAULT 'candidate';
ALTER TABLE orbit.memories ADD CONSTRAINT memories_status_check
  CHECK (status IN ('candidate','confirmed','rejected','deleted'));
ALTER TABLE orbit.memories ADD CONSTRAINT memories_origin_check
  CHECK (origin IN ('stated','inferred','user_written'));

ALTER TABLE orbit.imports DROP CONSTRAINT IF EXISTS imports_status_check;
ALTER TABLE orbit.imports ADD CONSTRAINT imports_status_check
  CHECK (status IN ('uploaded','processing','ready_for_review','partially_completed','failed'));

-- A source passage dedupe key is versionable independently from its raw hash.
ALTER TABLE orbit.source_passages ADD COLUMN IF NOT EXISTS dedupe_key bytea;
UPDATE orbit.source_passages SET dedupe_key = content_hash WHERE dedupe_key IS NULL;
ALTER TABLE orbit.source_passages ALTER COLUMN dedupe_key SET NOT NULL;
ALTER TABLE orbit.source_passages DROP CONSTRAINT IF EXISTS source_passages_source_id_content_hash_key;
CREATE UNIQUE INDEX IF NOT EXISTS source_passages_owner_dedupe_uq
  ON orbit.source_passages (user_id, source_id, dedupe_key);

-- A chunk can pass through more than one independently retryable stage.
ALTER TABLE orbit.import_stages ADD COLUMN IF NOT EXISTS stage text;
UPDATE orbit.import_stages SET stage = 'extract' WHERE stage IS NULL;
ALTER TABLE orbit.import_stages ALTER COLUMN stage SET NOT NULL;
ALTER TABLE orbit.import_stages ALTER COLUMN stage SET DEFAULT 'extract';
ALTER TABLE orbit.import_stages DROP CONSTRAINT IF EXISTS import_stages_pkey;
ALTER TABLE orbit.import_stages ADD CONSTRAINT import_stages_pkey
  PRIMARY KEY (import_id, chunk, extractor_version, stage);

-- Existing export requests cannot be retroactively assigned a truthful request
-- hash. New application writes must supply one; old rows are treated as legacy.
ALTER TABLE orbit.exports ADD COLUMN IF NOT EXISTS request_hash bytea;
ALTER TABLE orbit.exports ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE orbit.exports ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

-- Store usage metadata, never source text, for per-user quotas and cost controls.
SET ROLE orbit_owner;
CREATE TABLE IF NOT EXISTS orbit.ai_usage (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES orbit.users(id) ON DELETE CASCADE,
  provider_key text NOT NULL,
  model_key text NOT NULL,
  input_tokens integer NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  output_tokens integer NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  estimated_cost_microusd bigint CHECK (estimated_cost_microusd >= 0),
  outcome text NOT NULL CHECK (outcome IN ('succeeded','failed','limited')),
  created_at timestamptz NOT NULL DEFAULT now()
);
RESET ROLE;
CREATE INDEX IF NOT EXISTS ai_usage_user_created_idx
  ON orbit.ai_usage (user_id, created_at DESC);

-- Indexes power review suggestions; never auto-merge near matches.
CREATE INDEX IF NOT EXISTS memories_content_trgm_idx
  ON orbit.memories USING gin (content gin_trgm_ops)
  WHERE status IN ('candidate','confirmed');

-- Rejections and deletions suppress exact re-extraction. Editing a memory also
-- suppresses its previous deterministic content key.
CREATE OR REPLACE FUNCTION orbit.block_deleted() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.origin <> 'user_written' AND EXISTS (
    SELECT 1 FROM orbit.memory_tombstones t
    WHERE t.user_id = NEW.user_id AND t.dedupe_key = NEW.dedupe_key
  ) THEN
    RETURN NULL;
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION orbit.suppress_memory_reprocessing() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    INSERT INTO orbit.memory_tombstones (user_id, dedupe_key)
    VALUES (OLD.user_id, OLD.dedupe_key)
    ON CONFLICT DO NOTHING;
    RETURN OLD;
  END IF;

  IF OLD.dedupe_key IS DISTINCT FROM NEW.dedupe_key THEN
    INSERT INTO orbit.memory_tombstones (user_id, dedupe_key)
    VALUES (OLD.user_id, OLD.dedupe_key)
    ON CONFLICT DO NOTHING;
  END IF;

  IF NEW.status IN ('rejected','deleted') AND OLD.status IS DISTINCT FROM NEW.status THEN
    INSERT INTO orbit.memory_tombstones (user_id, dedupe_key)
    VALUES (NEW.user_id, NEW.dedupe_key)
    ON CONFLICT DO NOTHING;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS memories_tombstone ON orbit.memories;
DROP TRIGGER IF EXISTS memories_suppress_update ON orbit.memories;
CREATE TRIGGER memories_suppress_delete
  AFTER DELETE ON orbit.memories
  FOR EACH ROW EXECUTE FUNCTION orbit.suppress_memory_reprocessing();
CREATE TRIGGER memories_suppress_update
  AFTER UPDATE OF content, dedupe_key, status ON orbit.memories
  FOR EACH ROW EXECUTE FUNCTION orbit.suppress_memory_reprocessing();

-- All newly added user-owned tables receive the same forced owner isolation.
ALTER TABLE orbit.ai_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE orbit.ai_usage FORCE ROW LEVEL SECURITY;
CREATE POLICY owner_only ON orbit.ai_usage
  TO orbit_api, orbit_worker
  USING (user_id = orbit.current_user_id())
  WITH CHECK (user_id = orbit.current_user_id());

GRANT SELECT ON orbit.ai_usage TO orbit_api, orbit_worker;
GRANT INSERT ON orbit.ai_usage TO orbit_worker;
GRANT SELECT ON orbit.ai_usage TO orbit_worker;

COMMIT;

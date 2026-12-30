BEGIN;
DO $$ DECLARE r text; BEGIN
  FOREACH r IN ARRAY ARRAY['orbit_owner','orbit_api','orbit_worker','orbit_auth'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('CREATE ROLE %I NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS', r);
    END IF;
  END LOOP;
END $$;
-- Deployment enables LOGIN and sets passwords for api, worker and auth.
CREATE SCHEMA orbit AUTHORIZATION orbit_owner;
CREATE SCHEMA authn AUTHORIZATION orbit_auth;
SET ROLE orbit_owner;
CREATE FUNCTION orbit.current_user_id() RETURNS uuid LANGUAGE sql STABLE AS
$$ SELECT NULLIF(current_setting('orbit.user_id', true), '')::uuid $$;
CREATE TABLE orbit.users (id uuid PRIMARY KEY, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE orbit.imports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES orbit.users ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'uploaded' CHECK (status IN ('uploaded','processing','ready_for_review','failed')),
  idempotency_key text NOT NULL, error_code text, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, user_id), UNIQUE (user_id, idempotency_key)
);
CREATE TABLE orbit.sources (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES orbit.users ON DELETE CASCADE,
  import_id uuid NOT NULL, title text NOT NULL, mime_type text NOT NULL, storage_key text NOT NULL,
  content_hash bytea NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), UNIQUE (id, user_id),
  FOREIGN KEY (import_id, user_id) REFERENCES orbit.imports (id, user_id) ON DELETE CASCADE
);
CREATE TABLE orbit.source_passages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES orbit.users ON DELETE CASCADE,
  source_id uuid NOT NULL, locator jsonb NOT NULL DEFAULT '{}', text_excerpt text NOT NULL,
  content_hash bytea NOT NULL, UNIQUE (id, user_id), UNIQUE (source_id, content_hash),
  FOREIGN KEY (source_id, user_id) REFERENCES orbit.sources (id, user_id) ON DELETE CASCADE
);
CREATE TABLE orbit.memories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES orbit.users ON DELETE CASCADE,
  content text NOT NULL CHECK (length(trim(content)) > 0), category text NOT NULL DEFAULT 'general',
  status text NOT NULL DEFAULT 'pending_review' CHECK (status IN ('pending_review','confirmed','rejected','archived')),
  origin text NOT NULL CHECK (origin IN ('stated','inferred','user')),
  confidence real CHECK (confidence BETWEEN 0 AND 1), dedupe_key bytea NOT NULL,
  last_verified_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(), UNIQUE (id, user_id), UNIQUE (user_id, dedupe_key)
);
CREATE TABLE orbit.memory_sources (
  user_id uuid NOT NULL REFERENCES orbit.users ON DELETE CASCADE, memory_id uuid NOT NULL,
  source_passage_id uuid NOT NULL, PRIMARY KEY (memory_id, source_passage_id),
  FOREIGN KEY (memory_id, user_id) REFERENCES orbit.memories (id, user_id) ON DELETE CASCADE,
  FOREIGN KEY (source_passage_id, user_id) REFERENCES orbit.source_passages (id, user_id) ON DELETE CASCADE
);
CREATE TABLE orbit.memory_conflicts (
  user_id uuid NOT NULL REFERENCES orbit.users ON DELETE CASCADE, memory_a uuid NOT NULL, memory_b uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('duplicate','conflict')), resolved_at timestamptz,
  PRIMARY KEY (memory_a, memory_b), CHECK (memory_a < memory_b),
  FOREIGN KEY (memory_a, user_id) REFERENCES orbit.memories (id, user_id) ON DELETE CASCADE,
  FOREIGN KEY (memory_b, user_id) REFERENCES orbit.memories (id, user_id) ON DELETE CASCADE
);
CREATE TABLE orbit.memory_tombstones (
  user_id uuid NOT NULL REFERENCES orbit.users ON DELETE CASCADE, dedupe_key bytea NOT NULL,
  PRIMARY KEY (user_id, dedupe_key)
);
CREATE TABLE orbit.import_stages (
  user_id uuid NOT NULL REFERENCES orbit.users ON DELETE CASCADE, import_id uuid NOT NULL,
  chunk int NOT NULL, extractor_version text NOT NULL, PRIMARY KEY (import_id, chunk, extractor_version),
  FOREIGN KEY (import_id, user_id) REFERENCES orbit.imports (id, user_id) ON DELETE CASCADE
);
CREATE TABLE orbit.exports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES orbit.users ON DELETE CASCADE,
  format text NOT NULL CHECK (format IN ('markdown','json')),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','processing','completed','failed')),
  selection jsonb NOT NULL, storage_key text, idempotency_key text NOT NULL,
  UNIQUE (user_id, idempotency_key)
);
CREATE INDEX ON orbit.memories (user_id, status, created_at DESC);
CREATE INDEX ON orbit.memories USING gin (to_tsvector('simple', content));
CREATE FUNCTION orbit.tombstone() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO orbit.memory_tombstones SELECT OLD.user_id, OLD.dedupe_key
  WHERE EXISTS (SELECT 1 FROM orbit.users WHERE id = OLD.user_id) ON CONFLICT DO NOTHING;
  RETURN OLD;
END $$;
CREATE TRIGGER memories_tombstone AFTER DELETE ON orbit.memories FOR EACH ROW EXECUTE FUNCTION orbit.tombstone();
CREATE FUNCTION orbit.block_deleted() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.origin <> 'user' AND EXISTS (SELECT 1 FROM orbit.memory_tombstones t
      WHERE t.user_id = NEW.user_id AND t.dedupe_key = NEW.dedupe_key) THEN RETURN NULL; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER memories_block_deleted BEFORE INSERT ON orbit.memories FOR EACH ROW EXECUTE FUNCTION orbit.block_deleted();
DO $$ DECLARE t text; c text; BEGIN
  FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = 'orbit' LOOP
    c := CASE WHEN t = 'users' THEN 'id' ELSE 'user_id' END;
    EXECUTE format('ALTER TABLE orbit.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE orbit.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY owner_only ON orbit.%I TO orbit_api, orbit_worker USING (%I = orbit.current_user_id()) WITH CHECK (%I = orbit.current_user_id())', t, c, c);
  END LOOP;
END $$;
GRANT USAGE ON SCHEMA orbit TO orbit_api, orbit_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA orbit TO orbit_api;
REVOKE UPDATE ON orbit.users, orbit.memory_tombstones FROM orbit_api;
REVOKE DELETE ON orbit.memory_tombstones FROM orbit_api;
GRANT SELECT ON ALL TABLES IN SCHEMA orbit TO orbit_worker;
GRANT INSERT ON orbit.source_passages, orbit.memories, orbit.memory_sources, orbit.memory_conflicts, orbit.import_stages TO orbit_worker;
GRANT UPDATE (status, error_code) ON orbit.imports TO orbit_worker;
GRANT UPDATE (status, storage_key) ON orbit.exports TO orbit_worker;
RESET ROLE;
COMMIT;

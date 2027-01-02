-- Apply this file to a dedicated owner-controlled PostgreSQL database,
-- not to the primary ORBIT application database.
BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'orbit_ledger_reader') THEN
    CREATE ROLE orbit_ledger_reader
      NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE INHERIT NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'orbit_ledger_writer') THEN
    CREATE ROLE orbit_ledger_writer
      NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE INHERIT NOBYPASSRLS;
  END IF;
END
$$;

GRANT orbit_ledger_reader TO orbit_ledger_writer;

CREATE SCHEMA IF NOT EXISTS orbit_deletion_ledger;
REVOKE ALL ON SCHEMA orbit_deletion_ledger FROM PUBLIC;

CREATE TABLE orbit_deletion_ledger.ledger_head (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  schema_version smallint NOT NULL DEFAULT 1 CHECK (schema_version = 1),
  committed_sequence bigint NOT NULL DEFAULT 0 CHECK (committed_sequence >= 0),
  last_digest text NOT NULL DEFAULT repeat('0', 64)
    CHECK (
      (committed_sequence = 0 AND last_digest = repeat('0', 64))
      OR
      (committed_sequence > 0 AND last_digest ~ '^[a-f0-9]{64}$')
    )
);

INSERT INTO orbit_deletion_ledger.ledger_head (singleton)
VALUES (true);

CREATE TABLE orbit_deletion_ledger.ledger_events (
  sequence bigint PRIMARY KEY CHECK (sequence > 0),
  event_id uuid NOT NULL UNIQUE,
  user_id uuid NOT NULL UNIQUE,
  event_type text NOT NULL CHECK (event_type = 'account_deletion_intent'),
  created_at text NOT NULL CHECK (created_at <> ''),
  previous_digest text NOT NULL CHECK (previous_digest ~ '^[a-f0-9]{64}$'),
  digest text NOT NULL UNIQUE CHECK (digest ~ '^[a-f0-9]{64}$'),
  signature text NOT NULL CHECK (signature ~ '^[a-f0-9]{64}$')
);

-- Runtime clients cannot rewrite, truncate or delete committed event rows.
REVOKE ALL ON orbit_deletion_ledger.ledger_head FROM PUBLIC;
REVOKE ALL ON orbit_deletion_ledger.ledger_events FROM PUBLIC;
GRANT USAGE ON SCHEMA orbit_deletion_ledger TO orbit_ledger_reader;
GRANT SELECT ON orbit_deletion_ledger.ledger_head TO orbit_ledger_reader;
GRANT SELECT ON orbit_deletion_ledger.ledger_events TO orbit_ledger_reader;

-- Only the API writer may append and advance the head. The worker receives
-- reader membership only and can verify/replay events but cannot create them.
GRANT UPDATE (committed_sequence, last_digest)
  ON orbit_deletion_ledger.ledger_head TO orbit_ledger_writer;
GRANT INSERT ON orbit_deletion_ledger.ledger_events TO orbit_ledger_writer;

CREATE FUNCTION orbit_deletion_ledger.guard_ledger_head_advance()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, orbit_deletion_ledger
AS $$
DECLARE
  appended orbit_deletion_ledger.ledger_events%ROWTYPE;
BEGIN
  IF NEW.singleton IS DISTINCT FROM OLD.singleton
     OR NEW.schema_version IS DISTINCT FROM OLD.schema_version
     OR NEW.committed_sequence <> OLD.committed_sequence + 1 THEN
    RAISE EXCEPTION 'invalid deletion ledger head transition';
  END IF;

  SELECT * INTO appended
  FROM orbit_deletion_ledger.ledger_events
  WHERE sequence = NEW.committed_sequence;

  IF NOT FOUND
     OR appended.previous_digest <> OLD.last_digest
     OR appended.digest <> NEW.last_digest THEN
    RAISE EXCEPTION 'deletion ledger head does not match appended event';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION orbit_deletion_ledger.guard_ledger_head_advance() FROM PUBLIC;

CREATE TRIGGER ledger_head_must_advance_one_verified_link
BEFORE UPDATE ON orbit_deletion_ledger.ledger_head
FOR EACH ROW
EXECUTE FUNCTION orbit_deletion_ledger.guard_ledger_head_advance();

COMMIT;

-- Create distinct LOGIN roles with protected, unique passwords:
--
--   orbit_ledger_api     IN ROLE orbit_ledger_writer
--   orbit_ledger_worker  IN ROLE orbit_ledger_reader
--   orbit_restore_ledger IN ROLE orbit_ledger_reader
--
-- The restore identity is a separate, read-only login on the isolated staging
-- ledger database. It must have an orbit-staging-* cluster_name and must not
-- be reused by the API, application worker or queue. Keep credentials separate.
-- The API is the only runtime writer; workers and restore can only read/verify
-- deletion events.
--
-- Keep this database on its own persistent database/backup unit, separate
-- from the primary ORBIT app database. Protect ledger backup material and its
-- HMAC key separately. This owner-local database does not provide S3
-- Object-Lock/WORM protection against a host or database administrator.

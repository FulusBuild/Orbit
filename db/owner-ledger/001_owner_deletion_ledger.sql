-- Apply this file to a dedicated owner-controlled PostgreSQL database,
-- not to the primary ORBIT application database.
BEGIN;

DO $
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'orbit_ledger_runtime') THEN
    CREATE ROLE orbit_ledger_runtime
      NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
  END IF;
END
$;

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

REVOKE ALL ON orbit_deletion_ledger.ledger_head FROM PUBLIC;
REVOKE ALL ON orbit_deletion_ledger.ledger_events FROM PUBLIC;

GRANT USAGE ON SCHEMA orbit_deletion_ledger TO orbit_ledger_runtime;
GRANT SELECT, UPDATE ON orbit_deletion_ledger.ledger_head TO orbit_ledger_runtime;
GRANT SELECT, INSERT ON orbit_deletion_ledger.ledger_events TO orbit_ledger_runtime;

COMMIT;

-- Create a dedicated LOGIN role for the API/worker and grant it
-- orbit_ledger_runtime. Do not reuse the ORBIT app, worker, queue or migration
-- credentials. Keep this database on its own persistent volume and outside
-- the primary app database backup/restore set.

-- Run only inside an isolated, fenced restore/staging PostgreSQL cluster.
-- These NOLOGIN identities inherit the existing runtime privilege groups but
-- cannot SET ROLE to those groups. The operator may enable LOGIN only after
-- the restore target is isolated and cluster_name has been set to the expected
-- orbit-staging-* value. Never enable these roles on a live application cluster.
BEGIN;

DO $roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'orbit_restore_worker') THEN
    CREATE ROLE orbit_restore_worker
      NOLOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'orbit_restore_queue') THEN
    CREATE ROLE orbit_restore_queue
      NOLOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
END
$roles$;

-- Re-applying this staging-only setup must repair unsafe role attributes too,
-- not merely leave pre-existing LOGIN or elevated-role flags untouched.
ALTER ROLE orbit_restore_worker
  NOLOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
ALTER ROLE orbit_restore_queue
  NOLOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;

-- INHERIT provides existing RLS policies and narrow SQL grants; SET FALSE
-- prevents assuming the parent runtime role.
GRANT orbit_worker TO orbit_restore_worker WITH INHERIT TRUE, SET FALSE;
GRANT orbit_queue TO orbit_restore_queue WITH INHERIT TRUE, SET FALSE;

-- Restore roles must be able to connect to the isolated database where this
-- script is applied. Do not run this script against a live application DB.
SELECT format(
  'GRANT CONNECT ON DATABASE %I TO orbit_restore_worker, orbit_restore_queue',
  current_database()
) \gexec

COMMIT;

\set ON_ERROR_STOP on
BEGIN;

DO $$
DECLARE bad_roles integer;
BEGIN
  SELECT count(*) INTO bad_roles
  FROM pg_roles
  WHERE rolname IN ('orbit_api','orbit_worker','orbit_auth')
    AND (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb);
  ASSERT bad_roles = 0, 'runtime roles must not be superuser, bypass RLS, or create roles/databases';
END $$;

SET ROLE orbit_api;
SELECT set_config('orbit.user_id','00000000-0000-4000-8000-00000000000a',true);
INSERT INTO orbit.users(id) VALUES (orbit.current_user_id()) ON CONFLICT DO NOTHING;
INSERT INTO orbit.memories(user_id,content,origin,status,dedupe_key)
  VALUES (orbit.current_user_id(),'private preference','stated','candidate',decode('01','hex'));

-- A different user cannot read, update, delete, or create rows for the first user.
SELECT set_config('orbit.user_id','00000000-0000-4000-8000-00000000000b',true);
DO $$
DECLARE n integer;
BEGIN
  ASSERT (SELECT count(*) FROM orbit.memories) = 0, 'cross-user read';
  UPDATE orbit.memories SET content = 'tampered'; GET DIAGNOSTICS n = ROW_COUNT;
  ASSERT n = 0, 'cross-user update';
  DELETE FROM orbit.memories; GET DIAGNOSTICS n = ROW_COUNT;
  ASSERT n = 0, 'cross-user delete';
  BEGIN
    INSERT INTO orbit.memories(user_id,content,origin,status,dedupe_key)
      VALUES ('00000000-0000-4000-8000-00000000000a','forged','stated','candidate',decode('02','hex'));
    RAISE EXCEPTION 'cross-user insert unexpectedly succeeded';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;

-- Empty/missing context sees no tenant rows and cannot create a user row.
SELECT set_config('orbit.user_id','',true);
DO $$
BEGIN
  ASSERT (SELECT count(*) FROM orbit.memories) = 0, 'read without context';
  BEGIN
    INSERT INTO orbit.users(id) VALUES ('00000000-0000-4000-8000-00000000000c');
    RAISE EXCEPTION 'write without context unexpectedly succeeded';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;

-- Owner can review a candidate. Rejection must suppress exact re-extraction.
SELECT set_config('orbit.user_id','00000000-0000-4000-8000-00000000000a',true);
UPDATE orbit.memories SET status = 'rejected'
WHERE content = 'private preference';
INSERT INTO orbit.memories(user_id,content,origin,status,dedupe_key)
  VALUES (orbit.current_user_id(),'private preference','stated','candidate',decode('01','hex'));
DO $$
BEGIN
  ASSERT (SELECT count(*) FROM orbit.memories WHERE status = 'candidate') = 0,
    'rejected memory reappeared';
  ASSERT (SELECT count(*) FROM orbit.memories WHERE status = 'rejected') = 1,
    'rejected decision not retained';
END $$;

-- Worker access is still scoped to the owner ID supplied in its trusted job.
RESET ROLE;
SET ROLE orbit_worker;
SELECT set_config('orbit.user_id','00000000-0000-4000-8000-00000000000a',true);
DO $$ BEGIN
  ASSERT (SELECT count(*) FROM orbit.memories) = 1, 'worker cannot read current owner data';
END $$;
SELECT set_config('orbit.user_id','00000000-0000-4000-8000-00000000000b',true);
DO $$ BEGIN
  ASSERT (SELECT count(*) FROM orbit.memories) = 0, 'worker cross-user read'; END $$;

RESET ROLE;
SET ROLE orbit_api;
SELECT set_config('orbit.user_id','00000000-0000-4000-8000-00000000000a',true);
DELETE FROM orbit.memories WHERE content = 'private preference';
DELETE FROM orbit.users WHERE id = orbit.current_user_id();

ROLLBACK;
\echo RLS tests passed

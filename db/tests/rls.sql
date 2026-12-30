\set ON_ERROR_STOP on
BEGIN;
SET ROLE orbit_api;
SELECT set_config('orbit.user_id','00000000-0000-0000-0000-00000000000a',true);
INSERT INTO orbit.users(id) VALUES (orbit.current_user_id());
INSERT INTO orbit.memories(user_id,content,origin,dedupe_key)
  VALUES (orbit.current_user_id(),'secret','stated','\x01');
SELECT set_config('orbit.user_id','00000000-0000-0000-0000-00000000000b',true);
DO $$ DECLARE n int; BEGIN
  ASSERT (SELECT count(*) FROM orbit.memories) = 0, 'cross-user read';
  UPDATE orbit.memories SET content = 'x'; GET DIAGNOSTICS n = ROW_COUNT;
  ASSERT n = 0, 'cross-user update';
  DELETE FROM orbit.memories; GET DIAGNOSTICS n = ROW_COUNT;
  ASSERT n = 0, 'cross-user delete';
END $$;
SELECT set_config('orbit.user_id','',true);
DO $$ BEGIN
  ASSERT (SELECT count(*) FROM orbit.memories) = 0, 'read without context';
  BEGIN
    INSERT INTO orbit.users(id) VALUES (gen_random_uuid());
    RAISE 'write without context';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
SELECT set_config('orbit.user_id','00000000-0000-0000-0000-00000000000a',true);
DELETE FROM orbit.memories;
INSERT INTO orbit.memories(user_id,content,origin,dedupe_key)
  VALUES (orbit.current_user_id(),'secret','stated','\x01');
DO $$ BEGIN ASSERT (SELECT count(*) FROM orbit.memories) = 0, 'deleted memory returned'; END $$;
DELETE FROM orbit.users;
ROLLBACK;
\echo RLS tests passed

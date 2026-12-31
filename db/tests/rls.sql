\set ON_ERROR_STOP on
BEGIN;

DO $$
DECLARE bad_roles integer;
BEGIN
  SELECT count(*) INTO bad_roles
  FROM pg_roles
  WHERE rolname IN ('orbit_api','orbit_worker','orbit_auth','orbit_queue','orbit_migrator')
    AND (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb);
  ASSERT bad_roles = 0, 'runtime and schema-migration roles must not be superuser, bypass RLS, or create roles/databases';
END $;

DO $category_migration_contract$
BEGIN
  ASSERT orbit.normalize_memory_category('identity') = 'Personal';
  ASSERT orbit.normalize_memory_category('routine') = 'Personal';
  ASSERT orbit.normalize_memory_category('constraint') = 'Personal';
  ASSERT orbit.normalize_memory_category('general') = 'Personal';
  ASSERT orbit.normalize_memory_category('other') = 'Personal';
  ASSERT orbit.normalize_memory_category('preference') = 'Preferences';
  ASSERT orbit.normalize_memory_category('goal') = 'Goals';
  ASSERT orbit.normalize_memory_category('skill') = 'Knowledge';
  ASSERT orbit.normalize_memory_category('experience') = 'Knowledge';
  ASSERT orbit.normalize_memory_category('decision') = 'Decisions';
  ASSERT orbit.normalize_memory_category('project') = 'Projects';
  ASSERT orbit.normalize_memory_category('relationship') = 'Relationships';
  ASSERT orbit.normalize_memory_category('unknown historical label') = 'Personal';
  ASSERT orbit.normalize_memory_category('  PREFERENCE  ') = 'Preferences';
END $category_migration_contract$;

-- API request for owner A: create the account's application row, a memory,
-- AI consent, an import and a metadata-only extraction attempt.
SET ROLE orbit_api;
SELECT set_config('orbit.user_id','00000000-0000-4000-8000-00000000000a',true);
INSERT INTO orbit.users(id) VALUES (orbit.current_user_id()) ON CONFLICT DO NOTHING;
INSERT INTO orbit.memories(user_id,content,origin,status,dedupe_key)
  VALUES (orbit.current_user_id(),'private preference','stated','candidate',decode('01','hex'));

DO $category_contract$
DECLARE default_category text;
BEGIN
  SELECT category INTO default_category
  FROM orbit.memories
  WHERE user_id = orbit.current_user_id() AND content = 'private preference';
  ASSERT default_category = 'Personal',
    'new memories must default to a member of the canonical V1 category set';

  BEGIN
    INSERT INTO orbit.memories(user_id,content,category,origin,status,dedupe_key)
      VALUES (orbit.current_user_id(),'invalid category fixture','Not a category','stated','candidate',decode('02','hex'));
    RAISE EXCEPTION 'the database accepted a non-canonical memory category';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;
END $category_contract$;

INSERT INTO orbit.ai_processing_consents(user_id,consent_version)
  VALUES (orbit.current_user_id(),'test-consent-v1');

INSERT INTO orbit.account_deletion_jobs(user_id,status)
  VALUES (orbit.current_user_id(),'pending_auth_delete');

INSERT INTO orbit.imports(id,user_id,idempotency_key,status,request_hash)
  VALUES ('10000000-0000-4000-8000-000000000001',orbit.current_user_id(),'test-import-a','processing',decode('aa','hex'));

INSERT INTO orbit.file_purges(user_id,storage_key,reason)
  VALUES (orbit.current_user_id(),'00000000-0000-4000-8000-00000000000a/30000000-0000-4000-8000-000000000001.txt','source_deleted');

INSERT INTO orbit.processing_attempts(
  id,user_id,import_id,stage,extractor_version,payload,status
) VALUES (
  '20000000-0000-4000-8000-000000000001',
  orbit.current_user_id(),
  '10000000-0000-4000-8000-000000000001',
  'extract:0',
  'test-extractor-v1',
  '{"sourceId":"30000000-0000-4000-8000-000000000001","passageIds":["40000000-0000-4000-8000-000000000001"]}'::jsonb,
  'queued'
);

-- A different API user sees none of A's private data or task records.
SELECT set_config('orbit.user_id','00000000-0000-4000-8000-00000000000b',true);
DO $$
DECLARE n integer;
BEGIN
  SELECT count(*) INTO n FROM orbit.memories;
  ASSERT n = 0, 'cross-user memory read';
  SELECT count(*) INTO n FROM orbit.ai_processing_consents;
  ASSERT n = 0, 'cross-user AI consent read';
  SELECT count(*) INTO n FROM orbit.processing_attempts;
  ASSERT n = 0, 'cross-user processing-attempt read';
  SELECT count(*) INTO n FROM orbit.ai_usage;
  ASSERT n = 0, 'cross-user AI usage read';
  SELECT count(*) INTO n FROM orbit.file_purges;
  ASSERT n = 0, 'cross-user file purge read';
  SELECT count(id) INTO n FROM orbit.account_deletion_jobs;
  ASSERT n = 0, 'cross-user account deletion job read';
  UPDATE orbit.account_deletion_jobs SET status = 'queued';
  GET DIAGNOSTICS n = ROW_COUNT;
  ASSERT n = 0, 'cross-user account deletion job update';

  UPDATE orbit.memories SET content = 'tampered';
  GET DIAGNOSTICS n = ROW_COUNT;
  ASSERT n = 0, 'cross-user memory update';
  DELETE FROM orbit.memories;
  GET DIAGNOSTICS n = ROW_COUNT;
  ASSERT n = 0, 'cross-user memory delete';

  BEGIN
    INSERT INTO orbit.memories(user_id,content,origin,status,dedupe_key)
      VALUES ('00000000-0000-4000-8000-00000000000a','forged','stated','candidate',decode('02','hex'));
    RAISE EXCEPTION 'cross-user memory insert unexpectedly succeeded';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    INSERT INTO orbit.ai_processing_consents(user_id,consent_version)
      VALUES ('00000000-0000-4000-8000-00000000000a','forged-consent');
    RAISE EXCEPTION 'cross-user consent insert unexpectedly succeeded';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;

-- Missing owner context gives the API no tenant rows and no write authority.
SELECT set_config('orbit.user_id','',true);
DO $$
DECLARE n integer;
BEGIN
  SELECT count(*) INTO n FROM orbit.memories;
  ASSERT n = 0, 'memory read without context';
  SELECT count(*) INTO n FROM orbit.ai_processing_consents;
  ASSERT n = 0, 'consent read without context';
  SELECT count(*) INTO n FROM orbit.processing_attempts;
  ASSERT n = 0, 'processing attempt read without context';
  SELECT count(id) INTO n FROM orbit.account_deletion_jobs;
  ASSERT n = 0, 'account deletion job read without context';
  BEGIN
    INSERT INTO orbit.users(id) VALUES ('00000000-0000-4000-8000-00000000000c');
    RAISE EXCEPTION 'user write without context unexpectedly succeeded';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;

-- The API can read only the current user's active deletion lifecycle row.
RESET ROLE;
SET ROLE orbit_api;
SELECT set_config('orbit.user_id','00000000-0000-4000-8000-00000000000a',true);
DO $rls_guard$
DECLARE n integer; job_status text;
BEGIN
  SELECT count(id) INTO n FROM orbit.account_deletion_jobs;
  ASSERT n = 1, 'owner cannot read their own account deletion lifecycle row';

  UPDATE orbit.account_deletion_jobs
    SET status = 'queued'
    WHERE user_id = orbit.current_user_id() AND status = 'pending_auth_delete';
  GET DIAGNOSTICS n = ROW_COUNT;
  ASSERT n = 1, 'owner cannot advance their own pending account deletion row';

  SELECT status INTO job_status
  FROM orbit.account_deletion_jobs
  WHERE user_id = orbit.current_user_id();
  ASSERT job_status = 'queued', 'owner cannot read the queued state of their own deletion row';

  UPDATE orbit.account_deletion_jobs
    SET updated_at = now()
    WHERE user_id = orbit.current_user_id() AND status = 'queued';
  GET DIAGNOSTICS n = ROW_COUNT;
  ASSERT n = 1, 'owner cannot refresh their own queued account-deletion request';

  BEGIN
    UPDATE orbit.account_deletion_jobs
      SET status = 'completed'
      WHERE user_id = orbit.current_user_id() AND status = 'queued';
    RAISE EXCEPTION 'API unexpectedly completed a worker-owned account-deletion job';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  SELECT status INTO job_status
  FROM orbit.account_deletion_jobs
  WHERE user_id = orbit.current_user_id();
  ASSERT job_status = 'queued', 'API changed the worker-owned account-deletion lifecycle state';
END $rls_guard$;

-- A rejection persists as a decision and suppresses exact re-extraction.
SELECT set_config('orbit.user_id','00000000-0000-4000-8000-00000000000a',true);
UPDATE orbit.memories SET status = 'rejected'
WHERE content = 'private preference';
DO $rejection_tombstone_assert$
DECLARE n integer;
BEGIN
  SELECT count(*) INTO n
  FROM orbit.memory_tombstones
  WHERE user_id = '00000000-0000-4000-8000-00000000000a'
    AND dedupe_key = decode('01','hex');
  ASSERT n = 1, 'rejecting a memory did not create a suppression tombstone';
END $rejection_tombstone_assert$;
INSERT INTO orbit.memories(user_id,content,origin,status,dedupe_key)
  VALUES (orbit.current_user_id(),'private preference','stated','candidate',decode('01','hex'));
DO $$
DECLARE n integer;
BEGIN
  SELECT count(*) INTO n FROM orbit.memories WHERE status = 'candidate';
  ASSERT n = 0, 'rejected memory reappeared';
  SELECT count(*) INTO n FROM orbit.memories WHERE status = 'rejected';
  ASSERT n = 1, 'rejected decision not retained';
END $$;

-- Worker queue access is a deliberate exception: it can scan task metadata
-- globally to recover jobs, but this role never receives source passage text
-- in the task payload and still needs owner context for user-owned rows.
RESET ROLE;
SET ROLE orbit_worker;
SELECT set_config('orbit.user_id','',true);
DO $$
DECLARE n integer;
BEGIN
  SELECT count(*) INTO n FROM orbit.processing_attempts;
  ASSERT n = 1, 'worker cannot recover queued metadata without owner context';
  SELECT count(*) INTO n FROM orbit.memories;
  ASSERT n = 0, 'worker saw user memories without owner context';
  SELECT count(*) INTO n FROM orbit.ai_processing_consents;
  ASSERT n = 0, 'worker saw consent without owner context';
  SELECT count(*) INTO n FROM orbit.file_purges;
  ASSERT n = 1, 'worker cannot recover file purge metadata without owner context';
  SELECT count(*) INTO n FROM orbit.account_deletion_jobs;
  ASSERT n = 1, 'worker cannot recover account deletion jobs without owner context';

  UPDATE orbit.account_deletion_jobs
    SET status = 'running',
        claim_token = '40000000-0000-4000-8000-000000000001'::uuid,
        updated_at = now()
    WHERE user_id = '00000000-0000-4000-8000-00000000000a'::uuid
      AND status = 'queued';
  GET DIAGNOSTICS n = ROW_COUNT;
  ASSERT n = 1, 'worker could not claim a queued account deletion job';

  -- Simulate a recovery worker taking over after the original lease expired.
  UPDATE orbit.account_deletion_jobs
    SET claim_token = '40000000-0000-4000-8000-000000000002'::uuid,
        updated_at = now()
    WHERE user_id = '00000000-0000-4000-8000-00000000000a'::uuid
      AND status = 'running'
      AND claim_token = '40000000-0000-4000-8000-000000000001'::uuid;
  GET DIAGNOSTICS n = ROW_COUNT;
  ASSERT n = 1, 'the recovery worker could not replace the expired account deletion claim';

  UPDATE orbit.account_deletion_jobs
    SET status = 'completed', claim_token = NULL, updated_at = now()
    WHERE user_id = '00000000-0000-4000-8000-00000000000a'::uuid
      AND status = 'running'
      AND claim_token = '40000000-0000-4000-8000-000000000001'::uuid;
  GET DIAGNOSTICS n = ROW_COUNT;
  ASSERT n = 0, 'the stale account deletion worker completed a job after losing its claim';

  UPDATE orbit.account_deletion_jobs
    SET status = 'completed', claim_token = NULL, updated_at = now()
    WHERE user_id = '00000000-0000-4000-8000-00000000000a'::uuid
      AND status = 'running'
      AND claim_token = '40000000-0000-4000-8000-000000000002'::uuid;
  GET DIAGNOSTICS n = ROW_COUNT;
  ASSERT n = 1, 'the current account deletion execution could not complete its own claim';
END $$;

-- Multiple workers and overlapping recovery timers may observe the same
-- queued attempt. The recovery claim uses the observed status + timestamp
-- as a compare-and-set lease so only one worker can enqueue that row version.
-- Worker updates to user-owned attempt rows still require the owner's RLS context.
SELECT set_config('orbit.user_id','00000000-0000-4000-8000-00000000000a',true);
DO $recovery_claim_assert$
DECLARE
  observed_status text;
  observed_updated_at timestamptz;
  first_claim integer;
  duplicate_claim integer;
BEGIN
  SELECT status, updated_at INTO observed_status, observed_updated_at
  FROM orbit.processing_attempts
  WHERE id = '20000000-0000-4000-8000-000000000001';

  UPDATE orbit.processing_attempts
  SET status = 'queued', updated_at = updated_at + interval '1 microsecond'
  WHERE id = '20000000-0000-4000-8000-000000000001'
    AND status = observed_status
    AND updated_at = observed_updated_at
    AND (status = 'queued' OR (status = 'running' AND updated_at < now() - interval '15 minutes'));
  GET DIAGNOSTICS first_claim = ROW_COUNT;

  UPDATE orbit.processing_attempts
  SET status = 'queued', updated_at = now()
  WHERE id = '20000000-0000-4000-8000-000000000001'
    AND status = observed_status
    AND updated_at = observed_updated_at
    AND (status = 'queued' OR (status = 'running' AND updated_at < now() - interval '15 minutes'));
  GET DIAGNOSTICS duplicate_claim = ROW_COUNT;

  ASSERT first_claim = 1, 'first queued-attempt recovery claim did not win';
  ASSERT duplicate_claim = 0, 'a second recovery process claimed the same observed attempt version';
END $recovery_claim_assert$;

SELECT set_config('orbit.user_id','00000000-0000-4000-8000-00000000000a',true);
DO $$
DECLARE n integer;
BEGIN
  SELECT count(*) INTO n FROM orbit.memories;
  ASSERT n = 1, 'worker cannot read owner memory';
  SELECT count(*) INTO n FROM orbit.ai_processing_consents;
  ASSERT n = 1, 'worker cannot read owner AI consent';

  INSERT INTO orbit.ai_usage(user_id,provider_key,model_key,input_tokens,output_tokens,outcome)
    VALUES (orbit.current_user_id(),'test-provider','test-model',10,4,'succeeded');

  SELECT count(*) INTO n FROM orbit.ai_usage;
  ASSERT n = 1, 'worker cannot record owner AI usage';
END $$;

SELECT set_config('orbit.user_id','00000000-0000-4000-8000-00000000000b',true);
DO $$
DECLARE n integer;
BEGIN
  SELECT count(*) INTO n FROM orbit.memories;
  ASSERT n = 0, 'worker cross-user memory read';
  SELECT count(*) INTO n FROM orbit.ai_processing_consents;
  ASSERT n = 0, 'worker cross-user consent read';
  SELECT count(*) INTO n FROM orbit.ai_usage;
  ASSERT n = 0, 'worker cross-user usage read';
  -- Queue recovery remains visible by design, but only its non-content metadata.
  SELECT count(*) INTO n FROM orbit.processing_attempts;
  ASSERT n = 1, 'worker lost global task-recovery visibility';
  SELECT count(*) INTO n FROM orbit.account_deletion_jobs;
  ASSERT n = 1, 'worker cannot recover global account deletion job';
END $$;

RESET ROLE;
SET ROLE orbit_api;
SELECT set_config('orbit.user_id','00000000-0000-4000-8000-00000000000a',true);
DELETE FROM orbit.memories WHERE content = 'private preference';
DO $tombstone_assert$
DECLARE n integer;
BEGIN
  SELECT count(*) INTO n
  FROM orbit.memory_tombstones
  WHERE user_id = '00000000-0000-4000-8000-00000000000a'
    AND dedupe_key = decode('01','hex');
  ASSERT n = 1, 'ordinary memory deletion did not create a suppression tombstone';
END $tombstone_assert$;
-- Verify a normal owner-initiated memory deletion creates a tombstone
-- independently of the rejected-memory status path above.
INSERT INTO orbit.memories(user_id,content,origin,status,dedupe_key)
  VALUES (orbit.current_user_id(),'ordinary delete fixture','stated','candidate',decode('02','hex'));
DELETE FROM orbit.memories
WHERE content = 'ordinary delete fixture';
DO $ordinary_delete_tombstone_assert$
DECLARE n integer;
BEGIN
  SELECT count(*) INTO n
  FROM orbit.memory_tombstones
  WHERE user_id = orbit.current_user_id()
    AND dedupe_key = decode('02','hex');
  ASSERT n = 1, 'ordinary memory deletion did not create its own suppression tombstone';
END $ordinary_delete_tombstone_assert$;

-- The entire test runs inside ROLLBACK; do not delete the root row as orbit_api.

-- Account deletion must not recreate tombstones during the FK cascade,
-- even if the caller has not set the optional transaction-local flag.
RESET ROLE;
SET ROLE orbit_worker;
SELECT set_config('orbit.user_id','00000000-0000-4000-8000-00000000000a',true);
-- Account deletion must not recreate tombstones even if the caller's
-- transaction-local flag is absent. Exercise the FK cascade with a live memory.
INSERT INTO orbit.memories(user_id,content,origin,status,dedupe_key)
  VALUES (orbit.current_user_id(),'account cascade fixture','stated','candidate',decode('03','hex'));
SELECT set_config('orbit.account_deleting','',true);
DO $trigger_assert$
DECLARE n integer;
BEGIN
  SELECT count(*) INTO n
  FROM pg_trigger t
  JOIN pg_proc p ON p.oid = t.tgfoid
  WHERE t.tgrelid = 'orbit.memories'::regclass
    AND t.tgname = 'memories_tombstone'
    AND p.proname = 'suppress_memory_reprocessing'
    AND NOT t.tgisinternal;
  ASSERT n = 1, 'memory DELETE trigger is not bound to the context-aware function';

  SELECT count(*) INTO n
  FROM pg_trigger t
  JOIN pg_proc p ON p.oid = t.tgfoid
  WHERE t.tgrelid = 'orbit.users'::regclass
    AND t.tgname = 'users_mark_account_deletion_context'
    AND p.proname = 'mark_account_deletion_context'
    AND NOT t.tgisinternal;
  ASSERT n = 1, 'users BEFORE DELETE trigger is not bound to the account deletion context function';
END $trigger_assert$;
DELETE FROM orbit.users WHERE id = orbit.current_user_id();
DO $context_assert$
BEGIN
  ASSERT current_setting('orbit.account_deleting', true) = 'true',
    'root user deletion did not set transaction-local cascade context';
END $context_assert$;
DO $rls$
DECLARE n integer;
BEGIN
  SELECT count(*) INTO n
  FROM orbit.memory_tombstones
  WHERE user_id = '00000000-0000-4000-8000-00000000000a';
  ASSERT n = 0, 'account deletion retained orphaned memory tombstones';
END $rls$;

ROLLBACK;
\echo RLS tests passed

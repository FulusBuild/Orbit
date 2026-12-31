\set ON_ERROR_STOP on
BEGIN;

DO $restore_role_contract$
DECLARE
  role_row record;
BEGIN
  SELECT rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolbypassrls, rolinherit
  INTO role_row
  FROM pg_roles WHERE rolname = 'orbit_restore_worker';
  ASSERT FOUND, 'restore worker role was not provisioned';
  ASSERT NOT role_row.rolcanlogin AND NOT role_row.rolsuper
    AND NOT role_row.rolcreatedb AND NOT role_row.rolcreaterole
    AND NOT role_row.rolbypassrls AND role_row.rolinherit,
    'restore worker must be NOLOGIN, INHERIT, and unprivileged';

  SELECT rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolbypassrls, rolinherit
  INTO role_row
  FROM pg_roles WHERE rolname = 'orbit_restore_queue';
  ASSERT FOUND, 'restore queue role was not provisioned';
  ASSERT NOT role_row.rolcanlogin AND NOT role_row.rolsuper
    AND NOT role_row.rolcreatedb AND NOT role_row.rolcreaterole
    AND NOT role_row.rolbypassrls AND role_row.rolinherit,
    'restore queue must be NOLOGIN, INHERIT, and unprivileged';

  ASSERT pg_has_role('orbit_restore_worker', 'orbit_worker', 'USAGE'),
    'restore worker must inherit worker grants';
  ASSERT NOT pg_has_role('orbit_restore_worker', 'orbit_worker', 'SET'),
    'restore worker must not be able to SET ROLE to orbit_worker';
  ASSERT has_database_privilege('orbit_restore_worker', current_database(), 'CONNECT'),
    'restore worker must connect to the fenced restore database';
  ASSERT has_database_privilege('orbit_restore_queue', current_database(), 'CONNECT'),
    'restore queue must connect to the fenced restore database';

  ASSERT pg_has_role('orbit_restore_queue', 'orbit_queue', 'USAGE'),
    'restore queue must inherit queue grants';
  ASSERT NOT pg_has_role('orbit_restore_queue', 'orbit_queue', 'SET'),
    'restore queue must not be able to SET ROLE to orbit_queue';

  ASSERT has_table_privilege('orbit_restore_worker', 'orbit.users', 'DELETE'),
    'restore worker must delete user rows after ledger reconciliation';
  ASSERT has_table_privilege('orbit_restore_worker', 'orbit.account_deletion_jobs', 'UPDATE'),
    'restore worker must complete the deletion receipt';
  ASSERT has_function_privilege(
    'orbit_restore_worker',
    'orbit.delete_auth_user_for_ledger(uuid)',
    'EXECUTE'
  ), 'restore worker must execute the restricted auth cleanup function';
  ASSERT NOT has_table_privilege('orbit_restore_worker', 'authn."user"', 'DELETE'),
    'restore worker must not directly delete Better Auth identity rows';

  ASSERT has_schema_privilege('orbit_restore_queue', 'pgboss', 'USAGE'),
    'restore queue must access pg-boss schema';
  ASSERT has_table_privilege('orbit_restore_queue', 'pgboss.job', 'DELETE'),
    'restore queue must purge active jobs';
  IF to_regclass('pgboss.archive') IS NOT NULL THEN
    ASSERT has_table_privilege('orbit_restore_queue', 'pgboss.archive', 'DELETE'),
      'restore queue must purge archived jobs';
  END IF;
END
$restore_role_contract$;

-- Create a minimal Better Auth user using the actual generated authn.user
-- column metadata. The ID type comes from the Better Auth migration, not an
-- assumption in this test.
DO $auth_fixture$
DECLARE
  fixture_id uuid := 'f4000000-0000-4000-8000-000000000001';
  column_row record;
  column_names text[] := ARRAY[]::text[];
  value_expressions text[] := ARRAY[]::text[];
  normalized_name text;
  value_expression text;
BEGIN
  FOR column_row IN
    SELECT column_name, data_type, is_nullable, column_default
    FROM information_schema.columns
    WHERE table_schema = 'authn' AND table_name = 'user'
    ORDER BY ordinal_position
  LOOP
    normalized_name := lower(replace(column_row.column_name, '_', ''));
    value_expression := NULL;

    IF normalized_name = 'id' THEN
      ASSERT column_row.data_type = 'uuid',
        'Better Auth user IDs must remain UUID-compatible with the deletion ledger';
      value_expression := format('%L::uuid', fixture_id);
    ELSIF column_row.column_default IS NOT NULL OR column_row.is_nullable = 'YES' THEN
      CONTINUE;
    ELSIF normalized_name = 'name' THEN
      value_expression := quote_literal('ORBIT restore fixture');
    ELSIF normalized_name = 'email' THEN
      value_expression := quote_literal('orbit-restore-fixture@example.invalid');
    ELSIF normalized_name = 'emailverified' THEN
      value_expression := 'false';
    ELSIF column_row.data_type LIKE 'timestamp%' THEN
      value_expression := 'now()';
    ELSIF column_row.data_type = 'boolean' THEN
      value_expression := 'false';
    ELSIF column_row.data_type IN ('text', 'character varying', 'character') THEN
      value_expression := quote_literal('restore-fixture');
    ELSE
      RAISE EXCEPTION 'Unsupported required authn.user column: % (%)',
        column_row.column_name, column_row.data_type;
    END IF;

    column_names := array_append(column_names, quote_ident(column_row.column_name));
    value_expressions := array_append(value_expressions, value_expression);
  END LOOP;

  ASSERT array_length(column_names, 1) > 0,
    'Better Auth user schema must exist and expose required columns';
  EXECUTE format(
    'INSERT INTO authn."user" (%s) VALUES (%s)',
    array_to_string(column_names, ', '),
    array_to_string(value_expressions, ', ')
  );
  INSERT INTO orbit.users(id) VALUES (fixture_id);
END
$auth_fixture$;

-- Execute the actual restricted cleanup path under the restore identity.
SET ROLE orbit_restore_worker;
SELECT set_config('orbit.user_id', 'f4000000-0000-4000-8000-000000000001', true);
DO $auth_cleanup$
DECLARE
  deleted boolean;
BEGIN
  deleted := orbit.delete_auth_user_for_ledger(
    'f4000000-0000-4000-8000-000000000001'::uuid
  );
  ASSERT deleted IS TRUE,
    'auth cleanup must delete the Better Auth identity through the SECURITY DEFINER function';
END
$auth_cleanup$;
DELETE FROM orbit.users WHERE id = orbit.current_user_id();
RESET ROLE;

DO $verify_auth_cleanup$
BEGIN
  ASSERT NOT EXISTS (
    SELECT 1 FROM authn."user"
    WHERE id = 'f4000000-0000-4000-8000-000000000001'::uuid
  ), 'restore auth cleanup must remove the Better Auth identity';
  ASSERT NOT EXISTS (
    SELECT 1 FROM orbit.users
    WHERE id = 'f4000000-0000-4000-8000-000000000001'::uuid
  ), 'restore worker must delete the owner row under inherited RLS';
END
$verify_auth_cleanup$;

-- Execute the same active/archived queue purge SQL as the restore runner under
-- the dedicated queue identity. No fixture jobs are needed to validate the
-- column, schema and DELETE privileges for the user-data predicate.
SET ROLE orbit_restore_queue;
DELETE FROM pgboss.job
WHERE data->>'userId' = 'f4000000-0000-4000-8000-000000000001';
DO $archive_cleanup$
BEGIN
  IF to_regclass('pgboss.archive') IS NOT NULL THEN
    EXECUTE
      'DELETE FROM pgboss.archive WHERE data->>''userId'' = $1'
      USING 'f4000000-0000-4000-8000-000000000001';
  END IF;
END
$archive_cleanup$;
RESET ROLE;

-- Prove inherited RLS policy applicability, not just table-level grants.
-- The fixture is rolled back at the end of this test.
INSERT INTO orbit.users(id)
VALUES ('f3000000-0000-4000-8000-000000000001');

SET ROLE orbit_restore_worker;
SELECT set_config('orbit.user_id', 'f3000000-0000-4000-8000-000000000001', true);
DELETE FROM orbit.users WHERE id = orbit.current_user_id();
RESET ROLE;

DO $restore_rls$
BEGIN
  ASSERT NOT EXISTS (
    SELECT 1 FROM orbit.users
    WHERE id = 'f3000000-0000-4000-8000-000000000001'
  ), 'restore worker did not inherit the worker owner-scope RLS policy';
END
$restore_rls$;

ROLLBACK;
\echo Restore runtime grant tests passed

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

-- Exercise the SECURITY DEFINER cleanup using the restore identity. The
-- missing UUID is intentional: this proves the function can compare the
-- ledger UUID to Better Auth's string ID column without requiring a fixture.
SET ROLE orbit_restore_worker;
DO $auth_cleanup$
DECLARE
  deleted boolean;
BEGIN
  deleted := orbit.delete_auth_user_for_ledger(
    'f4000000-0000-4000-8000-000000000001'::uuid
  );
  ASSERT deleted IS FALSE,
    'auth cleanup should return false when the Better Auth user is already absent';
END
$auth_cleanup$;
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

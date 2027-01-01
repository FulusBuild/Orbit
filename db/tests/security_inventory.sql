\set ON_ERROR_STOP on

\echo 'ORBIT role attributes (password material is intentionally excluded)'
SELECT
  rolname,
  rolsuper,
  rolinherit,
  rolcreaterole,
  rolcreatedb,
  rolcanlogin,
  rolreplication,
  rolconnlimit,
  rolvaliduntil,
  rolbypassrls
FROM pg_roles
WHERE rolname IN (
  'orbit_owner','orbit_api','orbit_worker','orbit_auth','orbit_migrator','orbit_queue'
)
ORDER BY rolname;

\echo 'Role memberships involving ORBIT roles'
SELECT
  member.rolname AS member_role,
  granted.rolname AS granted_role,
  grantor.rolname AS grantor_role,
  membership.admin_option,
  membership.inherit_option,
  membership.set_option
FROM pg_auth_members membership
JOIN pg_roles member ON member.oid = membership.member
JOIN pg_roles granted ON granted.oid = membership.roleid
JOIN pg_roles grantor ON grantor.oid = membership.grantor
WHERE member.rolname LIKE 'orbit\_%' ESCAPE '\'
   OR granted.rolname LIKE 'orbit\_%' ESCAPE '\'
ORDER BY member.rolname, granted.rolname;

\echo 'Database privileges for the current database'
SELECT
  db_catalog.datname,
  COALESCE(grantee.rolname, 'PUBLIC') AS grantee,
  grantor.rolname AS grantor,
  privilege.privilege_type,
  privilege.is_grantable
FROM pg_database db_catalog
CROSS JOIN LATERAL aclexplode(
  COALESCE(db_catalog.datacl, acldefault('d', db_catalog.datdba))
) privilege
LEFT JOIN pg_roles grantee ON grantee.oid = privilege.grantee
LEFT JOIN pg_roles grantor ON grantor.oid = privilege.grantor
WHERE db_catalog.datname = current_database()
ORDER BY grantee, privilege.privilege_type;

\echo 'Schema privileges'
SELECT
  namespace.nspname AS schema_name,
  COALESCE(grantee.rolname, 'PUBLIC') AS grantee,
  grantor.rolname AS grantor,
  privilege.privilege_type,
  privilege.is_grantable
FROM pg_namespace namespace
CROSS JOIN LATERAL aclexplode(
  COALESCE(namespace.nspacl, acldefault('n', namespace.nspowner))
) privilege
LEFT JOIN pg_roles grantee ON grantee.oid = privilege.grantee
LEFT JOIN pg_roles grantor ON grantor.oid = privilege.grantor
WHERE namespace.nspname IN ('orbit','authn','pgboss','public')
ORDER BY schema_name, grantee, privilege.privilege_type;

\echo 'Table, view, materialized-view, foreign-table and sequence privileges'
SELECT
  namespace.nspname AS schema_name,
  relation.relname AS object_name,
  relation.relkind AS object_kind,
  COALESCE(grantee.rolname, 'PUBLIC') AS grantee,
  grantor.rolname AS grantor,
  privilege.privilege_type,
  privilege.is_grantable
FROM pg_class relation
JOIN pg_namespace namespace ON namespace.oid = relation.relnamespace
CROSS JOIN LATERAL aclexplode(
  COALESCE(
    relation.relacl,
    CASE WHEN relation.relkind = 'S' THEN acldefault('s', relation.relowner) ELSE acldefault('r', relation.relowner) END
  )
) privilege
LEFT JOIN pg_roles grantee ON grantee.oid = privilege.grantee
LEFT JOIN pg_roles grantor ON grantor.oid = privilege.grantor
WHERE namespace.nspname IN ('orbit','authn','pgboss','public')
  AND relation.relkind IN ('r','p','v','m','S','f')
ORDER BY schema_name, object_name, grantee, privilege.privilege_type;

\echo 'Explicit column-level privileges'
SELECT
  namespace.nspname AS schema_name,
  relation.relname AS table_name,
  attribute.attname AS column_name,
  COALESCE(grantee.rolname, 'PUBLIC') AS grantee,
  grantor.rolname AS grantor,
  privilege.privilege_type,
  privilege.is_grantable
FROM pg_attribute attribute
JOIN pg_class relation ON relation.oid = attribute.attrelid
JOIN pg_namespace namespace ON namespace.oid = relation.relnamespace
CROSS JOIN LATERAL aclexplode(attribute.attacl) privilege
LEFT JOIN pg_roles grantee ON grantee.oid = privilege.grantee
LEFT JOIN pg_roles grantor ON grantor.oid = privilege.grantor
WHERE namespace.nspname IN ('orbit','authn','pgboss','public')
  AND attribute.attnum > 0
  AND NOT attribute.attisdropped
  AND attribute.attacl IS NOT NULL
ORDER BY schema_name, table_name, column_name, grantee, privilege.privilege_type;

\echo 'Function and procedure privileges'
SELECT
  namespace.nspname AS schema_name,
  routine_obj.proname AS routine_name,
  pg_get_userbyid(routine_obj.proowner) AS owner,
  routine_obj.prosecdef AS security_definer,
  COALESCE(grantee.rolname, 'PUBLIC') AS grantee,
  grantor.rolname AS grantor,
  privilege.privilege_type,
  privilege.is_grantable
FROM pg_proc routine_obj
JOIN pg_namespace namespace ON namespace.oid = routine_obj.pronamespace
CROSS JOIN LATERAL aclexplode(
  COALESCE(routine_obj.proacl, acldefault('f', routine_obj.proowner))
) privilege
LEFT JOIN pg_roles grantee ON grantee.oid = privilege.grantee
LEFT JOIN pg_roles grantor ON grantor.oid = privilege.grantor
WHERE namespace.nspname IN ('orbit','authn','pgboss')
ORDER BY schema_name, routine_name, grantee, privilege.privilege_type;

\echo 'Type and domain privileges'
SELECT
  namespace.nspname AS schema_name,
  type_row.typname AS type_name,
  COALESCE(grantee.rolname, 'PUBLIC') AS grantee,
  grantor.rolname AS grantor,
  privilege.privilege_type,
  privilege.is_grantable
FROM pg_type type_row
JOIN pg_namespace namespace ON namespace.oid = type_row.typnamespace
CROSS JOIN LATERAL aclexplode(
  COALESCE(type_row.typacl, acldefault('T', type_row.typowner))
) privilege
LEFT JOIN pg_roles grantee ON grantee.oid = privilege.grantee
LEFT JOIN pg_roles grantor ON grantor.oid = privilege.grantor
WHERE namespace.nspname IN ('orbit','authn','pgboss')
  AND type_row.typtype IN ('d','e')
ORDER BY schema_name, type_name, grantee, privilege.privilege_type;

\echo 'Default privileges for future objects'
SELECT
  owner_role.rolname AS owner_role,
  COALESCE(namespace.nspname, '<all schemas>') AS schema_name,
  default_acl.defaclobjtype AS object_type,
  COALESCE(grantee.rolname, 'PUBLIC') AS grantee,
  grantor.rolname AS grantor,
  privilege.privilege_type,
  privilege.is_grantable
FROM pg_default_acl default_acl
LEFT JOIN pg_namespace namespace ON namespace.oid = default_acl.defaclnamespace
JOIN pg_roles owner_role ON owner_role.oid = default_acl.defaclrole
CROSS JOIN LATERAL aclexplode(default_acl.defaclacl) privilege
LEFT JOIN pg_roles grantee ON grantee.oid = privilege.grantee
LEFT JOIN pg_roles grantor ON grantor.oid = privilege.grantor
WHERE owner_role.rolname LIKE 'orbit\_%' ESCAPE '\'
ORDER BY owner_role, schema_name, object_type, grantee, privilege.privilege_type;

\echo 'ORBIT application tables: ownership and RLS state'
SELECT
  relation.relname AS table_name,
  pg_get_userbyid(relation.relowner) AS owner,
  relation.relrowsecurity AS rls_enabled,
  relation.relforcerowsecurity AS rls_forced,
  EXISTS (
    SELECT 1 FROM pg_attribute a
    WHERE a.attrelid = relation.oid AND a.attname = 'user_id'
      AND a.attnum > 0 AND NOT a.attisdropped
  ) AS has_user_id,
  EXISTS (
    SELECT 1 FROM pg_attribute a
    WHERE a.attrelid = relation.oid AND a.attname = 'id'
      AND a.attnum > 0 AND NOT a.attisdropped
  ) AS has_id
FROM pg_class relation
JOIN pg_namespace namespace ON namespace.oid = relation.relnamespace
WHERE namespace.nspname = 'orbit'
  AND relation.relkind IN ('r','p')
ORDER BY relation.relname;

\echo 'ORBIT RLS policies (including explicit worker recovery exceptions)'
SELECT
  schemaname,
  tablename,
  policyname,
  permissive,
  roles,
  cmd,
  qual,
  with_check
FROM pg_policies
WHERE schemaname = 'orbit'
ORDER BY tablename, policyname;

\echo 'Security inventory assertions'
DO $$
DECLARE
  v_count integer;
BEGIN
  SELECT count(*) INTO v_count
  FROM pg_roles
  WHERE rolname IN (
    'orbit_owner','orbit_api','orbit_worker','orbit_auth','orbit_migrator','orbit_queue'
  );
  ASSERT v_count = 6, 'Expected exactly six named ORBIT database roles';

  SELECT count(*) INTO v_count
  FROM pg_roles
  WHERE rolname IN (
    'orbit_owner','orbit_api','orbit_worker','orbit_auth','orbit_migrator','orbit_queue'
  )
    AND (
      rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls
    );
  ASSERT v_count = 0, 'No ORBIT role may be superuser, create roles/databases, replicate, or bypass RLS';

  ASSERT NOT (SELECT rolcanlogin FROM pg_roles WHERE rolname = 'orbit_owner'),
    'orbit_owner must remain NOLOGIN';

  -- The only reviewed ORBIT role memberships are the isolated restore
  -- identities inheriting their corresponding runtime grants. The restore
  -- group roles cannot assume the worker/queue roles with SET ROLE.
  SELECT count(*) INTO v_count
  FROM pg_auth_members membership
  JOIN pg_roles member ON member.oid = membership.member
  JOIN pg_roles granted ON granted.oid = membership.roleid
  WHERE member.rolname LIKE 'orbit\_%' ESCAPE '\'
     OR granted.rolname LIKE 'orbit\_%' ESCAPE '\';
  ASSERT v_count = 2, 'Only the two explicit restore-to-runtime privilege memberships may exist';

  SELECT count(*) INTO v_count
  FROM pg_auth_members membership
  JOIN pg_roles member ON member.oid = membership.member
  JOIN pg_roles granted ON granted.oid = membership.roleid
  WHERE (
      (member.rolname = 'orbit_restore_worker' AND granted.rolname = 'orbit_worker')
      OR
      (member.rolname = 'orbit_restore_queue' AND granted.rolname = 'orbit_queue')
    )
    AND NOT membership.admin_option
    AND membership.inherit_option
    AND NOT membership.set_option;
  ASSERT v_count = 2, 'Restore privilege memberships must be inherit-only, non-admin and non-settable';

  SELECT count(*) INTO v_count
  FROM pg_class relation
  JOIN pg_namespace namespace ON namespace.oid = relation.relnamespace
  WHERE namespace.nspname = 'orbit'
    AND relation.relkind IN ('r','p')
    AND relation.relname NOT IN ('ai_global_usage','deletion_ledger_checkpoint');
  ASSERT v_count = 15, 'The user-owned table inventory changed; classify every added or removed table';

  SELECT count(*) INTO v_count
  FROM pg_class relation
  JOIN pg_namespace namespace ON namespace.oid = relation.relnamespace
  WHERE namespace.nspname = 'orbit'
    AND relation.relkind IN ('r','p')
    AND relation.relname NOT IN ('ai_global_usage','deletion_ledger_checkpoint')
    AND (NOT relation.relrowsecurity OR NOT relation.relforcerowsecurity);
  ASSERT v_count = 0, 'Every user-owned ORBIT table must ENABLE and FORCE ROW LEVEL SECURITY';

  SELECT count(*) INTO v_count
  FROM pg_class relation
  JOIN pg_namespace namespace ON namespace.oid = relation.relnamespace
  WHERE namespace.nspname = 'orbit'
    AND relation.relkind IN ('r','p')
    AND relation.relname NOT IN ('ai_global_usage','deletion_ledger_checkpoint')
    AND relation.relowner <> 'orbit_owner'::regrole;
  ASSERT v_count = 0, 'Every user-owned ORBIT table must be owned by orbit_owner, not a runtime role';

  SELECT count(*) INTO v_count
  FROM pg_class relation
  JOIN pg_namespace namespace ON namespace.oid = relation.relnamespace
  WHERE namespace.nspname = 'orbit'
    AND relation.relkind IN ('r','p')
    AND relation.relname NOT IN ('ai_global_usage','deletion_ledger_checkpoint')
    AND NOT EXISTS (
      SELECT 1 FROM pg_attribute attribute
      WHERE attribute.attrelid = relation.oid
        AND attribute.attnum > 0
        AND NOT attribute.attisdropped
        AND attribute.attname = 'user_id'
    )
    AND NOT (
      relation.relname = 'users'
      AND EXISTS (
        SELECT 1 FROM pg_attribute attribute
        WHERE attribute.attrelid = relation.oid
          AND attribute.attnum > 0
          AND NOT attribute.attisdropped
          AND attribute.attname = 'id'
      )
    );
  ASSERT v_count = 0, 'Every user-owned table must expose user_id, except users which is keyed by id';

  SELECT count(*) INTO v_count
  FROM pg_class relation
  JOIN pg_namespace namespace ON namespace.oid = relation.relnamespace
  WHERE namespace.nspname = 'orbit'
    AND relation.relkind IN ('r','p')
    AND relation.relname NOT IN ('ai_global_usage','deletion_ledger_checkpoint')
    AND (
      NOT EXISTS (
        SELECT 1 FROM pg_policies policy
        WHERE policy.schemaname = 'orbit'
          AND policy.tablename = relation.relname
          AND 'orbit_api' = ANY(policy.roles)
      )
      OR NOT EXISTS (
        SELECT 1 FROM pg_policies policy
        WHERE policy.schemaname = 'orbit'
          AND policy.tablename = relation.relname
          AND 'orbit_worker' = ANY(policy.roles)
      )
    );
  ASSERT v_count = 0, 'Every user-owned table needs an explicit API and worker RLS policy';

  ASSERT NOT (
    SELECT relrowsecurity OR relforcerowsecurity
    FROM pg_class
    WHERE oid = 'orbit.ai_global_usage'::regclass
  ), 'ai_global_usage is global service-control state, not tenant data';


  SELECT count(*) INTO v_count
  FROM pg_class relation
  JOIN pg_namespace namespace ON namespace.oid = relation.relnamespace
  WHERE namespace.nspname = 'orbit'
    AND relation.relname = 'deletion_ledger_checkpoint'
    AND relation.relkind IN ('r','p');
  ASSERT v_count = 1, 'The worker online deletion-ledger checkpoint table must exist exactly once';

  ASSERT (
    SELECT relation.relowner = 'orbit_owner'::regrole
       AND NOT relation.relrowsecurity
       AND NOT relation.relforcerowsecurity
    FROM pg_class relation
    WHERE relation.oid = 'orbit.deletion_ledger_checkpoint'::regclass
  ), 'The global worker checkpoint must remain owner-controlled system state, not tenant data';
  ASSERT has_table_privilege('orbit_worker','orbit.deletion_ledger_checkpoint','SELECT')
     AND has_column_privilege('orbit_worker','orbit.deletion_ledger_checkpoint','committed_sequence','UPDATE')
     AND has_column_privilege('orbit_worker','orbit.deletion_ledger_checkpoint','last_digest','UPDATE'),
    'Only the worker requires read/update access to the online checkpoint';
  ASSERT NOT has_table_privilege('orbit_api','orbit.deletion_ledger_checkpoint','SELECT')
     AND NOT has_table_privilege('orbit_api','orbit.deletion_ledger_checkpoint','UPDATE'),
    'API must not read or modify the worker checkpoint';
  ASSERT NOT has_table_privilege('orbit_auth','orbit.deletion_ledger_checkpoint','SELECT')
     AND NOT has_table_privilege('orbit_queue','orbit.deletion_ledger_checkpoint','SELECT'),
    'Auth and queue runtimes must not read worker checkpoint state';

  ASSERT has_column_privilege('orbit_worker','orbit.account_deletion_jobs','storage_fence_verified_at','UPDATE')
     AND NOT has_column_privilege('orbit_api','orbit.account_deletion_jobs','storage_fence_verified_at','UPDATE'),
    'Only the worker may mark the delayed final deletion-fence purge as verified';
  ASSERT has_column_privilege('orbit_worker','orbit.account_deletion_jobs','storage_fence_last_attempt_at','UPDATE')
     AND NOT has_column_privilege('orbit_api','orbit.account_deletion_jobs','storage_fence_last_attempt_at','UPDATE'),
    'Only the worker may schedule retries for failed final deletion-fence purges';
  ASSERT EXISTS (
    SELECT 1 FROM pg_index idx
    JOIN pg_class index_relation ON index_relation.oid = idx.indexrelid
    WHERE idx.indrelid = 'orbit.account_deletion_jobs'::regclass
      AND index_relation.relname = 'account_deletion_jobs_fence_recheck_idx'
      AND idx.indisvalid
      AND pg_get_expr(idx.indpred, idx.indrelid) LIKE '%storage_fence_verified_at IS NULL%'
      AND pg_get_expr(idx.indexprs, idx.indrelid) LIKE '%storage_fence_last_attempt_at%'
  ), 'Unverified final deletion-fence purges must have a valid partial work index';

  ASSERT has_schema_privilege('orbit_api', 'orbit', 'USAGE'),
    'API runtime must use the application schema';
  ASSERT has_schema_privilege('orbit_worker', 'orbit', 'USAGE'),
    'Worker runtime must use the application schema';
  ASSERT NOT has_schema_privilege('orbit_api', 'authn', 'USAGE'),
    'API role must not access the Better Auth schema';
  ASSERT NOT has_schema_privilege('orbit_worker', 'authn', 'USAGE'),
    'Worker role must not access the Better Auth schema';
  ASSERT has_schema_privilege('orbit_auth', 'authn', 'USAGE'),
    'Better Auth runtime must use the auth schema';
  ASSERT NOT has_schema_privilege('orbit_auth', 'orbit', 'USAGE'),
    'Better Auth runtime must not access the application schema';
  ASSERT has_schema_privilege('orbit_queue', 'pgboss', 'USAGE'),
    'Queue runtime must use the pg-boss schema';
  ASSERT NOT has_schema_privilege('orbit_queue', 'orbit', 'USAGE'),
    'Queue runtime must not access the application data schema';
  ASSERT NOT has_schema_privilege('orbit_api', 'pgboss', 'USAGE'),
    'API application-data role must not access the pg-boss schema';
  ASSERT NOT has_schema_privilege('orbit_worker', 'pgboss', 'USAGE'),
    'Worker application-data role must use separate queue credentials';

  ASSERT NOT has_table_privilege('orbit_api', 'orbit.users', 'DELETE'),
    'API must not delete the root user row and bypass durable account/file deletion';
END $$;

\echo 'ORBIT database security inventory passed'

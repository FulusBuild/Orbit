-- Apply only after pg-boss schema migration. The schema is owned by orbit_migrator.
BEGIN;
GRANT USAGE ON SCHEMA pgboss TO orbit_queue;

DO $$
DECLARE item record;
BEGIN
  FOR item IN
    SELECT tablename
    FROM pg_tables
    WHERE schemaname = 'pgboss'
      AND tablename NOT IN ('bam', 'version')
  LOOP
    EXECUTE format(
      'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE pgboss.%I TO orbit_queue',
      item.tablename
    );
  END LOOP;
END $$;

-- Runtime roles read BAM records but cannot write schema-migration commands.
GRANT SELECT ON pgboss.bam TO orbit_queue;
REVOKE INSERT, UPDATE, DELETE ON pgboss.bam FROM orbit_queue;

-- pg-boss runtime instances update only these four heartbeat timestamps.
GRANT SELECT ON pgboss.version TO orbit_queue;
GRANT UPDATE (cron_on, flow_on, reindex_on, monitor_backoff_on)
  ON pgboss.version TO orbit_queue;

GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA pgboss TO orbit_queue;

-- Grant enum/domain usage individually; PostgreSQL has no ALL TYPES grant form.
DO $$
DECLARE item record;
BEGIN
  FOR item IN
    SELECT typname
    FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'pgboss'
      AND t.typtype IN ('d','e')
  LOOP
    EXECUTE format('GRANT USAGE ON TYPE pgboss.%I TO orbit_queue', item.typname);
  END LOOP;
END $$;

GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA pgboss TO orbit_queue;
COMMIT;

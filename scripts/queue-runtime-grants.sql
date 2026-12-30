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
      AND tablename <> 'bam'
  LOOP
    EXECUTE format(
      'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE pgboss.%I TO orbit_queue',
      item.tablename
    );
  END LOOP;
END $$;

-- The pg-boss runtime may read BAM records but must never execute migration SQL.
GRANT SELECT ON pgboss.bam TO orbit_queue;
REVOKE INSERT, UPDATE, DELETE ON pgboss.bam FROM orbit_queue;

-- pg-boss runtime instances update only their heartbeat timestamps.
GRANT SELECT ON pgboss.version TO orbit_queue;
GRANT UPDATE (cron_on, flow_on, reindex_on, monitor_backoff_on)
  ON pgboss.version TO orbit_queue;

DO $$
DECLARE item record;
BEGIN
  FOR item IN
    SELECT routine_schema, routine_name, specific_name
    FROM information_schema.routines
    WHERE routine_schema = 'pgboss'
  LOOP
    EXECUTE format(
      'GRANT EXECUTE ON ROUTINE pgboss.%I TO orbit_queue',
      item.routine_name
    );
  END LOOP;
END $$;

COMMIT;

\set ON_ERROR_STOP on
DO $$
BEGIN
  ASSERT has_schema_privilege('orbit_auth','authn','USAGE'),
    'auth runtime role must be able to use authn schema';
  ASSERT NOT has_schema_privilege('orbit_auth','authn','CREATE'),
    'auth runtime role must not create auth tables';
  ASSERT has_schema_privilege('orbit_migrator','authn','CREATE'),
    'auth migrator must be able to create auth tables';

  ASSERT NOT has_database_privilege('orbit_api',current_database(),'CREATE'),
    'API role must not create schemas';
  ASSERT NOT has_database_privilege('orbit_worker',current_database(),'CREATE'),
    'worker role must not create schemas';
  ASSERT NOT has_database_privilege('orbit_queue',current_database(),'CREATE'),
    'queue runtime role must not create schemas';
  ASSERT NOT has_database_privilege('orbit_auth',current_database(),'CREATE'),
    'auth runtime role must not create schemas';
  ASSERT NOT has_database_privilege('orbit_owner',current_database(),'CREATE'),
    'application object owner must not create databases or schemas at database scope';
  ASSERT NOT has_database_privilege('orbit_migrator',current_database(),'CREATE'),
    'migration role must relinquish database CREATE after provisioning queues';

  ASSERT has_schema_privilege('orbit_queue','pgboss','USAGE'),
    'queue role must use its dedicated schema';
  ASSERT NOT has_schema_privilege('orbit_queue','pgboss','CREATE'),
    'queue role must not create or migrate queue objects';

  ASSERT has_table_privilege('orbit_queue','pgboss.bam','SELECT'),
    'queue role must read pg-boss migration version information';
  ASSERT NOT has_table_privilege('orbit_queue','pgboss.bam','INSERT'),
    'queue role must not write migration records';
  ASSERT NOT has_table_privilege('orbit_queue','pgboss.bam','UPDATE'),
    'queue role must not alter migration records';
  ASSERT NOT has_table_privilege('orbit_queue','pgboss.bam','DELETE'),
    'queue role must not delete migration records';

  ASSERT has_column_privilege('orbit_queue','pgboss.version','cron_on','UPDATE'),
    'queue role must update pg-boss cron heartbeat';
  ASSERT NOT has_table_privilege('orbit_queue','pgboss.version','UPDATE'),
    'queue role must not update every pg-boss version column';

  ASSERT has_column_privilege('orbit_api','orbit.processing_attempts','status','UPDATE'),
    'API must be able to cancel queued work after source deletion or consent revocation';
  ASSERT NOT has_column_privilege('orbit_api','orbit.processing_attempts','claim_token','UPDATE'),
    'API must not be able to replace or clear worker execution claims';
  ASSERT has_column_privilege('orbit_worker','orbit.processing_attempts','claim_token','UPDATE'),
    'worker must be able to claim and fence its own processing attempt executions';
  ASSERT NOT has_table_privilege('orbit_worker','orbit.processing_attempts','INSERT'),
    'worker must not create or forge processing attempts';
  ASSERT has_table_privilege('orbit_worker','orbit.processing_attempts','UPDATE'),
    'worker must update its owner-scoped processing attempts';
  ASSERT NOT has_table_privilege('orbit_api','orbit.ai_usage','INSERT'),
    'API must not write provider usage accounting directly';
  ASSERT has_table_privilege('orbit_worker','orbit.ai_usage','INSERT'),
    'worker must write provider usage accounting';
  ASSERT has_column_privilege('orbit_worker','orbit.ai_usage','outcome','UPDATE'),
    'worker must finalise AI usage reservations';
  ASSERT has_column_privilege('orbit_worker','orbit.ai_usage','estimated_cost_microusd','UPDATE'),
    'worker must reconcile actual AI cost';
  ASSERT NOT has_column_privilege('orbit_api','orbit.ai_usage','outcome','UPDATE'),
    'API must not alter AI usage accounting';
  ASSERT has_table_privilege('orbit_api','orbit.ai_global_usage','SELECT'),
    'API must read service-wide AI availability';
  ASSERT NOT has_table_privilege('orbit_api','orbit.ai_global_usage','UPDATE'),
    'API must not alter global AI limits';
  ASSERT has_table_privilege('orbit_worker','orbit.ai_global_usage','UPDATE'),
    'worker must reserve global AI usage';
  ASSERT has_table_privilege('orbit_api','orbit.file_purges','INSERT'),
    'API must record durable source file purge jobs';
  ASSERT has_table_privilege('orbit_worker','orbit.file_purges','UPDATE'),
    'worker must complete or retry source file purge jobs';
  ASSERT has_table_privilege('orbit_worker','orbit.file_purges','SELECT'),
    'worker must recover source file purge jobs';
  ASSERT NOT has_table_privilege('orbit_api','orbit.file_purges','UPDATE'),
    'API must not alter purge execution status';
  ASSERT NOT has_table_privilege('orbit_worker','orbit.file_purges','INSERT'),
    'worker must not forge file purge jobs';
  ASSERT has_column_privilege('orbit_api','orbit.account_deletion_jobs','user_id','INSERT'),
    'API must insert the owner ID when creating its durable account deletion job';
  ASSERT has_column_privilege('orbit_api','orbit.account_deletion_jobs','status','INSERT'),
    'API must insert the initial account deletion state';
  ASSERT has_column_privilege('orbit_api','orbit.account_deletion_jobs','id','INSERT'),
    'API must use the deterministic external ledger event UUID as the new job ID';
  ASSERT has_column_privilege('orbit_api','orbit.account_deletion_jobs','id','UPDATE'),
    'API must be able to rebind a non-completed job to its durable ledger event ID';
  ASSERT has_column_privilege('orbit_api','orbit.account_deletion_jobs','ledger_sequence','INSERT'),
    'API must attach the committed external ledger sequence to its deletion job';
  ASSERT has_column_privilege('orbit_api','orbit.account_deletion_jobs','ledger_digest','INSERT'),
    'API must attach the verified ledger event digest to its deletion job';
  ASSERT has_column_privilege('orbit_api','orbit.account_deletion_jobs','ledger_sequence','UPDATE'),
    'API must attach the committed ledger sequence on idempotent deletion retries';
  ASSERT has_column_privilege('orbit_api','orbit.account_deletion_jobs','ledger_digest','UPDATE'),
    'API must attach the committed ledger digest on idempotent deletion retries';
  ASSERT has_column_privilege('orbit_api','orbit.account_deletion_jobs','id','SELECT'),
    'API must read only the deletion job ID returned by its own lifecycle operation';
  ASSERT has_column_privilege('orbit_api','orbit.account_deletion_jobs','user_id','SELECT'),
    'API must match the current user''s durable deletion job';
  ASSERT has_column_privilege('orbit_api','orbit.account_deletion_jobs','status','SELECT'),
    'API must match the pending auth-deletion status';
  ASSERT NOT has_column_privilege('orbit_api','orbit.account_deletion_jobs','error_code','SELECT'),
    'API must not read global account deletion error metadata';
  ASSERT NOT has_table_privilege('orbit_api','orbit.account_deletion_jobs','SELECT'),
    'API must not inspect global account deletion queue metadata';
  ASSERT has_table_privilege('orbit_worker','orbit.account_deletion_jobs','SELECT'),
    'worker must recover account deletion jobs';
  ASSERT has_column_privilege('orbit_worker','orbit.account_deletion_jobs','id','INSERT'),
    'worker must materialize an account deletion job from an external ledger event';
  ASSERT has_column_privilege('orbit_worker','orbit.account_deletion_jobs','ledger_sequence','INSERT'),
    'worker must store the reconciled ledger sequence';
  ASSERT has_column_privilege('orbit_worker','orbit.account_deletion_jobs','ledger_digest','INSERT'),
    'worker must store the verified ledger digest';
  ASSERT has_column_privilege('orbit_worker','orbit.account_deletion_jobs','ledger_sequence','UPDATE'),
    'worker must monotonically reconcile the ledger sequence for an existing job';
  ASSERT has_column_privilege('orbit_worker','orbit.account_deletion_jobs','ledger_digest','UPDATE'),
    'worker must attach the verified event digest to an existing job';
  ASSERT has_table_privilege('orbit_worker','orbit.account_deletion_jobs','UPDATE'),
    'worker must complete or retry account deletion jobs';
  ASSERT has_column_privilege('orbit_worker','orbit.account_deletion_jobs','claim_token','UPDATE'),
    'worker must claim and fence account deletion executions';
  ASSERT has_column_privilege('orbit_worker','orbit.account_deletion_jobs','storage_fence_verified_at','UPDATE'),
    'worker must persist the bounded final storage-fence purge receipt';
  ASSERT NOT has_column_privilege('orbit_api','orbit.account_deletion_jobs','storage_fence_verified_at','UPDATE'),
    'API must not acknowledge completion of the final storage-fence purge';
  ASSERT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'orbit.account_deletion_jobs'::regclass
      AND conname = 'account_deletion_jobs_ledger_pair_ck'
      AND contype = 'c'
      AND convalidated
  ), 'account deletion ledger sequence and digest must be stored together';
  ASSERT has_function_privilege('orbit_worker','orbit.delete_auth_user_for_ledger(uuid)','EXECUTE'),
    'worker must execute the ledger-authorized auth identity cleanup function';
  ASSERT NOT has_function_privilege('orbit_api','orbit.delete_auth_user_for_ledger(uuid)','EXECUTE'),
    'API must not execute the worker-only auth identity cleanup function';
  ASSERT NOT has_table_privilege('orbit_worker','authn."user"','DELETE'),
    'worker must not directly delete auth identity rows';
  ASSERT NOT has_table_privilege('orbit_api','orbit.account_deletion_jobs','INSERT'),
    'API must not insert worker-only account deletion metadata columns';
  ASSERT has_column_privilege('orbit_api','orbit.account_deletion_jobs','user_id','INSERT'),
    'API must record the owner ID when creating an account deletion job';
  ASSERT has_column_privilege('orbit_api','orbit.account_deletion_jobs','status','INSERT'),
    'API must set the initial account deletion lifecycle state';
  ASSERT NOT has_column_privilege('orbit_api','orbit.account_deletion_jobs','claim_token','INSERT'),
    'API must not forge an account deletion worker claim';
  ASSERT NOT has_table_privilege('orbit_api','orbit.account_deletion_jobs','UPDATE'),
    'API must not update worker-only account deletion metadata';
  ASSERT has_column_privilege('orbit_api','orbit.account_deletion_jobs','status','UPDATE'),
    'API must advance its own account deletion lifecycle state';
  ASSERT has_column_privilege('orbit_api','orbit.account_deletion_jobs','error_code','UPDATE'),
    'API must clear only its own pending account deletion error state';
  ASSERT has_column_privilege('orbit_api','orbit.account_deletion_jobs','updated_at','UPDATE'),
    'API must refresh its own pending account deletion timestamp';
  ASSERT NOT has_column_privilege('orbit_api','orbit.account_deletion_jobs','claim_token','UPDATE'),
    'API must not replace or clear an account deletion worker claim';
  ASSERT has_table_privilege('orbit_worker','orbit.users','DELETE'),
    'worker must cascade-delete the user''s application data after file purge';
  ASSERT NOT has_table_privilege('orbit_api','orbit.users','DELETE'),
    'API must not bypass the durable account and private-file deletion lifecycle';
  ASSERT NOT has_table_privilege('orbit_api','orbit.memory_tombstones','DELETE'),
    'API must not delete suppression tombstones';

  ASSERT (
    SELECT count(*) = 1
    FROM orbit.deletion_ledger_checkpoint
    WHERE singleton = true
      AND committed_sequence = 0
      AND last_digest = repeat('0', 64)
  ), 'online deletion-ledger checkpoint must start at the genesis sequence and digest';
  ASSERT has_table_privilege('orbit_worker','orbit.deletion_ledger_checkpoint','SELECT'),
    'worker must read the global online deletion-ledger checkpoint';
  ASSERT has_column_privilege('orbit_worker','orbit.deletion_ledger_checkpoint','committed_sequence','UPDATE'),
    'worker must advance the online deletion-ledger checkpoint';
  ASSERT has_column_privilege('orbit_worker','orbit.deletion_ledger_checkpoint','last_digest','UPDATE'),
    'worker must update the checkpoint digest atomically with its sequence';
  ASSERT NOT has_table_privilege('orbit_api','orbit.deletion_ledger_checkpoint','SELECT'),
    'API must not inspect or alter the worker online checkpoint';
  ASSERT NOT has_table_privilege('orbit_api','orbit.deletion_ledger_checkpoint','UPDATE'),
    'API must not advance the worker online checkpoint';
  ASSERT NOT has_table_privilege('orbit_auth','orbit.deletion_ledger_checkpoint','SELECT'),
    'auth runtime must not access worker ledger checkpoint state';
  ASSERT NOT has_table_privilege('orbit_queue','orbit.deletion_ledger_checkpoint','SELECT'),
    'queue runtime must not access worker ledger checkpoint state';
  ASSERT has_column_privilege('orbit_worker','orbit.account_deletion_jobs','storage_fence_verified_at','UPDATE'),
    'worker must record completion of the delayed final object-prefix purge';
  ASSERT NOT has_column_privilege('orbit_api','orbit.account_deletion_jobs','storage_fence_verified_at','UPDATE'),
    'API must not forge the delayed final object-prefix purge receipt';
  ASSERT has_column_privilege('orbit_worker','orbit.account_deletion_jobs','storage_fence_last_attempt_at','UPDATE'),
    'worker must schedule a bounded retry after a failed final object-prefix purge';
  ASSERT NOT has_column_privilege('orbit_api','orbit.account_deletion_jobs','storage_fence_last_attempt_at','UPDATE'),
    'API must not control final object-prefix purge retry scheduling';
END $$;
\echo Database privilege tests passed

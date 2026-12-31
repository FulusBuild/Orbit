BEGIN;

-- The independent ledger event is the durable deletion-intent record. Keep
-- its sequence and digest beside the online retry job so the worker can
-- reconcile events idempotently without replaying the entire log every tick.
ALTER TABLE orbit.account_deletion_jobs
  ADD COLUMN ledger_sequence bigint CHECK (ledger_sequence IS NULL OR ledger_sequence > 0),
  ADD COLUMN ledger_digest text CHECK (ledger_digest IS NULL OR ledger_digest ~ '^[a-f0-9]{64}$');

CREATE UNIQUE INDEX account_deletion_jobs_ledger_sequence_uq
  ON orbit.account_deletion_jobs (ledger_sequence)
  WHERE ledger_sequence IS NOT NULL;

COMMENT ON COLUMN orbit.account_deletion_jobs.ledger_sequence IS
  'Committed sequence in the independent append-only account deletion ledger.';
COMMENT ON COLUMN orbit.account_deletion_jobs.ledger_digest IS
  'SHA-256 digest of the verified independent ledger event envelope.';

-- The worker reconciles a ledger event into a durable retry job when the API
-- crashes after the external append but before the application DB transaction.
CREATE POLICY worker_queue_insert ON orbit.account_deletion_jobs
  FOR INSERT TO orbit_worker
  WITH CHECK (true);

GRANT INSERT (id, user_id, status, ledger_sequence, ledger_digest)
  ON orbit.account_deletion_jobs TO orbit_worker;
GRANT UPDATE (ledger_sequence, ledger_digest)
  ON orbit.account_deletion_jobs TO orbit_worker;

-- API creates the initial job using the deterministic ledger event UUID and
-- the verified event sequence/digest. It still cannot set worker claim state.
REVOKE INSERT ON orbit.account_deletion_jobs FROM orbit_api;
GRANT INSERT (id, user_id, status, ledger_sequence, ledger_digest)
  ON orbit.account_deletion_jobs TO orbit_api;
GRANT UPDATE (id, ledger_sequence, ledger_digest)
  ON orbit.account_deletion_jobs TO orbit_api;

-- The worker can finish an irrevocable ledger deletion even when Better Auth
-- failed between writing the external intent and deleting authn.user. Expose
-- one narrowly-scoped SECURITY DEFINER operation; do not grant authn schema
-- access or direct auth table privileges to the worker.
GRANT CREATE ON SCHEMA orbit TO orbit_auth;
SET ROLE orbit_auth;
CREATE OR REPLACE FUNCTION orbit.delete_auth_user_for_ledger(p_user_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, authn
AS $function$
DECLARE
  deleted_count integer;
BEGIN
  -- Better Auth stores generated UUID identifiers in its text ID column.
  DELETE FROM authn."user" WHERE id = p_user_id::text;
  GET DIAGNOSTICS deleted_count = ROW_COUNT;
  RETURN deleted_count > 0;
END
$function$;
RESET ROLE;
REVOKE CREATE ON SCHEMA orbit FROM orbit_auth;
REVOKE ALL ON FUNCTION orbit.delete_auth_user_for_ledger(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION orbit.delete_auth_user_for_ledger(uuid) TO orbit_worker;

COMMIT;

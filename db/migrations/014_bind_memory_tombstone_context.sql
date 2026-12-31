-- Account deletion cascades must not recreate per-memory suppression tombstones.
-- The transaction-local flag is set only by the account deletion worker.
-- Normal memory deletes and rejection/status changes still create tombstones.
BEGIN;

CREATE OR REPLACE FUNCTION orbit.suppress_memory_reprocessing() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('orbit.account_deleting', true) = 'true' THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    -- Avoid even issuing the INSERT if the parent is no longer visible.
    -- A SELECT ... WHERE EXISTS still requires INSERT privilege before filtering.
    IF EXISTS (SELECT 1 FROM orbit.users WHERE id = OLD.user_id) THEN
      INSERT INTO orbit.memory_tombstones (user_id, dedupe_key)
      VALUES (OLD.user_id, OLD.dedupe_key)
      ON CONFLICT DO NOTHING;
    END IF;
    RETURN OLD;
  END IF;

  IF OLD.dedupe_key IS DISTINCT FROM NEW.dedupe_key
     AND EXISTS (SELECT 1 FROM orbit.users WHERE id = OLD.user_id) THEN
    INSERT INTO orbit.memory_tombstones (user_id, dedupe_key)
    VALUES (OLD.user_id, OLD.dedupe_key)
    ON CONFLICT DO NOTHING;
  END IF;

  IF NEW.status IN ('rejected','deleted')
     AND OLD.status IS DISTINCT FROM NEW.status
     AND EXISTS (SELECT 1 FROM orbit.users WHERE id = NEW.user_id) THEN
    INSERT INTO orbit.memory_tombstones (user_id, dedupe_key)
    VALUES (NEW.user_id, NEW.dedupe_key)
    ON CONFLICT DO NOTHING;
  END IF;
  RETURN NEW;
END $$;

-- The preceding migrations created this function under the privileged migration
-- connection. Restore ownership to the application schema owner before rebinding.
ALTER FUNCTION orbit.suppress_memory_reprocessing() OWNER TO orbit_owner;

-- Mark all root account deletions before PostgreSQL starts cascading to memories.
-- This protects every caller, not only the worker implementation.
CREATE OR REPLACE FUNCTION orbit.mark_account_deletion_context() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('orbit.account_deleting', 'true', true);
  RETURN OLD;
END $$;
ALTER FUNCTION orbit.mark_account_deletion_context() OWNER TO orbit_owner;

SET ROLE orbit_owner;

DROP TRIGGER IF EXISTS users_mark_account_deletion_context ON orbit.users;
CREATE TRIGGER users_mark_account_deletion_context
  BEFORE DELETE ON orbit.users
  FOR EACH ROW EXECUTE FUNCTION orbit.mark_account_deletion_context();

-- The original trigger from 001_init.sql still called orbit.tombstone().
-- Rebind both lifecycle events to the context-aware function.
DROP TRIGGER IF EXISTS memories_tombstone ON orbit.memories;
CREATE TRIGGER memories_tombstone
  AFTER DELETE ON orbit.memories
  FOR EACH ROW EXECUTE FUNCTION orbit.suppress_memory_reprocessing();

DROP TRIGGER IF EXISTS memories_suppress_reprocessing ON orbit.memories;
CREATE TRIGGER memories_suppress_reprocessing
  AFTER UPDATE OF status, dedupe_key ON orbit.memories
  FOR EACH ROW EXECUTE FUNCTION orbit.suppress_memory_reprocessing();

-- Remove the unused legacy trigger function after its trigger is replaced.
DROP FUNCTION IF EXISTS orbit.tombstone();

RESET ROLE;

COMMIT;

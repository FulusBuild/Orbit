-- Do not recreate memory tombstones while deleting the owning account.
-- Tombstones are suppression state for an existing account; they must cascade
-- away with that account. A memory deleted while its account remains active
-- still receives the exact-content suppression tombstone.
CREATE OR REPLACE FUNCTION orbit.suppress_memory_reprocessing() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF EXISTS (SELECT 1 FROM orbit.users WHERE id = OLD.user_id) THEN
      INSERT INTO orbit.memory_tombstones (user_id, dedupe_key)
      VALUES (OLD.user_id, OLD.dedupe_key)
      ON CONFLICT DO NOTHING;
    END IF;
    RETURN OLD;
  END IF;

  IF EXISTS (SELECT 1 FROM orbit.users WHERE id = OLD.user_id) THEN
    IF OLD.dedupe_key IS DISTINCT FROM NEW.dedupe_key THEN
      INSERT INTO orbit.memory_tombstones (user_id, dedupe_key)
      VALUES (OLD.user_id, OLD.dedupe_key)
      ON CONFLICT DO NOTHING;
    END IF;

    IF NEW.status IN ('rejected','deleted') AND OLD.status IS DISTINCT FROM NEW.status THEN
      INSERT INTO orbit.memory_tombstones (user_id, dedupe_key)
      VALUES (NEW.user_id, NEW.dedupe_key)
      ON CONFLICT DO NOTHING;
    END IF;
  END IF;
  RETURN NEW;
END $$;

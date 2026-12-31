-- Account deletion cascades must not recreate per-memory suppression tombstones.
-- The worker sets this flag only inside the transaction that deletes orbit.users.
-- Ordinary memory deletion and rejection continue to create tombstones.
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
    INSERT INTO orbit.memory_tombstones (user_id, dedupe_key)
    VALUES (OLD.user_id, OLD.dedupe_key)
    ON CONFLICT DO NOTHING;
    RETURN OLD;
  END IF;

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
  RETURN NEW;
END $$;

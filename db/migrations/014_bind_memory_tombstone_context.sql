-- Bind the context-aware suppression function to the memory lifecycle.
-- The original trigger from 001_init.sql still called orbit.tombstone(), so
-- replacing orbit.suppress_memory_reprocessing() alone did not affect deletes.
BEGIN;

SET ROLE orbit_owner;

DROP TRIGGER IF EXISTS memories_tombstone ON orbit.memories;
CREATE TRIGGER memories_tombstone
  AFTER DELETE ON orbit.memories
  FOR EACH ROW EXECUTE FUNCTION orbit.suppress_memory_reprocessing();

DROP TRIGGER IF EXISTS memories_suppress_reprocessing ON orbit.memories;
CREATE TRIGGER memories_suppress_reprocessing
  AFTER UPDATE OF status, dedupe_key ON orbit.memories
  FOR EACH ROW EXECUTE FUNCTION orbit.suppress_memory_reprocessing();

-- No trigger should continue calling the pre-context legacy implementation.
DROP FUNCTION IF EXISTS orbit.tombstone();

RESET ROLE;

COMMIT;

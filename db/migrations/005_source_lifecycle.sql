BEGIN;

-- A removed source/import must cancel queued extraction attempts. The attempt row
-- remains as minimal operational metadata until its parent import is deleted.
ALTER TABLE orbit.processing_attempts
  DROP CONSTRAINT IF EXISTS processing_attempts_status_check;
ALTER TABLE orbit.processing_attempts
  ADD CONSTRAINT processing_attempts_status_check
  CHECK (status IN ('queued','running','completed','failed','cancelled'));

CREATE INDEX IF NOT EXISTS sources_user_created_idx
  ON orbit.sources (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS sources_import_idx
  ON orbit.sources (user_id, import_id);
CREATE INDEX IF NOT EXISTS memory_sources_source_lookup_idx
  ON orbit.memory_sources (user_id, source_passage_id, memory_id);
CREATE INDEX IF NOT EXISTS processing_attempts_status_created_idx
  ON orbit.processing_attempts (status, created_at);

COMMIT;

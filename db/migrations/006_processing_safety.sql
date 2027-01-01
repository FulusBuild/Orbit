BEGIN;

-- API source/import deletion must cancel queued and running extraction attempts.
GRANT UPDATE (status, error_code, updated_at) ON orbit.processing_attempts TO orbit_api;
GRANT UPDATE (input_tokens, output_tokens, outcome, estimated_cost_microusd) ON orbit.ai_usage TO orbit_worker;

-- Reserve quota before making a provider request. This prevents concurrent jobs
-- from all passing the same daily request/token check at once.
ALTER TABLE orbit.ai_usage
  DROP CONSTRAINT IF EXISTS ai_usage_outcome_check;
ALTER TABLE orbit.ai_usage
  ADD CONSTRAINT ai_usage_outcome_check
  CHECK (outcome IN ('reserved','succeeded','failed','limited'));

ALTER TABLE orbit.ai_usage
  ADD COLUMN IF NOT EXISTS processing_attempt_id uuid
  REFERENCES orbit.processing_attempts(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS ai_usage_attempt_idx
  ON orbit.ai_usage (user_id, processing_attempt_id, created_at DESC);

COMMIT;

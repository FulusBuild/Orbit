BEGIN;

ALTER TABLE orbit.ai_global_usage
  ADD COLUMN IF NOT EXISTS estimated_cost_microusd bigint NOT NULL DEFAULT 0
  CHECK (estimated_cost_microusd >= 0);

COMMIT;

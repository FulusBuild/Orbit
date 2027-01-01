BEGIN;

-- A single operator-controlled row protects the whole service from runaway
-- provider usage. It contains only counters and a circuit-breaker flag.
SET ROLE orbit_owner;
CREATE TABLE orbit.ai_global_usage (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  usage_day date NOT NULL DEFAULT current_date,
  request_count bigint NOT NULL DEFAULT 0 CHECK (request_count >= 0),
  input_tokens bigint NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  output_tokens bigint NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  circuit_open boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO orbit.ai_global_usage (singleton) VALUES (true);
RESET ROLE;

GRANT SELECT ON orbit.ai_global_usage TO orbit_api;
GRANT SELECT, UPDATE ON orbit.ai_global_usage TO orbit_worker;

COMMIT;

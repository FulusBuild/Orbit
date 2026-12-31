BEGIN;

-- A user's deliberate edit turns an extracted statement into curated context.
-- Preserve the original origin and source links, but protect the edited memory
-- from automatic removal when its supporting import/source is later deleted.
ALTER TABLE orbit.memories
  ADD COLUMN user_edited_at timestamptz;

COMMENT ON COLUMN orbit.memories.user_edited_at IS
  'Latest time the user deliberately changed memory content or category; distinct from source origin and verification.';

-- Converge legacy and benchmark-era labels on the V1 category vocabulary.
-- Keep the mapping in one immutable function so it can be tested independently
-- and reused by future adapters without reimplementing category policy.
SET ROLE orbit_owner;
CREATE OR REPLACE FUNCTION orbit.normalize_memory_category(p_category text)
RETURNS text
LANGUAGE sql
IMMUTABLE
STRICT
PARALLEL SAFE
AS $normalize_category$
  SELECT CASE lower(trim(p_category))
    WHEN 'personal' THEN 'Personal'
    WHEN 'identity' THEN 'Personal'
    WHEN 'routine' THEN 'Personal'
    WHEN 'constraint' THEN 'Personal'
    WHEN 'general' THEN 'Personal'
    WHEN 'other' THEN 'Personal'
    WHEN 'preference' THEN 'Preferences'
    WHEN 'preferences' THEN 'Preferences'
    WHEN 'goal' THEN 'Goals'
    WHEN 'goals' THEN 'Goals'
    WHEN 'knowledge' THEN 'Knowledge'
    WHEN 'skill' THEN 'Knowledge'
    WHEN 'experience' THEN 'Knowledge'
    WHEN 'decision' THEN 'Decisions'
    WHEN 'decisions' THEN 'Decisions'
    WHEN 'project' THEN 'Projects'
    WHEN 'projects' THEN 'Projects'
    WHEN 'relationship' THEN 'Relationships'
    WHEN 'relationships' THEN 'Relationships'
    ELSE 'Personal'
  END
$normalize_category$;
REVOKE ALL ON FUNCTION orbit.normalize_memory_category(text) FROM PUBLIC;
RESET ROLE;

-- The statement content remains unchanged; only the broad filing category is
-- normalised. Unknown legacy labels are placed in Personal rather than lost.
UPDATE orbit.memories
SET category = orbit.normalize_memory_category(category)
WHERE category NOT IN (
  'Personal', 'Preferences', 'Goals', 'Knowledge',
  'Decisions', 'Projects', 'Relationships'
);

ALTER TABLE orbit.memories
  ALTER COLUMN category SET DEFAULT 'Personal';

ALTER TABLE orbit.memories
  ADD CONSTRAINT memories_category_check
  CHECK (category IN (
    'Personal', 'Preferences', 'Goals', 'Knowledge',
    'Decisions', 'Projects', 'Relationships'
  ));

COMMIT;

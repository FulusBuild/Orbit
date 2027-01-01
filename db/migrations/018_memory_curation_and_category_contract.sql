BEGIN;

-- A user's deliberate edit turns an extracted statement into curated context.
-- Preserve the original origin and source links, but protect the edited memory
-- from automatic removal when its supporting import/source is later deleted.
ALTER TABLE orbit.memories
  ADD COLUMN user_edited_at timestamptz;

COMMENT ON COLUMN orbit.memories.user_edited_at IS
  'Latest time the user deliberately changed memory content or category; distinct from source origin and verification.';

-- Older releases did not record user edits separately. A still-unreviewed
-- extracted candidate with updated_at later than created_at can only have
-- reached that state through the user edit route: confirmation/rejection
-- changes status away from candidate. Conservatively preserve these records.
UPDATE orbit.memories
SET user_edited_at = updated_at
WHERE origin <> 'user_written'
  AND status = 'candidate'
  AND updated_at > created_at;

-- Converge legacy and benchmark-era labels on the V1 category vocabulary.
-- The statement content remains unchanged; only the broad filing category is
-- normalised. Unknown legacy labels are placed in Personal rather than lost.
UPDATE orbit.memories
SET category = CASE lower(trim(category))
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

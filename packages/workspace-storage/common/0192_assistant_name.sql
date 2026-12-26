ALTER TABLE {{schema}}.tf_bud_state
  ADD COLUMN assistant_name text
    CHECK (assistant_name IS NULL OR char_length(assistant_name) BETWEEN 1 AND 24),
  ADD COLUMN naming text NOT NULL DEFAULT 'pending'
    CHECK (naming IN ('pending', 'asked', 'named', 'skipped')),
  ADD COLUMN name_suggestions jsonb
    CHECK (name_suggestions IS NULL OR jsonb_typeof(name_suggestions) = 'array'),
  ADD CONSTRAINT tf_bud_state_named CHECK (naming <> 'named' OR assistant_name IS NOT NULL);

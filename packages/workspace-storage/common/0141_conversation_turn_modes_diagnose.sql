ALTER TABLE {{schema}}.tf_conversation_turn_modes
  DROP CONSTRAINT IF EXISTS tf_conversation_turn_modes_mode_check;

ALTER TABLE {{schema}}.tf_conversation_turn_modes
  ADD CONSTRAINT tf_conversation_turn_modes_mode_check
  CHECK (mode IN ('normal', 'plan', 'code', 'app', 'diagnose'));

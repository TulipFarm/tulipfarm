ALTER TABLE {{schema}}.tf_apps DROP CONSTRAINT IF EXISTS tf_apps_check;
ALTER TABLE {{schema}}.tf_apps ADD CONSTRAINT tf_apps_check
  CHECK (kind = 'public' OR (public_name IS NULL AND approval_state = 'not-requested'
         AND live_release_id IS NULL AND budget_paused_at IS NULL));

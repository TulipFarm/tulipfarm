CREATE TABLE {{schema}}.tf_task_browser_state (
  table_id uuid NOT NULL,
  row_id uuid NOT NULL,
  sponsor_membership_id uuid NOT NULL REFERENCES {{schema}}.tf_memberships(id) ON DELETE CASCADE,
  state jsonb NOT NULL,
  version integer NOT NULL DEFAULT 1,
  saved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_activity_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  done_at timestamptz,
  PRIMARY KEY (table_id, row_id),
  FOREIGN KEY (table_id, row_id) REFERENCES {{schema}}.tf_row_assignments(table_id, row_id) ON DELETE CASCADE
);

CREATE INDEX tf_task_browser_state_expiry_idx
  ON {{schema}}.tf_task_browser_state (last_activity_at, done_at);

CREATE FUNCTION {{schema}}.tf_sync_task_browser_state()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.agent_id IS DISTINCT FROM OLD.agent_id
     OR NEW.sponsor_membership_id IS DISTINCT FROM OLD.sponsor_membership_id THEN
    DELETE FROM {{schema}}.tf_task_browser_state
    WHERE table_id = NEW.table_id AND row_id = NEW.row_id;
  ELSIF NEW.run_state = 'done' AND OLD.run_state IS DISTINCT FROM 'done' THEN
    UPDATE {{schema}}.tf_task_browser_state
    SET done_at = clock_timestamp(), last_activity_at = clock_timestamp()
    WHERE table_id = NEW.table_id AND row_id = NEW.row_id;
  ELSIF NEW.run_state <> 'done' AND OLD.run_state = 'done' THEN
    UPDATE {{schema}}.tf_task_browser_state
    SET done_at = NULL, last_activity_at = clock_timestamp()
    WHERE table_id = NEW.table_id AND row_id = NEW.row_id;
  ELSE
    UPDATE {{schema}}.tf_task_browser_state
    SET last_activity_at = clock_timestamp()
    WHERE table_id = NEW.table_id AND row_id = NEW.row_id;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER tf_row_assignments_sync_browser_state
  AFTER UPDATE OF agent_id, sponsor_membership_id, run_state ON {{schema}}.tf_row_assignments
  FOR EACH ROW
  EXECUTE FUNCTION {{schema}}.tf_sync_task_browser_state();

REVOKE ALL ON {{schema}}.tf_task_browser_state FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON {{schema}}.tf_task_browser_state TO {{runtime}};
GRANT SELECT ON {{schema}}.tf_task_browser_state TO {{confirmation}};

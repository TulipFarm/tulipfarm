ALTER TABLE {{schema}}.tf_workflow_runs DROP CONSTRAINT IF EXISTS tf_workflow_runs_status_check;
ALTER TABLE {{schema}}.tf_workflow_runs ADD CONSTRAINT tf_workflow_runs_status_check
  CHECK (status IN ('queued','running','waiting','completed','declined','cancelled','blocked','failed','skipped'));

ALTER TABLE {{schema}}.tf_workflow_steps ADD COLUMN IF NOT EXISTS responded_by uuid REFERENCES {{schema}}.tf_memberships(id);
GRANT UPDATE (responded_by) ON {{schema}}.tf_workflow_steps TO {{runtime}};

CREATE OR REPLACE FUNCTION {{schema}}.tf_workflow_run_timestamps() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF NEW.status IN ('running','waiting','completed','declined','failed') THEN
    NEW.started_at := COALESCE(NEW.started_at, clock_timestamp());
  END IF;
  IF NEW.status IN ('completed','declined','cancelled','blocked','failed','skipped') THEN
    NEW.finished_at := COALESCE(NEW.finished_at, clock_timestamp());
  END IF;
  RETURN NEW;
END;
$$;

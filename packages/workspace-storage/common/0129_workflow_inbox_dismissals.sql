CREATE TABLE {{schema}}.tf_workflow_inbox_dismissals (
  membership_id uuid NOT NULL REFERENCES {{schema}}.tf_memberships(id) ON DELETE CASCADE,
  run_id uuid NOT NULL REFERENCES {{schema}}.tf_workflow_runs(id) ON DELETE CASCADE,
  done_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (membership_id, run_id)
);
REVOKE ALL ON {{schema}}.tf_workflow_inbox_dismissals FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON {{schema}}.tf_workflow_inbox_dismissals TO {{runtime}};

CREATE TABLE {{schema}}.tf_workflow_soul_syncs (
  id uuid PRIMARY KEY,
  workflow_id uuid NOT NULL REFERENCES {{schema}}.tf_workflows(id),
  workflow_revision uuid NOT NULL,
  parent_revision text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revision text UNIQUE REFERENCES {{schema}}.tf_soul_revisions(revision),
  FOREIGN KEY (workflow_id, workflow_revision) REFERENCES {{schema}}.tf_workflow_revisions(workflow_id, id)
);

CREATE TABLE {{schema}}.tf_workflow_soul_files (
  workflow_id uuid PRIMARY KEY REFERENCES {{schema}}.tf_workflows(id),
  workflow_revision uuid NOT NULL,
  projection jsonb NOT NULL CHECK (jsonb_typeof(projection) = 'object'),
  revision text NOT NULL REFERENCES {{schema}}.tf_soul_revisions(revision),
  FOREIGN KEY (workflow_id, workflow_revision) REFERENCES {{schema}}.tf_workflow_revisions(workflow_id, id)
);

ALTER TABLE {{schema}}.tf_soul_revisions
  ADD COLUMN workflow_soul_sync_id uuid UNIQUE REFERENCES {{schema}}.tf_workflow_soul_syncs(id);
ALTER TABLE {{schema}}.tf_soul_revisions DROP CONSTRAINT tf_soul_revision_command;
ALTER TABLE {{schema}}.tf_soul_revisions ADD CONSTRAINT tf_soul_revision_command
  CHECK (num_nonnulls(command_id, agent_command_id, table_execution_id, table_name_conversion_id, workflow_soul_sync_id) = 1);

REVOKE ALL ON TABLE {{schema}}.tf_workflow_soul_syncs, {{schema}}.tf_workflow_soul_files
  FROM PUBLIC, {{runtime}}, {{migration}}, {{customOwner}}, {{confirmation}};
GRANT SELECT ON TABLE {{schema}}.tf_workflow_soul_syncs, {{schema}}.tf_workflow_soul_files
  TO {{runtime}}, {{migration}}, {{customOwner}}, {{confirmation}};
GRANT INSERT ON TABLE {{schema}}.tf_workflow_soul_syncs, {{schema}}.tf_workflow_soul_files TO {{runtime}};
GRANT UPDATE (workflow_revision, projection, revision) ON {{schema}}.tf_workflow_soul_files TO {{runtime}};
GRANT UPDATE (revision) ON {{schema}}.tf_workflow_soul_syncs TO {{runtime}};

CREATE TABLE IF NOT EXISTS {{schema}}.tf_assignment_checkpoints (
  id uuid PRIMARY KEY,
  table_id uuid NOT NULL REFERENCES {{schema}}.tf_table_catalog(id),
  row_id uuid NOT NULL,
  generation bigint NOT NULL CHECK (generation > 0),
  owner_id uuid NOT NULL REFERENCES {{schema}}.tf_memberships(id),
  backup_id uuid NOT NULL REFERENCES {{schema}}.tf_memberships(id),
  CHECK (owner_id <> backup_id),
  deadline timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  accepted boolean NOT NULL,
  blocker text,
  escalated_at timestamptz,
  retired_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS tf_assignment_checkpoint_active
  ON {{schema}}.tf_assignment_checkpoints(table_id,row_id,generation) WHERE retired_at IS NULL;
REVOKE ALL ON {{schema}}.tf_assignment_checkpoints FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE (blocker,escalated_at,retired_at)
  ON {{schema}}.tf_assignment_checkpoints TO {{runtime}};

CREATE TABLE IF NOT EXISTS {{schema}}.tf_assignment_prerequisites (
  id uuid PRIMARY KEY,
  table_id uuid NOT NULL REFERENCES {{schema}}.tf_table_catalog(id),
  row_id uuid NOT NULL,
  generation bigint NOT NULL CHECK (generation > 0),
  required_row_id uuid NOT NULL CHECK (required_row_id <> row_id),
  required_generation bigint NOT NULL CHECK (required_generation > 0),
  created_by uuid NOT NULL REFERENCES {{schema}}.tf_memberships(id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  removed_by uuid REFERENCES {{schema}}.tf_memberships(id),
  removed_at timestamptz,
  CHECK ((removed_by IS NULL) = (removed_at IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS tf_assignment_prerequisites_active
  ON {{schema}}.tf_assignment_prerequisites(table_id,row_id,generation,required_row_id)
  WHERE removed_at IS NULL;
REVOKE ALL ON {{schema}}.tf_assignment_prerequisites FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE (removed_by,removed_at)
  ON {{schema}}.tf_assignment_prerequisites TO {{runtime}};
ALTER TABLE {{schema}}.tf_row_assignments ADD COLUMN IF NOT EXISTS prerequisite_hold bigint;
GRANT SELECT (prerequisite_hold), UPDATE (prerequisite_hold) ON {{schema}}.tf_row_assignments TO {{runtime}};

CREATE TABLE {{schema}}.tf_row_wait_conditions (
  id uuid PRIMARY KEY,
  table_id uuid NOT NULL,
  row_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('email', 'http')),
  spec jsonb NOT NULL,
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'matched', 'expired', 'cancelled')),
  baseline_hash text,
  cursor jsonb,
  next_check_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_checked_at timestamptz,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  matched_at timestamptz,
  FOREIGN KEY (table_id, row_id) REFERENCES {{schema}}.tf_row_assignments(table_id, row_id) ON DELETE CASCADE
);

CREATE INDEX tf_row_wait_conditions_due_idx
  ON {{schema}}.tf_row_wait_conditions (next_check_at)
  WHERE state = 'active';

CREATE INDEX tf_row_wait_conditions_row_idx
  ON {{schema}}.tf_row_wait_conditions (table_id, row_id)
  WHERE state = 'active';

REVOKE ALL ON {{schema}}.tf_row_wait_conditions FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON {{schema}}.tf_row_wait_conditions TO {{runtime}};
GRANT SELECT ON {{schema}}.tf_row_wait_conditions TO {{confirmation}};

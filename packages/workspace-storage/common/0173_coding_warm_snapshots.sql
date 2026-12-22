CREATE TABLE IF NOT EXISTS {{schema}}.tf_coding_repo_settings (
  repository text PRIMARY KEY CHECK (repository ~ '^[a-z0-9_.-]+/[a-z0-9_.-]+$'),
  setup_command text CHECK (setup_command IS NULL OR (length(setup_command) > 0 AND length(setup_command) <= 4096)),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_by_membership_id uuid REFERENCES {{schema}}.tf_memberships(id)
);
GRANT SELECT,INSERT,UPDATE,DELETE ON {{schema}}.tf_coding_repo_settings TO {{runtime}};

CREATE TABLE IF NOT EXISTS {{schema}}.tf_coding_warm_snapshots (
  repository text NOT NULL CHECK (repository ~ '^[a-z0-9_.-]+/[a-z0-9_.-]+$'),
  branch text NOT NULL CHECK (length(branch) > 0 AND length(branch) <= 255),
  base_template text NOT NULL CHECK (length(base_template) > 0 AND length(base_template) <= 64),
  snapshot_name text NOT NULL CHECK (snapshot_name ~ '^[a-z][a-z0-9-]{0,63}$'),
  revision integer NOT NULL DEFAULT 1 CHECK (revision >= 1),
  lockfile_hash text NOT NULL DEFAULT '',
  setup_hash text NOT NULL DEFAULT '',
  commit_sha text NOT NULL DEFAULT '',
  status text NOT NULL CHECK (status IN ('building','ready','failed')),
  last_error text,
  built_at timestamptz,
  last_used_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (repository,branch,base_template)
);
GRANT SELECT,INSERT,UPDATE,DELETE ON {{schema}}.tf_coding_warm_snapshots TO {{runtime}};

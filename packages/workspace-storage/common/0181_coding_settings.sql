CREATE TABLE {{schema}}.tf_coding_settings (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  default_model_id text CHECK (default_model_id ~ '^[a-z][a-z0-9-]{0,99}$'),
  revision integer NOT NULL CHECK (revision > 0),
  editor_membership_id uuid NOT NULL REFERENCES {{schema}}.tf_memberships (id),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE {{schema}}.tf_coding_settings_commands (
  membership_id uuid NOT NULL REFERENCES {{schema}}.tf_memberships (id),
  request_id uuid NOT NULL,
  input jsonb NOT NULL,
  receipt jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (membership_id, request_id)
);

REVOKE ALL ON {{schema}}.tf_coding_settings, {{schema}}.tf_coding_settings_commands FROM PUBLIC;
GRANT SELECT, INSERT ON {{schema}}.tf_coding_settings TO {{runtime}};
GRANT UPDATE (default_model_id, revision, editor_membership_id, updated_at)
  ON {{schema}}.tf_coding_settings TO {{runtime}};
GRANT SELECT, INSERT ON {{schema}}.tf_coding_settings_commands TO {{runtime}};

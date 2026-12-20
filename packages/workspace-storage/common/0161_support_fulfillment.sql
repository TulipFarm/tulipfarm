CREATE TABLE {{schema}}.tf_support_claims (
  operation text PRIMARY KEY,
  installation_id uuid NOT NULL REFERENCES {{schema}}.tf_system_package_installations(id),
  run_id uuid NOT NULL,
  record_id uuid NOT NULL,
  claimed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE {{schema}}.tf_support_outcomes (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  installation_id uuid NOT NULL REFERENCES {{schema}}.tf_system_package_installations(id),
  run_id uuid NOT NULL,
  record_id uuid NOT NULL,
  ticket jsonb NOT NULL,
  outcome jsonb NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
GRANT SELECT,INSERT ON {{schema}}.tf_support_claims, {{schema}}.tf_support_outcomes TO {{runtime}};

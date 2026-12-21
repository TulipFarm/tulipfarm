CREATE TABLE IF NOT EXISTS {{schema}}.tf_journey_outcomes (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  installation_id uuid NOT NULL REFERENCES {{schema}}.tf_system_package_installations(id),
  run_id uuid NOT NULL,
  record_id uuid NOT NULL,
  membership_id uuid NOT NULL,
  operation text NOT NULL,
  outcome jsonb NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS tf_journey_operation ON {{schema}}.tf_journey_outcomes(operation,id DESC);
CREATE INDEX IF NOT EXISTS tf_journey_run ON {{schema}}.tf_journey_outcomes(run_id,id DESC);
GRANT SELECT,INSERT ON {{schema}}.tf_journey_outcomes TO {{runtime}};

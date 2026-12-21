CREATE TABLE IF NOT EXISTS {{schema}}.tf_sales_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  installation_id uuid NOT NULL REFERENCES {{schema}}.tf_system_package_installations(id),
  run_id uuid NOT NULL,
  record_id uuid NOT NULL,
  operation text NOT NULL,
  occurred_at_ms bigint NOT NULL,
  event jsonb NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (event->>'kind' <> 'attempt' OR event->>'attempt' IN ('1','2'))
);
CREATE INDEX IF NOT EXISTS tf_sales_operation ON {{schema}}.tf_sales_events(operation,id);
CREATE UNIQUE INDEX IF NOT EXISTS tf_sales_attempt ON {{schema}}.tf_sales_events(operation,(event->>'attempt'))
  WHERE event->>'kind'='attempt';
CREATE TABLE IF NOT EXISTS {{schema}}.tf_sales_outcomes (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  installation_id uuid NOT NULL REFERENCES {{schema}}.tf_system_package_installations(id),
  run_id uuid NOT NULL,
  record_id uuid NOT NULL,
  membership_id uuid NOT NULL,
  outcome jsonb NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS tf_sales_outcomes_run ON {{schema}}.tf_sales_outcomes(run_id,id DESC);
GRANT SELECT,INSERT ON {{schema}}.tf_sales_events, {{schema}}.tf_sales_outcomes TO {{runtime}};

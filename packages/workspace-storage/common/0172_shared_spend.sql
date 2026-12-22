CREATE TABLE IF NOT EXISTS {{schema}}.tf_shared_spend (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  operation text NOT NULL CHECK(length(operation) BETWEEN 1 AND 300),
  sponsor uuid NOT NULL REFERENCES {{schema}}.tf_memberships(id),
  campaign uuid NOT NULL REFERENCES {{schema}}.tf_system_package_installations(id),
  parent uuid NOT NULL,
  child uuid NOT NULL,
  policy text NOT NULL CHECK(policy IN ('simulated-campaign-usd-v1','simulated-refund-usd-v1')),
  state text NOT NULL CHECK(state IN ('reserve','unknown','partial','absent','settled')),
  reference text NOT NULL CHECK(length(reference) BETWEEN 1 AND 500),
  held integer NOT NULL CHECK(held BETWEEN 0 AND 4000),
  settled integer NOT NULL CHECK(settled BETWEEN 0 AND 4000),
  balances jsonb NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK(held+settled<=CASE WHEN policy='simulated-refund-usd-v1' THEN 2500 ELSE 4000 END),
  UNIQUE(operation,reference)
);
CREATE INDEX IF NOT EXISTS tf_shared_spend_latest ON {{schema}}.tf_shared_spend(operation,id DESC);
GRANT SELECT,INSERT ON {{schema}}.tf_shared_spend TO {{runtime}};

CREATE TABLE {{schema}}.tf_push_deliveries (
  membership_id uuid NOT NULL REFERENCES {{schema}}.tf_memberships(id) ON DELETE CASCADE,
  subscription_id uuid NOT NULL,
  event_key text NOT NULL,
  kind text NOT NULL,
  status text NOT NULL CHECK (status IN ('sending','retry','accepted','failed','skipped')),
  attempts integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  next_attempt_at timestamptz,
  PRIMARY KEY (membership_id, subscription_id, event_key)
);
CREATE INDEX tf_push_deliveries_recent ON {{schema}}.tf_push_deliveries (membership_id, updated_at DESC);
CREATE INDEX tf_push_deliveries_due ON {{schema}}.tf_push_deliveries (next_attempt_at) WHERE next_attempt_at IS NOT NULL;
REVOKE ALL ON {{schema}}.tf_push_deliveries FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON {{schema}}.tf_push_deliveries TO {{runtime}};

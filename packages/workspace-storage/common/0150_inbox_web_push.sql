CREATE TABLE {{schema}}.tf_web_push_subscriptions (
  id uuid PRIMARY KEY,
  membership_id uuid NOT NULL REFERENCES {{schema}}.tf_memberships(id) ON DELETE CASCADE,
  endpoint text NOT NULL CHECK (char_length(endpoint) BETWEEN 1 AND 2048),
  p256dh text NOT NULL CHECK (char_length(p256dh) BETWEEN 1 AND 512),
  auth text NOT NULL CHECK (char_length(auth) BETWEEN 1 AND 256),
  user_agent text CHECK (user_agent IS NULL OR char_length(user_agent) <= 500),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_delivered_at timestamptz,
  UNIQUE (membership_id, endpoint)
);
CREATE INDEX tf_web_push_subscriptions_membership
  ON {{schema}}.tf_web_push_subscriptions (membership_id, updated_at DESC);
REVOKE ALL ON {{schema}}.tf_web_push_subscriptions FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON {{schema}}.tf_web_push_subscriptions TO {{runtime}};

CREATE TABLE {{schema}}.tf_inbox_push_muted (
  membership_id uuid NOT NULL REFERENCES {{schema}}.tf_memberships(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('assigned', 'waiting', 'finished', 'failed', 'mention', 'reminder')),
  PRIMARY KEY (membership_id, kind)
);
REVOKE ALL ON {{schema}}.tf_inbox_push_muted FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON {{schema}}.tf_inbox_push_muted TO {{runtime}};

ALTER TABLE {{schema}}.tf_inbox_items
  ADD COLUMN IF NOT EXISTS push_notified_at timestamptz;
CREATE INDEX IF NOT EXISTS tf_inbox_items_push_pending
  ON {{schema}}.tf_inbox_items (created_at)
  WHERE push_notified_at IS NULL AND done_at IS NULL AND resolved_at IS NULL;

ALTER TABLE {{schema}}.tf_workflow_failure_notifications
  ADD COLUMN IF NOT EXISTS push_notified_at timestamptz,
  ADD COLUMN IF NOT EXISTS push_paused_notified_at timestamptz;
CREATE INDEX IF NOT EXISTS tf_workflow_failure_notifications_push_pending
  ON {{schema}}.tf_workflow_failure_notifications (updated_at)
  WHERE resolved_at IS NULL AND (push_notified_at IS NULL OR (auto_paused AND push_paused_notified_at IS NULL));

CREATE TABLE {{schema}}.tf_workflow_failure_notifications (
  workflow_id uuid PRIMARY KEY REFERENCES {{schema}}.tf_workflows(id) ON DELETE CASCADE,
  error_signature text NOT NULL,
  error_code text,
  step_id text,
  summary text NOT NULL CHECK (char_length(summary) <= 500),
  latest_run_id uuid NOT NULL REFERENCES {{schema}}.tf_workflow_runs(id) ON DELETE CASCADE,
  failure_count integer NOT NULL DEFAULT 1 CHECK (failure_count >= 1),
  auto_paused boolean NOT NULL DEFAULT false,
  recipient_membership_id uuid REFERENCES {{schema}}.tf_memberships(id) ON DELETE SET NULL,
  notified_at timestamptz,
  paused_notified_at timestamptz,
  resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX tf_workflow_failure_notifications_pending
  ON {{schema}}.tf_workflow_failure_notifications (updated_at)
  WHERE resolved_at IS NULL AND (notified_at IS NULL OR (auto_paused AND paused_notified_at IS NULL));
REVOKE ALL ON {{schema}}.tf_workflow_failure_notifications FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON {{schema}}.tf_workflow_failure_notifications TO {{runtime}};

ALTER TABLE {{schema}}.tf_inbox_items DROP CONSTRAINT tf_inbox_items_kind_check;
ALTER TABLE {{schema}}.tf_inbox_items ADD CONSTRAINT tf_inbox_items_kind_check
  CHECK (kind IN ('assigned', 'waiting', 'finished', 'failed', 'mention', 'reminder'));
ALTER TABLE {{schema}}.tf_inbox_slack_muted DROP CONSTRAINT tf_inbox_slack_muted_kind_check;
ALTER TABLE {{schema}}.tf_inbox_slack_muted ADD CONSTRAINT tf_inbox_slack_muted_kind_check
  CHECK (kind IN ('assigned', 'waiting', 'finished', 'failed', 'mention', 'reminder'));

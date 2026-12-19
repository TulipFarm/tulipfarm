ALTER TABLE {{schema}}.tf_follow_ups
  ADD COLUMN browser_reminder text CHECK (browser_reminder IS NULL OR (surface = 'chat' AND length(browser_reminder) BETWEEN 1 AND 200)),
  ADD COLUMN reminder_done_at timestamptz,
  ADD COLUMN push_notified_at timestamptz;

GRANT UPDATE (browser_reminder, reminder_done_at, push_notified_at) ON {{schema}}.tf_follow_ups TO {{runtime}};

CREATE INDEX tf_follow_ups_reminder_inbox ON {{schema}}.tf_follow_ups (membership_id, finished_at DESC)
  WHERE browser_reminder IS NOT NULL AND status = 'fired' AND reminder_done_at IS NULL;

CREATE INDEX tf_follow_ups_reminder_push ON {{schema}}.tf_follow_ups (finished_at)
  WHERE browser_reminder IS NOT NULL AND status = 'fired' AND reminder_done_at IS NULL AND push_notified_at IS NULL;

CREATE TABLE {{schema}}.tf_inbox_snoozes (
  membership_id uuid NOT NULL REFERENCES {{schema}}.tf_memberships(id),
  item_id uuid NOT NULL,
  wake_at timestamptz NOT NULL,
  PRIMARY KEY (membership_id, item_id)
);
CREATE INDEX tf_inbox_snoozes_due ON {{schema}}.tf_inbox_snoozes (wake_at);
GRANT SELECT, INSERT, UPDATE, DELETE ON {{schema}}.tf_inbox_snoozes TO {{runtime}};

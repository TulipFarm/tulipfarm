CREATE TABLE {{schema}}.tf_task_origin_channels (
  table_id uuid NOT NULL,
  row_id uuid NOT NULL,
  conversation_id uuid NOT NULL REFERENCES {{schema}}.tf_conversations(id) ON DELETE CASCADE,
  channel_kind text NOT NULL CHECK (channel_kind IN ('chat', 'slack')),
  slack_installation_id uuid REFERENCES {{schema}}.tf_slack_installations(id) ON DELETE SET NULL,
  slack_generation integer,
  slack_channel text,
  slack_thread_ts text,
  creator_membership_id uuid NOT NULL REFERENCES {{schema}}.tf_memberships(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (table_id, row_id),
  CHECK (
    (channel_kind = 'chat' AND slack_installation_id IS NULL AND slack_generation IS NULL AND slack_channel IS NULL AND slack_thread_ts IS NULL)
    OR (channel_kind = 'slack' AND slack_installation_id IS NOT NULL AND slack_generation IS NOT NULL AND slack_channel IS NOT NULL AND slack_thread_ts IS NOT NULL)
  )
);
CREATE INDEX tf_task_origin_channels_conv_idx
  ON {{schema}}.tf_task_origin_channels (conversation_id, created_at DESC);
CREATE INDEX tf_task_origin_channels_slack_idx
  ON {{schema}}.tf_task_origin_channels (slack_channel, slack_thread_ts)
  WHERE slack_channel IS NOT NULL;
REVOKE ALL ON {{schema}}.tf_task_origin_channels FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON {{schema}}.tf_task_origin_channels TO {{runtime}};
GRANT SELECT ON {{schema}}.tf_task_origin_channels TO {{confirmation}};

CREATE TABLE {{schema}}.tf_task_origin_updates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  table_id uuid NOT NULL,
  row_id uuid NOT NULL,
  milestone text NOT NULL CHECK (milestone IN ('working', 'waiting', 'done', 'failed')),
  source_id uuid NOT NULL,
  summary text NOT NULL CHECK (char_length(summary) <= 2000),
  delivered_at timestamptz,
  delivered_ts text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (table_id, row_id, milestone, source_id),
  FOREIGN KEY (table_id, row_id) REFERENCES {{schema}}.tf_task_origin_channels(table_id, row_id) ON DELETE CASCADE
);
CREATE INDEX tf_task_origin_updates_pending_idx
  ON {{schema}}.tf_task_origin_updates (created_at)
  WHERE delivered_at IS NULL;
CREATE INDEX tf_task_origin_updates_ts_idx
  ON {{schema}}.tf_task_origin_updates (delivered_ts)
  WHERE delivered_ts IS NOT NULL;
REVOKE ALL ON {{schema}}.tf_task_origin_updates FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON {{schema}}.tf_task_origin_updates TO {{runtime}};
GRANT SELECT ON {{schema}}.tf_task_origin_updates TO {{confirmation}};

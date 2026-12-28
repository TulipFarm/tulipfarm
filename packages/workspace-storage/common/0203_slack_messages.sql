CREATE TABLE {{schema}}.tf_slack_message_pointers (
  source_id uuid NOT NULL REFERENCES {{schema}}.tf_message_sources (id),
  conversation_id text NOT NULL CHECK (length(conversation_id) BETWEEN 1 AND 256),
  version uuid NOT NULL DEFAULT gen_random_uuid(),
  seen_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (source_id, conversation_id)
);
CREATE INDEX tf_slack_message_pointers_seen ON {{schema}}.tf_slack_message_pointers (seen_at);

CREATE TABLE {{schema}}.tf_slack_reply_sends (
  id uuid PRIMARY KEY,
  membership_id uuid NOT NULL REFERENCES {{schema}}.tf_memberships (id),
  installation_id uuid NOT NULL,
  generation integer NOT NULL CHECK (generation > 0),
  status text NOT NULL DEFAULT 'executing' CHECK (status IN ('executing', 'succeeded', 'failed', 'outcome-unknown')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

REVOKE ALL ON {{schema}}.tf_slack_message_pointers, {{schema}}.tf_slack_reply_sends FROM PUBLIC;
GRANT SELECT, INSERT, DELETE ON {{schema}}.tf_slack_message_pointers TO {{runtime}};
GRANT UPDATE (version, seen_at) ON {{schema}}.tf_slack_message_pointers TO {{runtime}};
GRANT SELECT, INSERT ON {{schema}}.tf_slack_reply_sends TO {{runtime}};
GRANT UPDATE (status) ON {{schema}}.tf_slack_reply_sends TO {{runtime}};

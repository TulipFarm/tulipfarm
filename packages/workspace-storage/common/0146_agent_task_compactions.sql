CREATE TABLE {{schema}}.tf_agent_task_working_summaries (
  task_id uuid NOT NULL REFERENCES {{schema}}.tf_agent_tasks(id),
  revision integer NOT NULL CHECK (revision > 0),
  covered_through_generation integer NOT NULL CHECK (covered_through_generation >= 0),
  covered_through_call_sequence integer NOT NULL CHECK (covered_through_call_sequence >= -1),
  covered_through_message_sequence integer NOT NULL CHECK (covered_through_message_sequence >= 0),
  summary jsonb NOT NULL CHECK (jsonb_typeof(summary) = 'object' AND octet_length(summary::text) <= 262144),
  model_family_id text CHECK (model_family_id ~ '^[a-z][a-z0-9-]{0,99}$'),
  fallback_from_family_id text CHECK (fallback_from_family_id ~ '^[a-z][a-z0-9-]{0,99}$'),
  before_tokens integer NOT NULL CHECK (before_tokens >= 0),
  after_tokens integer CHECK (after_tokens >= 0),
  active boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (task_id, revision)
);
CREATE UNIQUE INDEX tf_agent_task_working_summaries_active ON {{schema}}.tf_agent_task_working_summaries (task_id) WHERE active;
REVOKE ALL ON {{schema}}.tf_agent_task_working_summaries FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE (active) ON {{schema}}.tf_agent_task_working_summaries TO {{runtime}};

ALTER TABLE {{schema}}.tf_agent_task_activity DROP CONSTRAINT IF EXISTS tf_agent_task_activity_kind_check;
ALTER TABLE {{schema}}.tf_agent_task_activity ADD CONSTRAINT tf_agent_task_activity_kind_check CHECK (kind IN ('files','tool','compaction'));

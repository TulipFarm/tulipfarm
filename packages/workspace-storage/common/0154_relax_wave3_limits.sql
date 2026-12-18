ALTER TABLE {{schema}}.tf_agent_tasks
  DROP CONSTRAINT IF EXISTS tf_agent_tasks_delegation_depth_check,
  ADD CONSTRAINT tf_agent_tasks_delegation_depth_check CHECK (delegation_depth BETWEEN 0 AND 10);

ALTER TABLE {{schema}}.tf_app_draft_changes
  DROP CONSTRAINT IF EXISTS tf_app_draft_changes_content_check;

ALTER TABLE {{schema}}.tf_conversation_tool_calls
  DROP CONSTRAINT IF EXISTS tf_conversation_tool_calls_sequence_check,
  ADD CONSTRAINT tf_conversation_tool_calls_sequence_check CHECK (sequence BETWEEN 1 AND 20000);

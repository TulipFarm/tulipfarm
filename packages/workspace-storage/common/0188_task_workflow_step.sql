CREATE INDEX IF NOT EXISTS tf_agent_task_commands_task ON {{schema}}.tf_agent_task_commands USING hash ((receipt->>'id'));
CREATE INDEX IF NOT EXISTS tf_workflow_steps_request ON {{schema}}.tf_workflow_steps USING hash (
  (overlay(overlay(left(encode(sha256(replace(run_id::text || ':' || step_id, '\', '\\')::bytea), 'hex'), 32) placing '4' from 13) placing '8' from 17)::uuid)
);

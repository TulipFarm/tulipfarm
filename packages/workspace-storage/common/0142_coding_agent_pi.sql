ALTER TABLE {{schema}}.tf_coding_runs
  DROP CONSTRAINT IF EXISTS tf_coding_runs_agent_check;

ALTER TABLE {{schema}}.tf_coding_runs
  ADD CONSTRAINT tf_coding_runs_agent_check
  CHECK (agent IN ('claude-code', 'codex', 'copilot', 'pi'));

ALTER TABLE {{schema}}.tf_agents
  DROP CONSTRAINT IF EXISTS tf_agents_coding_agent_check;

ALTER TABLE {{schema}}.tf_agents
  ADD CONSTRAINT tf_agents_coding_agent_check
  CHECK (coding_agent IN ('claude-code', 'codex', 'copilot', 'pi'));

ALTER TABLE {{schema}}.tf_code_sessions
  DROP CONSTRAINT IF EXISTS tf_code_sessions_agent_check;

ALTER TABLE {{schema}}.tf_code_sessions
  ADD CONSTRAINT tf_code_sessions_agent_check
  CHECK (agent IN ('claude-code', 'codex', 'copilot', 'pi'));

ALTER TABLE {{schema}}.tf_code_session_steps
  DROP CONSTRAINT IF EXISTS tf_code_session_steps_agent_check;

ALTER TABLE {{schema}}.tf_code_session_steps
  ADD CONSTRAINT tf_code_session_steps_agent_check
  CHECK (agent IN ('claude-code', 'codex', 'copilot', 'pi'));

ALTER TABLE {{schema}}.tf_member_code_settings
  ADD COLUMN IF NOT EXISTS default_agent text CHECK (default_agent IS NULL OR default_agent IN ('claude-code', 'codex', 'copilot', 'pi')),
  ADD COLUMN IF NOT EXISTS default_budget_minutes integer NOT NULL DEFAULT 240 CHECK (default_budget_minutes BETWEEN 15 AND 1440),
  ADD COLUMN IF NOT EXISTS default_github_account text CHECK (default_github_account IS NULL OR char_length(default_github_account) BETWEEN 1 AND 120),
  ADD COLUMN IF NOT EXISTS default_base_branch text CHECK (default_base_branch IS NULL OR char_length(default_base_branch) BETWEEN 1 AND 200),
  ADD COLUMN IF NOT EXISTS agent_models jsonb NOT NULL DEFAULT '{}'::jsonb;

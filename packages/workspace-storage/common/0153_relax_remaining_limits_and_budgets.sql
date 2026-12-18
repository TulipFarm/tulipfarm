ALTER TABLE {{schema}}.tf_follow_ups
  DROP CONSTRAINT IF EXISTS tf_follow_ups_instruction_check,
  ADD CONSTRAINT tf_follow_ups_instruction_nonempty CHECK (length(instruction) >= 1),
  DROP CONSTRAINT IF EXISTS tf_follow_ups_failure_reason_check;

ALTER TABLE {{schema}}.tf_bud_state
  DROP CONSTRAINT IF EXISTS tf_bud_state_output_style_custom_check,
  ADD CONSTRAINT tf_bud_state_output_style_custom_nonempty CHECK (
    output_style_custom IS NULL OR char_length(output_style_custom) >= 1
  );

ALTER TABLE {{schema}}.tf_image_generations
  DROP CONSTRAINT IF EXISTS tf_image_generations_prompt_check,
  ADD CONSTRAINT tf_image_generations_prompt_nonempty CHECK (char_length(prompt) >= 1);

ALTER TABLE {{schema}}.tf_mcp_integrations
  DROP CONSTRAINT IF EXISTS tf_mcp_integrations_package_check,
  ADD CONSTRAINT tf_mcp_integrations_package_object CHECK (package IS NULL OR jsonb_typeof(package) = 'object'),
  DROP CONSTRAINT IF EXISTS tf_mcp_integrations_egress_check,
  ADD CONSTRAINT tf_mcp_integrations_egress_array CHECK (egress IS NULL OR jsonb_typeof(egress) = 'array');

ALTER TABLE {{schema}}.tf_agent_eval_sets
  DROP CONSTRAINT IF EXISTS tf_agent_eval_sets_judge_model_check,
  ADD CONSTRAINT tf_agent_eval_sets_judge_model_nonempty CHECK (
    judge_model IS NULL OR char_length(judge_model) >= 1
  );

ALTER TABLE {{schema}}.tf_agent_eval_cases
  DROP CONSTRAINT IF EXISTS tf_agent_eval_cases_name_check,
  ADD CONSTRAINT tf_agent_eval_cases_name_nonempty CHECK (char_length(name) >= 1);

ALTER TABLE {{schema}}.tf_agent_eval_runs
  DROP CONSTRAINT IF EXISTS tf_agent_eval_runs_models_check,
  ADD CONSTRAINT tf_agent_eval_runs_models_nonempty CHECK (cardinality(models) >= 1),
  DROP CONSTRAINT IF EXISTS tf_agent_eval_runs_case_ids_check,
  ADD CONSTRAINT tf_agent_eval_runs_case_ids_nonempty CHECK (cardinality(case_ids) >= 1),
  DROP CONSTRAINT IF EXISTS tf_agent_eval_runs_stop_reason_check,
  ADD CONSTRAINT tf_agent_eval_runs_stop_reason_nonempty CHECK (
    stop_reason IS NULL OR char_length(stop_reason) >= 1
  );

ALTER TABLE {{schema}}.tf_agent_limits
  ALTER COLUMN task_limits SET DEFAULT '{"toolCalls":2000,"activeMilliseconds":7200000,"credits":20000}'::jsonb;

CREATE TABLE {{schema}}.tf_execution_budgets (
  id integer PRIMARY KEY CHECK (id = 1),
  revision integer NOT NULL DEFAULT 0 CHECK (revision >= 0),
  task_tool_calls integer NOT NULL DEFAULT 2000 CHECK (task_tool_calls BETWEEN 1 AND 20000),
  task_active_milliseconds integer NOT NULL DEFAULT 7200000 CHECK (task_active_milliseconds BETWEEN 1000 AND 86400000),
  task_credits integer NOT NULL DEFAULT 20000 CHECK (task_credits BETWEEN 1 AND 200000),
  plan_slice_tool_calls integer NOT NULL DEFAULT 32 CHECK (plan_slice_tool_calls BETWEEN 1 AND 20000),
  updated_by uuid REFERENCES {{schema}}.tf_memberships (id),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

INSERT INTO {{schema}}.tf_execution_budgets (id) VALUES (1) ON CONFLICT DO NOTHING;

GRANT SELECT, UPDATE(id) ON {{schema}}.tf_execution_budgets TO {{runtime}};

CREATE FUNCTION {{schema}}.tf_set_execution_budgets(
  actor text,
  member uuid,
  expected integer,
  next_task_tool_calls integer,
  next_task_active_milliseconds integer,
  next_task_credits integer,
  next_plan_slice_tool_calls integer
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM {{schema}}.tf_memberships
    WHERE user_id = actor AND id = member AND role = 'admin' AND removed_at IS NULL
    FOR SHARE
  ) THEN
    RAISE insufficient_privilege;
  END IF;
  UPDATE {{schema}}.tf_execution_budgets
  SET
    task_tool_calls = next_task_tool_calls,
    task_active_milliseconds = next_task_active_milliseconds,
    task_credits = next_task_credits,
    plan_slice_tool_calls = next_plan_slice_tool_calls,
    updated_by = member,
    updated_at = clock_timestamp(),
    revision = revision + 1
  WHERE id = 1 AND revision = expected;
  RETURN FOUND;
END
$$;

REVOKE ALL ON FUNCTION {{schema}}.tf_set_execution_budgets(text, uuid, integer, integer, integer, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION {{schema}}.tf_set_execution_budgets(text, uuid, integer, integer, integer, integer, integer) TO {{runtime}};

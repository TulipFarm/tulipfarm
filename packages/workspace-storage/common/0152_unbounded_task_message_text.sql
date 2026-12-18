ALTER TABLE {{schema}}.tf_agent_task_messages
  DROP CONSTRAINT IF EXISTS tf_agent_task_messages_text_check,
  DROP CONSTRAINT IF EXISTS tf_agent_task_messages_text_nonempty,
  ADD CONSTRAINT tf_agent_task_messages_text_nonempty CHECK (length(text) >= 1);

ALTER TABLE {{schema}}.tf_google_heartbeats
  DROP CONSTRAINT IF EXISTS tf_google_heartbeats_settings_check;

ALTER TABLE {{schema}}.tf_google_heartbeat_items
  DROP CONSTRAINT IF EXISTS tf_google_heartbeat_items_instructions_check,
  DROP CONSTRAINT IF EXISTS tf_google_heartbeat_items_message_check,
  DROP CONSTRAINT IF EXISTS tf_google_heartbeat_items_answer_check;

ALTER TABLE {{schema}}.tf_agent_task_working_summaries
  DROP CONSTRAINT IF EXISTS tf_agent_task_working_summaries_summary_check,
  ADD CONSTRAINT tf_agent_task_working_summaries_summary_object CHECK (jsonb_typeof(summary) = 'object');

ALTER TABLE {{schema}}.tf_conversation_working_summaries
  DROP CONSTRAINT IF EXISTS tf_conversation_working_summaries_summary_check,
  ADD CONSTRAINT tf_conversation_working_summaries_summary_object CHECK (jsonb_typeof(summary) = 'object');

ALTER TABLE {{schema}}.tf_agent_plans
  DROP CONSTRAINT IF EXISTS tf_agent_plans_brief_check,
  DROP CONSTRAINT IF EXISTS tf_agent_plans_planning_check,
  ADD CONSTRAINT tf_agent_plans_planning_object CHECK (planning IS NULL OR jsonb_typeof(planning) = 'object');

ALTER TABLE {{schema}}.tf_agent_plan_specialists
  DROP CONSTRAINT IF EXISTS tf_agent_plan_specialists_definition_check,
  ADD CONSTRAINT tf_agent_plan_specialists_definition_object CHECK (jsonb_typeof(definition) = 'object');

ALTER TABLE {{schema}}.tf_agent_plan_tasks
  DROP CONSTRAINT IF EXISTS tf_agent_plan_tasks_brief_check,
  DROP CONSTRAINT IF EXISTS tf_agent_plan_tasks_reason_check;

ALTER TABLE {{schema}}.tf_agent_plan_attempts
  DROP CONSTRAINT IF EXISTS tf_agent_plan_attempts_result_check,
  DROP CONSTRAINT IF EXISTS tf_agent_plan_attempts_report_check,
  ADD CONSTRAINT tf_agent_plan_attempts_report_object CHECK (report IS NULL OR jsonb_typeof(report) = 'object');

ALTER TABLE {{schema}}.tf_agent_plan_events
  DROP CONSTRAINT IF EXISTS tf_agent_plan_events_changes_check,
  ADD CONSTRAINT tf_agent_plan_events_changes_array CHECK (jsonb_typeof(changes) = 'array');

ALTER TABLE {{schema}}.tf_projects
  DROP CONSTRAINT IF EXISTS tf_projects_instructions_check;

ALTER TABLE {{schema}}.tf_conversation_parts
  DROP CONSTRAINT IF EXISTS tf_conversation_parts_layout,
  ADD CONSTRAINT tf_conversation_parts_layout CHECK (
    layout IS NULL OR (
      kind = 'layout'
      AND jsonb_typeof(layout) = 'object'
      AND layout->>'protocol' = 'a2ui/1.0'
      AND layout->>'placement' IN ('chat', 'canvas')
      AND jsonb_typeof(layout->'messages') = 'array'
    )
  ),
  DROP CONSTRAINT IF EXISTS tf_conversation_parts_layout_action,
  ADD CONSTRAINT tf_conversation_parts_layout_action CHECK (
    layout_action IS NULL OR (
      kind = 'layout-action'
      AND jsonb_typeof(layout_action) = 'object'
      AND layout_action ?& ARRAY['messageId', 'name', 'sourceComponentId']
    )
  ),
  DROP CONSTRAINT IF EXISTS tf_conversation_parts_kind_check,
  ADD CONSTRAINT tf_conversation_parts_kind_check CHECK (
    ((kind = 'text'::text) AND (text IS NOT NULL) AND (attachment_id IS NULL) AND (request_id IS NULL) AND (response_id IS NULL) AND (approval_id IS NULL) AND (file_id IS NULL) AND (google_file IS NULL) AND (skill_id IS NULL) AND (compaction_id IS NULL) AND (code_session_id IS NULL))
    OR ((kind = 'attachment'::text) AND (text IS NULL) AND (attachment_id IS NOT NULL) AND (request_id IS NULL) AND (response_id IS NULL) AND (approval_id IS NULL) AND (file_id IS NULL) AND (google_file IS NULL) AND (skill_id IS NULL) AND (compaction_id IS NULL) AND (code_session_id IS NULL))
    OR ((kind = 'request'::text) AND (text IS NULL) AND (attachment_id IS NULL) AND (request_id IS NOT NULL) AND (response_id IS NULL) AND (approval_id IS NULL) AND (file_id IS NULL) AND (google_file IS NULL) AND (skill_id IS NULL) AND (compaction_id IS NULL) AND (code_session_id IS NULL))
    OR ((kind = 'response'::text) AND (text IS NULL) AND (attachment_id IS NULL) AND (request_id IS NULL) AND (response_id IS NOT NULL) AND (approval_id IS NULL) AND (file_id IS NULL) AND (google_file IS NULL) AND (skill_id IS NULL) AND (compaction_id IS NULL) AND (code_session_id IS NULL))
    OR ((kind = ANY (ARRAY['approval'::text, 'approval-resolution'::text])) AND (text IS NULL) AND (attachment_id IS NULL) AND (request_id IS NULL) AND (response_id IS NULL) AND (approval_id IS NOT NULL) AND (file_id IS NULL) AND (google_file IS NULL) AND (skill_id IS NULL) AND (compaction_id IS NULL) AND (code_session_id IS NULL))
    OR ((kind = 'file'::text) AND (text IS NULL) AND (attachment_id IS NULL) AND (request_id IS NULL) AND (response_id IS NULL) AND (approval_id IS NULL) AND (file_id IS NOT NULL) AND (google_file IS NULL) AND (skill_id IS NULL) AND (compaction_id IS NULL) AND (code_session_id IS NULL))
    OR ((kind = 'google-file'::text) AND (text IS NULL) AND (attachment_id IS NULL) AND (request_id IS NULL) AND (response_id IS NULL) AND (approval_id IS NULL) AND (file_id IS NULL) AND (google_file IS NOT NULL) AND (skill_id IS NULL) AND (compaction_id IS NULL) AND (code_session_id IS NULL) AND (jsonb_typeof(google_file) = 'object'::text) AND (google_file ?& ARRAY['fileId'::text, 'integrationId'::text, 'accountId'::text, 'generation'::text, 'name'::text, 'mimeType'::text]) AND (octet_length((google_file)::text) <= 4096))
    OR ((kind = ANY (ARRAY['skill'::text, 'skill-use'::text])) AND (text IS NULL) AND (attachment_id IS NULL) AND (request_id IS NULL) AND (response_id IS NULL) AND (approval_id IS NULL) AND (file_id IS NULL) AND (google_file IS NULL) AND (skill_id IS NOT NULL) AND (compaction_id IS NULL) AND (code_session_id IS NULL))
    OR ((kind = 'compact'::text) AND (attachment_id IS NULL) AND (request_id IS NULL) AND (response_id IS NULL) AND (approval_id IS NULL) AND (file_id IS NULL) AND (google_file IS NULL) AND (skill_id IS NULL) AND (code_session_id IS NULL) AND ((text IS NULL) OR (compaction_id IS NULL)))
    OR ((kind = 'compaction'::text) AND (text IS NULL) AND (attachment_id IS NULL) AND (request_id IS NULL) AND (response_id IS NULL) AND (approval_id IS NULL) AND (file_id IS NULL) AND (google_file IS NULL) AND (skill_id IS NULL) AND (compaction_id IS NOT NULL) AND (code_session_id IS NULL))
    OR ((kind = 'layout'::text) AND (text IS NOT NULL) AND (layout IS NOT NULL) AND (attachment_id IS NULL) AND (request_id IS NULL) AND (response_id IS NULL) AND (approval_id IS NULL) AND (file_id IS NULL) AND (google_file IS NULL) AND (skill_id IS NULL) AND (compaction_id IS NULL) AND (code_session_id IS NULL))
    OR ((kind = 'layout-action'::text) AND (text IS NULL) AND (layout IS NULL) AND (layout_action IS NOT NULL) AND (attachment_id IS NULL) AND (request_id IS NULL) AND (response_id IS NULL) AND (approval_id IS NULL) AND (file_id IS NULL) AND (google_file IS NULL) AND (skill_id IS NULL) AND (compaction_id IS NULL) AND (code_session_id IS NULL))
    OR ((kind = 'code-session'::text) AND (text IS NULL) AND (layout IS NULL) AND (layout_action IS NULL) AND (attachment_id IS NULL) AND (request_id IS NULL) AND (response_id IS NULL) AND (approval_id IS NULL) AND (file_id IS NULL) AND (google_file IS NULL) AND (skill_id IS NULL) AND (compaction_id IS NULL) AND (code_session_id IS NOT NULL))
  );

ALTER TABLE {{schema}}.tf_task_origin_updates
  DROP CONSTRAINT IF EXISTS tf_task_origin_updates_summary_check;

ALTER TABLE {{schema}}.tf_workflow_failure_notifications
  DROP CONSTRAINT IF EXISTS tf_workflow_failure_notifications_summary_check;


ALTER TABLE {{schema}}.tf_file_versions
  DROP CONSTRAINT IF EXISTS tf_file_versions_size_check,
  ADD CONSTRAINT tf_file_versions_size_check CHECK (size >= 1);

ALTER TABLE {{schema}}.tf_api_calls
  DROP CONSTRAINT IF EXISTS tf_api_calls_redacted_url_check,
  DROP CONSTRAINT IF EXISTS tf_api_calls_request_check,
  DROP CONSTRAINT IF EXISTS tf_api_calls_purpose_check,
  DROP CONSTRAINT IF EXISTS tf_api_calls_timeout_ms_check,
  ADD CONSTRAINT tf_api_calls_timeout_ms_check CHECK (timeout_ms >= 1000);

ALTER TABLE {{schema}}.tf_api_call_decisions
  DROP CONSTRAINT IF EXISTS tf_api_call_decisions_reason_check;

ALTER TABLE {{schema}}.tf_mcp_integrations
  DROP CONSTRAINT IF EXISTS tf_mcp_integrations_package_check,
  ADD CONSTRAINT tf_mcp_integrations_package_check CHECK (package IS NULL OR jsonb_typeof(package) = 'object'),
  DROP CONSTRAINT IF EXISTS tf_mcp_integrations_egress_check,
  ADD CONSTRAINT tf_mcp_integrations_egress_check CHECK (egress IS NULL OR jsonb_typeof(egress) = 'array');

ALTER TABLE {{schema}}.tf_row_thread_items
  DROP CONSTRAINT IF EXISTS tf_row_thread_items_body_check,
  ADD CONSTRAINT tf_row_thread_items_body_check CHECK (char_length(body) >= 1),
  DROP CONSTRAINT IF EXISTS tf_row_thread_items_mentions_check;

ALTER TABLE {{schema}}.tf_agent_assignment_limits
  DROP CONSTRAINT IF EXISTS tf_agent_assignment_limits_concurrent_check,
  ADD CONSTRAINT tf_agent_assignment_limits_concurrent_check CHECK (concurrent >= 1),
  DROP CONSTRAINT IF EXISTS tf_agent_assignment_limits_daily_runs_check,
  ADD CONSTRAINT tf_agent_assignment_limits_daily_runs_check CHECK (daily_runs >= 1);

ALTER TABLE {{schema}}.tf_workspace_assignment_limits
  DROP CONSTRAINT IF EXISTS tf_workspace_assignment_limits_concurrent_check,
  ADD CONSTRAINT tf_workspace_assignment_limits_concurrent_check CHECK (concurrent >= 1);

ALTER TABLE {{schema}}.tf_follow_ups
  DROP CONSTRAINT IF EXISTS tf_follow_ups_instruction_check,
  ADD CONSTRAINT tf_follow_ups_instruction_check CHECK (length(instruction) >= 1),
  DROP CONSTRAINT IF EXISTS tf_follow_ups_chain_depth_check,
  ADD CONSTRAINT tf_follow_ups_chain_depth_check CHECK (chain_depth >= 1);

DO $$
DECLARE
  constraint_name text;
BEGIN
  FOR constraint_name IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = '{{schema}}.tf_follow_ups'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%chain_started_at%'
  LOOP
    EXECUTE format('ALTER TABLE {{schema}}.tf_follow_ups DROP CONSTRAINT %I', constraint_name);
  END LOOP;
END
$$;

ALTER TABLE {{schema}}.tf_secrets
  DROP CONSTRAINT IF EXISTS tf_secrets_name_check,
  ADD CONSTRAINT tf_secrets_name_check CHECK (char_length(name) >= 1);

ALTER TABLE {{schema}}.tf_secret_destinations
  DROP CONSTRAINT IF EXISTS tf_secret_destinations_value_check,
  ADD CONSTRAINT tf_secret_destinations_value_check CHECK (char_length(value) >= 1);

ALTER TABLE {{schema}}.tf_secret_requests
  DROP CONSTRAINT IF EXISTS tf_secret_requests_purpose_check,
  ADD CONSTRAINT tf_secret_requests_purpose_check CHECK (char_length(purpose) >= 1),
  DROP CONSTRAINT IF EXISTS tf_secret_requests_decline_reason_check;

ALTER TABLE {{schema}}.tf_knowledge_revisions
  DROP CONSTRAINT IF EXISTS tf_knowledge_revisions_original_bytes_check,
  ADD CONSTRAINT tf_knowledge_revisions_original_bytes_check CHECK (original_bytes >= 1),
  DROP CONSTRAINT IF EXISTS tf_knowledge_revisions_sources_check,
  ADD CONSTRAINT tf_knowledge_revisions_sources_check CHECK (jsonb_typeof(sources) = 'array');

ALTER TABLE {{schema}}.tf_knowledge_publications
  DROP CONSTRAINT IF EXISTS tf_knowledge_publications_markdown_check,
  ADD CONSTRAINT tf_knowledge_publications_markdown_check CHECK (octet_length(markdown) >= 1),
  DROP CONSTRAINT IF EXISTS tf_knowledge_publications_pages_check,
  ADD CONSTRAINT tf_knowledge_publications_pages_check CHECK (pages >= 0),
  DROP CONSTRAINT IF EXISTS tf_knowledge_publications_tokens_check,
  ADD CONSTRAINT tf_knowledge_publications_tokens_check CHECK (tokens >= 1),
  DROP CONSTRAINT IF EXISTS tf_knowledge_publications_chunk_count_check,
  ADD CONSTRAINT tf_knowledge_publications_chunk_count_check CHECK (chunk_count >= 1);

ALTER TABLE {{schema}}.tf_knowledge_chunks
  DROP CONSTRAINT IF EXISTS tf_knowledge_chunks_ordinal_check,
  ADD CONSTRAINT tf_knowledge_chunks_ordinal_check CHECK (ordinal >= 0);

ALTER TABLE {{schema}}.tf_knowledge_note_originals
  DROP CONSTRAINT IF EXISTS tf_knowledge_note_originals_bytes_check,
  ADD CONSTRAINT tf_knowledge_note_originals_bytes_check CHECK (octet_length(bytes) >= 1);

ALTER TABLE {{schema}}.tf_knowledge_google_originals
  DROP CONSTRAINT IF EXISTS tf_knowledge_google_originals_bytes_check,
  ADD CONSTRAINT tf_knowledge_google_originals_bytes_check CHECK (octet_length(bytes) >= 1),
  DROP CONSTRAINT IF EXISTS tf_knowledge_google_originals_normalized_content_check;

ALTER TABLE {{schema}}.tf_knowledge_conversation_revisions
  DROP CONSTRAINT IF EXISTS tf_knowledge_conversation_revisions_original_text_check,
  ADD CONSTRAINT tf_knowledge_conversation_revisions_original_text_check CHECK (octet_length(original_text) >= 1);

-- Deleting a chat only hid it: its messages, files and working data stayed forever, although people are told they go
-- after 30 days. These functions erase one chat that was deleted over 30 days ago. The chat and its turns stay as empty
-- rows so credit usage and records of actions still have something to point at, with the text people wrote blanked.
--
-- Erasing takes two calls because stored bytes live outside the database. `tf_erase_conversation_files` stops new use
-- of the chat's files and lists what to remove from storage; `tf_erase_conversation` then removes the rows. Both check
-- the 30 days themselves and can be repeated, so an interrupted run can start again.
--
-- The access lists of the chat are folded into one row per turn and kept. Anything made from the chat stays hidden from
-- people who could not see the chat's sources.
ALTER TABLE {{schema}}.tf_conversations ADD COLUMN erased_at timestamptz;
ALTER TABLE {{schema}}.tf_conversation_turns ADD COLUMN erased_at timestamptz;
ALTER TABLE {{schema}}.tf_conversation_turns ALTER COLUMN source_message_id DROP NOT NULL;
ALTER TABLE {{schema}}.tf_conversation_turns
  ADD CONSTRAINT tf_conversation_turns_source_check CHECK (erased_at IS NOT NULL OR source_message_id IS NOT NULL);
ALTER TABLE {{schema}}.tf_conversation_turns DROP CONSTRAINT tf_conversation_turns_check;
ALTER TABLE {{schema}}.tf_conversation_turns ADD CONSTRAINT tf_conversation_turns_check
  CHECK (erased_at IS NOT NULL OR (status = 'completed') = (response_message_id IS NOT NULL));

CREATE INDEX tf_conversations_erasable ON {{schema}}.tf_conversations (id) WHERE deleted_at IS NOT NULL AND erased_at IS NULL;
CREATE INDEX tf_row_attachments_chat ON {{schema}}.tf_row_attachments (chat_attachment_id) WHERE chat_attachment_id IS NOT NULL;
CREATE INDEX tf_conversation_attachments_message ON {{schema}}.tf_conversation_attachments (conversation_id, message_id) WHERE message_id IS NOT NULL;
CREATE INDEX tf_internal_conversations_origin ON {{schema}}.tf_internal_conversations (origin_conversation_id) WHERE origin_conversation_id IS NOT NULL;
CREATE INDEX tf_internal_publications_message ON {{schema}}.tf_internal_publications (conversation_id, message_id);
CREATE INDEX tf_knowledge_conversation_revisions_message ON {{schema}}.tf_knowledge_conversation_revisions (coverage_message_id);
CREATE INDEX tf_conversation_execution_steps_attempt ON {{schema}}.tf_conversation_execution_steps (plan_attempt_id) WHERE plan_attempt_id IS NOT NULL;
CREATE INDEX tf_conversation_turns_plan ON {{schema}}.tf_conversation_turns (plan_id) WHERE plan_id IS NOT NULL;
CREATE INDEX tf_conversation_parts_request ON {{schema}}.tf_conversation_parts (request_id) WHERE request_id IS NOT NULL;
CREATE INDEX tf_conversation_parts_response ON {{schema}}.tf_conversation_parts (response_id) WHERE response_id IS NOT NULL;
CREATE INDEX tf_conversation_parts_approval ON {{schema}}.tf_conversation_parts (approval_id) WHERE approval_id IS NOT NULL;
CREATE INDEX tf_conversation_parts_compaction ON {{schema}}.tf_conversation_parts (compaction_id) WHERE compaction_id IS NOT NULL;
CREATE INDEX tf_conversation_responses_command ON {{schema}}.tf_conversation_responses (membership_id, command_id);
CREATE INDEX tf_conversation_commands_chat ON {{schema}}.tf_conversation_commands (conversation_id);
CREATE INDEX tf_conversation_compactions_previous ON {{schema}}.tf_conversation_compactions (previous_id) WHERE previous_id IS NOT NULL;
CREATE INDEX tf_conversation_context_cleanups_compaction ON {{schema}}.tf_conversation_context_cleanups (conversation_id, compaction_id);
CREATE INDEX tf_conversation_maintenance_compaction ON {{schema}}.tf_conversation_maintenance (compaction_id) WHERE compaction_id IS NOT NULL;
CREATE INDEX tf_conversation_maintenance_commands_chat ON {{schema}}.tf_conversation_maintenance_commands (conversation_id);
CREATE INDEX tf_execution_jobs_area ON {{schema}}.tf_execution_jobs (area_id);
CREATE INDEX tf_execution_manifests_parent ON {{schema}}.tf_execution_manifests (area_id, parent_id);
CREATE INDEX tf_execution_manifest_files_object ON {{schema}}.tf_execution_manifest_files (area_id, object_id);
CREATE INDEX tf_execution_outbox_area ON {{schema}}.tf_execution_outbox (area_id);
CREATE INDEX tf_execution_outbox_job ON {{schema}}.tf_execution_outbox (job_id) WHERE job_id IS NOT NULL;
CREATE INDEX tf_execution_outbox_object ON {{schema}}.tf_execution_outbox (object_id) WHERE object_id IS NOT NULL;
CREATE INDEX tf_github_batches_chat ON {{schema}}.tf_github_batches (conversation_id) WHERE conversation_id IS NOT NULL;
CREATE INDEX tf_google_proposals_command ON {{schema}}.tf_google_proposals (command_id);
CREATE INDEX tf_atlassian_proposals_command ON {{schema}}.tf_atlassian_proposals (command_id);
CREATE INDEX tf_table_blocked_reports_chat ON {{schema}}.tf_table_blocked_reports (conversation_id);
CREATE INDEX tf_mcp_actions_chat ON {{schema}}.tf_mcp_actions ((origin->>'conversationId')) WHERE (origin->>'conversationId') IS NOT NULL;
CREATE INDEX tf_mcp_reconciliations_action ON {{schema}}.tf_mcp_reconciliations (action_id);
CREATE INDEX tf_secret_requests_chat ON {{schema}}.tf_secret_requests ((origin->>'conversationId')) WHERE (origin->>'conversationId') IS NOT NULL;
CREATE INDEX tf_skill_invocations_scope ON {{schema}}.tf_skill_invocations ((scope->>'id'));

-- A finished record normally cannot change. These allow one more change: blanking the text of an erased chat.
CREATE OR REPLACE FUNCTION {{schema}}.tf_api_call_transition() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE
  decided text;
  allowed boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> (CASE WHEN NEW.method IN ('GET', 'HEAD') THEN 'sending' ELSE 'awaiting-approval' END)
      OR NEW.claimed_at IS NOT NULL OR NEW.completed_at IS NOT NULL THEN
      RAISE EXCEPTION 'API call must start sending or awaiting approval';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.id <> OLD.id OR NEW.membership_id <> OLD.membership_id OR NEW.method <> OLD.method
    OR NEW.digest IS DISTINCT FROM OLD.digest OR NEW.expires_at IS DISTINCT FROM OLD.expires_at
    OR NEW.secrets <> OLD.secrets OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'API call is immutable';
  END IF;
  IF NEW.status = OLD.status THEN
    IF OLD.status NOT IN ('awaiting-approval', 'sending') OR NEW.claimed_at IS DISTINCT FROM OLD.claimed_at THEN
      IF to_jsonb(NEW) - ARRAY['request','purpose','file_name','redacted_url']
        = to_jsonb(OLD) - ARRAY['request','purpose','file_name','redacted_url'] THEN
        IF EXISTS (SELECT 1 FROM {{schema}}.tf_conversations WHERE id = OLD.conversation_id AND erased_at IS NOT NULL) THEN
          RETURN NEW;
        END IF;
      END IF;
      RAISE EXCEPTION 'API call is final';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.status NOT IN ('awaiting-approval', 'sending') THEN
    RAISE EXCEPTION 'API call is final';
  END IF;
  SELECT decision INTO decided FROM {{schema}}.tf_api_call_decisions WHERE call_id = OLD.id AND digest = OLD.digest;
  IF NEW.status = 'sending' THEN
    allowed := decided IS NOT DISTINCT FROM 'approve' OR (
      NOT EXISTS (SELECT 1 FROM {{schema}}.tf_api_call_decisions WHERE call_id = OLD.id)
      AND EXISTS (SELECT 1 FROM {{schema}}.tf_action_review WHERE id = 1 AND mode = 'auto')
    );
    IF OLD.status <> 'awaiting-approval' OR NOT allowed
      OR OLD.expires_at <= clock_timestamp() OR NEW.claimed_at IS NULL THEN
      RAISE EXCEPTION 'API call is not approved';
    END IF;
  ELSIF NEW.status = 'rejected' THEN
    IF OLD.status <> 'awaiting-approval' OR decided IS DISTINCT FROM 'reject' THEN
      RAISE EXCEPTION 'API call was not rejected';
    END IF;
  ELSIF NEW.status = 'expired' THEN
    IF OLD.status <> 'awaiting-approval' OR OLD.expires_at > clock_timestamp() THEN
      RAISE EXCEPTION 'API call has not expired';
    END IF;
  ELSIF NEW.status IN ('sent', 'failed', 'conflict', 'outcome-unknown') THEN
    IF OLD.status <> 'sending' THEN
      RAISE EXCEPTION 'API call was not sending';
    END IF;
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION {{schema}}.tf_api_call_transition() FROM PUBLIC;

CREATE OR REPLACE FUNCTION {{schema}}.tf_github_action_transition() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF OLD.status <> 'unknown' OR NEW.batch_id <> OLD.batch_id OR NEW.ordinal <> OLD.ordinal OR NEW.claimed_at <> OLD.claimed_at THEN
    IF to_jsonb(NEW) - ARRAY['result','reconciliation'] = to_jsonb(OLD) - ARRAY['result','reconciliation'] THEN
      IF EXISTS (SELECT 1 FROM {{schema}}.tf_github_batches b JOIN {{schema}}.tf_conversations c ON c.id = b.conversation_id
        WHERE b.id = OLD.batch_id AND c.erased_at IS NOT NULL) THEN
        RETURN NEW;
      END IF;
    END IF;
    RAISE EXCEPTION 'GitHub receipt is immutable after resolution';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION {{schema}}.tf_github_action_transition() FROM PUBLIC;

CREATE OR REPLACE FUNCTION {{schema}}.tf_atlassian_receipt_transition() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF OLD.status <> 'executing' OR NEW.status = 'executing' THEN
    IF to_jsonb(NEW) - 'result' = to_jsonb(OLD) - 'result' THEN
      IF EXISTS (SELECT 1 FROM {{schema}}.tf_atlassian_proposals p
        JOIN {{schema}}.tf_conversation_tool_calls t ON t.id = p.command_id
        JOIN {{schema}}.tf_conversations c ON c.id = t.conversation_id
        WHERE p.id = OLD.proposal_id AND c.erased_at IS NOT NULL) THEN
        RETURN NEW;
      END IF;
    END IF;
    RAISE EXCEPTION 'Receipt is terminal';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION {{schema}}.tf_atlassian_receipt_transition() FROM PUBLIC;

CREATE OR REPLACE FUNCTION {{schema}}.tf_google_receipt_transition() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF OLD.status <> 'executing' OR NEW.status = 'executing' THEN
    IF to_jsonb(NEW) - 'result' = to_jsonb(OLD) - 'result' THEN
      IF EXISTS (SELECT 1 FROM {{schema}}.tf_google_proposals p
        JOIN {{schema}}.tf_conversation_tool_calls t ON t.id = p.command_id
        JOIN {{schema}}.tf_conversations c ON c.id = t.conversation_id
        WHERE p.id = OLD.proposal_id AND c.erased_at IS NOT NULL) THEN
        RETURN NEW;
      END IF;
    END IF;
    RAISE EXCEPTION 'Receipt is terminal';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION {{schema}}.tf_google_receipt_transition() FROM PUBLIC;

-- What decides access stays; web addresses and proofs of single reads, which only a live chat needs, go.
CREATE FUNCTION {{schema}}.tf_erase_source_text(sources jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $$
  SELECT COALESCE(jsonb_agg(CASE
      WHEN entry->>'kind' = 'github-personal' AND COALESCE(entry->>'origin', 'chat') = 'chat' THEN entry - 'proof'
      WHEN entry->>'kind' = 'github-source' AND entry#>>'{investigation,origin,kind}' = 'chat' THEN entry - 'readProof'
      ELSE entry END ORDER BY position) FILTER (WHERE entry->>'kind' IS DISTINCT FROM 'public-web'), '[]')
  FROM jsonb_array_elements(CASE WHEN jsonb_typeof(sources) = 'array' THEN sources ELSE '[]' END)
    WITH ORDINALITY AS listed(entry, position)
$$;
REVOKE ALL ON FUNCTION {{schema}}.tf_erase_source_text(jsonb) FROM PUBLIC;

CREATE FUNCTION {{schema}}.tf_lock_erasable_conversation(target uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(n.nspname::text, 209871))
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.oid = '{{schema}}.tf_conversations'::regclass;
  PERFORM 1 FROM {{schema}}.tf_conversations
  WHERE id = target AND deleted_at < clock_timestamp() - interval '30 days' AND erased_at IS NULL FOR UPDATE;
  -- A code session step that is still running writes its text when it ends, at most 8 hours after it started.
  RETURN FOUND AND NOT EXISTS (SELECT 1 FROM {{schema}}.tf_code_sessions s
    WHERE s.origin_conversation_id = target AND s.row_id IS NULL AND (s.updated_at > clock_timestamp() - interval '1 day'
      OR EXISTS (SELECT 1 FROM {{schema}}.tf_code_session_requests r
        WHERE r.session_id = s.id AND r.answered_at > clock_timestamp() - interval '1 day')));
END
$$;
REVOKE ALL ON FUNCTION {{schema}}.tf_lock_erasable_conversation(uuid) FROM PUBLIC;

-- Sending a file also lists it in Files. These are the listed files of a chat that nobody has changed or used since.
-- Opening one is not a use, and neither is a list of files that includes it (`read` is null). A record that names a file in a way this does not know must be added here.
CREATE FUNCTION {{schema}}.tf_unused_conversation_files(target uuid) RETURNS uuid[]
LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE
  unused uuid[];
  used uuid[];
  place record;
BEGIN
  SELECT COALESCE(array_agg(f.id), '{}') INTO unused
  FROM {{schema}}.tf_files f JOIN {{schema}}.tf_conversation_attachments a ON a.id = f.id
  WHERE a.conversation_id = target AND f.deleting_at IS NULL AND f.object_owner = 'attachment'
    AND f.object_key = a.object_key AND f.parent_id IS NULL AND f.name = btrim(a.filename)
    AND COALESCE(f.modified_at < f.created_at + interval '1 second', true)
    AND NOT EXISTS (SELECT 1 FROM {{schema}}.tf_file_versions v WHERE v.file_id = f.id AND v.version > 1)
    AND NOT EXISTS (SELECT 1 FROM {{schema}}.tf_file_grants g WHERE g.item_id = f.id)
    AND NOT EXISTS (SELECT 1 FROM {{schema}}.tf_conversation_parts p WHERE p.file_id = f.id)
    AND NOT EXISTS (SELECT 1 FROM {{schema}}.tf_table_execution_files e WHERE e.file_id = f.id)
    AND NOT EXISTS (SELECT 1 FROM {{schema}}.tf_project_knowledge k
      WHERE k.removed_at IS NULL AND ('x' || replace(k.id::text, '-', ''))::bit(128) =
        ('x' || replace(f.id::text, '-', ''))::bit(128) # (
          ('x' || left(encode(sha256(convert_to('tulipfarm-project-file:' || k.project_id, 'UTF8')), 'hex'), 32))::bit(128)
          & X'ffffffffffff0fff3fffffffffffffff'));
  FOR place IN
    SELECT format('SELECT jsonb_path_query(%s, ''$.** ? (!(@.read == null)).%s'') #>> ''{}'' AS id FROM {{schema}}.%I',
      p.value, p.key, p.name) AS listing
    FROM (
      SELECT c.relname, quote_ident(a.attname), 'fileId'
      FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid
      WHERE c.relnamespace = (SELECT relnamespace FROM pg_class WHERE oid = '{{schema}}.tf_files'::regclass)
        AND c.relkind = 'r' AND NOT a.attisdropped AND a.atttypid = 'jsonb'::regtype AND a.attname = 'sources'
      UNION ALL VALUES
        ('tf_conversation_execution_steps', 'output->''sources''', 'fileId'),
        ('tf_knowledge_revisions', 'original', 'fileId'),
        ('tf_social_revisions', 'payload', 'fileId'),
        ('tf_system_package_installations', 'bindings', 'id'),
        ('tf_workspace_skill_revisions', 'definition->''sources''', 'fileId')
    ) p(name, value, key)
    UNION ALL
    SELECT format('SELECT jsonb_path_query(%I, ''$.**.fileId'') #>> ''{}'' AS id FROM {{schema}}.%I WHERE conversation_id <> %L',
      p.value, p.name, target)
    FROM (VALUES ('tf_conversation_parts', 'layout'), ('tf_chat_authoring_drafts', 'proposal')) p(name, value)
    UNION ALL
    SELECT 'SELECT jsonb_path_query(e.effect, ''$.**.fileIds[*]'') #>> ''{}'' AS id
      FROM {{schema}}.tf_table_proposal_effects e JOIN {{schema}}.tf_table_proposals p ON p.id = e.proposal_id
      WHERE p.expires_at > clock_timestamp()'
    UNION ALL
    SELECT format('SELECT unnest(%s)::text AS id FROM {{schema}}.%I',
      string_agg(CASE WHEN a.atttypid = 'uuid'::regtype THEN format('ARRAY[%I]', a.attname)
        ELSE format('COALESCE(%I, ''{}'')', a.attname) END, ' || '), c.relname)
    FROM {{schema}}.tf_table_generations g
    JOIN pg_class c ON c.relname = g.physical_table AND c.relkind = 'r'
      AND c.relnamespace = (SELECT relnamespace FROM pg_class WHERE oid = '{{schema}}.tf_files'::regclass)
    JOIN pg_attribute a ON a.attrelid = c.oid AND NOT a.attisdropped
      AND a.atttypid IN ('uuid'::regtype, 'uuid[]'::regtype)
    GROUP BY c.relname
    UNION ALL
    SELECT 'SELECT jsonb_path_query(jsonb_build_array(before_values, values), ''$.** ? (@.type() == "string")'') #>> ''{}'' AS id
      FROM {{schema}}.tf_table_row_history_data WHERE recoverable_until > clock_timestamp()'
  LOOP
    EXIT WHEN unused = '{}';
    EXECUTE format('SELECT COALESCE(array_agg(DISTINCT u), ''{}'') FROM unnest($1) u JOIN (%s) named ON named.id = u::text',
      place.listing) INTO used USING unused;
    SELECT COALESCE(array_agg(u), '{}') INTO unused FROM unnest(unused) u WHERE u <> ALL(used);
  END LOOP;
  RETURN unused;
END
$$;
REVOKE ALL ON FUNCTION {{schema}}.tf_unused_conversation_files(uuid) FROM PUBLIC;

-- `copied` names the table-row attachments whose bytes were already copied out of the chat.
CREATE FUNCTION {{schema}}.tf_erase_conversation_files(target uuid, copied uuid[]) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF NOT {{schema}}.tf_lock_erasable_conversation(target) THEN
    RETURN NULL;
  END IF;
  UPDATE {{schema}}.tf_row_attachments r SET object_key = r.id, chat_attachment_id = NULL
  FROM {{schema}}.tf_conversation_attachments a
  WHERE r.id = ANY(copied) AND a.id = r.chat_attachment_id AND a.conversation_id = target;
  IF EXISTS (SELECT 1 FROM {{schema}}.tf_row_attachments r
    JOIN {{schema}}.tf_conversation_attachments a ON a.id = r.chat_attachment_id WHERE a.conversation_id = target) THEN
    RAISE EXCEPTION 'a table row still uses a file of this chat' USING ERRCODE = '55000';
  END IF;
  UPDATE {{schema}}.tf_files SET deleting_at = clock_timestamp()
  WHERE id = ANY({{schema}}.tf_unused_conversation_files(target));
  UPDATE {{schema}}.tf_conversation_attachments SET state = 'abandoned', message_id = NULL
  WHERE conversation_id = target AND state <> 'abandoned';
  RETURN jsonb_build_object(
    'copies', (SELECT COALESCE(jsonb_agg(c.id), '[]') FROM unnest(copied) AS c(id)
      WHERE NOT EXISTS (SELECT 1 FROM {{schema}}.tf_row_attachments r WHERE r.id = c.id)),
    'attachments', (SELECT COALESCE(jsonb_agg(a.object_key), '[]') FROM {{schema}}.tf_conversation_attachments a
      WHERE a.conversation_id = target AND NOT EXISTS (SELECT 1 FROM {{schema}}.tf_files f
        WHERE f.id = a.id AND f.deleting_at IS NULL AND (f.object_owner = 'attachment' OR EXISTS (
          SELECT 1 FROM {{schema}}.tf_file_versions v WHERE v.file_id = f.id AND v.object_owner = 'attachment')))),
    'documents', (SELECT COALESCE(jsonb_agg(d.html_object_key), '[]') FROM {{schema}}.tf_agent_plan_documents d
      JOIN {{schema}}.tf_agent_plans p ON p.id = d.plan_id
      WHERE p.conversation_id = target AND d.html_object_key IS NOT NULL),
    'sandbox', (SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'areaId', o.area_id, 'objectId', o.id, 'size', o.size, 'sha256', o.sha256)), '[]')
      FROM {{schema}}.tf_execution_objects o JOIN {{schema}}.tf_execution_areas e ON e.id = o.area_id
      WHERE e.conversation_id = target));
END
$$;
REVOKE ALL ON FUNCTION {{schema}}.tf_erase_conversation_files(uuid, uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION {{schema}}.tf_erase_conversation_files(uuid, uuid[]) TO {{runtime}};

CREATE FUNCTION {{schema}}.tf_erase_conversation(target uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  turns uuid[];
  calls uuid[];
  plans uuid[];
  attempts uuid[];
  areas uuid[];
  jobs uuid[];
  internals uuid[];
  maintenance uuid[];
  drafts uuid[];
  sessions uuid[];
  folded jsonb;
BEGIN
  IF NOT {{schema}}.tf_lock_erasable_conversation(target) THEN
    RETURN false;
  END IF;
  IF EXISTS (SELECT 1 FROM {{schema}}.tf_conversation_attachments a WHERE a.conversation_id = target
    AND (a.state <> 'abandoned' OR EXISTS (SELECT 1 FROM {{schema}}.tf_row_attachments r WHERE r.chat_attachment_id = a.id))) THEN
    RAISE EXCEPTION 'files of this chat are still in use' USING ERRCODE = '55000';
  END IF;
  UPDATE {{schema}}.tf_conversations SET erased_at = clock_timestamp(), title = 'Deleted chat' WHERE id = target;

  SELECT COALESCE(array_agg(id), '{}') INTO turns FROM {{schema}}.tf_conversation_turns WHERE conversation_id = target;
  SELECT COALESCE(array_agg(id), '{}') INTO calls FROM {{schema}}.tf_conversation_tool_calls WHERE turn_id = ANY(turns);
  SELECT COALESCE(array_agg(id), '{}') INTO plans FROM {{schema}}.tf_agent_plans WHERE conversation_id = target;
  SELECT COALESCE(array_agg(id), '{}') INTO attempts FROM {{schema}}.tf_agent_plan_attempts WHERE plan_id = ANY(plans);
  SELECT COALESCE(array_agg(id), '{}') INTO areas FROM {{schema}}.tf_execution_areas WHERE conversation_id = target;
  SELECT COALESCE(array_agg(id), '{}') INTO jobs FROM {{schema}}.tf_execution_jobs WHERE area_id = ANY(areas);
  SELECT COALESCE(array_agg(id), '{}') INTO internals FROM {{schema}}.tf_internal_conversations
  WHERE origin_conversation_id = target;
  SELECT COALESCE(array_agg(id), '{}') INTO maintenance FROM {{schema}}.tf_conversation_maintenance
  WHERE conversation_id = target;
  -- A saved skill, workflow or agent still takes its access list from the draft it was saved from.
  SELECT COALESCE(array_agg(d.id), '{}') INTO drafts FROM {{schema}}.tf_chat_authoring_drafts d
  JOIN {{schema}}.tf_chat_authoring_decisions c ON c.draft_id = d.id
  WHERE d.id = ANY(calls) AND c.outcome->>'kind' IN ('skill', 'workflow', 'agent');

  SELECT COALESCE(jsonb_object_agg(turn_id, sources), '{}') INTO folded FROM (
    SELECT turn_id, jsonb_agg(DISTINCT entry) AS sources FROM (
      SELECT turn_id, sources FROM {{schema}}.tf_conversation_model_sources WHERE turn_id = ANY(turns)
      UNION ALL SELECT turn_id, sources FROM {{schema}}.tf_conversation_execution_steps WHERE turn_id = ANY(turns)
      UNION ALL SELECT turn_id, output->'sources' FROM {{schema}}.tf_conversation_execution_steps WHERE turn_id = ANY(turns)
      UNION ALL SELECT turn_id, sources FROM {{schema}}.tf_conversation_results WHERE turn_id = ANY(turns)
    ) listed, jsonb_array_elements({{schema}}.tf_erase_source_text(sources)) AS entry
    GROUP BY turn_id
  ) merged;
  DELETE FROM {{schema}}.tf_conversation_model_sources WHERE turn_id = ANY(turns);
  INSERT INTO {{schema}}.tf_conversation_model_sources (turn_id, epoch, step, sources)
  SELECT key::uuid, 0, 0, value FROM jsonb_each(folded);

  UPDATE {{schema}}.tf_mcp_receipts r SET result = CASE WHEN r.result IS NOT NULL THEN '{}'::jsonb END,
    sources = {{schema}}.tf_erase_source_text(r.sources)
  FROM {{schema}}.tf_mcp_actions a
  WHERE a.id = r.action_id AND a.origin->>'kind' = 'private-chat' AND a.origin->>'conversationId' = target::text;
  UPDATE {{schema}}.tf_mcp_reconciliations r SET notes = '' FROM {{schema}}.tf_mcp_actions a
  WHERE a.id = r.action_id AND a.origin->>'kind' = 'private-chat' AND a.origin->>'conversationId' = target::text;
  UPDATE {{schema}}.tf_mcp_actions SET arguments = '{}', sources = {{schema}}.tf_erase_source_text(sources)
  WHERE origin->>'kind' = 'private-chat' AND origin->>'conversationId' = target::text;
  UPDATE {{schema}}.tf_secret_requests SET purpose = 'Deleted chat', fields = '[]', destinations = '[]', decline_reason = NULL
  WHERE origin->>'kind' = 'chat' AND origin->>'conversationId' = target::text;
  UPDATE {{schema}}.tf_skill_invocations SET request = '{}', result = CASE WHEN result IS NOT NULL THEN '{}'::jsonb END,
    sources = '[]'
  WHERE scope->>'kind' = 'conversation' AND scope->>'id' = target::text;
  -- A later write to a spreadsheet made here still has to find which one was made.
  UPDATE {{schema}}.tf_google_receipts r SET result = jsonb_strip_nulls(jsonb_build_object('data', jsonb_build_object(
    'id', r.result#>'{data,id}', 'spreadsheetId', r.result#>'{data,spreadsheetId}')))
  FROM {{schema}}.tf_google_proposals p WHERE p.id = r.proposal_id AND p.command_id = ANY(calls) AND r.result IS NOT NULL;
  UPDATE {{schema}}.tf_google_proposals SET operation = jsonb_strip_nulls(jsonb_build_object(
    'kind', operation->'kind', 'fileId', operation->'fileId', 'erased', true)) WHERE command_id = ANY(calls);
  UPDATE {{schema}}.tf_atlassian_receipts r SET result = '{}'
  FROM {{schema}}.tf_atlassian_proposals p WHERE p.id = r.proposal_id AND p.command_id = ANY(calls) AND r.result IS NOT NULL;
  UPDATE {{schema}}.tf_atlassian_proposals SET operation = jsonb_strip_nulls(jsonb_build_object(
    'kind', operation->'kind', 'erased', true)) WHERE command_id = ANY(calls);
  UPDATE {{schema}}.tf_api_calls SET request = NULL, purpose = NULL, file_name = NULL,
    redacted_url = regexp_replace(redacted_url, '[?#].*$', '') WHERE turn_id = ANY(turns);
  UPDATE {{schema}}.tf_coding_runs SET task = 'Deleted chat', result = CASE WHEN result IS NOT NULL THEN '{}'::jsonb END,
    pr_title = NULL, pull_checkpoint = NULL WHERE turn_id = ANY(turns);
  sessions := ARRAY(SELECT id FROM {{schema}}.tf_code_sessions
    WHERE origin_conversation_id = target AND row_id IS NULL ORDER BY id FOR UPDATE);
  UPDATE {{schema}}.tf_code_sessions SET title = 'Deleted chat', request = 'Deleted chat', summary = NULL,
    plan_markdown = NULL, error_message = NULL,
    stage = CASE WHEN stage IN ('merged', 'failed') THEN stage ELSE 'stopped' END WHERE id = ANY(sessions);
  DELETE FROM {{schema}}.tf_code_session_steps WHERE session_id = ANY(sessions);
  DELETE FROM {{schema}}.tf_code_session_requests WHERE session_id = ANY(sessions);
  DELETE FROM {{schema}}.tf_code_session_terminal_chunks WHERE session_id = ANY(sessions);
  UPDATE {{schema}}.tf_github_action_receipts r SET result = CASE WHEN r.result IS NOT NULL THEN '{}'::jsonb END,
    reconciliation = NULL
  FROM {{schema}}.tf_github_batches b WHERE b.id = r.batch_id AND b.conversation_id = target;
  UPDATE {{schema}}.tf_github_batches SET snapshot = '{}' WHERE conversation_id = target;
  UPDATE {{schema}}.tf_table_blocked_reports SET report = '{}', sources = '[]' WHERE conversation_id = target;
  UPDATE {{schema}}.tf_image_generations SET prompt = 'Deleted chat', sources = {{schema}}.tf_erase_source_text(sources)
  WHERE origin_kind = 'turn' AND origin_id = ANY(turns);
  UPDATE {{schema}}.tf_follow_ups SET instruction = 'Deleted chat', sources = NULL, browser_reminder = NULL
  WHERE conversation_id = target;
  UPDATE {{schema}}.tf_action_review_receipts SET result = '{}' WHERE turn_id = ANY(turns);
  UPDATE {{schema}}.tf_slack_conversation_actions SET action = '{}', sources = '[]' WHERE turn_id = ANY(turns);
  DELETE FROM {{schema}}.tf_slack_default_turns WHERE conversation_id = target;

  DELETE FROM {{schema}}.tf_execution_events WHERE job_id = ANY(jobs);
  DELETE FROM {{schema}}.tf_execution_outbox WHERE area_id = ANY(areas);
  DELETE FROM {{schema}}.tf_execution_jobs WHERE area_id = ANY(areas);
  DELETE FROM {{schema}}.tf_execution_allocations WHERE area_id = ANY(areas);
  DELETE FROM {{schema}}.tf_execution_consents WHERE area_id = ANY(areas);
  UPDATE {{schema}}.tf_execution_areas SET manifest_id = NULL WHERE id = ANY(areas);
  DELETE FROM {{schema}}.tf_execution_manifest_files WHERE area_id = ANY(areas);
  DELETE FROM {{schema}}.tf_execution_manifests WHERE area_id = ANY(areas);
  DELETE FROM {{schema}}.tf_execution_objects WHERE area_id = ANY(areas);
  DELETE FROM {{schema}}.tf_execution_areas WHERE id = ANY(areas);

  DELETE FROM {{schema}}.tf_chat_authoring_decisions WHERE draft_id = ANY(calls) AND draft_id <> ALL(drafts);
  DELETE FROM {{schema}}.tf_chat_authoring_drafts WHERE id = ANY(calls) AND id <> ALL(drafts);
  UPDATE {{schema}}.tf_chat_authoring_decisions SET input = '{}', outcome = jsonb_strip_nulls(jsonb_build_object(
    'kind', outcome->'kind', 'workflowId', outcome->'workflowId', 'revision', outcome->'revision',
    'receipt', jsonb_build_object('savedRevision', outcome#>'{receipt,savedRevision}',
      'commandId', outcome#>'{receipt,commandId}'))) WHERE draft_id = ANY(drafts);
  UPDATE {{schema}}.tf_chat_authoring_drafts SET sources = {{schema}}.tf_erase_source_text(sources),
    proposal = jsonb_strip_nulls(jsonb_build_object('kind', proposal->'kind', 'targetId', proposal->'targetId'))
  WHERE id = ANY(drafts);

  DELETE FROM {{schema}}.tf_knowledge_conversation_revisions WHERE conversation_id = target;
  UPDATE {{schema}}.tf_conversation_turns SET erased_at = clock_timestamp(), source_message_id = NULL,
    response_message_id = NULL, project_context = NULL, plan_id = NULL, knowledge_budget = NULL, streamed = NULL,
    image_models = NULL WHERE conversation_id = target;
  UPDATE {{schema}}.tf_credit_usage SET plan_attempt_id = NULL WHERE plan_attempt_id = ANY(attempts);
  UPDATE {{schema}}.tf_conversation_tool_calls SET plan_attempt_id = NULL, activity = NULL, narration = NULL
  WHERE id = ANY(calls);
  DELETE FROM {{schema}}.tf_conversation_execution_steps WHERE turn_id = ANY(turns);
  DELETE FROM {{schema}}.tf_conversation_parts WHERE conversation_id = target;
  DELETE FROM {{schema}}.tf_conversation_results WHERE conversation_id = target;
  DELETE FROM {{schema}}.tf_conversation_link_reads WHERE conversation_id = target;
  DELETE FROM {{schema}}.tf_conversation_context_cleanups WHERE conversation_id = target;
  DELETE FROM {{schema}}.tf_conversation_handoffs WHERE conversation_id = target;
  DELETE FROM {{schema}}.tf_conversation_working_summaries WHERE conversation_id = target;
  DELETE FROM {{schema}}.tf_conversation_maintenance_steps WHERE job_id = ANY(maintenance);
  DELETE FROM {{schema}}.tf_conversation_maintenance_commands WHERE conversation_id = target;
  DELETE FROM {{schema}}.tf_conversation_maintenance WHERE conversation_id = target;
  DELETE FROM {{schema}}.tf_conversation_compactions WHERE conversation_id = target;
  DELETE FROM {{schema}}.tf_conversation_compaction_breakers WHERE conversation_id = target;
  DELETE FROM {{schema}}.tf_conversation_approval_resolutions r USING {{schema}}.tf_conversation_approval_requests q
  WHERE q.id = r.request_id AND q.conversation_id = target;
  DELETE FROM {{schema}}.tf_conversation_approval_requests WHERE conversation_id = target;
  DELETE FROM {{schema}}.tf_conversation_responses WHERE conversation_id = target;
  DELETE FROM {{schema}}.tf_conversation_requests WHERE conversation_id = target;
  DELETE FROM {{schema}}.tf_internal_publications WHERE conversation_id = target OR internal_id = ANY(internals);
  DELETE FROM {{schema}}.tf_internal_parts WHERE conversation_id = ANY(internals);
  DELETE FROM {{schema}}.tf_internal_messages WHERE conversation_id = ANY(internals);
  DELETE FROM {{schema}}.tf_conversation_runtime_claims WHERE conversation_id = ANY(internals);
  DELETE FROM {{schema}}.tf_internal_conversations WHERE id = ANY(internals);
  DELETE FROM {{schema}}.tf_conversation_outbox WHERE conversation_id = target;
  DELETE FROM {{schema}}.tf_conversation_turn_modes WHERE conversation_id = target;
  DELETE FROM {{schema}}.tf_conversation_pins WHERE conversation_id = target;
  DELETE FROM {{schema}}.tf_conversation_commands WHERE conversation_id = target;

  DELETE FROM {{schema}}.tf_agent_plan_approvals WHERE plan_id = ANY(plans);
  DELETE FROM {{schema}}.tf_agent_plan_documents WHERE plan_id = ANY(plans);
  DELETE FROM {{schema}}.tf_agent_plan_commands WHERE plan_id = ANY(plans);
  DELETE FROM {{schema}}.tf_agent_plan_creations WHERE plan_id = ANY(plans);
  DELETE FROM {{schema}}.tf_agent_plan_events WHERE plan_id = ANY(plans);
  DELETE FROM {{schema}}.tf_agent_plan_dependencies WHERE plan_id = ANY(plans);
  DELETE FROM {{schema}}.tf_agent_plan_attempts WHERE plan_id = ANY(plans);
  DELETE FROM {{schema}}.tf_agent_plan_tasks WHERE plan_id = ANY(plans);
  DELETE FROM {{schema}}.tf_agent_plan_specialists WHERE plan_id = ANY(plans);
  DELETE FROM {{schema}}.tf_agent_plan_revisions WHERE plan_id = ANY(plans);
  DELETE FROM {{schema}}.tf_agent_plans WHERE id = ANY(plans);

  DELETE FROM {{schema}}.tf_bud_preferences WHERE conversation_id = target;
  DELETE FROM {{schema}}.tf_conversation_attachments WHERE conversation_id = target;
  DELETE FROM {{schema}}.tf_conversation_messages WHERE conversation_id = target;
  DELETE FROM {{schema}}.tf_conversation_tool_calls WHERE id = ANY(calls) AND id <> ALL(drafts)
    AND NOT EXISTS (SELECT 1 FROM {{schema}}.tf_slack_conversation_actions s WHERE s.id = tf_conversation_tool_calls.id);
  RETURN true;
END
$$;
REVOKE ALL ON FUNCTION {{schema}}.tf_erase_conversation(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION {{schema}}.tf_erase_conversation(uuid) TO {{runtime}};

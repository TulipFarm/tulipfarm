CREATE INDEX tf_slack_events_message ON {{schema}}.tf_slack_events
  ((payload->>'channel'), (COALESCE(payload#>>'{message,ts}', payload->>'ts')));
CREATE INDEX tf_slack_events_dm_thread ON {{schema}}.tf_slack_events
  ((payload->>'channel'), (COALESCE(payload#>>'{message,thread_ts}', payload#>>'{message,ts}', payload->>'thread_ts', payload->>'ts')))
  WHERE payload->>'channel' LIKE 'D%';
CREATE INDEX tf_slack_publications_event ON {{schema}}.tf_slack_publications (event_id);
CREATE INDEX tf_slack_default_turns_history ON {{schema}}.tf_slack_default_turns USING gin (history_event_ids);
CREATE INDEX tf_follow_ups_origin_turn ON {{schema}}.tf_follow_ups (origin_turn_id) WHERE surface = 'slack';

CREATE FUNCTION {{schema}}.tf_slack_payload_without_text(payload jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $$
  SELECT jsonb_strip_nulls(jsonb_build_object(
    'type', payload->'type', 'subtype', payload->'subtype', 'user', payload->'user', 'channel', payload->'channel',
    'ts', payload->'ts', 'thread_ts', payload->'thread_ts', 'event_ts', payload->'event_ts',
    'deleted_ts', payload->'deleted_ts', 'erased', true,
    'message', CASE WHEN payload ? 'message' THEN jsonb_build_object(
      'user', payload#>'{message,user}', 'ts', payload#>'{message,ts}',
      'thread_ts', payload#>'{message,thread_ts}', 'edited', payload#>'{message,edited}') END));
$$;
REVOKE ALL ON FUNCTION {{schema}}.tf_slack_payload_without_text(jsonb) FROM PUBLIC;

CREATE FUNCTION {{schema}}.tf_erase_slack_text(target uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  turns uuid[];
  answered uuid[];
  erasing record;
BEGIN
  SELECT COALESCE(array_agg(id), '{}') INTO turns FROM {{schema}}.tf_conversation_turns WHERE conversation_id = target;
  SELECT COALESCE(array_agg(DISTINCT id), '{}') INTO answered FROM (
    SELECT event_id AS id FROM {{schema}}.tf_slack_default_turns WHERE conversation_id = target
    UNION ALL
    SELECT earlier FROM {{schema}}.tf_slack_default_turns d, unnest(d.history_event_ids) AS earlier
    WHERE d.conversation_id = target
      AND NOT EXISTS (SELECT 1 FROM {{schema}}.tf_slack_default_turns own WHERE own.event_id = earlier)
  ) listed;

  -- Without this row, a mention that has lost its chat is answered again.
  INSERT INTO {{schema}}.tf_slack_agent_rejections (event_id)
  SELECT event_id FROM {{schema}}.tf_slack_default_turns WHERE conversation_id = target ON CONFLICT DO NOTHING;
  UPDATE {{schema}}.tf_slack_dm_events SET state = CASE state WHEN 'sending' THEN 'unknown' ELSE 'blocked' END
  WHERE conversation_id = target AND state IN ('pending', 'sending', 'retry');

  FOR erasing IN
    WITH source AS (
      SELECT e.id, e.installation_id, e.generation, e.payload FROM {{schema}}.tf_slack_events e WHERE e.id = ANY(answered)
      UNION
      SELECT e.id, e.installation_id, e.generation, e.payload FROM {{schema}}.tf_slack_dm_roots r
      JOIN {{schema}}.tf_slack_events e ON e.installation_id = r.installation_id AND e.generation = r.generation
        AND e.payload->>'channel' = r.channel AND e.payload->>'channel' LIKE 'D%'
        AND COALESCE(e.payload#>>'{message,thread_ts}', e.payload#>>'{message,ts}', e.payload->>'thread_ts', e.payload->>'ts') = r.root_ts
      WHERE r.conversation_id = target
    ), message AS (
      SELECT DISTINCT installation_id, generation, payload->>'channel' AS channel,
        COALESCE(payload#>>'{message,ts}', payload->>'ts') AS ts FROM source
    )
    SELECT m.* FROM message m WHERE m.ts IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM {{schema}}.tf_slack_events e
      WHERE e.payload->>'channel' = m.channel AND COALESCE(e.payload#>>'{message,ts}', e.payload->>'ts') = m.ts
        AND e.installation_id = m.installation_id AND e.generation = m.generation
        AND (EXISTS (SELECT 1 FROM {{schema}}.tf_slack_agent_turns a WHERE a.event_id = e.id)
          OR EXISTS (SELECT 1 FROM {{schema}}.tf_slack_dm_events d JOIN {{schema}}.tf_conversations c ON c.id = d.conversation_id
            WHERE d.event_id = e.id AND c.erased_at IS NULL)
          OR EXISTS (SELECT 1 FROM {{schema}}.tf_slack_default_turns d JOIN {{schema}}.tf_conversations c ON c.id = d.conversation_id
            WHERE d.event_id = e.id AND c.erased_at IS NULL)
          OR EXISTS (SELECT 1 FROM {{schema}}.tf_slack_default_turns d JOIN {{schema}}.tf_conversations c ON c.id = d.conversation_id
            WHERE d.history_event_ids @> ARRAY[e.id] AND c.erased_at IS NULL)))
  LOOP
    WITH reply AS (
      UPDATE {{schema}}.tf_slack_publications p SET text = ''
      FROM {{schema}}.tf_slack_events e
      WHERE p.event_id = e.id AND e.payload->>'channel' = erasing.channel
        AND COALESCE(e.payload#>>'{message,ts}', e.payload->>'ts') = erasing.ts
        AND e.installation_id = erasing.installation_id AND e.generation = erasing.generation
      RETURNING p.channel, p.message_ts AS ts
    ), message AS (
      SELECT channel, ts FROM reply UNION SELECT erasing.channel, erasing.ts
    ), changed AS (
      DELETE FROM {{schema}}.tf_slack_message_changes c USING message m
      WHERE c.installation_id = erasing.installation_id AND c.generation = erasing.generation
        AND c.channel = m.channel AND c.message_ts = m.ts AND c.message IS NOT NULL
    )
    UPDATE {{schema}}.tf_slack_events e SET payload = {{schema}}.tf_slack_payload_without_text(e.payload)
    FROM message m
    WHERE e.payload->>'channel' = m.channel AND COALESCE(e.payload#>>'{message,ts}', e.payload->>'ts') = m.ts
      AND e.installation_id = erasing.installation_id AND e.generation = erasing.generation;
  END LOOP;

  UPDATE {{schema}}.tf_slack_actions a SET action = jsonb_set(a.action, '{text}', '"Deleted chat"')
  FROM {{schema}}.tf_slack_conversation_actions s
  WHERE s.id = a.id AND s.conversation_id = target AND a.action ? 'text';
  UPDATE {{schema}}.tf_follow_ups SET instruction = 'Deleted chat',
    sources = CASE WHEN sources IS NOT NULL THEN {{schema}}.tf_erase_source_text(sources) END
  WHERE surface = 'slack' AND origin_turn_id = ANY(turns);
END
$$;
REVOKE ALL ON FUNCTION {{schema}}.tf_erase_slack_text(uuid) FROM PUBLIC;

CREATE FUNCTION {{schema}}.tf_conversation_erased() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  PERFORM {{schema}}.tf_erase_slack_text(NEW.id);
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION {{schema}}.tf_conversation_erased() FROM PUBLIC;
CREATE TRIGGER tf_conversation_erased AFTER UPDATE OF erased_at ON {{schema}}.tf_conversations
FOR EACH ROW WHEN (OLD.erased_at IS NULL AND NEW.erased_at IS NOT NULL)
EXECUTE FUNCTION {{schema}}.tf_conversation_erased();

CREATE FUNCTION {{schema}}.tf_slack_message_erased(installation uuid, version integer, channel_id text, message jsonb) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT EXISTS (SELECT 1 FROM {{schema}}.tf_slack_dm_roots r JOIN {{schema}}.tf_conversations c ON c.id = r.conversation_id
      WHERE r.installation_id = installation AND r.generation = version AND r.channel = channel_id
        AND r.root_ts = COALESCE(message->>'thread_ts', message->>'ts') AND c.erased_at IS NOT NULL)
    OR EXISTS (SELECT 1 FROM {{schema}}.tf_slack_events e
      WHERE e.installation_id = installation AND e.generation = version
        AND e.semantic_key = 'message:' || channel_id || ':' || (message->>'ts') AND e.payload ? 'erased')
    OR EXISTS (SELECT 1 FROM {{schema}}.tf_slack_publications p JOIN {{schema}}.tf_slack_events e ON e.id = p.event_id
      WHERE p.installation_id = installation AND p.generation = version AND p.channel = channel_id
        AND p.message_ts = message->>'ts' AND e.payload ? 'erased');
$$;
REVOKE ALL ON FUNCTION {{schema}}.tf_slack_message_erased(uuid, integer, text, jsonb) FROM PUBLIC;

CREATE FUNCTION {{schema}}.tf_slack_event_without_erased_text() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF {{schema}}.tf_slack_message_erased(NEW.installation_id, NEW.generation, NEW.payload->>'channel',
    COALESCE(NEW.payload->'message', NEW.payload)) THEN
    NEW.payload = {{schema}}.tf_slack_payload_without_text(NEW.payload);
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION {{schema}}.tf_slack_event_without_erased_text() FROM PUBLIC;
CREATE TRIGGER tf_slack_event_without_erased_text BEFORE INSERT ON {{schema}}.tf_slack_events
FOR EACH ROW EXECUTE FUNCTION {{schema}}.tf_slack_event_without_erased_text();

CREATE FUNCTION {{schema}}.tf_slack_change_without_erased_text() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF {{schema}}.tf_slack_message_erased(NEW.installation_id, NEW.generation, NEW.channel, NEW.message) THEN
    RETURN NULL;
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION {{schema}}.tf_slack_change_without_erased_text() FROM PUBLIC;
CREATE TRIGGER tf_slack_change_without_erased_text BEFORE INSERT ON {{schema}}.tf_slack_message_changes
FOR EACH ROW WHEN (NEW.message IS NOT NULL)
EXECUTE FUNCTION {{schema}}.tf_slack_change_without_erased_text();

CREATE FUNCTION {{schema}}.tf_uuid_or_null(value text) RETURNS uuid
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $$
  SELECT CASE WHEN value ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN value::uuid END;
$$;
REVOKE ALL ON FUNCTION {{schema}}.tf_uuid_or_null(text) FROM PUBLIC;

-- The server names a file it makes for a tool call with a hash of that call, so the ID proves which call made it.
CREATE FUNCTION {{schema}}.tf_made_file_id(VARIADIC parts text[]) RETURNS uuid
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $$
  SELECT encode(substr(set_byte(set_byte(h, 6, (get_byte(h, 6) & 15) | 128), 8, (get_byte(h, 8) & 63) | 128), 1, 16), 'hex')::uuid
  FROM (SELECT sha256(convert_to('[' || string_agg(COALESCE(to_json(part)::text, 'null'), ',' ORDER BY place) || ']', 'UTF8')) AS h
    FROM unnest(parts) WITH ORDINALITY AS p(part, place)) hashed;
$$;
REVOKE ALL ON FUNCTION {{schema}}.tf_made_file_id(text[]) FROM PUBLIC;

CREATE FUNCTION {{schema}}.tf_in_shared_folder(file uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
  WITH RECURSIVE above AS (
    SELECT f.parent_id AS id FROM {{schema}}.tf_files f WHERE f.id = file
    UNION SELECT f.parent_id FROM above JOIN {{schema}}.tf_files f ON f.id = above.id
  ) SELECT EXISTS (SELECT 1 FROM above JOIN {{schema}}.tf_file_grants g ON g.item_id = above.id);
$$;
REVOKE ALL ON FUNCTION {{schema}}.tf_in_shared_folder(uuid) FROM PUBLIC;

-- Files the calls of a chat made, still under the name and in the folder they were made with. A result can also name a
-- file that was there before, so each kind has its own proof that the call made it. No proof means the file is not listed.
CREATE FUNCTION {{schema}}.tf_conversation_made_files(target uuid) RETURNS SETOF uuid
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
  WITH made AS MATERIALIZED (
    SELECT c.id AS call_id, c.turn_id, c.tool, s.call, file.value AS file, m.membership_id AS asker,
      {{schema}}.tf_uuid_or_null(COALESCE(s.call->>'invocationId', c.id::text)) AS invocation_id,
      {{schema}}.tf_uuid_or_null(file.value->>'id') AS id
    FROM {{schema}}.tf_conversation_tool_calls c
    JOIN {{schema}}.tf_conversation_execution_steps s ON s.call_id = c.id
    JOIN {{schema}}.tf_conversation_turns t ON t.id = c.turn_id
    JOIN {{schema}}.tf_conversation_messages m ON m.conversation_id = t.conversation_id AND m.id = t.source_message_id
    CROSS JOIN LATERAL jsonb_path_query(s.output, CASE c.tool
      WHEN 'files.create' THEN '$.result.file' WHEN 'images.generate' THEN '$.result.images[*].file'
      ELSE '$.result.files[*]' END::jsonpath) AS file(value)
    WHERE c.conversation_id = target AND c.status = 'completed' AND c.tool IN ('files.create', 'execution.run',
      'browser.act', 'browser.signIn', 'browser.upload', 'skills.execute', 'images.generate')
  )
  SELECT f.id FROM made JOIN {{schema}}.tf_files f ON f.id = made.id
  LEFT JOIN {{schema}}.tf_file_skill_sources k ON k.file_id = f.id
  WHERE f.name = made.file->>'name' AND f.parent_id::text IS NOT DISTINCT FROM made.call->>'folderId'
    AND CASE made.tool
      WHEN 'files.create' THEN f.id = {{schema}}.tf_made_file_id('files.create', made.turn_id::text, made.call->>'name',
        made.call->>'format', made.call->>'folderId', made.call->>'content')
      WHEN 'execution.run' THEN f.id = {{schema}}.tf_made_file_id('program-output-v1', made.call_id::text, made.file->>'path')
      -- A call can fetch the result of an earlier one, which must also be a call of this chat.
      WHEN 'skills.execute' THEN f.creator_membership_id = made.asker
        AND EXISTS (SELECT 1 FROM {{schema}}.tf_conversation_tool_calls started WHERE started.id = made.invocation_id
          AND started.conversation_id = target AND started.tool = 'skills.execute')
        AND CASE WHEN k.file_id IS NOT NULL THEN k.invocation_id = made.invocation_id
          ELSE f.id = overlay({{schema}}.tf_made_file_id('skill-output-v1', made.invocation_id::text,
            made.file->>'path')::text PLACING '8' FROM 20 FOR 1)::uuid END
      WHEN 'images.generate' THEN EXISTS (SELECT 1 FROM {{schema}}.tf_image_generations g WHERE g.id = f.id
        AND g.origin_kind = 'turn' AND g.origin_id = made.turn_id AND g.conversation_id = target AND g.state = 'saved'
        AND g.creator_membership_id = f.creator_membership_id AND g.slack_action_id IS NULL)
      -- A folder given only by its name is not recorded, so a move out of it would not show.
      ELSE NOT (made.call ? 'folderName' AND NOT made.call ? 'folderId') AND f.id = {{schema}}.tf_made_file_id(
        'program-output-v1', made.call_id::text, 'browser/' || f.sha256 || '/' || (made.file->>'name'))
    END
  UNION
  SELECT f.id FROM {{schema}}.tf_coding_runs r JOIN {{schema}}.tf_files f
    ON f.id = {{schema}}.tf_uuid_or_null(r.result#>>'{diffFile,id}')
  WHERE r.conversation_id = target AND f.creator_membership_id = r.membership_id AND f.created_at >= r.started_at
    AND f.parent_id IS NULL AND f.name = regexp_replace(r.repository, '/', '-') || '-diff-' || left(r.id::text, 8) || '.txt';
$$;
REVOKE ALL ON FUNCTION {{schema}}.tf_conversation_made_files(uuid) FROM PUBLIC;

CREATE FUNCTION {{schema}}.tf_plan_used_elsewhere(plan uuid, target uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
  SELECT EXISTS (SELECT 1 FROM {{schema}}.tf_conversations c JOIN {{schema}}.tf_projects p ON p.id = c.project_id
      WHERE c.id = target AND p.archived_at IS NULL)
    OR EXISTS (SELECT 1 FROM {{schema}}.tf_conversation_parts p WHERE p.conversation_id <> target
      AND strpos(concat(p.text, p.layout), plan::text) > 0)
    OR EXISTS (SELECT 1 FROM {{schema}}.tf_chat_authoring_drafts d WHERE d.conversation_id <> target
      AND strpos(d.proposal::text, plan::text) > 0)
    OR EXISTS (SELECT 1 FROM {{schema}}.tf_conversation_tool_calls c
      JOIN {{schema}}.tf_conversation_execution_steps s ON s.call_id = c.id
      WHERE c.conversation_id <> target AND strpos(concat(s.call, s.output), plan::text) > 0)
    OR EXISTS (SELECT 1 FROM {{schema}}.tf_agent_tool_calls c WHERE strpos(concat(c.call, c.result), plan::text) > 0)
    OR EXISTS (SELECT 1 FROM {{schema}}.tf_agent_task_messages m WHERE strpos(concat(m.text, m.sources), plan::text) > 0);
$$;
REVOKE ALL ON FUNCTION {{schema}}.tf_plan_used_elsewhere(uuid, uuid) FROM PUBLIC;

-- The PDF each plan of a chat keeps up to date. The product itself adds versions, renames it with the plan and shares it
-- with the plan's project; anything else is a person's change.
CREATE FUNCTION {{schema}}.tf_conversation_plan_files(target uuid) RETURNS SETOF uuid
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
  SELECT f.id FROM {{schema}}.tf_agent_plans p JOIN {{schema}}.tf_files f ON f.id = p.document_file_id
  JOIN {{schema}}.tf_member_system_folders home ON home.membership_id = p.starter_membership_id AND home.purpose = 'plans'
  WHERE p.conversation_id = target AND NOT p.document_file_detached AND f.deleting_at IS NULL
    AND f.creator_membership_id = p.starter_membership_id AND f.name = p.document_file_named_from AND f.parent_id = home.file_id
    AND NOT EXISTS (SELECT 1 FROM {{schema}}.tf_file_versions v
      WHERE v.file_id = f.id AND v.version > 1 AND v.source <> 'plan-document')
    AND COALESCE(f.modified_at < (SELECT max(v.created_at) FROM {{schema}}.tf_file_versions v WHERE v.file_id = f.id)
      + interval '1 minute', true)
    AND NOT EXISTS (SELECT 1 FROM {{schema}}.tf_file_grants g
      WHERE g.item_id = f.id AND g.origin IS DISTINCT FROM 'plan-project:' || p.id)
    AND NOT {{schema}}.tf_plan_used_elsewhere(p.id, target);
$$;
REVOKE ALL ON FUNCTION {{schema}}.tf_conversation_plan_files(uuid) FROM PUBLIC;

-- Files sent in a chat, files its calls made and the PDFs of its plans, that nobody has changed or used since.
-- Opening one is not a use, and neither is a list of files that includes it (`read` is null). A record that names a file in a way this does not know must be added here.
CREATE OR REPLACE FUNCTION {{schema}}.tf_unused_conversation_files(target uuid) RETURNS uuid[]
LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE
  unused uuid[];
  used uuid[];
  place record;
BEGIN
  SELECT COALESCE(array_agg(f.id), '{}') INTO unused
  FROM {{schema}}.tf_files f
  WHERE f.id IN (
      SELECT o.id FROM {{schema}}.tf_files o
      WHERE o.id IN (
          SELECT a.id FROM {{schema}}.tf_conversation_attachments a JOIN {{schema}}.tf_files s ON s.id = a.id
          WHERE a.conversation_id = target AND s.object_owner = 'attachment' AND s.object_key = a.object_key
            AND s.parent_id IS NULL AND s.name = btrim(a.filename)
          UNION SELECT {{schema}}.tf_conversation_made_files(target))
        AND COALESCE(o.modified_at < o.created_at + interval '1 second', true)
        AND NOT EXISTS (SELECT 1 FROM {{schema}}.tf_file_versions v WHERE v.file_id = o.id AND v.version > 1)
        AND NOT EXISTS (SELECT 1 FROM {{schema}}.tf_file_grants g WHERE g.item_id = o.id)
      UNION SELECT {{schema}}.tf_conversation_plan_files(target))
    AND f.deleting_at IS NULL AND NOT {{schema}}.tf_in_shared_folder(f.id)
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
    SELECT format('SELECT jsonb_path_query(g.sources, ''$[*] ? (@.kind == "file").id'') #>> ''{}'' AS id
      FROM {{schema}}.tf_image_generations g LEFT JOIN {{schema}}.tf_conversations c ON c.id = g.conversation_id
      WHERE g.conversation_id IS DISTINCT FROM %L AND c.erased_at IS NULL', target)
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

-- `copied` names the table-row attachments whose bytes were already copied out of the chat.
CREATE OR REPLACE FUNCTION {{schema}}.tf_erase_conversation_files(target uuid, copied uuid[]) RETURNS jsonb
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
  -- The plans still exist here, and a file cannot be deleted while a plan points at it.
  UPDATE {{schema}}.tf_agent_plan_documents d SET pdf_file_id = NULL, pdf_file_version = NULL
  FROM {{schema}}.tf_agent_plans p JOIN {{schema}}.tf_files f ON f.id = p.document_file_id
  WHERE p.conversation_id = target AND f.deleting_at IS NOT NULL AND d.pdf_file_id = f.id;
  UPDATE {{schema}}.tf_agent_plans p SET document_file_id = NULL, document_file_detached = true
  FROM {{schema}}.tf_files f WHERE p.conversation_id = target AND f.id = p.document_file_id AND f.deleting_at IS NOT NULL;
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

DO $$
DECLARE
  erased uuid;
BEGIN
  FOR erased IN SELECT id FROM {{schema}}.tf_conversations WHERE erased_at IS NOT NULL LOOP
    PERFORM {{schema}}.tf_erase_slack_text(erased);
  END LOOP;
END
$$;

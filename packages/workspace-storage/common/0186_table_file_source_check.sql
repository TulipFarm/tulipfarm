GRANT SELECT(file_id,sources) ON {{schema}}.tf_file_skill_sources TO {{migration}},{{customOwner}};

CREATE OR REPLACE FUNCTION {{schema}}.tf_table_source_allowed(member_id uuid, actor_user text, source jsonb)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE integration_row record; source_row record; listed boolean; behind_file boolean := false; chat uuid; task uuid;
BEGIN
  IF source->>'kind'='skill-file-source' THEN
    behind_file := true;
    source := source->'source';
  END IF;
  PERFORM id FROM {{schema}}.tf_authorization_lock WHERE id=1 FOR SHARE;
  IF NOT EXISTS(SELECT 1 FROM {{schema}}.tf_memberships WHERE id=member_id AND user_id=actor_user AND removed_at IS NULL) THEN RETURN false; END IF;
  CASE source->>'kind'
  WHEN 'private-conversation' THEN
    RETURN EXISTS(SELECT 1 FROM {{schema}}.tf_conversations c WHERE c.id=(source->>'conversationId')::uuid
      AND c.kind='private' AND c.owner_user_id=actor_user AND c.owner_membership_id=member_id AND c.deleted_at IS NULL
      AND (c.project_id IS NULL OR EXISTS(SELECT 1 FROM {{schema}}.tf_projects p JOIN {{schema}}.tf_project_members pm ON pm.project_id=p.id
        WHERE p.id=c.project_id AND p.archived_at IS NULL AND pm.membership_id=member_id AND pm.removed_at IS NULL)));
  WHEN 'project' THEN
    RETURN EXISTS(SELECT 1 FROM {{schema}}.tf_project_members WHERE project_id=(source->>'projectId')::uuid AND membership_id=member_id AND removed_at IS NULL);
  WHEN 'private-task' THEN
    RETURN behind_file AND EXISTS(SELECT 1 FROM {{schema}}.tf_agent_tasks WHERE id=(source->>'taskId')::uuid AND owner_user_id=actor_user AND owner_membership_id=member_id);
  WHEN 'mcp-integration' THEN
    IF source->'catalog' IS DISTINCT FROM 'true'::jsonb THEN RETURN false; END IF;
    PERFORM c.id FROM {{schema}}.tf_mcp_integrations c
      WHERE c.id=(source->>'integrationId')::uuid AND c.authorization_epoch=(source->>'authorizationEpoch')::integer AND c.lifecycle='active' AND c.credential IS NOT NULL
        AND ((c.ownership='personal' AND c.owner_membership_id=member_id)
          OR (c.ownership='shared' AND (c.shared_with_workspace
            OR EXISTS(SELECT 1 FROM {{schema}}.tf_mcp_member_grants g WHERE g.integration_id=c.id AND g.membership_id=member_id)
            OR EXISTS(SELECT 1 FROM {{schema}}.tf_mcp_team_grants g JOIN {{schema}}.tf_member_teams mt ON mt.team_id=g.team_id WHERE g.integration_id=c.id AND mt.membership_id=member_id))))
      FOR SHARE OF c;
    RETURN FOUND;
  WHEN 'github-personal' THEN
    IF NOT behind_file OR source->>'membershipId' IS DISTINCT FROM member_id::text THEN RETURN false; END IF;
    IF COALESCE(jsonb_typeof(source->'proof'),'null')='null' AND NOT (source->>'origin' IS NOT DISTINCT FROM 'task' AND source->>'batchId' IS NOT NULL) THEN RETURN false; END IF;
    IF source->>'origin' IS NOT DISTINCT FROM 'task' THEN
      PERFORM a.id FROM {{schema}}.tf_github_accounts a
        JOIN {{schema}}.tf_github_task_selection s ON s.account_id=a.id AND s.account_generation=a.generation
        JOIN {{schema}}.tf_agent_tasks t ON t.id=s.task_id
        WHERE a.id=(source->>'accountId')::uuid AND a.owner_membership_id=member_id AND a.generation=(source->>'generation')::integer
          AND a.state='active' AND a.credential IS NOT NULL AND (a.expires_at IS NULL OR a.expires_at>clock_timestamp())
          AND s.task_id=(source->>'taskId')::uuid AND s.version=(source->>'selectionVersion')::integer
          AND t.owner_user_id=actor_user AND t.owner_membership_id=member_id
        FOR SHARE OF a,s;
      RETURN FOUND;
    END IF;
    chat := (source->>'conversationId')::uuid;
    PERFORM a.id FROM {{schema}}.tf_github_accounts a
      JOIN {{schema}}.tf_github_chat_selection s ON s.account_id=a.id AND s.account_generation=a.generation
      WHERE a.id=(source->>'accountId')::uuid AND a.owner_membership_id=member_id AND a.generation=(source->>'generation')::integer
        AND a.state='active' AND a.credential IS NOT NULL AND a.use_for_chat AND (a.expires_at IS NULL OR a.expires_at>clock_timestamp())
        AND s.conversation_id=chat AND s.version=(source->>'selectionVersion')::integer
      FOR SHARE OF a,s;
    RETURN FOUND
      AND {{schema}}.tf_table_source_allowed(member_id,actor_user,jsonb_build_object('kind','private-conversation','conversationId',chat))
      AND NOT EXISTS(SELECT 1 FROM {{schema}}.tf_slack_dm_roots WHERE conversation_id=chat)
      AND NOT EXISTS(SELECT 1 FROM {{schema}}.tf_slack_default_turns WHERE conversation_id=chat);
  WHEN 'github-source','integration-source' THEN
    SELECT * INTO integration_row FROM {{schema}}.tf_integrations WHERE id=(source->>'integrationId')::uuid FOR SHARE;
    IF NOT FOUND OR NOT integration_row.enabled OR integration_row.deleted_at IS NOT NULL THEN RETURN false; END IF;
    IF source->>'kind'='github-source' AND (integration_row.generation<>(source->>'generation')::integer OR integration_row.grants_version<>(source->>'grantsVersion')::integer) THEN RETURN false; END IF;
    IF behind_file AND source->>'kind'='github-source' AND jsonb_typeof(source->'investigation')='object' THEN
      IF source#>>'{investigation,membershipId}' IS DISTINCT FROM member_id::text
        OR jsonb_typeof(source->'readProof') IS DISTINCT FROM 'object'
        OR starts_with(COALESCE(source#>>'{readProof,operation,kind}','project.'),'project.')
        OR jsonb_typeof(source->'requiredPermissions') IS DISTINCT FROM 'array' THEN RETURN false; END IF;
      IF jsonb_array_length(source->'requiredPermissions')=0 THEN RETURN false; END IF;
      IF source#>>'{investigation,origin,kind}'='chat' THEN
        chat := (source#>>'{investigation,origin,conversationId}')::uuid;
        PERFORM 1 FROM {{schema}}.tf_github_chat_selection s
          WHERE s.conversation_id=chat AND s.integration_id=integration_row.id AND s.integration_generation=integration_row.generation
            AND s.version=(source#>>'{investigation,selectionVersion}')::integer AND s.investigation AND s.account_id IS NULL FOR SHARE;
        IF NOT FOUND
          OR NOT {{schema}}.tf_table_source_allowed(member_id,actor_user,jsonb_build_object('kind','private-conversation','conversationId',chat))
          OR EXISTS(SELECT 1 FROM {{schema}}.tf_slack_dm_roots WHERE conversation_id=chat)
          OR EXISTS(SELECT 1 FROM {{schema}}.tf_slack_default_turns WHERE conversation_id=chat) THEN RETURN false; END IF;
      ELSE
        task := (source#>>'{investigation,origin,taskId}')::uuid;
        PERFORM 1 FROM {{schema}}.tf_github_task_selection s
          JOIN {{schema}}.tf_agent_tasks t ON t.id=s.task_id
          WHERE s.task_id=task AND s.integration_id=integration_row.id AND s.integration_generation=integration_row.generation
            AND s.version=(source#>>'{investigation,selectionVersion}')::integer AND s.investigation AND s.account_id IS NULL
            AND t.owner_user_id=actor_user AND t.owner_membership_id=member_id AND t.generation>=(source#>>'{investigation,origin,generation}')::integer
          FOR SHARE OF s;
        IF NOT FOUND THEN RETURN false; END IF;
      END IF;
      RETURN EXISTS(SELECT 1 FROM {{schema}}.tf_integration_sources WHERE id=(source->>'sourceId')::uuid AND integration_id=integration_row.id)
        AND NOT EXISTS(SELECT 1 FROM (VALUES ('read'),('use')) p(permission) WHERE NOT (
          EXISTS(SELECT 1 FROM {{schema}}.tf_integration_person_grants g WHERE g.integration_id=integration_row.id AND g.membership_id=member_id AND g.permission=p.permission)
          OR EXISTS(SELECT 1 FROM {{schema}}.tf_integration_grants g JOIN {{schema}}.tf_member_teams mt ON mt.team_id=g.team_id WHERE mt.membership_id=member_id AND g.integration_id=integration_row.id AND g.permission=p.permission)))
        AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements_text(source->'requiredPermissions') p(permission) WHERE NOT (
          EXISTS(SELECT 1 FROM {{schema}}.tf_integration_source_person_grants g WHERE g.source_id=(source->>'sourceId')::uuid AND g.membership_id=member_id AND g.permission=p.permission)
          OR EXISTS(SELECT 1 FROM {{schema}}.tf_integration_source_grants g JOIN {{schema}}.tf_member_teams mt ON mt.team_id=g.team_id WHERE mt.membership_id=member_id AND g.source_id=(source->>'sourceId')::uuid AND g.permission=p.permission)));
    END IF;
    RETURN EXISTS(SELECT 1 FROM {{schema}}.tf_integration_sources WHERE id=(source->>'sourceId')::uuid AND integration_id=integration_row.id)
      AND NOT EXISTS(SELECT permission FROM (VALUES ('read'),('use')) p(permission) WHERE NOT (
        EXISTS(SELECT 1 FROM {{schema}}.tf_integration_person_grants g WHERE g.integration_id=integration_row.id AND g.membership_id=member_id AND g.permission=p.permission)
        OR EXISTS(SELECT 1 FROM {{schema}}.tf_integration_grants g JOIN {{schema}}.tf_member_teams mt ON mt.team_id=g.team_id WHERE mt.membership_id=member_id AND g.integration_id=integration_row.id AND g.permission=p.permission)))
      AND (EXISTS(SELECT 1 FROM {{schema}}.tf_integration_source_person_grants g WHERE g.source_id=(source->>'sourceId')::uuid AND g.membership_id=member_id)
        OR EXISTS(SELECT 1 FROM {{schema}}.tf_integration_source_grants g JOIN {{schema}}.tf_member_teams mt ON mt.team_id=g.team_id WHERE mt.membership_id=member_id AND g.source_id=(source->>'sourceId')::uuid AND g.permission='github.issue.read'));
  WHEN 'google-integration' THEN
    IF source->>'membershipId'<>member_id::text THEN RETURN false; END IF;
    SELECT * INTO integration_row FROM {{schema}}.tf_google_integrations WHERE id=(source->>'integrationId')::uuid FOR SHARE;
    IF NOT FOUND THEN RETURN false; END IF;
    RETURN integration_row.account_id=source->>'accountId' AND integration_row.generation=(source->>'generation')::integer AND integration_row.status='connected'
      AND (
        (integration_row.ownership='personal' AND integration_row.membership_id=member_id AND integration_row.user_id=actor_user)
        OR (integration_row.ownership='shared' AND EXISTS(
          SELECT 1 FROM {{schema}}.tf_google_grants g
          WHERE g.integration_id=integration_row.id
            AND (
              g.grantee='workspace'
              OR g.membership_id=member_id
              OR EXISTS(SELECT 1 FROM {{schema}}.tf_member_teams mt WHERE mt.team_id=g.team_id AND mt.membership_id=member_id)
            )
        ))
      )
      AND to_jsonb(integration_row.scopes) @> (source->'scopes') AND (source->'scopes') @> to_jsonb(integration_row.scopes) AND to_jsonb(integration_row.scopes) @> (source->'requiredScopes');
  WHEN 'google-file' THEN
    IF source->>'membershipId' IS DISTINCT FROM member_id::text THEN RETURN false; END IF;
    IF NOT EXISTS(SELECT 1 FROM {{schema}}.tf_conversation_parts p
        JOIN {{schema}}.tf_conversation_messages m ON m.id=p.message_id AND m.conversation_id=p.conversation_id
        JOIN {{schema}}.tf_conversations c ON c.id=p.conversation_id
        WHERE p.conversation_id=(source->>'conversationId')::uuid AND p.kind='google-file' AND m.author_kind='human' AND m.membership_id=member_id AND c.project_id IS NULL
          AND p.google_file @> jsonb_build_object('fileId',source->'fileId','integrationId',source->'integrationId','accountId',source->'accountId','generation',source->'generation'))
      AND NOT EXISTS(SELECT 1 FROM {{schema}}.tf_conversations c WHERE c.id=(source->>'conversationId')::uuid
        AND c.erased_at IS NOT NULL AND c.owner_membership_id=member_id AND c.project_id IS NULL)
    THEN RETURN false; END IF;
    PERFORM i.id FROM {{schema}}.tf_google_integrations i
      WHERE i.id=(source->>'integrationId')::uuid AND i.account_id=source->>'accountId' AND i.generation=(source->>'generation')::integer AND i.status='connected'
        AND 'https://www.googleapis.com/auth/drive'=ANY(i.scopes)
        AND ((i.ownership='personal' AND i.membership_id=member_id AND i.user_id=actor_user)
          OR (i.ownership='shared' AND EXISTS(SELECT 1 FROM {{schema}}.tf_google_grants g WHERE g.integration_id=i.id
            AND (g.grantee='workspace' OR g.membership_id=member_id
              OR EXISTS(SELECT 1 FROM {{schema}}.tf_member_teams mt WHERE mt.team_id=g.team_id AND mt.membership_id=member_id)))))
      FOR SHARE OF i;
    RETURN FOUND;
  WHEN 'atlassian-source' THEN
    IF source->>'membershipId'<>member_id::text THEN RETURN false; END IF;
    SELECT * INTO integration_row FROM {{schema}}.tf_atlassian_accounts WHERE id=(source->>'accountId')::uuid FOR SHARE;
    IF NOT FOUND THEN RETURN false; END IF;
    SELECT * INTO source_row FROM {{schema}}.tf_atlassian_sources WHERE id=(source->>'sourceId')::uuid FOR SHARE;
    IF NOT FOUND THEN RETURN false; END IF;
    RETURN source_row.account_id=integration_row.id AND source_row.membership_id=member_id AND source_row.enabled AND source_row.binding=(source->>'binding')::jsonb AND integration_row.state='active'
      AND integration_row.generation=(source->>'generation')::integer AND integration_row.grants_version=(source->>'grantsVersion')::integer AND integration_row.expires_at>clock_timestamp()
      AND ((integration_row.ownership='personal' AND integration_row.owner_membership_id=member_id) OR (integration_row.ownership='business' AND (
        EXISTS(SELECT 1 FROM {{schema}}.tf_atlassian_account_member_grants g WHERE g.account_id=integration_row.id AND g.membership_id=member_id)
        OR EXISTS(SELECT 1 FROM {{schema}}.tf_atlassian_account_team_grants g JOIN {{schema}}.tf_member_teams mt ON mt.team_id=g.team_id WHERE g.account_id=integration_row.id AND mt.membership_id=member_id))));
  WHEN 'library-file','tulipfarm-file' THEN
    IF source->>'membershipId' IS DISTINCT FROM member_id::text THEN RETURN false; END IF;
    IF source->>'kind'='tulipfarm-file'
      AND NOT EXISTS(SELECT 1 FROM {{schema}}.tf_conversation_parts p
        JOIN {{schema}}.tf_conversation_messages m ON m.id=p.message_id AND m.conversation_id=p.conversation_id
        WHERE p.conversation_id=(source->>'conversationId')::uuid AND p.kind='file' AND p.file_id=(source->>'fileId')::uuid
          AND m.author_kind='human' AND m.membership_id=member_id)
      AND NOT EXISTS(SELECT 1 FROM {{schema}}.tf_conversations c WHERE c.id=(source->>'conversationId')::uuid
        AND c.erased_at IS NOT NULL AND c.owner_membership_id=member_id)
    THEN RETURN false; END IF;
    listed := source->>'kind'='library-file' AND COALESCE(source->'read'='null'::jsonb,false);
    RETURN (WITH RECURSIVE ancestors AS (
      SELECT id,parent_id,creator_membership_id,ready,trashed_at,deleting_at,kind FROM {{schema}}.tf_files WHERE id=(source->>'fileId')::uuid
      UNION SELECT f.id,f.parent_id,f.creator_membership_id,f.ready,f.trashed_at,f.deleting_at,f.kind
        FROM {{schema}}.tf_files f JOIN ancestors a ON f.id=a.parent_id
    ) SELECT EXISTS(SELECT 1 FROM ancestors WHERE id=(source->>'fileId')::uuid AND (listed OR kind='file'))
      AND NOT EXISTS(SELECT 1 FROM ancestors WHERE NOT ready OR trashed_at IS NOT NULL OR deleting_at IS NOT NULL)
      AND (EXISTS(SELECT 1 FROM ancestors WHERE creator_membership_id=member_id)
        OR EXISTS(SELECT 1 FROM {{schema}}.tf_file_grants g JOIN ancestors a ON a.id=g.item_id
          WHERE (g.subject_kind='individual' AND g.subject_id=member_id)
            OR (g.subject_kind='team' AND EXISTS(SELECT 1 FROM {{schema}}.tf_member_teams mt JOIN {{schema}}.tf_teams t ON t.id=mt.team_id
              WHERE mt.membership_id=member_id AND mt.team_id=g.subject_id)))));
  ELSE RETURN false;
  END CASE;
END $function$;
REVOKE ALL ON FUNCTION {{schema}}.tf_table_source_allowed(uuid,text,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION {{schema}}.tf_table_source_allowed(uuid,text,jsonb) TO {{runtime}},{{confirmation}},{{migration}},{{customOwner}};

CREATE OR REPLACE FUNCTION {{schema}}.tf_table_file_allowed(member_id uuid, actor_user text, file_id uuid)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT {{schema}}.tf_table_source_allowed(member_id,actor_user,
    jsonb_build_object('kind','library-file','fileId',file_id,'membershipId',member_id));
$$;
REVOKE ALL ON FUNCTION {{schema}}.tf_table_file_allowed(uuid,text,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION {{schema}}.tf_table_file_allowed(uuid,text,uuid) TO {{runtime}},{{confirmation}},{{migration}},{{customOwner}};

ALTER TABLE {{schema}}.tf_action_review DROP CONSTRAINT tf_action_review_mode_check;
ALTER TABLE {{schema}}.tf_action_review ADD CONSTRAINT tf_action_review_mode_check
  CHECK (mode IN ('legacy', 'auto', 'ask', 'risk'));

CREATE OR REPLACE FUNCTION {{schema}}.tf_set_action_review(actor text, member uuid, expected integer, choice text,
  rule_text text, reviewed_actions text[], summary text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF choice NOT IN ('auto', 'ask', 'risk') OR NOT EXISTS (
    SELECT 1 FROM {{schema}}.tf_memberships WHERE user_id=actor AND id=member AND role='admin' AND removed_at IS NULL
    FOR SHARE) THEN
    RAISE insufficient_privilege;
  END IF;
  UPDATE {{schema}}.tf_action_review SET mode=choice, rule=rule_text, actions=reviewed_actions,
    interpretation=summary, revision=revision+1 WHERE id=1 AND revision=expected;
  RETURN FOUND;
END
$$;

CREATE OR REPLACE FUNCTION {{schema}}.tf_table_creation_access(execution_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  creation record;
  permissions text[] := ARRAY[
    'table.row.read', 'table.row.create', 'table.row.update', 'table.row.delete', 'table.schema.manage'
  ];
BEGIN
  SELECT e.table_id, c.owning_team_id, p.membership_id, e.creation_access_granted_at,
    plan->'after'->>'owningTeamId'=c.owning_team_id::text AS owner_current,
    plan->'after'=g.definition AND c.applied_definition=g.definition AS definition_current,
    g.state='active' AND g.revision=e.revision AND g.activated_at IS NOT NULL
      AND c.physical_table=g.physical_table AND c.applied_revision=g.revision
      AND NOT EXISTS (SELECT 1 FROM {{schema}}.tf_table_generations prior
        WHERE prior.table_id=e.table_id AND prior.id<>g.id AND prior.activated_at IS NOT NULL) AS generation_current,
    g.xmin=pg_current_xact_id()::xid AND c.xmin=pg_current_xact_id()::xid AS transaction_current
  INTO creation
  FROM {{schema}}.tf_table_executions e
  JOIN {{schema}}.tf_table_proposals p ON p.id=e.proposal_id
  LEFT JOIN {{schema}}.tf_table_proposal_decisions d
    ON d.proposal_id=p.id AND d.digest=p.digest AND d.membership_id=p.membership_id AND d.decision='approve'
  JOIN {{schema}}.tf_memberships m
    ON m.id=p.membership_id AND m.user_id=p.user_id AND m.removed_at IS NULL
  JOIN {{schema}}.tf_table_generations g ON g.id=e.target_generation AND g.table_id=e.table_id
  JOIN {{schema}}.tf_table_catalog c ON c.id=e.table_id
  CROSS JOIN LATERAL jsonb_array_elements(p.manifest->'plans') plan
  WHERE e.id=execution_id AND e.phase='reconciling' AND e.source_generation IS NULL
    AND (d.proposal_id IS NOT NULL OR (
      NOT EXISTS (SELECT 1 FROM jsonb_array_elements(p.manifest->'plans') item
        WHERE COALESCE(item#>>'{input,kind}','') NOT IN ('schema','import'))
      AND NOT EXISTS (SELECT 1 FROM {{schema}}.tf_table_proposal_decisions decision WHERE decision.proposal_id=p.id)
      AND EXISTS (
        SELECT 1 FROM {{schema}}.tf_action_review_receipts receipt
        JOIN {{schema}}.tf_action_review policy ON policy.id=1
        JOIN {{schema}}.tf_conversations chat ON chat.id=receipt.conversation_id
        WHERE receipt.call_id=p.id AND receipt.action='create-table' AND receipt.result->>'digest'=p.digest
          AND receipt.conversation_id=p.conversation_id AND receipt.turn_id=p.turn_id
          AND chat.app_id IS NULL AND chat.deleted_at IS NULL
          AND (
            (chat.kind='private' AND chat.project_id IS NULL AND chat.owner_membership_id=m.id AND chat.owner_user_id=m.user_id)
            OR (chat.project_id IS NOT NULL AND EXISTS (
              SELECT 1 FROM {{schema}}.tf_projects pr
              JOIN {{schema}}.tf_project_members pm ON pm.project_id=pr.id
              WHERE pr.id=chat.project_id AND pr.archived_at IS NULL AND pm.membership_id=m.id AND pm.removed_at IS NULL
            ))
          )
          AND (
            (policy.revision=receipt.revision AND (policy.mode IN ('auto','risk') OR (policy.mode='ask' AND NOT ('create-table'=ANY(policy.actions)))))
            OR (receipt.result->>'decision'='plan-approval' AND EXISTS (
              SELECT 1 FROM {{schema}}.tf_agent_plans ap
              JOIN {{schema}}.tf_agent_plan_approvals apa
                ON apa.plan_id=ap.id AND apa.revision=ap.content_revision
              WHERE ap.conversation_id=p.conversation_id
                AND ap.starter_user_id=p.user_id
                AND ap.starter_membership_id=p.membership_id
                AND ap.lifecycle='active'
            ))
          )
        FOR SHARE OF policy)
      AND (m.role='admin' OR EXISTS (
        SELECT 1 FROM {{schema}}.tf_member_teams mt JOIN {{schema}}.tf_grants gr ON gr.team_id=mt.team_id
        WHERE mt.membership_id=m.id AND gr.asset_id=c.owning_team_id AND gr.permission='table.create')
        OR EXISTS (SELECT 1 FROM {{schema}}.tf_table_person_grants gr WHERE gr.membership_id=m.id
          AND gr.asset_id=c.owning_team_id AND gr.permission='table.create'))))
    AND NOT EXISTS (SELECT 1 FROM {{schema}}.tf_teams team WHERE team.id=e.table_id)
    AND NOT EXISTS (SELECT 1 FROM {{schema}}.tf_slack_destinations destination WHERE destination.id=e.table_id)
    AND NOT EXISTS (SELECT 1 FROM {{schema}}.tf_grants grant_row
      WHERE grant_row.asset_id=e.table_id AND grant_row.permission NOT LIKE 'table.%')
    AND plan->'before'='null'::jsonb AND plan->'input'->>'kind'='schema'
    AND plan->'input'->'expectedRevision'='null'::jsonb
    AND plan->'input'->>'tableId'=e.table_id::text
    AND p.manifest->'requester'->>'membershipId'=p.membership_id::text
    AND p.manifest->'requester'->>'userId'=p.user_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Table creation access is unavailable'
      USING ERRCODE='42501', DETAIL='generation-superseded';
  END IF;
  IF creation.owner_current IS NOT TRUE THEN
    RAISE EXCEPTION 'Table creation access is unavailable'
      USING ERRCODE='42501', DETAIL='owner-changed';
  END IF;
  IF creation.definition_current IS NOT TRUE THEN
    RAISE EXCEPTION 'Table creation access is unavailable'
      USING ERRCODE='42501', DETAIL='definition-changed';
  END IF;
  IF creation.generation_current IS NOT TRUE THEN
    RAISE EXCEPTION 'Table creation access is unavailable'
      USING ERRCODE='42501', DETAIL='generation-superseded';
  END IF;
  IF creation.transaction_current IS NOT TRUE THEN
    RAISE EXCEPTION 'Table creation access is unavailable'
      USING ERRCODE='42501', DETAIL='xmin-mismatch';
  END IF;

  IF EXISTS (SELECT 1 FROM {{schema}}.tf_teams WHERE id=creation.owning_team_id AND name='_everyone') THEN
    permissions := ARRAY['table.row.read', 'table.row.create', 'table.row.update', 'table.row.delete'];
  END IF;
  INSERT INTO {{schema}}.tf_table_creation_access_receipts(table_id)
    VALUES(creation.table_id) ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN
    IF creation.creation_access_granted_at IS NOT NULL THEN RETURN; END IF;
    RAISE EXCEPTION 'Table creation access is unavailable'
      USING ERRCODE='42501', DETAIL='receipt-unattributed';
  END IF;
  INSERT INTO {{schema}}.tf_grants(team_id,asset_id,permission)
    SELECT creation.owning_team_id,creation.table_id,unnest(permissions) ON CONFLICT DO NOTHING;
  INSERT INTO {{schema}}.tf_table_person_grants(membership_id,asset_id,permission)
    SELECT creation.membership_id,creation.table_id,unnest(permissions) ON CONFLICT DO NOTHING;
  UPDATE {{schema}}.tf_table_executions SET creation_access_granted_at=clock_timestamp() WHERE id=execution_id;
  UPDATE {{schema}}.tf_authorization_lock SET lock_version=lock_version+1 WHERE id=1;
END
$$;

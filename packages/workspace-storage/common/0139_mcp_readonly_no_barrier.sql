CREATE OR REPLACE FUNCTION {{schema}}.tf_mcp_validate_claim()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
BEGIN
  PERFORM 1 FROM {{schema}}.tf_mcp_integrations WHERE id=NEW.integration_id FOR UPDATE;
  IF NOT EXISTS (SELECT 1 FROM {{schema}}.tf_mcp_actions WHERE id=NEW.action_id AND integration_id=NEW.integration_id AND expires_at>clock_timestamp()) THEN
    RAISE EXCEPTION 'Invalid MCP claim';
  END IF;
  IF EXISTS (
    SELECT 1 FROM {{schema}}.tf_mcp_claims c
    JOIN {{schema}}.tf_mcp_actions a ON a.id=c.action_id
    LEFT JOIN {{schema}}.tf_mcp_tool_revisions tr ON tr.integration_id=a.integration_id AND tr.name=a.tool_name AND tr.revision=a.tool_revision
    LEFT JOIN {{schema}}.tf_mcp_receipts r ON r.action_id=c.action_id
    WHERE c.integration_id=NEW.integration_id
      AND (
        r.action_id IS NULL
        OR (
          r.status='outcome-unknown'
          AND NOT ((tr.tool->'annotations'->>'readOnlyHint') IS NOT DISTINCT FROM 'true' AND (tr.tool->'annotations'->>'destructiveHint') IS DISTINCT FROM 'true')
          AND NOT EXISTS (SELECT 1 FROM {{schema}}.tf_mcp_reconciliations h WHERE h.action_id=c.action_id AND h.observation<>'still-unknown')
        )
      )
  ) THEN
    RAISE EXCEPTION 'MCP integration blocked';
  END IF;
  IF EXISTS (SELECT 1 FROM {{schema}}.tf_mcp_cancellations WHERE action_id=NEW.action_id) OR
     EXISTS (SELECT 1 FROM {{schema}}.tf_mcp_decisions WHERE action_id=NEW.action_id AND decision='reject') THEN
    RAISE EXCEPTION 'MCP action cancelled';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM {{schema}}.tf_mcp_actions a JOIN {{schema}}.tf_mcp_decisions d ON d.action_id=a.id
    WHERE a.id=NEW.action_id AND d.decision='approve' AND d.digest=a.digest AND d.membership_id=(a.requester->>'membershipId')::uuid)
    AND NOT EXISTS (SELECT 1 FROM {{schema}}.tf_mcp_actions a JOIN {{schema}}.tf_mcp_policy_evaluations e ON e.action_id=a.id
      JOIN {{schema}}.tf_mcp_tool_policies p ON p.integration_id=a.integration_id AND p.name=a.tool_name
      WHERE a.id=NEW.action_id AND NOT a.requires_consent AND e.digest=a.digest AND e.policy_version=a.policy_version
      AND p.policy_version=a.policy_version AND p.standing_exception AND p.enabled_revision=a.tool_revision) THEN
    RAISE EXCEPTION 'MCP approval required';
  END IF;
  RETURN NEW;
END $function$;

-- In Auto mode a change with no recorded decision may be sent. A recorded rejection, expiry and the digest still apply.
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

-- In Auto mode an MCP action with a recorded policy evaluation may be claimed without a standing exception.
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
      AND p.policy_version=a.policy_version AND p.enabled_revision=a.tool_revision
      AND ((p.standing_exception AND a.origin->>'kind'<>'named-task') OR EXISTS (SELECT 1 FROM {{schema}}.tf_action_review WHERE id=1 AND mode='auto'))) THEN
    RAISE EXCEPTION 'MCP approval required';
  END IF;
  RETURN NEW;
END $function$;
REVOKE ALL ON FUNCTION {{schema}}.tf_mcp_validate_claim() FROM PUBLIC;
GRANT SELECT ON {{schema}}.tf_action_review TO {{confirmation}};

CREATE TABLE {{schema}}.tf_audit_policy (
  id integer PRIMARY KEY CHECK (id = 1),
  activated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  retention_days integer NOT NULL DEFAULT 90 CHECK (retention_days BETWEEN 1 AND 3650),
  expired_before timestamptz NOT NULL DEFAULT '-infinity',
  revision bigint NOT NULL DEFAULT 0
);
INSERT INTO {{schema}}.tf_audit_policy (id) VALUES (1);

CREATE TABLE {{schema}}.tf_auditors (
  membership_id uuid PRIMARY KEY REFERENCES {{schema}}.tf_memberships(id) ON DELETE CASCADE
);

CREATE TABLE {{schema}}.tf_audit_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  recorded_xid xid8 NOT NULL DEFAULT pg_current_xact_id(),
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  actor_id text NOT NULL,
  action text NOT NULL,
  target_id uuid NOT NULL,
  outcome text NOT NULL,
  correlation_id uuid NOT NULL
);
CREATE INDEX tf_audit_history_time ON {{schema}}.tf_audit_history (occurred_at, id);
CREATE INDEX tf_audit_history_action ON {{schema}}.tf_audit_history (action, occurred_at, id);
REVOKE ALL ON {{schema}}.tf_audit_policy, {{schema}}.tf_auditors, {{schema}}.tf_audit_history FROM PUBLIC;
GRANT SELECT ON {{schema}}.tf_audit_policy, {{schema}}.tf_auditors, {{schema}}.tf_audit_history TO {{runtime}};

CREATE TABLE {{schema}}.tf_audit_signing_secrets (
  id uuid PRIMARY KEY,
  destination jsonb NOT NULL,
  envelope jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE {{schema}}.tf_audit_delivery (
  id integer PRIMARY KEY CHECK (id=1),
  generation uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  secret_id uuid NOT NULL REFERENCES {{schema}}.tf_audit_signing_secrets(id) ON DELETE CASCADE,
  cadence text NOT NULL CHECK (cadence IN ('hourly','daily')),
  activated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  start_snapshot pg_snapshot,
  next_at timestamptz NOT NULL,
  last_success timestamptz,
  failures integer NOT NULL DEFAULT 0,
  lease uuid,
  batch uuid,
  pending uuid[],
  digests text[] NOT NULL DEFAULT '{}'
);
CREATE TABLE {{schema}}.tf_audit_delivered (
  event_id uuid PRIMARY KEY REFERENCES {{schema}}.tf_audit_history(id) ON DELETE CASCADE,
  generation uuid NOT NULL REFERENCES {{schema}}.tf_audit_delivery(generation) ON DELETE CASCADE
);
REVOKE ALL ON {{schema}}.tf_audit_signing_secrets, {{schema}}.tf_audit_delivery, {{schema}}.tf_audit_delivered FROM PUBLIC;
GRANT SELECT, INSERT, DELETE ON {{schema}}.tf_audit_signing_secrets TO {{runtime}};
GRANT SELECT, INSERT, UPDATE, DELETE ON {{schema}}.tf_audit_delivery TO {{runtime}};
GRANT SELECT, INSERT ON {{schema}}.tf_audit_delivered TO {{runtime}};

CREATE FUNCTION {{schema}}.tf_capture_audit_history() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  actor text;
  operation text;
  target uuid;
  result text;
  correlation uuid;
BEGIN
  CASE TG_TABLE_NAME
    WHEN 'tf_audit_events' THEN
      IF NEW.operation !~ '^(member|team|grant|revoke|person|capability|invitation|audit)[.:]'
        AND NEW.operation NOT IN (
          'table.transfer', 'agent.activate', 'agent.configure', 'agent.activation.revoke',
          'agent.policy.update', 'agent.definition.accepted', 'agent.archive', 'agent.restore', 'agent.delete'
        ) THEN
        RETURN NULL;
      END IF;
      actor := NEW.actor_id;
      operation := NEW.operation;
      target := NEW.subject_id;
      result := 'completed';
      correlation := NEW.id;
    WHEN 'tf_conversation_approval_resolutions' THEN
      actor := coalesce(NEW.membership_id::text, 'system');
      operation := 'approval.conversation';
      target := NEW.request_id;
      result := NEW.resolution;
      correlation := coalesce(NEW.command_id, NEW.request_id);
    WHEN 'tf_agent_task_decisions' THEN
      actor := NEW.membership_id::text;
      operation := 'approval.task';
      target := NEW.proposal_id;
      result := NEW.decision;
      correlation := NEW.proposal_id;
    WHEN 'tf_agent_plan_approvals' THEN
      actor := NEW.approved_by_membership_id::text;
      operation := 'approval.plan';
      target := NEW.plan_id;
      result := 'approved';
      correlation := NEW.request_id;
    WHEN 'tf_mcp_decisions', 'tf_mcp_policy_evaluations', 'tf_mcp_claims',
         'tf_mcp_receipts', 'tf_mcp_reconciliations' THEN
      target := NEW.action_id;
      SELECT coalesce(t.agent_id::text, 'system'), coalesce(b.run_id, (a.origin->>'taskId')::uuid)
        INTO actor, correlation
        FROM {{schema}}.tf_mcp_actions a
        LEFT JOIN {{schema}}.tf_agent_tasks t ON t.id=(a.origin->>'taskId')::uuid
        LEFT JOIN {{schema}}.tf_agent_tool_calls c ON c.id=a.id
        LEFT JOIN {{schema}}.tf_agent_task_runs b ON b.run_id=c.run_id AND b.task_id=t.id
        WHERE a.id=target AND a.origin->>'kind'='named-task';
      IF NOT FOUND THEN RETURN NULL; END IF;
      CASE TG_TABLE_NAME
        WHEN 'tf_mcp_decisions' THEN
          actor := NEW.membership_id::text;
          operation := 'approval.mcp';
          result := NEW.decision;
        WHEN 'tf_mcp_policy_evaluations' THEN
          actor := 'system';
          operation := 'approval.mcp';
          result := 'policy-approved';
        WHEN 'tf_mcp_claims' THEN
          operation := 'agent.mcp.claim';
          result := 'claimed';
        WHEN 'tf_mcp_receipts' THEN
          operation := 'agent.mcp.receipt';
          result := NEW.status;
        WHEN 'tf_mcp_reconciliations' THEN
          actor := NEW.membership_id::text;
          operation := 'agent.mcp.reconcile';
          result := NEW.observation;
      END CASE;
    WHEN 'tf_agent_tool_calls' THEN
      SELECT r.agent_id::text INTO STRICT actor FROM {{schema}}.tf_agent_runs r WHERE r.id=NEW.run_id;
      operation := 'agent.tool';
      target := NEW.id;
      result := NEW.status;
      correlation := NEW.run_id;
  END CASE;
  INSERT INTO {{schema}}.tf_audit_history (actor_id,action,target_id,outcome,correlation_id)
    VALUES (actor,operation,target,result,correlation);
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION {{schema}}.tf_capture_audit_history() FROM PUBLIC;

CREATE TRIGGER tf_capture_access AFTER INSERT ON {{schema}}.tf_audit_events
  FOR EACH ROW EXECUTE FUNCTION {{schema}}.tf_capture_audit_history();
CREATE TRIGGER tf_capture_resolution AFTER INSERT ON {{schema}}.tf_conversation_approval_resolutions
  FOR EACH ROW EXECUTE FUNCTION {{schema}}.tf_capture_audit_history();
CREATE TRIGGER tf_capture_decision AFTER INSERT ON {{schema}}.tf_agent_task_decisions
  FOR EACH ROW EXECUTE FUNCTION {{schema}}.tf_capture_audit_history();
CREATE TRIGGER tf_capture_plan AFTER INSERT ON {{schema}}.tf_agent_plan_approvals
  FOR EACH ROW EXECUTE FUNCTION {{schema}}.tf_capture_audit_history();
CREATE TRIGGER tf_capture_mcp_decision AFTER INSERT ON {{schema}}.tf_mcp_decisions
  FOR EACH ROW EXECUTE FUNCTION {{schema}}.tf_capture_audit_history();
CREATE TRIGGER tf_capture_mcp_policy AFTER INSERT ON {{schema}}.tf_mcp_policy_evaluations
  FOR EACH ROW EXECUTE FUNCTION {{schema}}.tf_capture_audit_history();
CREATE TRIGGER tf_capture_mcp_claim AFTER INSERT ON {{schema}}.tf_mcp_claims
  FOR EACH ROW EXECUTE FUNCTION {{schema}}.tf_capture_audit_history();
CREATE TRIGGER tf_capture_mcp_receipt AFTER INSERT ON {{schema}}.tf_mcp_receipts
  FOR EACH ROW EXECUTE FUNCTION {{schema}}.tf_capture_audit_history();
CREATE TRIGGER tf_capture_mcp_reconciliation AFTER INSERT ON {{schema}}.tf_mcp_reconciliations
  FOR EACH ROW EXECUTE FUNCTION {{schema}}.tf_capture_audit_history();
CREATE TRIGGER tf_capture_tool_start AFTER INSERT ON {{schema}}.tf_agent_tool_calls
  FOR EACH ROW EXECUTE FUNCTION {{schema}}.tf_capture_audit_history();
CREATE TRIGGER tf_capture_tool_change AFTER UPDATE OF status ON {{schema}}.tf_agent_tool_calls
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION {{schema}}.tf_capture_audit_history();

CREATE FUNCTION {{schema}}.tf_remove_auditor() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  DELETE FROM {{schema}}.tf_auditors WHERE membership_id=NEW.id;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION {{schema}}.tf_remove_auditor() FROM PUBLIC;
CREATE TRIGGER tf_remove_auditor AFTER UPDATE OF removed_at ON {{schema}}.tf_memberships
  FOR EACH ROW WHEN (NEW.removed_at IS NOT NULL)
  EXECUTE FUNCTION {{schema}}.tf_remove_auditor();

CREATE FUNCTION {{schema}}.tf_set_audit_policy(
  actor text, member uuid, target uuid, assign boolean, days integer
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  operation text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM {{schema}}.tf_memberships
    WHERE id=member AND user_id=actor AND role='admin' AND removed_at IS NULL FOR SHARE) THEN
    RAISE insufficient_privilege;
  END IF;
  IF days IS NOT NULL THEN
    UPDATE {{schema}}.tf_audit_policy SET
      expired_before=greatest(expired_before,clock_timestamp()-make_interval(days=>least(retention_days,days))),
      retention_days=days, revision=revision+1 WHERE id=1;
    IF NOT FOUND THEN RAISE EXCEPTION 'Missing audit policy'; END IF;
    operation := 'audit.retention';
    target := regexp_replace(replace('{{schema}}','"',''),'^ws_','')::uuid;
  ELSE
    IF NOT EXISTS (SELECT 1 FROM {{schema}}.tf_memberships
      WHERE id=target AND removed_at IS NULL FOR SHARE) THEN RETURN false; END IF;
    IF assign THEN
      INSERT INTO {{schema}}.tf_auditors VALUES (target) ON CONFLICT DO NOTHING;
      operation := 'audit.auditor.grant';
    ELSE
      DELETE FROM {{schema}}.tf_auditors WHERE membership_id=target;
      operation := 'audit.auditor.revoke';
    END IF;
    IF NOT FOUND THEN RETURN true; END IF;
  END IF;
  INSERT INTO {{schema}}.tf_audit_events (id,actor_id,operation,subject_id)
    VALUES (gen_random_uuid(),member,operation,target);
  RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION {{schema}}.tf_set_audit_policy(text,uuid,uuid,boolean,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION {{schema}}.tf_set_audit_policy(text,uuid,uuid,boolean,integer) TO {{runtime}};

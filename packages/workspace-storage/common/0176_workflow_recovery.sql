ALTER TABLE {{schema}}.tf_workflow_runs
  ADD COLUMN recovery_state text CHECK (recovery_state IN ('held', 'failed', 'unsafe', 'resumed')),
  ADD COLUMN resumed_from_at timestamptz;
GRANT UPDATE (recovery_state, revision, sponsorship_id) ON {{schema}}.tf_workflow_runs TO {{runtime}};
CREATE INDEX tf_workflow_runs_recovery
  ON {{schema}}.tf_workflow_runs (workflow_id, (COALESCE(resumed_from_at, created_at)), id)
  WHERE recovery_state IN ('held', 'failed');

CREATE TABLE {{schema}}.tf_workflow_recoveries (
  workflow_id uuid PRIMARY KEY REFERENCES {{schema}}.tf_workflows(id) ON DELETE CASCADE,
  error_code text NOT NULL,
  step_id text,
  first_run_id uuid NOT NULL,
  probe_run_id uuid,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  trial boolean NOT NULL DEFAULT false,
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  next_attempt_at timestamptz NOT NULL,
  notified_at timestamptz,
  ended_at timestamptz,
  outcome text CHECK (outcome IN ('succeeded', 'released', 'stopped')),
  CHECK ((ended_at IS NULL) = (outcome IS NULL))
);
CREATE INDEX tf_workflow_recoveries_open
  ON {{schema}}.tf_workflow_recoveries (next_attempt_at) WHERE ended_at IS NULL;
REVOKE ALL ON {{schema}}.tf_workflow_recoveries FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON {{schema}}.tf_workflow_recoveries TO {{runtime}};

WITH switched_off AS (
  SELECT w.id
  FROM {{schema}}.tf_workflows w
  WHERE NOT w.enabled AND w.archived_at IS NULL AND w.active_revision IS NOT NULL
    AND (
      SELECT e.operation FROM {{schema}}.tf_audit_events e
      WHERE e.subject_id = w.id
        AND (e.operation IN ('workflow.activate', 'workflow.sponsor') OR e.operation LIKE 'workflow.disable%')
      ORDER BY e.created_at DESC LIMIT 1
    ) = 'workflow.disable.consecutive-failures'
), recent AS (
  SELECT s.id AS workflow_id, r.id, r.status, r.error, r.created_at,
    row_number() OVER (PARTITION BY s.id ORDER BY r.created_at DESC, r.id DESC) AS position
  FROM switched_off s
  JOIN {{schema}}.tf_workflow_runs r ON r.workflow_id = s.id AND r.status IN ('completed', 'failed')
), eligible AS (
  SELECT workflow_id,
    (array_agg(id ORDER BY position))[1] AS run_id,
    (array_agg(error ORDER BY position))[1] AS error
  FROM recent
  WHERE position <= 3
  GROUP BY workflow_id
  HAVING count(*) = 3
    AND max(created_at) > clock_timestamp() - interval '30 days'
    AND bool_and(status = 'failed' AND error IN (
      'snippet-runner-unavailable', 'snippet-runner-deadline', 'snippet-unavailable', 'snippet-interrupted',
      'snippet-cleanup-failed', 'snippet-broker-rejected', 'decide-failed',
      'http-request-timeout', 'http-request-failed'
    ))
), marked AS (
  UPDATE {{schema}}.tf_workflow_runs r SET recovery_state = 'failed'
  FROM eligible e WHERE r.id = e.run_id
)
INSERT INTO {{schema}}.tf_workflow_recoveries (workflow_id, error_code, first_run_id, trial, next_attempt_at)
SELECT workflow_id, error, run_id, true, clock_timestamp() FROM eligible;

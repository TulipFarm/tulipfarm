CREATE TABLE app.operation_drafts (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES app.workspaces(id) ON DELETE CASCADE,
  owner_id uuid NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
  definition jsonb NOT NULL,
  sample_job jsonb,
  sample_result jsonb,
  previous_preview jsonb,
  revision integer NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX operation_drafts_owner ON app.operation_drafts (owner_id, workspace_id, updated_at DESC);
CREATE INDEX operation_drafts_jobs ON app.operation_drafts (updated_at) WHERE sample_job IS NOT NULL;

CREATE TABLE app.operation_preview_usage (
  user_id uuid PRIMARY KEY REFERENCES app.users(id) ON DELETE CASCADE,
  free_runs smallint NOT NULL CHECK (free_runs BETWEEN 0 AND 3)
);
REVOKE ALL ON app.operation_drafts, app.operation_preview_usage FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE (definition, sample_job, sample_result, previous_preview, revision, updated_at) ON app.operation_drafts TO tulipfarm;
GRANT SELECT, INSERT, UPDATE (free_runs) ON app.operation_preview_usage TO tulipfarm;

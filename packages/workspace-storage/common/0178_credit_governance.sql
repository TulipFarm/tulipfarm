ALTER TABLE {{schema}}.tf_member_teams ADD COLUMN IF NOT EXISTS enrollment_id uuid NOT NULL DEFAULT gen_random_uuid();
GRANT SELECT (enrollment_id) ON {{schema}}.tf_member_teams TO {{runtime}};

CREATE TABLE IF NOT EXISTS {{schema}}.tf_credit_policies (
  version bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  operator uuid NOT NULL REFERENCES {{schema}}.tf_memberships(id),
  policy jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE IF NOT EXISTS {{schema}}.tf_credit_assignments (
  root_id uuid PRIMARY KEY,
  version bigint NOT NULL REFERENCES {{schema}}.tf_credit_policies(version),
  sponsor uuid NOT NULL REFERENCES {{schema}}.tf_memberships(id),
  enrollment uuid NOT NULL,
  team uuid NOT NULL,
  target uuid NOT NULL,
  kind text NOT NULL CHECK(kind IN ('project','workflow'))
);
CREATE TABLE IF NOT EXISTS {{schema}}.tf_credit_admissions (
  id text PRIMARY KEY REFERENCES {{schema}}.tf_credit_usage(id),
  version bigint NOT NULL REFERENCES {{schema}}.tf_credit_policies(version),
  root_id uuid NOT NULL REFERENCES {{schema}}.tf_credit_assignments(root_id),
  lineage uuid[] NOT NULL,
  scopes text[] NOT NULL,
  settled_at timestamptz
);
CREATE INDEX IF NOT EXISTS tf_credit_admissions_period ON {{schema}}.tf_credit_admissions(settled_at);
GRANT SELECT,INSERT ON {{schema}}.tf_credit_policies, {{schema}}.tf_credit_assignments, {{schema}}.tf_credit_admissions TO {{runtime}};
GRANT UPDATE(settled_at) ON {{schema}}.tf_credit_admissions TO {{runtime}};

CREATE TABLE IF NOT EXISTS {{schema}}.tf_credit_resources (
  id text PRIMARY KEY REFERENCES {{schema}}.tf_credit_admissions(id),
  task_id uuid NOT NULL,
  session_id uuid,
  started_at timestamptz NOT NULL,
  deadline timestamptz NOT NULL CHECK (deadline > started_at),
  hourly numeric(30,0) NOT NULL CHECK (hourly >= 0),
  rate numeric(30,0) NOT NULL CHECK (rate >= 0),
  opened_at timestamptz,
  active_at timestamptz,
  closes_at timestamptz,
  ended_at timestamptz,
  UNIQUE(session_id,deadline),
  UNIQUE(session_id,opened_at)
);
CREATE INDEX IF NOT EXISTS tf_credit_resources_open ON {{schema}}.tf_credit_resources(closes_at) WHERE ended_at IS NULL AND session_id IS NOT NULL;
GRANT SELECT,INSERT,UPDATE(opened_at,active_at,closes_at,ended_at) ON {{schema}}.tf_credit_resources TO {{runtime}};

CREATE TABLE IF NOT EXISTS {{schema}}.tf_credit_waits (
  position bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  task_id uuid REFERENCES {{schema}}.tf_agent_tasks(id) ON DELETE CASCADE,
  run_id uuid NOT NULL,
  generation integer NOT NULL,
  scope text NOT NULL,
  queued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  paused_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(run_id,generation),
  FOREIGN KEY(run_id,generation) REFERENCES {{schema}}.tf_model_generations(run_id,generation) ON DELETE CASCADE
);
GRANT SELECT,INSERT,DELETE,UPDATE(scope,paused_at) ON {{schema}}.tf_credit_waits TO {{runtime}};
GRANT UPDATE(deadline) ON {{schema}}.tf_model_generations TO {{runtime}};

CREATE TABLE IF NOT EXISTS {{schema}}.tf_credit_decisions (
  sequence bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id uuid NOT NULL,
  generation integer NOT NULL,
  operation text NOT NULL,
  reason text NOT NULL,
  queued boolean NOT NULL,
  decided_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
GRANT SELECT,INSERT ON {{schema}}.tf_credit_decisions TO {{runtime}};

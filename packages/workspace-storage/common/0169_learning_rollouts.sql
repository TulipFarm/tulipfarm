CREATE TABLE IF NOT EXISTS {{schema}}.tf_learning_corrections (
  id uuid PRIMARY KEY,
  task_id uuid NOT NULL REFERENCES {{schema}}.tf_agent_tasks(id),
  owner_id uuid NOT NULL REFERENCES {{schema}}.tf_memberships(id),
  skill_id uuid NOT NULL,
  baseline text NOT NULL,
  correction text NOT NULL,
  frozen jsonb NOT NULL,
  outcome text NOT NULL,
  kind text NOT NULL CHECK(kind IN ('procedure','exception','preference')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(skill_id,baseline) REFERENCES {{schema}}.tf_workspace_skill_reviews(skill_id,revision)
);
CREATE TABLE IF NOT EXISTS {{schema}}.tf_learning_rollouts (
  id uuid PRIMARY KEY,
  lesson uuid NOT NULL REFERENCES {{schema}}.tf_learning_corrections(id),
  agent_id uuid NOT NULL REFERENCES {{schema}}.tf_agents(id),
  agent_revision text NOT NULL,
  journey text NOT NULL,
  trigger_table uuid REFERENCES {{schema}}.tf_table_catalog(id),
  replay_started timestamptz,
  UNIQUE(lesson),
  skill_id uuid NOT NULL,
  candidate text NOT NULL,
  backup uuid NOT NULL REFERENCES {{schema}}.tf_memberships(id),
  expires timestamptz NOT NULL,
  reviewer uuid REFERENCES {{schema}}.tf_memberships(id),
  stage text NOT NULL DEFAULT 'draft' CHECK(stage IN ('draft','pilot','full','stopped')),
  started timestamptz,
  advanced timestamptz,
  stopped timestamptz,
  reason text,
  eligible bigint NOT NULL DEFAULT 0,
  FOREIGN KEY(skill_id,candidate) REFERENCES {{schema}}.tf_workspace_skill_revisions(skill_id,revision)
);
CREATE UNIQUE INDEX IF NOT EXISTS tf_learning_active ON {{schema}}.tf_learning_rollouts(agent_id,journey) WHERE stage IN ('pilot','full');
CREATE UNIQUE INDEX IF NOT EXISTS tf_learning_trigger ON {{schema}}.tf_learning_rollouts(agent_id,trigger_table) WHERE stage IN ('pilot','full');
CREATE TABLE IF NOT EXISTS {{schema}}.tf_learning_notices (
  rollout uuid NOT NULL REFERENCES {{schema}}.tf_learning_rollouts(id),
  membership_id uuid NOT NULL REFERENCES {{schema}}.tf_memberships(id),
  reason text NOT NULL,
  restored text,
  notified_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(rollout,membership_id)
);
GRANT SELECT,INSERT ON {{schema}}.tf_learning_notices TO {{runtime}};
CREATE TABLE IF NOT EXISTS {{schema}}.tf_learning_replays (
  rollout uuid PRIMARY KEY REFERENCES {{schema}}.tf_learning_rollouts(id),
  evidence jsonb NOT NULL,
  verdict text NOT NULL CHECK(verdict IN ('pass','blocked','inconclusive')),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE IF NOT EXISTS {{schema}}.tf_learning_pins (
  task_id uuid PRIMARY KEY REFERENCES {{schema}}.tf_agent_tasks(id),
  rollout uuid NOT NULL REFERENCES {{schema}}.tf_learning_rollouts(id),
  stage text NOT NULL,
  assigned_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS tf_learning_pins_rollout ON {{schema}}.tf_learning_pins(rollout);
CREATE TABLE IF NOT EXISTS {{schema}}.tf_learning_outcomes (
  task_id uuid PRIMARY KEY REFERENCES {{schema}}.tf_learning_pins(task_id),
  receipt text UNIQUE CHECK(receipt IS NOT NULL OR (protected_failure AND NOT success)),
  success boolean NOT NULL,
  protected_failure boolean NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
GRANT SELECT,INSERT ON {{schema}}.tf_learning_corrections,{{schema}}.tf_learning_rollouts,
  {{schema}}.tf_learning_replays,{{schema}}.tf_learning_pins,{{schema}}.tf_learning_outcomes TO {{runtime}};
GRANT UPDATE (reviewer,stage,started,advanced,stopped,reason,eligible,replay_started) ON {{schema}}.tf_learning_rollouts TO {{runtime}};

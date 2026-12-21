CREATE TABLE IF NOT EXISTS {{schema}}.tf_agent_repository_grants (
  membership_id uuid NOT NULL REFERENCES {{schema}}.tf_memberships(id),
  agent_id uuid NOT NULL,
  revision text NOT NULL,
  repository_id text NOT NULL CHECK (repository_id ~ '^[1-9][0-9]{0,19}$'),
  identity_id text NOT NULL CHECK (identity_id ~ '^[1-9][0-9]{0,19}$'),
  action text NOT NULL CHECK (action IN ('repair','review','resolve','approve','merge')),
  granted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (agent_id,revision) REFERENCES {{schema}}.tf_agent_definitions(agent_id,revision),
  PRIMARY KEY (membership_id,agent_id,repository_id,identity_id,action)
);
GRANT SELECT,INSERT,DELETE ON {{schema}}.tf_agent_repository_grants TO {{runtime}};

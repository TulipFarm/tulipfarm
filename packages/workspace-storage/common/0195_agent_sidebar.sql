CREATE TABLE IF NOT EXISTS {{schema}}.tf_agent_sidebar_preferences (
  membership_id uuid NOT NULL REFERENCES {{schema}}.tf_memberships(id),
  agent_id uuid NOT NULL REFERENCES {{schema}}.tf_agents(id),
  pinned boolean NOT NULL DEFAULT false,
  hidden boolean NOT NULL DEFAULT false,
  PRIMARY KEY (membership_id, agent_id)
);
CREATE INDEX IF NOT EXISTS tf_agent_sidebar_preferences_agent ON {{schema}}.tf_agent_sidebar_preferences (agent_id);
REVOKE ALL ON {{schema}}.tf_agent_sidebar_preferences FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON {{schema}}.tf_agent_sidebar_preferences TO {{runtime}};

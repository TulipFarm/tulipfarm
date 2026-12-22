CREATE TABLE IF NOT EXISTS {{schema}}.tf_skill_learning_start (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  started_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
INSERT INTO {{schema}}.tf_skill_learning_start DEFAULT VALUES ON CONFLICT DO NOTHING;
REVOKE ALL ON {{schema}}.tf_skill_learning_start FROM PUBLIC;
GRANT SELECT ON {{schema}}.tf_skill_learning_start TO {{runtime}};
CREATE TABLE IF NOT EXISTS {{schema}}.tf_learned_skills (
  skill_id uuid PRIMARY KEY REFERENCES {{schema}}.tf_workspace_skills(id),
  endpoint text NOT NULL
);
REVOKE ALL ON {{schema}}.tf_learned_skills FROM PUBLIC;
GRANT SELECT, INSERT ON {{schema}}.tf_learned_skills TO {{runtime}};

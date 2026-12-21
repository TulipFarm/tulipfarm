CREATE TABLE {{schema}}.tf_github_member_settings (
  membership_id uuid PRIMARY KEY REFERENCES {{schema}}.tf_memberships(id) ON DELETE CASCADE,
  post_as text NOT NULL DEFAULT 'bot' CHECK (post_as IN ('bot', 'member', 'ask')),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

REVOKE ALL ON {{schema}}.tf_github_member_settings FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON {{schema}}.tf_github_member_settings TO {{runtime}};
GRANT SELECT ON {{schema}}.tf_github_member_settings TO {{confirmation}};

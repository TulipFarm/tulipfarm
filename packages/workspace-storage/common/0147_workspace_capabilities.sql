CREATE TABLE {{schema}}.tf_workspace_capability_grants (
  capability text NOT NULL CHECK (capability IN (
    'tables.create',
    'agents.create',
    'workflows.create',
    'files.create',
    'integrations.manage',
    'secrets.manage',
    'members.manage',
    'settings.manage'
  )),
  subject_kind text NOT NULL CHECK (subject_kind IN ('everyone', 'admins', 'team', 'member')),
  subject_id uuid,
  granted_by uuid REFERENCES {{schema}}.tf_memberships(id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (
    (subject_kind IN ('everyone', 'admins') AND subject_id IS NULL)
    OR (subject_kind IN ('team', 'member') AND subject_id IS NOT NULL)
  )
);

CREATE UNIQUE INDEX tf_workspace_capability_grants_unique
  ON {{schema}}.tf_workspace_capability_grants (
    capability,
    subject_kind,
    COALESCE(subject_id, '00000000-0000-0000-0000-000000000000'::uuid)
  );

CREATE INDEX tf_workspace_capability_grants_subject
  ON {{schema}}.tf_workspace_capability_grants (subject_kind, subject_id)
  WHERE subject_id IS NOT NULL;

REVOKE ALL ON {{schema}}.tf_workspace_capability_grants FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON {{schema}}.tf_workspace_capability_grants TO {{runtime}};

INSERT INTO {{schema}}.tf_workspace_capability_grants (capability, subject_kind, subject_id)
VALUES
  ('tables.create', 'everyone', NULL),
  ('agents.create', 'admins', NULL),
  ('workflows.create', 'admins', NULL),
  ('files.create', 'everyone', NULL),
  ('integrations.manage', 'admins', NULL),
  ('secrets.manage', 'admins', NULL),
  ('members.manage', 'admins', NULL),
  ('settings.manage', 'admins', NULL)
ON CONFLICT DO NOTHING;

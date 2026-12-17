CREATE TABLE {{schema}}.tf_task_access (
  table_id uuid NOT NULL,
  row_id uuid NOT NULL,
  owner_membership_id uuid NOT NULL REFERENCES {{schema}}.tf_memberships(id),
  visibility text NOT NULL CHECK (visibility IN ('restricted', 'workspace')),
  workspace_role text NOT NULL DEFAULT 'write' CHECK (workspace_role IN ('read', 'write')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (table_id, row_id)
);

CREATE INDEX tf_task_access_owner_idx
  ON {{schema}}.tf_task_access (table_id, owner_membership_id);

REVOKE ALL ON {{schema}}.tf_task_access FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON {{schema}}.tf_task_access TO {{runtime}};

CREATE TABLE {{schema}}.tf_task_grants (
  table_id uuid NOT NULL,
  row_id uuid NOT NULL,
  principal_type text NOT NULL CHECK (principal_type IN ('member', 'team')),
  principal_id uuid NOT NULL,
  role text NOT NULL CHECK (role IN ('read', 'write')),
  granted_by uuid REFERENCES {{schema}}.tf_memberships(id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (table_id, row_id, principal_type, principal_id)
);

CREATE INDEX tf_task_grants_principal_idx
  ON {{schema}}.tf_task_grants (principal_type, principal_id, table_id);

REVOKE ALL ON {{schema}}.tf_task_grants FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON {{schema}}.tf_task_grants TO {{runtime}};

CREATE TABLE {{schema}}.tf_task_watchers (
  table_id uuid NOT NULL,
  row_id uuid NOT NULL,
  membership_id uuid NOT NULL REFERENCES {{schema}}.tf_memberships(id),
  source text NOT NULL DEFAULT 'manual' CHECK (source IN ('creator', 'assigned', 'commented', 'manual')),
  muted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (table_id, row_id, membership_id)
);

CREATE INDEX tf_task_watchers_member_idx
  ON {{schema}}.tf_task_watchers (membership_id, table_id)
  WHERE NOT muted;

REVOKE ALL ON {{schema}}.tf_task_watchers FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON {{schema}}.tf_task_watchers TO {{runtime}};

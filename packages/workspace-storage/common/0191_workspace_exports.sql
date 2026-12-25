CREATE TABLE IF NOT EXISTS {{schema}}.tf_workspace_exports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  membership_id uuid NOT NULL REFERENCES {{schema}}.tf_memberships(id) ON DELETE CASCADE,
  include_audit boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL DEFAULT clock_timestamp()+interval '24 hours',
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','building','ready','failed')),
  progress integer NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND 100),
  lease uuid,
  heartbeat timestamptz,
  fingerprint text,
  stream_id uuid UNIQUE,
  archive_size bigint CHECK (archive_size BETWEEN 1 AND 4294967295),
  archive_digest text,
  CHECK ((status='ready')=(stream_id IS NOT NULL AND archive_size IS NOT NULL AND fingerprint IS NOT NULL AND archive_digest IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS tf_workspace_export_active ON {{schema}}.tf_workspace_exports(membership_id)
  WHERE status IN ('queued','building');
REVOKE ALL ON {{schema}}.tf_workspace_exports FROM PUBLIC;
GRANT SELECT,INSERT,UPDATE,DELETE ON {{schema}}.tf_workspace_exports TO {{runtime}};

CREATE TABLE IF NOT EXISTS {{schema}}.tf_workspace_export_parts (
  stream_id uuid NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal BETWEEN 0 AND 4095),
  size integer NOT NULL CHECK (size BETWEEN 1 AND 1048576),
  digest text NOT NULL,
  cleanup_after timestamptz NOT NULL DEFAULT clock_timestamp()+interval '2 minutes',
  PRIMARY KEY(stream_id,ordinal)
);
REVOKE ALL ON {{schema}}.tf_workspace_export_parts FROM PUBLIC;
GRANT SELECT,INSERT,UPDATE,DELETE ON {{schema}}.tf_workspace_export_parts TO {{runtime}};

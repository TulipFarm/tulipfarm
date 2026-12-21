CREATE TABLE app.official_skills_bundles (
  slot text PRIMARY KEY CHECK (slot = 'active'),
  bundle_sha256 text NOT NULL,
  commit_sha text NOT NULL,
  manifest_url text NOT NULL,
  etag text,
  synced_at timestamptz NOT NULL DEFAULT now(),
  bundle_json jsonb NOT NULL
);

REVOKE ALL ON app.official_skills_bundles FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'tulipfarm') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON app.official_skills_bundles TO tulipfarm;
  END IF;
END $$;

CREATE TABLE {{schema}}.tf_member_browser_profiles (
  membership_id uuid PRIMARY KEY REFERENCES {{schema}}.tf_memberships(id) ON DELETE CASCADE,
  state jsonb NOT NULL,
  sites text[] NOT NULL DEFAULT '{}'::text[],
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  saved_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE FUNCTION {{schema}}.tf_delete_removed_member_browser_profile()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.removed_at IS NOT NULL AND OLD.removed_at IS NULL THEN
    DELETE FROM {{schema}}.tf_member_browser_profiles
    WHERE membership_id = NEW.id;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER tf_memberships_delete_browser_profile
  AFTER UPDATE OF removed_at ON {{schema}}.tf_memberships
  FOR EACH ROW
  EXECUTE FUNCTION {{schema}}.tf_delete_removed_member_browser_profile();

REVOKE ALL ON {{schema}}.tf_member_browser_profiles FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON {{schema}}.tf_member_browser_profiles TO {{runtime}};

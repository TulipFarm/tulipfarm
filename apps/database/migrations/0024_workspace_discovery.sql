CREATE TABLE app.discovery_candidates (
  user_id text NOT NULL,
  workspace_id uuid NOT NULL REFERENCES app.workspace_storage(workspace_id) ON DELETE CASCADE,
  PRIMARY KEY (user_id, workspace_id)
);
CREATE INDEX discovery_candidates_workspace ON app.discovery_candidates (workspace_id);
CREATE TABLE app.discovery_coverage (
  workspace_id uuid PRIMARY KEY REFERENCES app.workspace_storage(workspace_id) ON DELETE CASCADE,
  generation integer NOT NULL,
  relation_id oid NOT NULL
);
REVOKE ALL ON app.discovery_candidates, app.discovery_coverage FROM PUBLIC;

CREATE FUNCTION app.discovery_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  workspace uuid := TG_ARGV[0]::uuid;
BEGIN
  IF TG_TABLE_SCHEMA <> 'ws_' || replace(workspace::text, '-', '') OR TG_TABLE_NAME <> 'tf_memberships' THEN
    RAISE EXCEPTION 'Unexpected membership source';
  END IF;
  IF TG_OP = 'TRUNCATE' THEN
    DELETE FROM app.discovery_candidates WHERE workspace_id = workspace;
    RETURN NULL;
  END IF;
  IF TG_OP IN ('UPDATE', 'DELETE') AND OLD.removed_at IS NULL THEN
    DELETE FROM app.discovery_candidates WHERE user_id = OLD.user_id AND workspace_id = workspace;
  END IF;
  IF TG_OP IN ('UPDATE', 'INSERT') AND NEW.removed_at IS NULL THEN
    INSERT INTO app.discovery_candidates VALUES (NEW.user_id, workspace) ON CONFLICT DO NOTHING;
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION app.discovery_change() FROM PUBLIC;

CREATE FUNCTION app.index_workspace_members(workspace uuid, current_generation integer) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  source_name text := 'ws_' || replace(workspace::text, '-', '');
  source_id oid;
BEGIN
  DELETE FROM app.discovery_coverage WHERE workspace_id = workspace;
  DELETE FROM app.discovery_candidates WHERE workspace_id = workspace;
  IF NOT EXISTS (SELECT FROM pg_namespace WHERE nspname = source_name AND has_schema_privilege(oid, 'USAGE')) THEN
    RETURN;
  END IF;
  source_id := to_regclass(format('%I.tf_memberships', source_name));
  IF source_id IS NULL OR NOT has_table_privilege(source_id, 'TRIGGER') OR NOT has_table_privilege(source_id, 'SELECT') THEN
    RETURN;
  END IF;
  EXECUTE format('CREATE OR REPLACE TRIGGER discovery_member AFTER INSERT OR UPDATE OF user_id, removed_at OR DELETE ON %I.tf_memberships FOR EACH ROW EXECUTE FUNCTION app.discovery_change(%L)', source_name, workspace);
  EXECUTE format('CREATE OR REPLACE TRIGGER discovery_clear AFTER TRUNCATE ON %I.tf_memberships FOR EACH STATEMENT EXECUTE FUNCTION app.discovery_change(%L)', source_name, workspace);
  EXECUTE format('INSERT INTO app.discovery_candidates SELECT user_id, $1 FROM %I.tf_memberships WHERE removed_at IS NULL', source_name) USING workspace;
  INSERT INTO app.discovery_coverage VALUES (workspace, current_generation, source_id);
END $$;
REVOKE ALL ON FUNCTION app.index_workspace_members(uuid, integer) FROM PUBLIC;

CREATE FUNCTION app.discovery_stage() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF NEW.stage = 'ready' THEN
    PERFORM app.index_workspace_members(NEW.workspace_id, NEW.generation);
  ELSE
    DELETE FROM app.discovery_coverage WHERE workspace_id = NEW.workspace_id;
    DELETE FROM app.discovery_candidates WHERE workspace_id = NEW.workspace_id;
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION app.discovery_stage() FROM PUBLIC;
CREATE TRIGGER discovery_stage AFTER INSERT OR UPDATE OF stage, generation ON app.workspace_storage
FOR EACH ROW WHEN (NEW.stage = 'ready' OR NEW.stage = 'unavailable') EXECUTE FUNCTION app.discovery_stage();

SELECT app.index_workspace_members(workspace_id, generation)
FROM app.workspace_storage WHERE stage = 'ready' ORDER BY workspace_id;

CREATE FUNCTION app.workspace_candidates(actor uuid) RETURNS uuid[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  WITH ready AS MATERIALIZED (
    SELECT workspace_id, generation FROM app.workspace_storage WHERE stage = 'ready' LIMIT 1001
  )
  SELECT CASE WHEN (SELECT count(*) FROM ready) <= 1000 THEN ARRAY(
    SELECT workspace_id FROM app.discovery_candidates WHERE user_id = actor::text
    UNION
    SELECT r.workspace_id FROM ready r
    LEFT JOIN app.discovery_coverage c USING (workspace_id, generation)
    WHERE c.workspace_id IS NULL OR NOT EXISTS (
      SELECT FROM pg_trigger WHERE tgrelid = c.relation_id AND tgname = 'discovery_member'
        AND tgfoid = 'app.discovery_change()'::regprocedure AND tgenabled IN ('O','A')
    )
  ) END
$$;
REVOKE ALL ON FUNCTION app.workspace_candidates(uuid) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'tulipfarm') THEN
    REVOKE ALL ON app.discovery_candidates, app.discovery_coverage FROM tulipfarm;
    GRANT EXECUTE ON FUNCTION app.workspace_candidates(uuid) TO tulipfarm;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS {{schema}}.tf_operations (
  id uuid PRIMARY KEY,
  owner_id uuid NOT NULL REFERENCES {{schema}}.tf_memberships(id),
  project_id uuid REFERENCES {{schema}}.tf_projects(id) ON DELETE SET NULL,
  shared boolean NOT NULL DEFAULT false,
  state text NOT NULL DEFAULT 'draft' CHECK (state IN ('draft','active','paused','replaced')),
  published integer NOT NULL DEFAULT 0,
  generation integer NOT NULL DEFAULT 1,
  observed jsonb NOT NULL DEFAULT '{}',
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS {{schema}}.tf_operation_rules (
  operation_id uuid NOT NULL REFERENCES {{schema}}.tf_operations(id),
  revision integer NOT NULL,
  policy jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (operation_id, revision)
);
CREATE TABLE IF NOT EXISTS {{schema}}.tf_operation_work (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  operation_id uuid NOT NULL,
  revision integer NOT NULL,
  record_id uuid NOT NULL,
  record_version text NOT NULL,
  state text NOT NULL CHECK(state IN ('backlog','missed','review','routed','held','completed','withdrawn')),
  decision text NOT NULL,
  generation integer NOT NULL DEFAULT 1,
  decided_by uuid REFERENCES {{schema}}.tf_memberships(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY(operation_id,revision) REFERENCES {{schema}}.tf_operation_rules(operation_id,revision)
);
CREATE INDEX IF NOT EXISTS tf_operation_open_work ON {{schema}}.tf_operation_work(operation_id, state, created_at);
CREATE TABLE IF NOT EXISTS {{schema}}.tf_operation_switches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  existing_id uuid NOT NULL REFERENCES {{schema}}.tf_operations(id),
  existing_revision integer NOT NULL,
  proposed_id uuid NOT NULL REFERENCES {{schema}}.tf_operations(id),
  proposed_title text NOT NULL,
  consent_key text NOT NULL,
  state text NOT NULL DEFAULT 'requested' CHECK(state IN ('requested','approved','declined','used')),
  UNIQUE(existing_id,existing_revision,proposed_id,consent_key)
);
GRANT SELECT, INSERT, UPDATE(project_id,shared,state,published,generation,observed,updated_at) ON {{schema}}.tf_operations TO {{runtime}};
GRANT SELECT, INSERT ON {{schema}}.tf_operation_rules TO {{runtime}};
GRANT SELECT, INSERT, UPDATE(state,record_version,decision,generation,decided_by) ON {{schema}}.tf_operation_work TO {{runtime}};
GRANT SELECT, INSERT, UPDATE(state) ON {{schema}}.tf_operation_switches TO {{runtime}};

CREATE TABLE IF NOT EXISTS {{schema}}.tf_operation_changes (
  operation_id uuid NOT NULL,
  revision integer NOT NULL,
  history_id uuid NOT NULL,
  PRIMARY KEY (operation_id, revision, history_id),
  FOREIGN KEY (operation_id, revision) REFERENCES {{schema}}.tf_operation_rules(operation_id, revision)
);
GRANT SELECT, DELETE ON {{schema}}.tf_operation_changes TO {{runtime}};
CREATE OR REPLACE FUNCTION {{schema}}.tf_capture_operation_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF NEW.operation='transform' THEN RETURN NEW; END IF;
  INSERT INTO {{schema}}.tf_operation_changes(operation_id,revision,history_id)
    SELECT o.id,o.published,NEW.id FROM {{schema}}.tf_operations o
    JOIN {{schema}}.tf_operation_rules r ON r.operation_id=o.id AND r.revision=o.published
    WHERE o.state IN ('active','paused') AND r.policy#>>'{mapping,tableId}'=NEW.table_id::text
    ORDER BY o.id FOR SHARE OF o;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION {{schema}}.tf_capture_operation_change() FROM PUBLIC;
CREATE OR REPLACE TRIGGER tf_capture_operation_change AFTER INSERT ON {{schema}}.tf_table_row_history_data
  FOR EACH ROW EXECUTE FUNCTION {{schema}}.tf_capture_operation_change();

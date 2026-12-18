CREATE TABLE {{schema}}.tf_machine_sizes (
  id integer PRIMARY KEY CHECK (id = 1),
  revision integer NOT NULL DEFAULT 0 CHECK (revision >= 0),
  coding_memory_mib integer NOT NULL DEFAULT 4096 CHECK (coding_memory_mib IN (1024, 2048, 4096, 8192, 16384)),
  browser_memory_mib integer NOT NULL DEFAULT 4096 CHECK (browser_memory_mib IN (1024, 2048, 4096, 8192, 16384)),
  execution_memory_mib integer NOT NULL DEFAULT 4096 CHECK (execution_memory_mib IN (1024, 2048, 4096, 8192, 16384)),
  coding_cpu_millis integer NOT NULL DEFAULT 2000 CHECK (coding_cpu_millis IN (1000, 2000, 4000, 8000)),
  browser_cpu_millis integer NOT NULL DEFAULT 2000 CHECK (browser_cpu_millis IN (1000, 2000, 4000, 8000)),
  execution_cpu_millis integer NOT NULL DEFAULT 2000 CHECK (execution_cpu_millis IN (1000, 2000, 4000, 8000)),
  updated_by uuid REFERENCES {{schema}}.tf_memberships (id),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

INSERT INTO {{schema}}.tf_machine_sizes (id) VALUES (1) ON CONFLICT DO NOTHING;

GRANT SELECT, UPDATE(id) ON {{schema}}.tf_machine_sizes TO {{runtime}};

CREATE FUNCTION {{schema}}.tf_set_machine_sizes(
  actor text,
  member uuid,
  expected integer,
  next_coding_memory_mib integer,
  next_browser_memory_mib integer,
  next_execution_memory_mib integer,
  next_coding_cpu_millis integer,
  next_browser_cpu_millis integer,
  next_execution_cpu_millis integer
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM {{schema}}.tf_memberships
    WHERE user_id = actor AND id = member AND role = 'admin' AND removed_at IS NULL
    FOR SHARE
  ) THEN
    RAISE insufficient_privilege;
  END IF;
  UPDATE {{schema}}.tf_machine_sizes
  SET
    coding_memory_mib = next_coding_memory_mib,
    browser_memory_mib = next_browser_memory_mib,
    execution_memory_mib = next_execution_memory_mib,
    coding_cpu_millis = next_coding_cpu_millis,
    browser_cpu_millis = next_browser_cpu_millis,
    execution_cpu_millis = next_execution_cpu_millis,
    updated_by = member,
    updated_at = clock_timestamp(),
    revision = revision + 1
  WHERE id = 1 AND revision = expected;
  RETURN FOUND;
END
$$;

REVOKE ALL ON FUNCTION {{schema}}.tf_set_machine_sizes(text, uuid, integer, integer, integer, integer, integer, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION {{schema}}.tf_set_machine_sizes(text, uuid, integer, integer, integer, integer, integer, integer, integer) TO {{runtime}};

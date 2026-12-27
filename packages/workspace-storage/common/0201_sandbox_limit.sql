ALTER TABLE {{schema}}.tf_machine_sizes
  ADD COLUMN sandbox_limit integer NOT NULL DEFAULT 10 CHECK (sandbox_limit >= 1);

CREATE FUNCTION {{schema}}.tf_set_machine_sizes(
  actor text,
  member uuid,
  expected integer,
  next_coding_memory_mib integer,
  next_browser_memory_mib integer,
  next_execution_memory_mib integer,
  next_coding_cpu_millis integer,
  next_browser_cpu_millis integer,
  next_execution_cpu_millis integer,
  next_sandbox_limit integer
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
    sandbox_limit = next_sandbox_limit,
    updated_by = member,
    updated_at = clock_timestamp(),
    revision = revision + 1
  WHERE id = 1 AND revision = expected;
  RETURN FOUND;
END
$$;

REVOKE ALL ON FUNCTION {{schema}}.tf_set_machine_sizes(text, uuid, integer, integer, integer, integer, integer, integer, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION {{schema}}.tf_set_machine_sizes(text, uuid, integer, integer, integer, integer, integer, integer, integer, integer) TO {{runtime}};

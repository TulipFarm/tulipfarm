CREATE FUNCTION app.watch_event_wait(
  p_workspace_id uuid,
  p_kind text,
  p_objective_id uuid,
  p_resource text,
  p_revision text
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  DELETE FROM app.event_waits WHERE expires_at <= pg_catalog.clock_timestamp();
  INSERT INTO app.event_waits (workspace_id, kind, objective_id, provider, resource, revision, expires_at)
  VALUES (p_workspace_id, p_kind, p_objective_id, 'github', p_resource, p_revision,
    pg_catalog.clock_timestamp() + interval '7 days')
  ON CONFLICT (workspace_id, kind, objective_id) DO NOTHING;
END;
$$;
REVOKE ALL ON FUNCTION app.watch_event_wait(uuid, text, uuid, text, text) FROM PUBLIC;

CREATE FUNCTION app.claim_event_wait(
  p_workspace_id uuid,
  p_objective_id uuid,
  p_effect text,
  p_revision text
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF p_effect IS NULL OR p_effect NOT IN ('merge', 'repair') THEN
    RAISE EXCEPTION 'Invalid event wait effect' USING ERRCODE = '22023';
  END IF;
  INSERT INTO app.event_wait_deliveries (workspace_id, kind, objective_id, delivery_id)
  SELECT workspace_id, kind, objective_id, 'effect:' || p_effect || ':' || p_revision FROM app.event_waits
  WHERE workspace_id = p_workspace_id AND kind = 'task' AND objective_id = p_objective_id
    AND revision = p_revision AND expires_at > pg_catalog.clock_timestamp()
  ON CONFLICT DO NOTHING;
  RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION app.claim_event_wait(uuid, uuid, text, text) FROM PUBLIC;

CREATE FUNCTION app.remove_event_wait(
  p_workspace_id uuid,
  p_kind text,
  p_objective_id uuid
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  DELETE FROM app.event_waits
  WHERE workspace_id = p_workspace_id AND kind = p_kind AND objective_id = p_objective_id;
END;
$$;
REVOKE ALL ON FUNCTION app.remove_event_wait(uuid, text, uuid) FROM PUBLIC;

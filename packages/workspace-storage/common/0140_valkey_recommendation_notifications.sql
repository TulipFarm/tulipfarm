CREATE OR REPLACE FUNCTION {{schema}}.record_recommendation_change_events(
  event_id uuid, event_kind text, event_source_id text, members uuid[], invalidate boolean
) RETURNS TABLE(recorded boolean, workspace_id uuid, membership_id uuid, version bigint, kind text)
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
#variable_conflict use_column
DECLARE
  member_id uuid;
  next_generation bigint;
  ws_id uuid := regexp_replace(replace('{{schema}}','"',''),'^ws_','')::uuid;
  event_time timestamptz := clock_timestamp();
  audience uuid[];
  emitted boolean := false;
BEGIN
  INSERT INTO {{schema}}.tf_recommendation_events(id,kind,source_id,membership_ids,audience_digest,invalidate)
    VALUES(event_id,event_kind,event_source_id,members,sha256(convert_to(members::text,'UTF8')),invalidate) ON CONFLICT(id) DO NOTHING;
  IF NOT FOUND THEN
    IF NOT EXISTS(SELECT 1 FROM {{schema}}.tf_recommendation_events e WHERE e.id=event_id
      AND e.kind=event_kind AND e.source_id=event_source_id AND e.audience_digest=sha256(convert_to(members::text,'UTF8'))
      AND e.invalidate=record_recommendation_change_events.invalidate) THEN
      RAISE EXCEPTION 'recommendation-event-conflict' USING ERRCODE='23505';
    END IF;
    RETURN QUERY SELECT false, NULL::uuid, NULL::uuid, NULL::bigint, NULL::text;
    RETURN;
  END IF;
  SELECT array_agg(id ORDER BY id) INTO audience FROM (
    SELECT unnest(members) AS id
    UNION SELECT d.membership_id FROM {{schema}}.tf_recommendation_dependencies d
      WHERE record_recommendation_change_events.invalidate AND event_kind<>'memory'
        AND (d.source_id=event_source_id OR (event_kind='membership' AND d.source_id=ANY(members::text[])))
  ) recipients;
  FOREACH member_id IN ARRAY COALESCE(audience,'{}'::uuid[]) LOOP
    IF NOT EXISTS(SELECT 1 FROM {{schema}}.tf_memberships WHERE id=member_id) THEN CONTINUE; END IF;
    INSERT INTO {{schema}}.tf_recommendation_refresh AS r
      (membership_id,generation,status,first_event_at,due_at,updated_at)
      VALUES(member_id,1,'pending',event_time,event_time+interval '30 seconds',event_time)
      ON CONFLICT(membership_id) DO UPDATE SET
        generation=r.generation+1,status='pending',
        first_event_at=COALESCE(r.first_event_at,EXCLUDED.first_event_at),
        due_at=COALESCE(r.due_at,EXCLUDED.due_at),error_code=NULL,updated_at=event_time
      RETURNING generation INTO next_generation;
    IF invalidate THEN
      DELETE FROM {{schema}}.tf_recommendation_snapshots WHERE membership_id=member_id;
      DELETE FROM {{schema}}.tf_recommendation_results WHERE membership_id=member_id;
      DELETE FROM {{schema}}.tf_recommendation_dependencies WHERE membership_id=member_id;
    END IF;
    emitted := true;
    RETURN QUERY SELECT true, ws_id, member_id, next_generation, CASE WHEN invalidate THEN 'invalidated' ELSE 'changed' END;
  END LOOP;
  IF NOT emitted THEN
    RETURN QUERY SELECT true, NULL::uuid, NULL::uuid, NULL::bigint, NULL::text;
  END IF;
END
$$;
REVOKE ALL ON FUNCTION {{schema}}.record_recommendation_change_events(uuid,text,text,uuid[],boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION {{schema}}.record_recommendation_change_events(uuid,text,text,uuid[],boolean) TO {{runtime}},{{migration}},{{customOwner}};

CREATE OR REPLACE FUNCTION {{schema}}.record_recommendation_change(
  event_id uuid, event_kind text, event_source_id text, members uuid[], invalidate boolean
) RETURNS boolean LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE
  was_recorded boolean;
BEGIN
  SELECT e.recorded INTO was_recorded
  FROM {{schema}}.record_recommendation_change_events(event_id, event_kind, event_source_id, members, invalidate) e
  LIMIT 1;
  RETURN COALESCE(was_recorded, false);
END
$$;
REVOKE ALL ON FUNCTION {{schema}}.record_recommendation_change(uuid,text,text,uuid[],boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION {{schema}}.record_recommendation_change(uuid,text,text,uuid[],boolean) TO {{runtime}},{{migration}},{{customOwner}};

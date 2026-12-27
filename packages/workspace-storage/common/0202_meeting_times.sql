ALTER TABLE {{schema}}.tf_member_proactivity
  ADD COLUMN meeting_days smallint[] NOT NULL DEFAULT '{1,2,3,4,5}',
  ADD COLUMN meeting_start smallint NOT NULL DEFAULT 540,
  ADD COLUMN meeting_end smallint NOT NULL DEFAULT 1080,
  ADD CONSTRAINT tf_member_proactivity_meeting_hours CHECK (
    cardinality(meeting_days) BETWEEN 1 AND 7
    AND meeting_days <@ '{1,2,3,4,5,6,7}'::smallint[]
    AND meeting_start >= 0
    AND meeting_start < meeting_end
    AND meeting_end <= 1440
  );
GRANT UPDATE (meeting_days, meeting_start, meeting_end) ON {{schema}}.tf_member_proactivity TO {{runtime}};

ALTER TABLE {{schema}}.tf_message_items ADD COLUMN meeting jsonb;
GRANT UPDATE (meeting) ON {{schema}}.tf_message_items TO {{runtime}};

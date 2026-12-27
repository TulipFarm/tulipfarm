CREATE TABLE {{schema}}.tf_reply_lessons (
  conversation_id uuid NOT NULL,
  membership_id uuid NOT NULL REFERENCES {{schema}}.tf_memberships(id),
  message_id uuid NOT NULL,
  rating text NOT NULL CHECK (rating IN ('up', 'down')),
  revision uuid NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'learned', 'nothing', 'failed', 'undone')),
  path text,
  rule text,
  summary text,
  replaced text,
  applied boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (conversation_id, membership_id, message_id),
  FOREIGN KEY (conversation_id, message_id) REFERENCES {{schema}}.tf_conversation_messages(conversation_id, id),
  CHECK ((rule IS NULL) = (path IS NULL) AND (rule IS NULL) = (summary IS NULL)),
  CHECK (rule IS NOT NULL OR (replaced IS NULL AND NOT applied)),
  CHECK (status <> 'learned' OR applied)
);
REVOKE ALL ON {{schema}}.tf_reply_lessons FROM PUBLIC;
GRANT SELECT, INSERT, DELETE ON {{schema}}.tf_reply_lessons TO {{runtime}};
GRANT UPDATE (rating, revision, status, path, rule, summary, replaced, applied, updated_at) ON {{schema}}.tf_reply_lessons TO {{runtime}};

CREATE FUNCTION {{schema}}.tf_erase_reply_lessons() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  DELETE FROM {{schema}}.tf_reply_lessons WHERE conversation_id = NEW.id;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION {{schema}}.tf_erase_reply_lessons() FROM PUBLIC;
CREATE TRIGGER tf_erase_reply_lessons AFTER UPDATE OF erased_at ON {{schema}}.tf_conversations
FOR EACH ROW WHEN (OLD.erased_at IS NULL AND NEW.erased_at IS NOT NULL)
EXECUTE FUNCTION {{schema}}.tf_erase_reply_lessons();

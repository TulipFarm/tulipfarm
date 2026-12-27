CREATE TABLE {{schema}}.tf_conversation_ratings (
  conversation_id uuid NOT NULL,
  membership_id uuid NOT NULL REFERENCES {{schema}}.tf_memberships(id),
  message_id uuid NOT NULL,
  rating text NOT NULL CHECK (rating IN ('up', 'down')),
  rated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (conversation_id, membership_id, message_id),
  FOREIGN KEY (conversation_id, message_id) REFERENCES {{schema}}.tf_conversation_messages(conversation_id, id)
);
REVOKE ALL ON {{schema}}.tf_conversation_ratings FROM PUBLIC;
GRANT SELECT, INSERT, DELETE ON {{schema}}.tf_conversation_ratings TO {{runtime}};
GRANT UPDATE (rating, rated_at) ON {{schema}}.tf_conversation_ratings TO {{runtime}};

CREATE FUNCTION {{schema}}.tf_erase_conversation_ratings() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  DELETE FROM {{schema}}.tf_conversation_ratings WHERE conversation_id = NEW.id;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION {{schema}}.tf_erase_conversation_ratings() FROM PUBLIC;
CREATE TRIGGER tf_erase_conversation_ratings AFTER UPDATE OF erased_at ON {{schema}}.tf_conversations
FOR EACH ROW WHEN (OLD.erased_at IS NULL AND NEW.erased_at IS NOT NULL)
EXECUTE FUNCTION {{schema}}.tf_erase_conversation_ratings();

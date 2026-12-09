-- A conversation bound to a saved agent. Set when the conversation is created and never changed.
ALTER TABLE {{schema}}.tf_conversations ADD COLUMN agent_id uuid REFERENCES {{schema}}.tf_agents(id);
CREATE INDEX tf_conversations_agent ON {{schema}}.tf_conversations (agent_id) WHERE agent_id IS NOT NULL;

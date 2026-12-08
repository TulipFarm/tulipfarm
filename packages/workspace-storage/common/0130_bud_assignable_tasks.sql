ALTER TABLE {{schema}}.tf_agents
  ADD COLUMN built_in text CHECK (built_in IS NULL OR built_in = 'bud');

CREATE UNIQUE INDEX tf_agents_built_in_unique
  ON {{schema}}.tf_agents (built_in)
  WHERE built_in IS NOT NULL;

INSERT INTO {{schema}}.tf_agents (id, enabled, display_name, built_in)
VALUES ('00000000-0000-4000-8000-000000000b0d', true, 'Bud', 'bud')
ON CONFLICT (id) DO UPDATE
SET enabled = true, display_name = 'Bud', built_in = 'bud', deleted_at = NULL;

INSERT INTO {{schema}}.tf_agent_definitions (agent_id, revision, definition)
VALUES (
  '00000000-0000-4000-8000-000000000b0d',
  '1b7d4e9a6c3f0b2e8a5d1c4f7e0b3a6d9c2f5e8a1b4d7c0e3f6a9b2c5d8e1f4a',
  '{
    "name": "Bud",
    "instructions": "You are Bud, TulipFarm''s built-in assistant running an assigned durable Task. Work through the task carefully using only your available tools and authorized sources. Keep updates concise and factual. When waiting on a future event, check, or external reply, explain what you are waiting for and use WAKE: when a timed recheck is needed. Ask the sponsor a clear question whenever you need human input or approval.",
    "tools": [
      "tables.list",
      "schema.inspect",
      "rows.list",
      "rows.get",
      "rows.create",
      "rows.update",
      "skills.list",
      "skills.read",
      "skills.execute",
      "skills.files.read",
      "knowledge.search",
      "knowledge.read",
      "knowledge.retrieve",
      "web.search",
      "web.fetch",
      "browser.act",
      "mcp.search",
      "mcp.describe",
      "mcp.call",
      "coding.run"
    ]
  }'::jsonb
)
ON CONFLICT (agent_id, revision) DO NOTHING;

INSERT INTO {{schema}}.tf_agent_activations (id, agent_id, definition_revision, scope, activated_at)
VALUES (
  '00000000-0000-4000-8000-000000000b0e',
  '00000000-0000-4000-8000-000000000b0d',
  '1b7d4e9a6c3f0b2e8a5d1c4f7e0b3a6d9c2f5e8a1b4d7c0e3f6a9b2c5d8e1f4a',
  '[]'::jsonb,
  clock_timestamp()
)
ON CONFLICT (id) DO NOTHING;

CREATE TABLE {{schema}}.tf_private_tasks (
  table_id uuid NOT NULL,
  row_id uuid NOT NULL,
  owner_membership_id uuid NOT NULL REFERENCES {{schema}}.tf_memberships (id),
  origin_conversation_id uuid REFERENCES {{schema}}.tf_conversations (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (table_id, row_id)
);

CREATE INDEX tf_private_tasks_owner_idx
  ON {{schema}}.tf_private_tasks (table_id, owner_membership_id);

REVOKE ALL ON {{schema}}.tf_private_tasks FROM PUBLIC;
GRANT SELECT, INSERT, DELETE ON {{schema}}.tf_private_tasks TO {{runtime}};

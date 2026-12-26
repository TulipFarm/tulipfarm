CREATE INDEX tf_chat_authoring_drafts_target ON {{schema}}.tf_chat_authoring_drafts ((proposal->>'targetId')) WHERE proposal->>'targetId' IS NOT NULL;
CREATE INDEX tf_chat_authoring_drafts_chat ON {{schema}}.tf_chat_authoring_drafts (conversation_id);
CREATE INDEX tf_agent_commands_agent ON {{schema}}.tf_agent_commands (agent_id);
CREATE INDEX tf_chat_authoring_decisions_command ON {{schema}}.tf_chat_authoring_decisions ((outcome->'receipt'->>'commandId')) WHERE outcome->'receipt'->>'commandId' IS NOT NULL;
CREATE INDEX tf_chat_authoring_decisions_revision ON {{schema}}.tf_chat_authoring_decisions ((outcome->'receipt'->>'savedRevision')) WHERE outcome->'receipt'->>'savedRevision' IS NOT NULL;

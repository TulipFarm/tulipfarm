CREATE TABLE {{schema}}.tf_message_sources (
  id uuid PRIMARY KEY,
  membership_id uuid NOT NULL REFERENCES {{schema}}.tf_memberships (id),
  user_id text NOT NULL,
  app text NOT NULL CHECK (app ~ '^[a-z][a-z0-9-]{0,39}$'),
  integration_id uuid NOT NULL,
  account_id text NOT NULL,
  generation integer NOT NULL CHECK (generation > 0),
  revision integer NOT NULL CHECK (revision > 0),
  enabled boolean NOT NULL,
  agreed boolean NOT NULL,
  enabled_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  scanned_at timestamptz,
  epoch integer NOT NULL DEFAULT 0,
  lease_until timestamptz,
  due_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_error text CHECK (length(last_error) <= 100),
  UNIQUE (membership_id, app)
);

CREATE TABLE {{schema}}.tf_message_conversations (
  source_id uuid NOT NULL REFERENCES {{schema}}.tf_message_sources (id),
  conversation_id text NOT NULL CHECK (length(conversation_id) BETWEEN 1 AND 256),
  version text NOT NULL CHECK (length(version) BETWEEN 1 AND 256),
  seen_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (source_id, conversation_id)
);

CREATE TABLE {{schema}}.tf_message_items (
  id uuid PRIMARY KEY,
  source_id uuid NOT NULL REFERENCES {{schema}}.tf_message_sources (id),
  membership_id uuid NOT NULL REFERENCES {{schema}}.tf_memberships (id),
  user_id text NOT NULL,
  app text NOT NULL,
  integration_id uuid NOT NULL,
  account_id text NOT NULL,
  generation integer NOT NULL CHECK (generation > 0),
  conversation_id text NOT NULL CHECK (length(conversation_id) BETWEEN 1 AND 256),
  message_id text NOT NULL CHECK (length(message_id) BETWEEN 1 AND 256),
  received_at timestamptz NOT NULL,
  first_check boolean NOT NULL,
  step text NOT NULL DEFAULT 'decide' CHECK (step IN ('decide', 'draft')),
  requested boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN (
    'queued', 'working', 'attention', 'ready', 'sending', 'unknown',
    'sent', 'dismissed', 'superseded', 'answered', 'ignored', 'skipped', 'failed'
  )),
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  epoch integer NOT NULL DEFAULT 0,
  attempts integer NOT NULL DEFAULT 0,
  retry_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  lease_until timestamptz,
  content jsonb CHECK (octet_length(content::text) <= 131072),
  outcome text CHECK (outcome IN ('reply', 'attention', 'ignore')),
  category text CHECK (length(category) <= 40),
  confidence real CHECK (confidence BETWEEN 0 AND 1),
  urgent boolean NOT NULL DEFAULT false,
  not_useful boolean NOT NULL DEFAULT false,
  decided_at timestamptz,
  drafted_at timestamptz,
  shown_at timestamptz,
  command_id uuid,
  sending_body text CHECK (length(sending_body) <= 20000),
  send_id uuid,
  reason text CHECK (length(reason) <= 100),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  closed_at timestamptz,
  UNIQUE (app, integration_id, account_id, message_id),
  CHECK (NOT requested OR step = 'draft'),
  CHECK (status NOT IN ('attention', 'ready', 'sending', 'unknown') OR (content IS NOT NULL AND shown_at IS NOT NULL)),
  CHECK (status <> 'sending' OR (command_id IS NOT NULL AND sending_body IS NOT NULL AND lease_until IS NOT NULL)),
  CHECK (status NOT IN ('sent', 'dismissed', 'superseded', 'answered', 'ignored', 'skipped', 'failed')
    OR (content IS NULL AND sending_body IS NULL AND closed_at IS NOT NULL))
);

LOCK TABLE {{schema}}.tf_google_reply_settings, {{schema}}.tf_google_reply_threads,
  {{schema}}.tf_google_prepared_replies IN SHARE ROW EXCLUSIVE MODE;

INSERT INTO {{schema}}.tf_message_sources (id, membership_id, user_id, app, integration_id, account_id, generation,
  revision, enabled, agreed, enabled_at, scanned_at, epoch, due_at)
SELECT id, membership_id, user_id, 'gmail', integration_id, account_id, generation,
  revision, enabled, false, enabled_at, scanned_at, epoch + 1, due_at
FROM {{schema}}.tf_google_reply_settings;

INSERT INTO {{schema}}.tf_message_items (id, source_id, membership_id, user_id, app, integration_id, account_id,
  generation, conversation_id, message_id, received_at, first_check, step, status, revision, epoch, attempts,
  lease_until, content, outcome, urgent, decided_at, drafted_at, shown_at, command_id, sending_body, send_id, reason,
  created_at, closed_at)
SELECT id, settings_id, membership_id, user_id, 'gmail', integration_id, account_id,
  generation, thread_id, message_id, received_at, first_check,
  CASE WHEN status IN ('ready', 'sending', 'unknown') THEN 'draft' ELSE 'decide' END,
  status, revision, epoch + 1, 0,
  CASE WHEN status = 'sending' THEN lease_until END,
  content || '{"canReply": true, "direct": true, "summary": null, "action": null, "due": null}'::jsonb,
  CASE WHEN status IN ('ready', 'sending', 'unknown') THEN 'reply' END,
  urgent, checked_at, prepared_at, prepared_at, command_id, sending_body, proposal_id, reason, created_at, closed_at
FROM {{schema}}.tf_google_prepared_replies
WHERE status NOT IN ('queued', 'preparing') AND reason IS DISTINCT FROM 'not-customer';

CREATE INDEX tf_message_sources_due ON {{schema}}.tf_message_sources (due_at) WHERE enabled AND agreed;
CREATE INDEX tf_message_items_open ON {{schema}}.tf_message_items (membership_id, received_at DESC)
  WHERE status IN ('queued', 'working', 'attention', 'ready', 'sending', 'unknown');
CREATE UNIQUE INDEX tf_message_items_conversation
  ON {{schema}}.tf_message_items (app, integration_id, account_id, conversation_id)
  WHERE status IN ('queued', 'working', 'attention', 'ready', 'sending');
CREATE INDEX tf_message_items_decided ON {{schema}}.tf_message_items (membership_id, decided_at)
  WHERE decided_at IS NOT NULL;

CREATE FUNCTION {{schema}}.tf_message_item_terminal() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF OLD.closed_at IS NOT NULL THEN
    RAISE EXCEPTION 'Message item is closed';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER tf_message_item_terminal BEFORE UPDATE ON {{schema}}.tf_message_items
  FOR EACH ROW EXECUTE FUNCTION {{schema}}.tf_message_item_terminal();

REVOKE ALL ON FUNCTION {{schema}}.tf_message_item_terminal() FROM PUBLIC;
REVOKE ALL ON {{schema}}.tf_message_sources, {{schema}}.tf_message_conversations, {{schema}}.tf_message_items FROM PUBLIC;
GRANT SELECT, INSERT ON {{schema}}.tf_message_sources TO {{runtime}};
GRANT UPDATE (integration_id, account_id, generation, revision, enabled, agreed, enabled_at, scanned_at, epoch, lease_until,
  due_at, last_error) ON {{schema}}.tf_message_sources TO {{runtime}};
GRANT SELECT, INSERT, DELETE ON {{schema}}.tf_message_conversations TO {{runtime}};
GRANT UPDATE (version, seen_at) ON {{schema}}.tf_message_conversations TO {{runtime}};
GRANT SELECT, INSERT ON {{schema}}.tf_message_items TO {{runtime}};
GRANT UPDATE (generation, step, requested, status, revision, epoch, attempts, retry_at, lease_until, content, outcome,
  category, confidence, urgent, not_useful, decided_at, drafted_at, shown_at, command_id, sending_body, send_id, reason,
  closed_at) ON {{schema}}.tf_message_items TO {{runtime}};

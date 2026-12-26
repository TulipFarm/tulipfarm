CREATE TABLE {{schema}}.tf_member_proactivity (
  membership_id uuid PRIMARY KEY REFERENCES {{schema}}.tf_memberships (id),
  mode text NOT NULL CHECK (mode IN ('draft', 'daily', 'blockers')),
  time_zone text NOT NULL DEFAULT 'UTC' CHECK (length(time_zone) BETWEEN 1 AND 64),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE {{schema}}.tf_google_reply_settings (
  id uuid PRIMARY KEY,
  membership_id uuid NOT NULL UNIQUE REFERENCES {{schema}}.tf_memberships (id),
  user_id text NOT NULL,
  integration_id uuid NOT NULL REFERENCES {{schema}}.tf_google_integrations (id),
  account_id text NOT NULL,
  generation integer NOT NULL CHECK (generation > 0),
  revision integer NOT NULL CHECK (revision > 0),
  enabled boolean NOT NULL,
  enabled_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  scanned_at timestamptz,
  epoch integer NOT NULL DEFAULT 0,
  lease_until timestamptz,
  due_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_error text CHECK (length(last_error) <= 100)
);

CREATE TABLE {{schema}}.tf_google_reply_threads (
  settings_id uuid NOT NULL REFERENCES {{schema}}.tf_google_reply_settings (id),
  thread_id text NOT NULL CHECK (length(thread_id) BETWEEN 1 AND 256),
  history_id text NOT NULL CHECK (length(history_id) BETWEEN 1 AND 30),
  seen_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (settings_id, thread_id)
);

CREATE TABLE {{schema}}.tf_google_prepared_replies (
  id uuid PRIMARY KEY,
  settings_id uuid NOT NULL REFERENCES {{schema}}.tf_google_reply_settings (id),
  membership_id uuid NOT NULL REFERENCES {{schema}}.tf_memberships (id),
  user_id text NOT NULL,
  integration_id uuid NOT NULL REFERENCES {{schema}}.tf_google_integrations (id),
  account_id text NOT NULL,
  generation integer NOT NULL CHECK (generation > 0),
  thread_id text NOT NULL CHECK (length(thread_id) BETWEEN 1 AND 256),
  message_id text NOT NULL CHECK (length(message_id) BETWEEN 1 AND 256),
  received_at timestamptz NOT NULL,
  first_check boolean NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN (
    'queued', 'preparing', 'ready', 'sending', 'sent', 'unknown', 'dismissed', 'superseded', 'answered', 'skipped', 'failed'
  )),
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  epoch integer NOT NULL DEFAULT 0,
  attempts integer NOT NULL DEFAULT 0,
  retry_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  lease_until timestamptz,
  content jsonb CHECK (octet_length(content::text) <= 131072),
  urgent boolean NOT NULL DEFAULT false,
  checked_at timestamptz,
  prepared_at timestamptz,
  command_id uuid,
  sending_body text CHECK (length(sending_body) <= 20000),
  proposal_id uuid REFERENCES {{schema}}.tf_google_proposals (id),
  reason text CHECK (length(reason) <= 100),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  closed_at timestamptz,
  UNIQUE (integration_id, account_id, message_id),
  CHECK (status NOT IN ('ready', 'sending', 'unknown') OR (content IS NOT NULL AND prepared_at IS NOT NULL)),
  CHECK (status <> 'sending' OR (command_id IS NOT NULL AND sending_body IS NOT NULL AND lease_until IS NOT NULL)),
  CHECK (status NOT IN ('sent', 'dismissed', 'superseded', 'answered', 'skipped', 'failed')
    OR (content IS NULL AND sending_body IS NULL AND closed_at IS NOT NULL))
);

CREATE INDEX tf_google_reply_settings_due ON {{schema}}.tf_google_reply_settings (due_at) WHERE enabled;
CREATE INDEX tf_google_prepared_replies_open
  ON {{schema}}.tf_google_prepared_replies (membership_id, received_at DESC)
  WHERE status IN ('queued', 'preparing', 'ready', 'sending', 'unknown');
CREATE UNIQUE INDEX tf_google_prepared_replies_thread
  ON {{schema}}.tf_google_prepared_replies (integration_id, account_id, thread_id)
  WHERE status IN ('queued', 'preparing', 'ready', 'sending');
CREATE INDEX tf_google_prepared_replies_checked
  ON {{schema}}.tf_google_prepared_replies (settings_id, checked_at) WHERE checked_at IS NOT NULL;

CREATE FUNCTION {{schema}}.tf_google_prepared_reply_terminal() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF OLD.status IN ('sent', 'dismissed', 'superseded', 'answered', 'skipped', 'failed') THEN
    RAISE EXCEPTION 'Prepared reply is closed';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER tf_google_prepared_reply_terminal BEFORE UPDATE ON {{schema}}.tf_google_prepared_replies
  FOR EACH ROW EXECUTE FUNCTION {{schema}}.tf_google_prepared_reply_terminal();

REVOKE ALL ON FUNCTION {{schema}}.tf_google_prepared_reply_terminal() FROM PUBLIC;
REVOKE ALL ON {{schema}}.tf_member_proactivity, {{schema}}.tf_google_reply_settings,
  {{schema}}.tf_google_reply_threads, {{schema}}.tf_google_prepared_replies FROM PUBLIC;
GRANT SELECT, INSERT ON {{schema}}.tf_member_proactivity TO {{runtime}};
GRANT UPDATE (mode, time_zone, updated_at) ON {{schema}}.tf_member_proactivity TO {{runtime}};
GRANT SELECT, INSERT ON {{schema}}.tf_google_reply_settings TO {{runtime}};
GRANT UPDATE (integration_id, account_id, generation, revision, enabled, enabled_at, scanned_at, epoch, lease_until, due_at, last_error)
  ON {{schema}}.tf_google_reply_settings TO {{runtime}};
GRANT SELECT, INSERT, DELETE ON {{schema}}.tf_google_reply_threads TO {{runtime}};
GRANT UPDATE (history_id, seen_at) ON {{schema}}.tf_google_reply_threads TO {{runtime}};
GRANT SELECT, INSERT ON {{schema}}.tf_google_prepared_replies TO {{runtime}};
GRANT UPDATE (status, generation, revision, epoch, attempts, retry_at, lease_until, content, urgent, checked_at, prepared_at,
  command_id, sending_body, proposal_id, reason, closed_at)
  ON {{schema}}.tf_google_prepared_replies TO {{runtime}};

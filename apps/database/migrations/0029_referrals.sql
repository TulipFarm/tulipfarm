ALTER TABLE app.users ADD COLUMN referral_code text;

CREATE TABLE app.referral_links (
  code text PRIMARY KEY CHECK (code ~ '^[A-Za-z0-9_-]{12,32}$'),
  user_id uuid NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
  workspace_id uuid NOT NULL REFERENCES app.workspaces(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (user_id, workspace_id)
);

CREATE TABLE app.referrals (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  person_key text NOT NULL UNIQUE,
  referred_user_id uuid NOT NULL,
  referrer_user_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('link', 'teammate')),
  invitation_id uuid,
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  bonus_workspace_id uuid,
  bonus_credits integer CHECK (bonus_credits >= 0),
  bonus_paid_at timestamptz,
  reward_status text NOT NULL DEFAULT 'pending' CHECK (reward_status IN ('pending', 'paid', 'limit')),
  reward_credits integer CHECK (reward_credits >= 0),
  reward_paid_at timestamptz,
  CHECK ((kind = 'teammate') = (invitation_id IS NOT NULL)),
  CHECK ((bonus_paid_at IS NULL) = (bonus_credits IS NULL) AND (bonus_paid_at IS NULL) = (bonus_workspace_id IS NULL)),
  CHECK ((reward_status = 'paid') = (reward_paid_at IS NOT NULL) AND (reward_status = 'paid') = (reward_credits IS NOT NULL))
);
CREATE INDEX referrals_referrer ON app.referrals (referrer_user_id, reward_status);
CREATE INDEX referrals_referred ON app.referrals (referred_user_id);
CREATE INDEX referrals_unfinished ON app.referrals (id)
  WHERE reward_status = 'pending' OR (kind = 'link' AND bonus_paid_at IS NULL);
REVOKE ALL ON app.referral_links, app.referrals FROM PUBLIC;

CREATE FUNCTION app.record_link_referral() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  INSERT INTO app.referrals (person_key, referred_user_id, referrer_user_id, workspace_id, kind)
  SELECT encode(sha256(convert_to(NEW.canonical_email, 'UTF8')), 'hex'), NEW.id, l.user_id, l.workspace_id, 'link'
  FROM app.referral_links l WHERE l.code = NEW.referral_code
  ON CONFLICT (person_key) DO NOTHING;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION app.record_link_referral() FROM PUBLIC;
CREATE TRIGGER record_link_referral AFTER INSERT ON app.users
FOR EACH ROW WHEN (NEW.referral_code IS NOT NULL AND NEW.canonical_email IS NOT NULL)
EXECUTE FUNCTION app.record_link_referral();

CREATE FUNCTION app.forget_teammate_referral() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  DELETE FROM app.referrals
  WHERE referred_user_id = OLD.id AND kind = 'teammate' AND reward_status = 'pending';
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION app.forget_teammate_referral() FROM PUBLIC;
CREATE TRIGGER forget_teammate_referral AFTER DELETE ON app.users
FOR EACH ROW EXECUTE FUNCTION app.forget_teammate_referral();

DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'tulipfarm') THEN
    REVOKE ALL ON app.referral_links, app.referrals FROM tulipfarm;
    GRANT SELECT, INSERT ON app.referral_links, app.referrals TO tulipfarm;
  END IF;
END $$;
